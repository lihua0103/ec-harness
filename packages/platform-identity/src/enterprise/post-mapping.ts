/** Transitional post-to-holder mapping (IDN-01).
 *
 *  Before the enterprise post API is connected, deployments supply a read-only mapping that
 *  says who currently holds each post. The mapping is explicitly transitional, carries an
 *  expiry and is resolved in memory only: no post table, no persistence, no network I/O.
 *  After expiry nothing routes automatically — the caller must fall back to human dispatch. */
import { IdentityError } from '../errors.ts';

/** One mapped post: the post id and who currently holds it (deployment-config provenance). */
export interface TransitionalPostEntry {
  postId: string;
  holders: readonly string[];
}

/** The whole transitional mapping document as supplied by deployment configuration. */
export interface TransitionalPostMapping {
  schema: 'dsh.post-mapping/1';
  transitional: true;
  expiresAt: string;
  source: string;
  posts: readonly TransitionalPostEntry[];
}

/** Post incumbency resolved for a caller; the shape downstream routing consumes. */
export interface PostHolders {
  postId: string;
  holders: string[];
  transitional: boolean;
  expiresAt?: string;
}

/** Where post incumbency comes from: the transitional mapping or, once wired, the enterprise
 *  post API (left as a seam — no connector is implemented here). */
export type PostHolderSource =
  | { kind: 'transitional'; mapping: TransitionalPostMapping }
  | { kind: 'enterprise'; fetchHolders: (postId: string) => readonly string[] };

export type PostHoldersResolution =
  | { ok: true; holders: PostHolders }
  | { ok: false; code: 'POST_MAPPING_EXPIRED' | 'POST_UNKNOWN' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isIsoInstant = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));

/** Validate a deployment-supplied value as a transitional post mapping; returns it as-is when
 *  valid, throws `IdentityError` with `POST_MAPPING_*` codes otherwise. Pure check, no copies. */
export function parseTransitionalPostMapping(value: unknown): TransitionalPostMapping {
  if (!isRecord(value)) throw new IdentityError('POST_MAPPING_SHAPE_INVALID');
  if (value.schema !== 'dsh.post-mapping/1' || value.transitional !== true)
    throw new IdentityError('POST_MAPPING_NOT_MARKED_TRANSITIONAL');
  if (!isIsoInstant(value.expiresAt)) throw new IdentityError('POST_MAPPING_EXPIRY_MISSING');
  if (!isNonEmptyString(value.source)) throw new IdentityError('POST_MAPPING_SHAPE_INVALID');
  if (!Array.isArray(value.posts)) throw new IdentityError('POST_MAPPING_SHAPE_INVALID');
  const posts: TransitionalPostEntry[] = [];
  const seenPosts = new Set<string>();
  for (const rawPost of value.posts) {
    if (!isRecord(rawPost) || !isNonEmptyString(rawPost.postId) || seenPosts.has(rawPost.postId))
      throw new IdentityError('POST_MAPPING_POST_INVALID');
    seenPosts.add(rawPost.postId);
    posts.push({ postId: rawPost.postId, holders: parseHolders(rawPost.holders) });
  }
  return { schema: 'dsh.post-mapping/1', transitional: true, expiresAt: value.expiresAt, source: value.source, posts };
}

/** Check one post's holder list: non-empty array of unique non-empty strings; throws
 *  `POST_MAPPING_HOLDER_INVALID` otherwise. */
function parseHolders(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) throw new IdentityError('POST_MAPPING_HOLDER_INVALID');
  const holders: string[] = [];
  const seen = new Set<string>();
  for (const holder of value) {
    if (!isNonEmptyString(holder) || seen.has(holder)) throw new IdentityError('POST_MAPPING_HOLDER_INVALID');
    seen.add(holder);
    holders.push(holder);
  }
  return holders;
}

/** Resolve who holds `postId` at `now`. A transitional mapping stops routing once expired
 *  (`POST_MAPPING_EXPIRED`) and never invents a post (`POST_UNKNOWN`); an enterprise source
 *  answers verbatim with `transitional: false` and no `expiresAt`, even when empty. */
export function resolvePostHolders(source: PostHolderSource, postId: string, now: number): PostHoldersResolution {
  if (source.kind === 'transitional') {
    const mapping = source.mapping;
    if (Date.parse(mapping.expiresAt) <= now) return { ok: false, code: 'POST_MAPPING_EXPIRED' };
    const entry = mapping.posts.find((post) => post.postId === postId);
    if (entry === undefined) return { ok: false, code: 'POST_UNKNOWN' };
    return {
      ok: true,
      holders: { postId, holders: [...entry.holders], transitional: true, expiresAt: mapping.expiresAt },
    };
  }
  return { ok: true, holders: { postId, holders: [...source.fetchHolders(postId)], transitional: false } };
}

/** Convert every post in the mapping into a `PostHolders` listing; an expired mapping yields
 *  an empty array so no automatic routing object exists after the deadline. */
export function postDirectoryFromMapping(mapping: TransitionalPostMapping, now: number): PostHolders[] {
  if (Date.parse(mapping.expiresAt) <= now) return [];
  return mapping.posts.map((post) => ({
    postId: post.postId,
    holders: [...post.holders],
    transitional: true,
    expiresAt: mapping.expiresAt,
  }));
}

/** Whole days until the mapping expires, rounded up; 0 once already expired. */
export function mappingDaysRemaining(mapping: TransitionalPostMapping, now: number): number {
  const remainingMs = Date.parse(mapping.expiresAt) - now;
  if (remainingMs <= 0) return 0;
  return Math.ceil(remainingMs / (24 * 60 * 60 * 1000));
}

/** The A1 decision package produced once a transitional mapping expires (IDN-01). The package
 *  does not route automatically: its route is `human-dispatch`, and each post lists the former
 *  holders as assignee candidates. `idempotencyKey` is derived from the mapping identity so a
 *  replay of the expiry tick creates exactly one package. */
export interface PostMappingExpiryDecisionPackage {
  packageId: string;
  tier: 'A1';
  kind: 'POST_MAPPING_EXPIRED_HUMAN_DISPATCH';
  route: 'human-dispatch';
  source: string;
  expiresAt: string;
  createdAt: string;
  idempotencyKey: string;
  posts: ReadonlyArray<{ postId: string; formerHolders: readonly string[] }>;
}

/** Audit event emitted together with the expiry package; consumers persist it verbatim. */
export interface PostMappingExpiryAuditEvent {
  event: 'POST_MAPPING_EXPIRED_HUMAN_DISPATCH';
  packageId: string;
  source: string;
  expiresAt: string;
  createdAt: string;
  idempotencyKey: string;
  postCount: number;
}

/** Outcome of one expiry evaluation: null while the mapping is still live. */
export interface PostMappingExpiryOutcome {
  package: PostMappingExpiryDecisionPackage;
  audit: PostMappingExpiryAuditEvent;
  /** False when the same package id was already produced (idempotent replay). */
  created: boolean;
}

/** Stable package id for a mapping: source and expiry identify the document, without hashing. */
export function postMappingExpiryPackageId(mapping: TransitionalPostMapping): string {
  return `post-mapping-expired:${mapping.source}:${mapping.expiresAt}`;
}

/** Build the A1 expiry decision package for `now`, or null while the mapping is still live.
 *  Pure: no clock, no storage, no audit side effect. The caller records the returned audit event
 *  and de-duplicates on `idempotencyKey`. */
export function postMappingExpiryDecision(
  mapping: TransitionalPostMapping,
  now: number,
): PostMappingExpiryDecisionPackage | null {
  if (Date.parse(mapping.expiresAt) > now) return null;
  const packageId = postMappingExpiryPackageId(mapping);
  return {
    packageId,
    tier: 'A1',
    kind: 'POST_MAPPING_EXPIRED_HUMAN_DISPATCH',
    route: 'human-dispatch',
    source: mapping.source,
    expiresAt: mapping.expiresAt,
    createdAt: new Date(now).toISOString(),
    idempotencyKey: packageId,
    posts: mapping.posts.map((post) => ({ postId: post.postId, formerHolders: [...post.holders] })),
  };
}

/** Idempotent expiry evaluation: the first call at/after expiry returns `created: true` with the
 *  package and audit event; a replay (key already in `seen`) returns the same package with
 *  `created: false` and no second audit. `seen` is mutated only on creation. */
export function generatePostMappingExpiryDecision(
  mapping: TransitionalPostMapping,
  now: number,
  seen: Set<string>,
): PostMappingExpiryOutcome | null {
  const decisionPackage = postMappingExpiryDecision(mapping, now);
  if (decisionPackage === null) return null;
  const key = decisionPackage.idempotencyKey;
  const created = !seen.has(key);
  if (created) seen.add(key);
  return {
    package: decisionPackage,
    created,
    audit: {
      event: 'POST_MAPPING_EXPIRED_HUMAN_DISPATCH',
      packageId: decisionPackage.packageId,
      source: decisionPackage.source,
      expiresAt: decisionPackage.expiresAt,
      createdAt: decisionPackage.createdAt,
      idempotencyKey: key,
      postCount: decisionPackage.posts.length,
    },
  };
}

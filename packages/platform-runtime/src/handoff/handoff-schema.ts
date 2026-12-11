/** Sealed handoff artifacts passed between roles between runs (ORC-04): structured content,
 *  a schema id, the source revision it was issued against and a content digest. A handoff is
 *  not conversation text — the receiver validates it before use; anything that fails the
 *  envelope contract is rejected (X-11 probe signal "schema 校验失败"). */
import { createHash } from 'node:crypto';

/** The only schema id parseHandoff accepts; receivers compare against it via inspectHandoff. */
export const HANDOFF_SCHEMA = 'dsh.handoff/1';
export type HandoffSchema = typeof HANDOFF_SCHEMA;
export type HandoffKind = 'draft' | 'contribution' | 'review' | 'clarification';

export interface HandoffRunRef {
  readonly runId: string;
  readonly launchId: string;
  readonly fencingToken: number;
}

export interface HandoffArtifact {
  readonly schema: HandoffSchema;
  readonly handoffId: string;
  readonly kind: HandoffKind;
  readonly fromStepId: string;
  readonly toStepId: string;
  readonly sourceRevision: number;
  readonly contentDigest: string;
  readonly content: Record<string, unknown>;
  readonly issuedAt: string;
  readonly runRef: HandoffRunRef;
}

export interface HandoffSealFields {
  readonly handoffId: string;
  readonly kind: HandoffKind;
  readonly fromStepId: string;
  readonly toStepId: string;
  readonly sourceRevision: number;
  readonly issuedAt: string;
  readonly runRef: HandoffRunRef;
}

export class HandoffError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const HANDOFF_KEYS: readonly string[] = [
  'schema', 'handoffId', 'kind', 'fromStepId', 'toStepId',
  'sourceRevision', 'contentDigest', 'content', 'issuedAt', 'runRef',
];
const HANDOFF_KEY_SET: ReadonlySet<string> = new Set(HANDOFF_KEYS);
const HANDOFF_KINDS: readonly string[] = ['draft', 'contribution', 'review', 'clarification'];
const RUN_REF_KEYS: readonly string[] = ['runId', 'launchId', 'fencingToken'];
const RUN_REF_KEY_SET: ReadonlySet<string> = new Set(RUN_REF_KEYS);

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isHandoffKind = (value: unknown): value is HandoffKind =>
  typeof value === 'string' && HANDOFF_KINDS.includes(value);
const hasOwn = (record: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);

/** Canonical content digest: sha256 over the content JSON (same convention as the knowledge snapshots). */
export function contentDigestOf(content: Record<string, unknown>): string {
  if (!isJsonObject(content)) throw new HandoffError('HANDOFF_CONTENT_NOT_STRUCTURED', 'content 必须是结构化 JSON 对象');
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

/** Deep-freeze so a sealed handoff cannot be mutated after issuance or validation. */
function deepFreeze(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    Object.freeze(value);
    return;
  }
  if (isJsonObject(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
}

function deepFreezeArtifact(artifact: HandoffArtifact): HandoffArtifact {
  deepFreeze(artifact);
  return artifact;
}

/** Validate the run reference block with closed keys (runId / launchId / fencingToken). */
function parseRunRef(value: unknown): HandoffRunRef {
  if (!isJsonObject(value)) throw new HandoffError('HANDOFF_INVALID', 'runRef 必须是 JSON 对象');
  for (const key of Object.keys(value)) {
    if (!RUN_REF_KEY_SET.has(key)) throw new HandoffError('HANDOFF_INVALID', `runRef 存在未知键: ${key}`);
  }
  for (const key of RUN_REF_KEYS) {
    if (!hasOwn(value, key)) throw new HandoffError('HANDOFF_INVALID', `runRef 缺少键: ${key}`);
  }
  const runId = value['runId'];
  if (typeof runId !== 'string' || !runId.trim()) throw new HandoffError('HANDOFF_INVALID', 'runRef.runId 必须是非空字符串');
  const launchId = value['launchId'];
  if (typeof launchId !== 'string' || !launchId.trim()) throw new HandoffError('HANDOFF_INVALID', 'runRef.launchId 必须是非空字符串');
  const fencingToken = value['fencingToken'];
  if (typeof fencingToken !== 'number' || !Number.isSafeInteger(fencingToken) || fencingToken < 0) {
    throw new HandoffError('HANDOFF_INVALID', 'runRef.fencingToken 必须是非负整数');
  }
  return { runId, launchId, fencingToken };
}

/** Field-by-field envelope validation with closed keys, used by both sealHandoff and parseHandoff. */
function parseRecord(value: unknown): HandoffArtifact {
  if (!isJsonObject(value)) throw new HandoffError('HANDOFF_INVALID', '交接件必须是 JSON 对象');
  for (const key of Object.keys(value)) {
    if (!HANDOFF_KEY_SET.has(key)) throw new HandoffError('HANDOFF_INVALID', `交接件存在未知键: ${key}`);
  }
  for (const key of HANDOFF_KEYS) {
    if (!hasOwn(value, key)) throw new HandoffError('HANDOFF_INVALID', `交接件缺少键: ${key}`);
  }
  if (value['schema'] !== HANDOFF_SCHEMA) {
    throw new HandoffError('HANDOFF_INVALID', `交接件 schema 必须是 ${HANDOFF_SCHEMA}`);
  }
  const handoffId = value['handoffId'];
  if (typeof handoffId !== 'string' || !handoffId.trim()) throw new HandoffError('HANDOFF_INVALID', 'handoffId 必须是非空字符串');
  const kind = value['kind'];
  if (!isHandoffKind(kind)) throw new HandoffError('HANDOFF_INVALID', `kind 必须是 ${HANDOFF_KINDS.join('/')}`);
  const fromStepId = value['fromStepId'];
  if (typeof fromStepId !== 'string' || !fromStepId.trim()) throw new HandoffError('HANDOFF_INVALID', 'fromStepId 必须是非空字符串');
  const toStepId = value['toStepId'];
  if (typeof toStepId !== 'string' || !toStepId.trim()) throw new HandoffError('HANDOFF_INVALID', 'toStepId 必须是非空字符串');
  const sourceRevision = value['sourceRevision'];
  if (typeof sourceRevision !== 'number' || !Number.isSafeInteger(sourceRevision) || sourceRevision < 1) {
    throw new HandoffError('HANDOFF_INVALID', 'sourceRevision 必须是正整数');
  }
  const issuedAt = value['issuedAt'];
  if (typeof issuedAt !== 'string' || !issuedAt.trim()) throw new HandoffError('HANDOFF_INVALID', 'issuedAt 必须是非空字符串');
  const runRef = parseRunRef(value['runRef']);
  const content = value['content'];
  if (!isJsonObject(content)) {
    throw new HandoffError('HANDOFF_CONTENT_NOT_STRUCTURED', 'content 必须是结构化 JSON 对象，纯对话文本不是合法交接件');
  }
  const contentDigest = value['contentDigest'];
  if (typeof contentDigest !== 'string') throw new HandoffError('HANDOFF_INVALID', 'contentDigest 必须是字符串');
  const actualDigest = contentDigestOf(content);
  if (actualDigest !== contentDigest) {
    throw new HandoffError('HANDOFF_DIGEST_MISMATCH', `content 摘要不符: 记录 ${contentDigest} != 复算 ${actualDigest}`);
  }
  const artifact: HandoffArtifact = {
    schema: HANDOFF_SCHEMA,
    handoffId,
    kind,
    fromStepId,
    toStepId,
    sourceRevision,
    contentDigest: actualDigest,
    content,
    issuedAt,
    runRef,
  };
  return artifact;
}

/** Seal a handoff: stamp the schema, compute the content digest, run full envelope validation and freeze the result. */
export function sealHandoff(fields: HandoffSealFields, content: Record<string, unknown>): HandoffArtifact {
  const record: Record<string, unknown> = {
    schema: HANDOFF_SCHEMA,
    handoffId: fields.handoffId,
    kind: fields.kind,
    fromStepId: fields.fromStepId,
    toStepId: fields.toStepId,
    sourceRevision: fields.sourceRevision,
    contentDigest: contentDigestOf(content),
    content,
    issuedAt: fields.issuedAt,
    runRef: { runId: fields.runRef.runId, launchId: fields.runRef.launchId, fencingToken: fields.runRef.fencingToken },
  };
  return deepFreezeArtifact(parseRecord(record));
}

/** Validate an untrusted handoff value: closed keys, field checks, digest recomputation, frozen output. */
export function parseHandoff(value: unknown): HandoffArtifact {
  return deepFreezeArtifact(parseRecord(value));
}

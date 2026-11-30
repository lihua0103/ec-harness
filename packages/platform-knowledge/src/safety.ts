/** L01 experience boundary. Shape validation is not a privacy detector. Only installed,
 * independent, non-logging checker code may allow an abstraction; absence fails closed. */
export interface SafeAbstraction {
  applicability: string[];
  method: string;
  validationStrategy: string;
  limitations: string[];
  syntheticCases: Array<{ input: string; expected: string }>;
  version: string;
}
/** Installed method seeds retain stable IDs and catalogue-authored facet topics.
 *  `topics` is independent catalogue metadata: it is never accepted from a request/model and
 *  must match the installed approved entry, so a caller cannot re-file a method under new facets. */
export interface SafeSeed {
  knowledgeId: string;
  topics: readonly string[];
  abstraction: SafeAbstraction;
}
/** Facet topics are identifier-shaped, unique, and bounded; empty means "no facet". */
export const SAFE_SEED_TOPIC_LIMIT = 16;
const TOPIC = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/;
function parseSafeTopics(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > SAFE_SEED_TOPIC_LIMIT) return undefined;
  const topics: string[] = [];
  const seen = new Set<string>();
  for (const topic of value) {
    if (typeof topic !== 'string' || !TOPIC.test(topic) || seen.has(topic)) return undefined;
    seen.add(topic);
    topics.push(topic);
  }
  return topics;
}
export function parseSafeSeed(value: unknown): SafeSeed | undefined {
  try {
    if (!exact(value, ['knowledgeId', 'topics', 'abstraction']) || typeof value.knowledgeId !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(value.knowledgeId)) return undefined;
    const topics = parseSafeTopics(value.topics);
    if (!topics) return undefined;
    const parsed = parseSafeCapture({ schemaVersion: 1,
      idempotencyKey: '00000000-0000-4000-8000-000000000000', abstraction: value.abstraction });
    return parsed
      ? Object.freeze({ knowledgeId: value.knowledgeId, topics: Object.freeze(topics), abstraction: parsed.abstraction })
      : undefined;
  } catch { return undefined; }
}
export interface SafeCaptureInput {
  schemaVersion: 1;
  idempotencyKey: string;
  abstraction: SafeAbstraction;
}
/** The checker sees both the abstraction and its catalogue topics: installed code decides,
 *  request input never supplies topics. */
export type SafetyChecker = (
  value: Readonly<SafeAbstraction>,
  topics?: readonly string[],
) => 'ALLOW' | 'REJECT' | 'UNAVAILABLE';
/** One reviewed catalogue entry: abstraction plus its independently authored facet topics. */
export interface ApprovedAbstractionEntry {
  abstraction: SafeAbstraction;
  topics?: readonly string[];
}
/** Narrow installed checker: only independently authored, reviewed catalogue entries pass.
 * Never populate this catalogue from requests, captured incidents or model-provided approvals.
 * An abstraction alone approves only the empty topic set; topics are part of the allowlist key.
 * This is an exact allowlist, not a general privacy detector or a guarantee of safe authorship. */
export function createApprovedAbstractionChecker(
  catalogue: readonly (SafeAbstraction | ApprovedAbstractionEntry)[],
): SafetyChecker {
  const key = (a: Readonly<SafeAbstraction>) => JSON.stringify([
    a.applicability, a.method, a.validationStrategy, a.limitations,
    a.syntheticCases.map(c => [c.input, c.expected]), a.version,
  ]);
  const topicsKey = (topics: readonly string[]) => JSON.stringify([...topics].sort());
  const approved = new Set(catalogue.map(entry => {
    const isEntry = Boolean(entry) && typeof entry === 'object' && 'abstraction' in entry;
    const abstraction = isEntry ? (entry as ApprovedAbstractionEntry).abstraction : (entry as SafeAbstraction);
    const topics = isEntry ? ((entry as ApprovedAbstractionEntry).topics ?? []) : [];
    const parsed = parseSafeCapture({schemaVersion: 1,
      idempotencyKey: '00000000-0000-4000-8000-000000000000', abstraction});
    const parsedTopics = parseSafeTopics(topics);
    if (!parsed || !parsedTopics) throw new Error('KNOWLEDGE_SAFE_CATALOGUE_INVALID');
    return `${key(parsed.abstraction)}|${topicsKey(parsedTopics)}`;
  }));
  return (value, topics = []) => {
    const parsedTopics = parseSafeTopics([...topics]);
    if (!parsedTopics) return 'REJECT';
    return approved.has(`${key(value)}|${topicsKey(parsedTopics)}`) ? 'ALLOW' : 'REJECT';
  };
}
export type SafeCaptureResult =
  | { status: 'DELIVERED'; knowledgeId: string; revision: number; duplicate: boolean }
  | { status: 'NO_OUTPUT'; code: 'KNOWLEDGE_SAFETY_REJECTED' | 'KNOWLEDGE_SAFE_SHAPE_INVALID' }
  | { status: 'UNAVAILABLE'; code: 'KNOWLEDGE_SAFETY_UNAVAILABLE' }
  | { status: 'RETRY'; code: 'KNOWLEDGE_CAPTURE_RETRY' };

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(value).length === keys.length && keys.every(key =>
    descriptors[key] !== undefined && 'value' in descriptors[key]!);
}
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const list = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.length <= 16 && value.every(item => text(item, 512));
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
export function parseSafeCapture(value: unknown): SafeCaptureInput | undefined {
  try {
    if (!exact(value, ['schemaVersion', 'idempotencyKey', 'abstraction']) || value.schemaVersion !== 1 ||
        typeof value.idempotencyKey !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value.idempotencyKey)) return undefined;
    const a = value.abstraction;
    if (!exact(a, ['applicability', 'method', 'validationStrategy', 'limitations', 'syntheticCases', 'version']) ||
        !list(a.applicability) || !text(a.method, 4096) || !text(a.validationStrategy, 512) || !list(a.limitations) ||
        typeof a.version !== 'string' || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(a.version) ||
        !Array.isArray(a.syntheticCases) || !a.syntheticCases.length || a.syntheticCases.length > 16 ||
        !a.syntheticCases.every(c => exact(c, ['input', 'expected']) && text(c.input, 1024) && text(c.expected, 1024))) return undefined;
    return freeze(structuredClone(value)) as unknown as SafeCaptureInput;
  } catch { return undefined; }
}
/** Never propagate checker diagnostics, source fragments, or self-reported approval. */
export function checkSafeAbstraction(
  value: SafeAbstraction,
  checker?: SafetyChecker,
  topics: readonly string[] = [],
): 'ALLOW' | 'REJECT' | 'UNAVAILABLE' {
  if (!checker) return 'UNAVAILABLE';
  try {
    const result: unknown = checker(freeze(structuredClone(value)), freeze([...topics]));
    if (result === 'ALLOW' || result === 'REJECT') return result;
    // An accidentally async checker cannot approve this synchronous boundary.
    if (result instanceof Promise) void result.catch(() => undefined);
    return 'UNAVAILABLE';
  } catch { return 'UNAVAILABLE'; }
}
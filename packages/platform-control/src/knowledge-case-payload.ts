/** ADR-0005 D2：学习个案事件体的封闭形态。
 *
 *  进入 `knowledge_capture_outbox`（经验侧持久化介质）之前就必须是这个形状：键集合 ⊆ 允许集、
 *  必填键在、值全部是无空白、无路径分隔、≤200 字符的 id/摘要形态字符串。正文、路径、工具输出、
 *  错误消息一律不许出现在事件体里；不符即拒绝（`KNOWLEDGE_CASE_PAYLOAD_INVALID`），不另存备用。
 *  控制面服务在入队前调用，store 在落库前再查一次（纵深防御）；泵投递时仍逐条复核。 */

export type KnowledgeCaseKind =
  | 'run.failed' | 'run.unknown' | 'qc.completed'
  | 'decision.approved' | 'revision.manual_edited' | 'review.commented';

export interface KnowledgeCaseEvent {
  eventId: string;
  contributor: 'platform-control';
  projectionVersion: 'l01-case/1';
  kind: KnowledgeCaseKind;
  runId: string;
  pluginId: string;
  projectId?: string;
  inputDigest?: string;
  artifactDigest?: string;
}

export const KNOWLEDGE_CASE_PAYLOAD_INVALID = 'KNOWLEDGE_CASE_PAYLOAD_INVALID';

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'eventId', 'contributor', 'projectionVersion', 'kind', 'runId', 'pluginId', 'projectId', 'inputDigest', 'artifactDigest',
]);
const REQUIRED_KEYS = ['eventId', 'contributor', 'projectionVersion', 'kind', 'runId', 'pluginId'] as const;
const KINDS: ReadonlySet<string> = new Set([
  'run.failed', 'run.unknown', 'qc.completed',
  'decision.approved', 'revision.manual_edited', 'review.commented',
]);

/** 投影到知识事件合同的 kind：run.unknown 折叠为 run.failed（同一去重键与处置），
 *  其余 5 类原样透传，不猜测、不合并。 */
export function projectKnowledgeCaseKind(kind: KnowledgeCaseKind): KnowledgeCaseKind {
  return kind === 'run.unknown' ? 'run.failed' : kind;
}

/** id/摘要形态：非空、≤200、不含空白与路径分隔符。 */
const boundedIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\s\\/]/.test(value);

/** 严格解析：任何不符返回 undefined；调用方据此拒绝，不猜测、不补默认值。 */
export function parseKnowledgeCaseEvent(raw: unknown): KnowledgeCaseEvent | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some((key) => !ALLOWED_KEYS.has(key))) return undefined;
  if (REQUIRED_KEYS.some((key) => value[key] === undefined)) return undefined;
  if (!boundedIdentifier(value.eventId) || !boundedIdentifier(value.runId) || !boundedIdentifier(value.pluginId)) return undefined;
  if (value.projectId !== undefined && !boundedIdentifier(value.projectId)) return undefined;
  if (value.inputDigest !== undefined && !boundedIdentifier(value.inputDigest)) return undefined;
  if (value.artifactDigest !== undefined && !boundedIdentifier(value.artifactDigest)) return undefined;
  if (value.contributor !== 'platform-control' || value.projectionVersion !== 'l01-case/1') return undefined;
  if (typeof value.kind !== 'string' || !KINDS.has(value.kind)) return undefined;
  return value as unknown as KnowledgeCaseEvent;
}

/** 不符即抛：入队与落库两处共用同一个错误码。 */
export function assertKnowledgeCaseEvent(raw: unknown): asserts raw is KnowledgeCaseEvent {
  if (!parseKnowledgeCaseEvent(raw)) throw new Error(KNOWLEDGE_CASE_PAYLOAD_INVALID);
}

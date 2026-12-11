/** 自动处置审计记录器：给 harness 的自动处置一份封闭清单，并把每次处置写成能过内核校验的
 *  AUTO_DISPOSITION 事件。只做「处置码 → 审计事件」的纯映射与校验收口，不判定档位、不接线。 */
import { createHash, randomUUID } from 'node:crypto';
import {
  type AutonomyAuditEvent,
  type AutonomyAuditObject,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import { recordAutonomyAudit, type AutonomyAuditPorts } from './audit-recorder.js';

/** 自动处置码的封闭清单：harness 只允许用这些码记录自动处置，新增码须改本清单。 */
export const AUTO_DISPOSITION_CODES = [
  'RUN_EXPIRED_LAUNCH_RECONCILED',
  'RUN_DOMAIN_DRAINED_AFTER_RESTART',
  'RUN_DOMAIN_ALIVE_AFTER_RESTART',
  'RUN_SPAWN_NEVER_CONSUMED',
  'RUN_ORPHAN_RECONCILED',
  'RUN_DISPATCH_DEAD_LETTERED',
  'RUN_DISPATCH_BLOCKED_BY_GLOBAL_STOP',
  'RUN_DECISION_PARKED',
  'RUN_KNOWLEDGE_BINDING_FAILED_CLOSED',
  'RUN_KNOWLEDGE_BINDING_APPLIED',
  'RUN_COMMAND_REJECTED',
  'RUN_COMMAND_DEAD_LETTERED',
  'KNOWLEDGE_CAPTURE_DEAD_LETTERED',
  'KNOWLEDGE_USAGE_REPLAY_DEAD_LETTERED',
  'INTERACTION_EXPIRED',
  'MODEL_APPROVAL_EXPIRED',
  'FORMATION_PUMP_FAILED',
  'FORMATION_STEP_SETTLE_FAILED',
  'FORMATION_STEP_AUTO_ADVANCED',
] as const;

/** 自动处置码联合类型；取值只能来自 AUTO_DISPOSITION_CODES。 */
export type AutoDispositionCode = (typeof AUTO_DISPOSITION_CODES)[number];

/** 判为异常处置的码内标记：指向失败、死信、阻塞、拒绝、过期、挂起这几类结局。 */
const ABNORMAL_MARKERS = ['DEAD_LETTERED', 'FAILED', 'BLOCKED', 'REJECTED', 'EXPIRED', 'PARKED'] as const;

/** 码名是否带异常标记。 */
const isAbnormalName = (code: string): boolean => ABNORMAL_MARKERS.some((marker) => code.includes(marker));

/** 异常处置子集：码名带 ABNORMAL_MARKERS 任一项者，供看板与告警挑出需要人关注的处置。 */
export const ABNORMAL_DISPOSITION_CODES: readonly AutoDispositionCode[] =
  AUTO_DISPOSITION_CODES.filter(isAbnormalName);

/** 处置码是否属于异常子集。 */
export function isAbnormalDisposition(code: AutoDispositionCode): boolean {
  return ABNORMAL_DISPOSITION_CODES.includes(code);
}

/** 处置结局：已生效、失败、被拦下、已过期。 */
export type AutoDispositionOutcome = 'APPLIED' | 'FAILED' | 'BLOCKED' | 'EXPIRED';

/** 一次自动处置的入参：码、结局、被作用对象与依据；traceId/tenantId/at/level 可留空取缺省。 */
export interface AutoDispositionInput {
  code: AutoDispositionCode;
  outcome: AutoDispositionOutcome;
  object: AutonomyAuditObject;
  basis: string[];
  evidenceRefs?: string[];
  traceId?: string;
  tenantId?: string;
  /** 关联的 Run；内核事件体无此字段，仅在调用方之间传递。 */
  runId?: string;
  /** 关联的 Work；内核事件体无此字段，仅在调用方之间传递。 */
  workId?: string;
  at?: string;
  level?: 'A0' | 'A1' | 'A2' | 'A3';
}

/** 事件缺省值：租户与执行主体由调用方注入，记录器不读全局配置。 */
export interface AutoDispositionDefaults {
  tenantId: string;
  actor: string;
}

/** 普通对象判定，供规范化 JSON 递归使用。 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 规范化 JSON：对象键排序、丢弃 undefined，作为断言摘要的确定性文本形式。 */
const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (!isRecord(value)) throw new PlatformError('AUTONOMY_AUDIT_EVENT_INVALID', '对象含不可序列化的值');
  const entries = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${entries.join(',')}}`;
};

/** 文本的 sha256 小写 hex，用作断言摘要。 */
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** 构造一条 AUTO_DISPOSITION 事件：action 取处置码，断言摘要取对象的规范化 JSON 摘要。
 *  basis 为空时抛 AUTO_DISPOSITION_BASIS_REQUIRED（审计事件必须有依据）。 */
export function buildAutoDispositionEvent(
  input: AutoDispositionInput,
  defaults: AutoDispositionDefaults,
): AutonomyAuditEvent {
  if (input.basis.length === 0) {
    throw new PlatformError('AUTO_DISPOSITION_BASIS_REQUIRED', `自动处置 ${input.code} 缺少依据`);
  }
  return {
    type: 'AUTO_DISPOSITION',
    tenantId: input.tenantId ?? defaults.tenantId,
    actor: defaults.actor,
    assertionDigest: sha256(canonicalJson(input.object)),
    role: 'harness',
    basis: [...input.basis],
    level: input.level ?? 'A3',
    action: input.code,
    object: { kind: input.object.kind, id: input.object.id, version: input.object.version },
    epoch: 0,
    outcome: input.outcome,
    evidenceRefs: [...(input.evidenceRefs ?? [])],
    traceId: input.traceId ?? randomUUID(),
    at: input.at ?? new Date().toISOString(),
  };
}

/** 构造并校验后追加一条自动处置审计事实；校验不过抛 AUTONOMY_AUDIT_EVENT_INVALID。 */
export function recordAutoDisposition(
  ports: AutonomyAuditPorts,
  input: AutoDispositionInput,
  defaults: AutoDispositionDefaults,
): number {
  return recordAutonomyAudit(ports, buildAutoDispositionEvent(input, defaults));
}

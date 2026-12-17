/** 旧签署失效：decision_audit 只追加事实流上的「失效行」写口与「最新一条为准」的读口。
 *  不新增表、不改既有 append/latest 函数：失效行仍是 decision_audit 的一行（rejected=1，
 *  reason 取封闭清单里的失效码，basis 记 SUPERSEDES:<被取代行 sequence> 与 EVENT:<码>），
 *  其余归属列从被取代行复制。读口只看该 run 该动作最新一条：失效行或拒绝行都不放行。
 *  本模块不判定档位、不读系统时钟（at 由调用方给）；全部函数收 db 参数，不自带事务。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import { auditBasisCodes } from '../decision-gate.js';

/** 五类失效事件：取消、改派、来源新版、显式替换或改范围、强制失效。 */
export type SignatureInvalidationEvent =
  | 'CANCELLED'
  | 'REASSIGNED'
  | 'SOURCE_NEW_VERSION'
  | 'EXPLICIT_REPLACEMENT'
  | 'FORCED';

/** 封闭清单的一项：事件名、写入 reason 列的码、一句说明。清单外的事件一律入参非法。 */
export interface SignatureInvalidationEventSpec {
  event: SignatureInvalidationEvent;
  reason: string;
  description: string;
}

/** 五类失效事件的封闭清单；reason 码是 reason 列的合法取值域。 */
export const SIGNATURE_INVALIDATION_EVENTS: readonly SignatureInvalidationEventSpec[] = [
  {
    event: 'CANCELLED',
    reason: 'SIGNATURE_INVALIDATED_CANCELLED',
    description: 'Run 被取消，原签署不再代表任何在途执行',
  },
  {
    event: 'REASSIGNED',
    reason: 'SIGNATURE_INVALIDATED_REASSIGNED',
    description: '任务改派给别的执行者或角色，原签署的主体不再成立',
  },
  {
    event: 'SOURCE_NEW_VERSION',
    reason: 'SIGNATURE_INVALIDATED_SOURCE_NEW_VERSION',
    description: '来源文档出了新版本，原签署针对的修订已被取代',
  },
  {
    event: 'EXPLICIT_REPLACEMENT',
    reason: 'SIGNATURE_INVALIDATED_EXPLICIT_REPLACEMENT',
    description: '人工显式替换签署或改动作范围，旧签署作废',
  },
  {
    event: 'FORCED',
    reason: 'SIGNATURE_INVALIDATED_FORCED',
    description: '运维强制失效，不依赖任何业务事件',
  },
];

/** 失效行的 reason 码 → 事件名；非失效行返回 undefined。 */
const eventOfReason = (reason: string | undefined): SignatureInvalidationEvent | undefined =>
  SIGNATURE_INVALIDATION_EVENTS.find((spec) => spec.reason === reason)?.event;

/** 失效写入的入参：归属必填，事件必填；源修订 / 目标 Work / 代次 / 生效序号可选，
 *  correlationId 原样落库。actor 与 at 记入 basis 与 created_at。 */
export interface DecisionInvalidationInput {
  runId: string;
  action: string;
  event: SignatureInvalidationEvent;
  sourceRevision?: number;
  targetWorkId?: string;
  generation?: number;
  effectiveSequence?: number;
  actor: string;
  at: string;
  correlationId?: string;
}

/** 读口的四种状态：没有审计行 / 最新一条未拒绝 / 最新一条被拒但不是失效行 / 最新一条是失效行。 */
export type DecisionBasisStateName = 'NONE' | 'VALID' | 'REJECTED' | 'INVALIDATED';

/** 读口结果：NONE 只带 state；VALID/REJECTED 带 sequence 与 basisCodes；INVALIDATED 另带
 *  invalidatedBy（失效码）、invalidatedAt 与被取代行 sequence。 */
export interface DecisionBasisState {
  state: DecisionBasisStateName;
  sequence?: number;
  basisCodes?: string[];
  invalidatedBy?: string;
  invalidatedAt?: string;
  supersedes?: number;
}

/** 按事件列出的失效行形态；supersedes 是被取代行的 sequence，actor 从 basis 的 ACTOR 码取回。 */
export interface SignatureInvalidationRow {
  sequence: number;
  event: SignatureInvalidationEvent;
  reason: string;
  runId?: string;
  workId?: string;
  action: string;
  scenarioId?: string;
  roleId?: string;
  autonomyLevel: string;
  policyVersion?: number;
  correlationId?: string;
  actor?: string;
  basisCodes: string[];
  supersedes: number;
  createdAt: string;
}

/** decision_audit 一行的最小解码：只取失效判定与复制需要的列，可空列缺省如实缺省。 */
interface AuditRow {
  sequence: number;
  runId?: string;
  workId?: string;
  action: string;
  scenarioId?: string;
  roleId?: string;
  autonomyLevel: string;
  rejected: boolean;
  reason?: string;
  basis: string;
  policyVersion?: number;
  correlationId?: string;
  createdAt: string;
}

const nullableText = (value: unknown): string | undefined =>
  value === null || value === undefined ? undefined : String(value);

/** 行解码；可空列缺省即缺省，不补默认。 */
const decodeAuditRow = (row: Record<string, unknown>): AuditRow => ({
  sequence: Number(row.sequence),
  ...(nullableText(row.run_id) !== undefined ? { runId: String(row.run_id) } : {}),
  ...(nullableText(row.work_id) !== undefined ? { workId: String(row.work_id) } : {}),
  action: String(row.action),
  ...(nullableText(row.scenario_id) !== undefined ? { scenarioId: String(row.scenario_id) } : {}),
  ...(nullableText(row.role_id) !== undefined ? { roleId: String(row.role_id) } : {}),
  autonomyLevel: String(row.autonomy_level),
  rejected: Number(row.rejected) === 1,
  ...(nullableText(row.reason) !== undefined ? { reason: String(row.reason) } : {}),
  basis: String(row.basis),
  ...(nullableText(row.policy_version) !== undefined ? { policyVersion: Number(row.policy_version) } : {}),
  ...(nullableText(row.correlation_id) !== undefined ? { correlationId: String(row.correlation_id) } : {}),
  createdAt: String(row.created_at),
});

/** 取 basis 里以 prefix 开头的第一个码的尾部；没有返回 undefined。 */
const codeValue = (codes: readonly string[], prefix: string): string | undefined => {
  const hit = codes.find((code) => code.startsWith(`${prefix}:`));
  return hit === undefined ? undefined : hit.slice(prefix.length + 1);
};

/** 该 run 该动作最新一条（不分 rejected），供写口与读口共用；没有返回 undefined。 */
const latestRow = (db: PgConnection, runId: string, action: string): AuditRow | undefined => {
  const row = db
    .prepare('SELECT * FROM decision_audit WHERE run_id=? AND action=? ORDER BY sequence DESC LIMIT 1')
    .get(runId, action);
  return row ? decodeAuditRow(row) : undefined;
};

/** 入参校验：必填项非空文本、事件在封闭清单内、可选数值项为有限数；任一不符抛
 *  DECISION_INVALIDATION_INPUT_INVALID（消息带字段名）。校验失败零写入。 */
function validateInput(input: DecisionInvalidationInput): SignatureInvalidationEventSpec {
  const required: Array<[keyof DecisionInvalidationInput, unknown]> = [
    ['runId', input?.runId],
    ['action', input?.action],
    ['event', input?.event],
    ['actor', input?.actor],
    ['at', input?.at],
  ];
  for (const [field, value] of required) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new PlatformError('DECISION_INVALIDATION_INPUT_INVALID', `missing=${field}`);
    }
  }
  const spec = SIGNATURE_INVALIDATION_EVENTS.find((item) => item.event === input.event);
  if (spec === undefined) {
    throw new PlatformError('DECISION_INVALIDATION_INPUT_INVALID', `invalid=event:${String(input.event)}`);
  }
  const numeric: Array<[string, unknown]> = [
    ['sourceRevision', input.sourceRevision],
    ['generation', input.generation],
    ['effectiveSequence', input.effectiveSequence],
  ];
  for (const [field, value] of numeric) {
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new PlatformError('DECISION_INVALIDATION_INPUT_INVALID', `invalid=${field}`);
    }
  }
  if (input.targetWorkId !== undefined && (typeof input.targetWorkId !== 'string' || input.targetWorkId.length === 0)) {
    throw new PlatformError('DECISION_INVALIDATION_INPUT_INVALID', 'invalid=targetWorkId');
  }
  return spec;
}

/** 追加一条失效行：读该 run 该动作最新一条，没有抛 DECISION_BASIS_NOT_FOUND；最新一条已是
 *  失效行或拒绝行则幂等不写、返回 null；否则追加 rejected=1、reason=失效码、basis 含
 *  SUPERSEDES/EVENT/ACTOR（可选 SOURCE_REVISION/TARGET_WORK/GENERATION/EFFECTIVE_SEQUENCE）
 *  的一行，归属列复制自被取代行，返回新 sequence。不自带事务，副作用：至多插一行。 */
export function invalidateDecisionBasis(db: PgConnection, input: DecisionInvalidationInput): number | null {
  const spec = validateInput(input);
  const superseded = latestRow(db, input.runId, input.action);
  if (superseded === undefined) {
    throw new PlatformError('DECISION_BASIS_NOT_FOUND', `run=${input.runId} action=${input.action}`);
  }
  if (superseded.rejected) return null;
  const basisCodes = [
    `SUPERSEDES:${superseded.sequence}`,
    `EVENT:${spec.reason}`,
    ...(input.sourceRevision !== undefined ? [`SOURCE_REVISION:${input.sourceRevision}`] : []),
    ...(input.targetWorkId !== undefined ? [`TARGET_WORK:${input.targetWorkId}`] : []),
    ...(input.generation !== undefined ? [`GENERATION:${input.generation}`] : []),
    ...(input.effectiveSequence !== undefined ? [`EFFECTIVE_SEQUENCE:${input.effectiveSequence}`] : []),
    `ACTOR:${input.actor}`,
  ];
  const row = db
    .prepare(
      `INSERT INTO decision_audit(run_id,work_id,action,scenario_id,role_id,autonomy_level,rejected,reason,basis,policy_version,correlation_id,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING sequence`,
    )
    .get(
      input.runId, superseded.workId ?? null, input.action, superseded.scenarioId ?? null,
      superseded.roleId ?? null, superseded.autonomyLevel, 1, spec.reason, JSON.stringify(basisCodes),
      superseded.policyVersion ?? null, input.correlationId ?? null, input.at,
    );
  return Number(row?.sequence ?? 0);
}

/** 读该 run 该动作最新一条并按四态归类：没有 → NONE；未拒绝 → VALID；拒绝且 reason 在失效码域
 *  → INVALIDATED（带失效码、失效时刻与被取代行 sequence）；其余拒绝 → REJECTED。只读。 */
export function decisionBasisState(db: PgConnection, runId: string, action: string): DecisionBasisState {
  if (typeof runId !== 'string' || runId.length === 0 || typeof action !== 'string' || action.length === 0) {
    throw new PlatformError('DECISION_INVALIDATION_INPUT_INVALID', 'missing=runId|action');
  }
  const row = latestRow(db, runId, action);
  if (row === undefined) return { state: 'NONE' };
  const basisCodes = auditBasisCodes(row.basis);
  if (!row.rejected) return { state: 'VALID', sequence: row.sequence, basisCodes };
  const event = eventOfReason(row.reason);
  if (event === undefined) return { state: 'REJECTED', sequence: row.sequence, basisCodes };
  const supersedes = Number(codeValue(basisCodes, 'SUPERSEDES'));
  return {
    state: 'INVALIDATED',
    sequence: row.sequence,
    basisCodes,
    ...(row.reason !== undefined ? { invalidatedBy: row.reason } : {}),
    invalidatedAt: row.createdAt,
    ...(Number.isFinite(supersedes) ? { supersedes } : {}),
  };
}

/** 按事件列出失效行（reason=该事件的失效码），按 sequence 倒序，最多 limit 条（缺省 200，
 *  必须是正整数）；没有返回空数组。只读。 */
export function listInvalidatedByEvent(
  db: PgConnection,
  event: SignatureInvalidationEvent,
  limit = 200,
): SignatureInvalidationRow[] {
  const spec = SIGNATURE_INVALIDATION_EVENTS.find((item) => item.event === event);
  if (spec === undefined) {
    throw new PlatformError('DECISION_INVALIDATION_INPUT_INVALID', `invalid=event:${String(event)}`);
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new PlatformError('DECISION_INVALIDATION_INPUT_INVALID', `invalid=limit:${String(limit)}`);
  }
  const rows = db
    .prepare('SELECT * FROM decision_audit WHERE reason=? AND rejected=1 ORDER BY sequence DESC LIMIT ?')
    .all(spec.reason, limit);
  const listed: SignatureInvalidationRow[] = [];
  for (const raw of rows) {
    const row = decodeAuditRow(raw);
    const basisCodes = auditBasisCodes(row.basis);
    const supersedes = Number(codeValue(basisCodes, 'SUPERSEDES'));
    // 失效行必带 SUPERSEDES 码；缺码的坏行不当作可列出的失效事实。
    if (!Number.isFinite(supersedes)) continue;
    const actor = codeValue(basisCodes, 'ACTOR');
    listed.push({
      sequence: row.sequence,
      event,
      reason: spec.reason,
      ...(row.runId !== undefined ? { runId: row.runId } : {}),
      ...(row.workId !== undefined ? { workId: row.workId } : {}),
      action: row.action,
      ...(row.scenarioId !== undefined ? { scenarioId: row.scenarioId } : {}),
      ...(row.roleId !== undefined ? { roleId: row.roleId } : {}),
      autonomyLevel: row.autonomyLevel,
      ...(row.policyVersion !== undefined ? { policyVersion: row.policyVersion } : {}),
      ...(row.correlationId !== undefined ? { correlationId: row.correlationId } : {}),
      ...(actor !== undefined ? { actor } : {}),
      basisCodes,
      supersedes,
      createdAt: row.createdAt,
    });
  }
  return listed;
}

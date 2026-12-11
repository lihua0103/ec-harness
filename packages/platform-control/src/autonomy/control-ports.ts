/** 控制面存储读口 → 自治内核端口的适配：把 PlatformStore 的委托方法接成内核所需端口。
 *  只做委托转发，不含判定；audit 统一走 recordAutonomyAudit 校验收口，不合法事件原样抛出。
 *  调用方只带业务要素，审计必填要素（租户、追踪号、主体、档位、代数等）由端口层补缺省。 */
import type { PlatformStore } from '../store.js';
import type { RoutingInput } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { DecisionPackageFlowPorts } from './decision-package-flow.js';
import type { GlobalStopPorts } from './global-stop-guard.js';
import type { AutonomyAuditPorts } from './audit-recorder.js';
import { canonicalJson, DEFAULTS_TRACE_MARKER, recordAutonomyAudit, sha256 } from './audit-recorder.js';

/** 审计要素补全的缺省来源：调用方上下文已知的租户与主体身份。 */
export interface AuditDefaults {
  tenantId: string;
  actor: string;
  role: string;
}

/** 缺省上下文：单租户部署、系统身份。 */
const SYSTEM_DEFAULTS: AuditDefaults = { tenantId: 'default', actor: 'system', role: 'system' };

/** 字段是否算「未给出」：undefined/null、纯空白字符串与空数组都按缺省处理。 */
const isBlank = (value: unknown): boolean =>
  value === undefined || value === null
  || (typeof value === 'string' && value.trim() === '')
  || (Array.isArray(value) && value.length === 0);

/** 事件未带被作用对象时的兜底对象：全局停止事件落在开关上，其余落在事件类型上。 */
const fallbackObject = (type: string, epoch: number): { kind: string; id: string; version: string } => {
  const scope = type.startsWith('GLOBAL_STOP_') ? 'global-stop' : type;
  return { kind: scope, id: scope, version: String(epoch) };
};

/** 事件自带结论（已裁决的包把包内 decision.outcome 记在 outcome 或 decision 上）；没有时给 undefined。 */
const outcomeOf = (filled: Record<string, unknown>): string | undefined => {
  if (!isBlank(filled.outcome)) return typeof filled.outcome === 'string' ? filled.outcome : undefined;
  const decision = filled.decision;
  if (typeof decision !== 'object' || decision === null) return undefined;
  const outcome = (decision as Record<string, unknown>).outcome;
  return typeof outcome === 'string' && outcome.trim() !== '' ? outcome.trim().toUpperCase() : undefined;
};

/** 补齐审计必填要素：只填缺失项，已有值不覆盖；非对象原样返回，交给校验器报错。
 *  level 为数字时转成 'A'+数字；outcome 缺省取包内结论，仍没有按 PENDING 记。
 *  幂等键契约：未给 traceId 时按 type + object.kind + object.id + at 拼串取 sha256（确定性派生），
 *  同一事实重放得到同一 traceId，eventId 随之相同，只留一行。
 *  留痕契约：actor / basis / level / outcome 用了缺省值时，把要素名以 `:defaults=a,b` 后缀并进 traceId；
 *  内核校验器只保留已知字段，无法在事件上带扩展字段，故留痕只能走 traceId。 */
export function auditEventWithDefaults(event: unknown, defaults: AuditDefaults): unknown {
  if (typeof event !== 'object' || event === null || Array.isArray(event)) return event;
  const filled: Record<string, unknown> = { ...(event as Record<string, unknown>) };
  const type = typeof filled.type === 'string' ? filled.type : 'UNKNOWN';
  const epoch = typeof filled.epoch === 'number' && Number.isInteger(filled.epoch) && filled.epoch >= 0
    ? filled.epoch
    : 0;
  const defaultsApplied: string[] = [];
  if (isBlank(filled.tenantId)) filled.tenantId = defaults.tenantId;
  if (isBlank(filled.actor)) {
    filled.actor = defaults.actor;
    defaultsApplied.push('actor');
  }
  if (isBlank(filled.role)) filled.role = defaults.role;
  if (isBlank(filled.action)) filled.action = type;
  if (isBlank(filled.outcome)) {
    filled.outcome = outcomeOf(filled) ?? 'PENDING';
    defaultsApplied.push('outcome');
  }
  if (isBlank(filled.basis)) {
    filled.basis = [type];
    defaultsApplied.push('basis');
  }
  if (isBlank(filled.epoch)) filled.epoch = epoch;
  if (isBlank(filled.object)) filled.object = fallbackObject(type, epoch);
  if (isBlank(filled.evidenceRefs)) filled.evidenceRefs = [];
  if (typeof filled.level === 'number') filled.level = `A${filled.level}`;
  else if (isBlank(filled.level)) {
    filled.level = 'A1';
    defaultsApplied.push('level');
  }
  if (isBlank(filled.assertionDigest)) filled.assertionDigest = sha256(canonicalJson(filled.object));
  const traceId = isBlank(filled.traceId)
    ? derivedTraceId(type, filled.object, filled.at)
    : String(filled.traceId);
  filled.traceId = defaultsApplied.length === 0 || traceId.includes(DEFAULTS_TRACE_MARKER)
    ? traceId
    : `${traceId}${DEFAULTS_TRACE_MARKER}${defaultsApplied.join(',')}`;
  return filled;
}

/** 缺 traceId 时的确定性派生：同一 type/对象/时刻拼串取 sha256，作为事件幂等键的来源。 */
const derivedTraceId = (type: string, object: unknown, at: unknown): string => {
  const target = typeof object === 'object' && object !== null && !Array.isArray(object)
    ? object as Record<string, unknown>
    : {};
  const atText = typeof at === 'string' ? at : '';
  return sha256(`trace|${type}|${String(target.kind ?? '')}|${String(target.id ?? '')}|${atText}`);
};

/** 自主审计端口：append 委托 store.autonomyAuditAppend。 */
export function createAutonomyAuditPorts(
  store: Pick<PlatformStore, 'autonomyAuditAppend'>,
): AutonomyAuditPorts {
  return {
    // 控制面追加审计事实并返回库内分配的 sequence。
    append: (record) => store.autonomyAuditAppend(record),
  };
}

/** 对账审计端口：accept 结清 / 转未知事件，落到操作员对账同一张表（store.audit → audit_events）。 */
export interface ReconcileAuditPorts {
  audit(event: unknown): void;
}

/** 对账审计端口工厂：action 取事件 type、target 取 runId、判定事实整体放 details，
 *  与操作员对账路径的字段口径一致；合法 type 只有 RUN_RECONCILED 与 RUN_RECONCILE_UNKNOWN。 */
export function createReconcileAuditPorts(
  store: Pick<PlatformStore, 'audit'>,
  actor: string,
): ReconcileAuditPorts {
  return {
    audit(event) {
      if (typeof event !== 'object' || event === null || Array.isArray(event)) {
        throw new PlatformError('RECONCILE_AUDIT_EVENT_INVALID', '事件必须为对象');
      }
      const { type, runId, ...details } = event as { type?: unknown; runId?: unknown };
      if (type !== 'RUN_RECONCILED' && type !== 'RUN_RECONCILE_UNKNOWN') {
        throw new PlatformError('RECONCILE_AUDIT_EVENT_INVALID', `type=${String(type)}`);
      }
      if (typeof runId !== 'string' || runId.length === 0) {
        throw new PlatformError('RECONCILE_AUDIT_EVENT_INVALID', 'runId 必须为非空字符串');
      }
      store.audit(actor, type, runId, details);
    },
  };
}

/** 决定包流转端口：insert/save/get/due 委托 store，routing 委托 deps.routingOf，audit 走 recordAutonomyAudit；
 *  带比对写、键集分页与事务三个强化写口，同样直接委托 store。 */
export function createDecisionPackagePorts(deps: {
  store: Pick<
    PlatformStore,
    | 'decisionPackageInsert'
    | 'decisionPackageGet'
    | 'decisionPackageSave'
    | 'decisionPackageDue'
    | 'decisionPackageCompareAndSave'
    | 'decisionPackageDueOpen'
    | 'transaction'
    | 'autonomyAuditAppend'
  >;
  routingOf(context: { scenarioId: string; runId: string | null; workId: string | null }): RoutingInput;
  /** 审计缺省租户；不给时按单租户 'default'。 */
  tenantId?: string;
  /** 审计缺省主体与角色；不给时按 'system'。 */
  actor?: string;
  role?: string;
}): DecisionPackageFlowPorts {
  const auditPorts = createAutonomyAuditPorts(deps.store);
  const defaults: AuditDefaults = {
    tenantId: deps.tenantId ?? SYSTEM_DEFAULTS.tenantId,
    actor: deps.actor ?? SYSTEM_DEFAULTS.actor,
    role: deps.role ?? SYSTEM_DEFAULTS.role,
  };
  return {
    // 插入决定包行。
    insert: (record) => deps.store.decisionPackageInsert(record),
    // 整体更新决定包行，返回是否命中。
    save: (record) => deps.store.decisionPackageSave(record),
    // 带 status/level 比对的整体更新，冲突由 store 抛 CLOSED / CHANGED。
    compareAndSave: (record, expected) => deps.store.decisionPackageCompareAndSave(record, expected),
    // 按 packageId 读取决定包行。
    get: (packageId) => deps.store.decisionPackageGet(packageId),
    // 列出已到期且未决的决定包。
    due: (now, limit) => deps.store.decisionPackageDue(now, limit),
    // 到期候选的键集分页读取。
    duePage: (staleBefore, after, limit) => deps.store.decisionPackageDueOpen(staleBefore, after, limit),
    // 行与审计同事务提交。
    transaction: (action) => deps.store.transaction(action),
    // 按业务上下文解析路由环境。
    routing: (context) => deps.routingOf(context),
    // 审计事件校验并落库；缺省要素先补齐，仍不合法时原样抛出。
    audit: (event) => {
      recordAutonomyAudit(auditPorts, auditEventWithDefaults(event, defaults));
    },
  };
}

/** 事件未带 traceId 时的派生：全局停止事件按 `global-stop:<代数>:<事件类型>` 确定性派生，
 *  其余交给 auditEventWithDefaults 的通用拼串；已有 traceId 原样保留。 */
const withStopTraceId = (event: unknown): unknown => {
  if (typeof event !== 'object' || event === null || Array.isArray(event)) return event;
  const record = event as Record<string, unknown>;
  if (!isBlank(record.traceId)) return event;
  const type = typeof record.type === 'string' ? record.type : undefined;
  const epoch = typeof record.epoch === 'number' && Number.isInteger(record.epoch) && record.epoch >= 0
    ? record.epoch
    : undefined;
  if (type === undefined || !type.startsWith('GLOBAL_STOP_') || epoch === undefined) return event;
  return { ...record, traceId: `global-stop:${epoch}:${type}` };
};

/** 全局停止端口：get/set 委托 store，audit 走 recordAutonomyAudit；状态与审计可在同一事务里提交。 */
export function createGlobalStopPorts(
  store: Pick<
    PlatformStore,
    'globalStopGet' | 'globalStopSet' | 'autonomyAuditAppend' | 'transaction'
  >,
  options: { tenantId?: string; actor?: string; role?: string } = {},
): GlobalStopPorts {
  const auditPorts = createAutonomyAuditPorts(store);
  const defaults: AuditDefaults = {
    tenantId: options.tenantId ?? SYSTEM_DEFAULTS.tenantId,
    actor: options.actor ?? SYSTEM_DEFAULTS.actor,
    role: options.role ?? SYSTEM_DEFAULTS.role,
  };
  return {
    // 读取当前全局停止状态。
    get: () => store.globalStopGet(),
    // 覆盖写回全局停止状态。
    set: (record) => store.globalStopSet(record),
    // 状态与审计同事务提交。
    transaction: (action) => store.transaction(action),
    // 审计事件校验并落库；缺省要素先补齐，解除事件另把确认人并进事件全文。
    audit: (event) => {
      const traced = withStopTraceId(event);
      recordAutonomyAudit(auditPorts, auditEventWithDefaults(traced, defaults), stopExtrasOf(traced));
    },
  };
}

/** 全局停止解除事件里的确认人：校验器只保留已知字段，故单独取出并入事件全文。 */
const stopExtrasOf = (event: unknown): Record<string, unknown> | undefined => {
  if (typeof event !== 'object' || event === null || Array.isArray(event)) return undefined;
  const confirmationBy = (event as Record<string, unknown>).confirmationBy;
  return typeof confirmationBy === 'string' && confirmationBy !== '' ? { confirmationBy } : undefined;
};

/** 决策策略与决策审计的读写（decision-store）：全部函数收 db 参数，供 PlatformStore 一行委托。
 *  「同一 scope 至多一条 active」由 src/decision-schema.ts 的两条部分唯一索引在库内强制；
 *  多语句方法（decisionPolicyPut）不自带事务，必须在调用方事务内执行，两步之间不留中间可见状态。 */
import type { PgConnection } from './pg/pg-connection.js';

/** 策略作用域：global 全局至多一条 active，scenario 绑定单个场景、同场景至多一条 active。 */
export type DecisionPolicyScope = 'global' | 'scenario';

/** decision_policies 一行的内存形态。 */
export interface DecisionPolicyRecord {
  policyId: string;
  scope: DecisionPolicyScope;
  /** scope='scenario' 时的目标场景 ID；scope='global' 不带。 */
  scenarioId?: string;
  version: number;
  status: 'active' | 'retired';
  /** 策略正文（JSON 或文本，由调用方固定格式）。 */
  document: string;
  createdBy: string;
  createdAt: string;
}

/** decision_audit 一行的内存形态（只追加的决策审计事实）。 */
export interface DecisionAuditRecord {
  runId?: string;
  workId?: string;
  action: string;
  scenarioId?: string;
  roleId?: string;
  /** 本次裁断采用的自治层级（如 autonomous / confirm-first）。 */
  autonomyLevel: string;
  rejected: boolean;
  reason?: string;
  /** 作出裁断时的依据文本（规则引用、证据摘要），只追加不改写。 */
  basis: string;
  policyVersion?: number;
  correlationId?: string;
  createdAt: string;
}

const POLICY_SCOPES: readonly DecisionPolicyScope[] = ['global', 'scenario'];
const POLICY_STATUSES: readonly DecisionPolicyRecord['status'][] = ['active', 'retired'];

/** 把行里的封闭域字段收敛到联合类型；越界值在这里显式报错而不是悄悄带出去。 */
function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  const text = String(value);
  const hit = allowed.find((item) => item === text);
  if (hit === undefined) throw new Error(`DECISION_ROW_INVALID ${field}=${text}`);
  return hit;
}

/** decision_audit 一行的内存形态解码；可空列缺省如实缺省，不做补默认。 */
const decodeAuditRow = (row: Record<string, unknown>): DecisionAuditRecord => ({
  ...(row.run_id !== null && row.run_id !== undefined ? { runId: String(row.run_id) } : {}),
  ...(row.work_id !== null && row.work_id !== undefined ? { workId: String(row.work_id) } : {}),
  action: String(row.action),
  ...(row.scenario_id !== null && row.scenario_id !== undefined ? { scenarioId: String(row.scenario_id) } : {}),
  ...(row.role_id !== null && row.role_id !== undefined ? { roleId: String(row.role_id) } : {}),
  autonomyLevel: String(row.autonomy_level),
  rejected: Number(row.rejected) === 1,
  ...(row.reason !== null && row.reason !== undefined ? { reason: String(row.reason) } : {}),
  basis: String(row.basis),
  ...(row.policy_version !== null && row.policy_version !== undefined ? { policyVersion: Number(row.policy_version) } : {}),
  ...(row.correlation_id !== null && row.correlation_id !== undefined ? { correlationId: String(row.correlation_id) } : {}),
  createdAt: String(row.created_at),
});

const decodePolicyRow = (row: Record<string, unknown>): DecisionPolicyRecord => ({
  policyId: String(row.policy_id),
  scope: oneOf(row.scope, POLICY_SCOPES, 'scope'),
  ...(row.scenario_id !== null && row.scenario_id !== undefined ? { scenarioId: String(row.scenario_id) } : {}),
  version: Number(row.version),
  status: oneOf(row.status, POLICY_STATUSES, 'status'),
  document: String(row.document),
  createdBy: String(row.created_by),
  createdAt: String(row.created_at),
});

/** 插入一条策略行；仅当新记录自身 status='active' 时，才把同 scope（scenario 范围还要同
 *  scenario_id）的旧 active 置 retired（新旧在同一调用方事务内完成，不违反部分唯一索引）；
 *  插入 retired 记录不动任何现役策略。不自带事务。副作用：至多改一行 status、插入一行。 */
export function decisionPolicyPut(db: PgConnection, record: DecisionPolicyRecord): void {
  if (record.status === 'active') {
    db.prepare("UPDATE decision_policies SET status='retired' WHERE scope=? AND status='active' AND scenario_id IS ?")
      .run(record.scope, record.scenarioId ?? null);
  }
  db.prepare(
    'INSERT INTO decision_policies(policy_id,scope,scenario_id,version,status,document,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)',
  ).run(
    record.policyId, record.scope, record.scenarioId ?? null, record.version, record.status,
    record.document, record.createdBy, record.createdAt,
  );
}

/** 读取该 scope 当前的 active 策略；没有返回 undefined。只读。 */
export function decisionPolicyGetActive(
  db: PgConnection,
  scope: DecisionPolicyScope,
  scenarioId?: string,
): DecisionPolicyRecord | undefined {
  const row = db
    .prepare("SELECT * FROM decision_policies WHERE scope=? AND status='active' AND scenario_id IS ?")
    .get(scope, scenarioId ?? null);
  return row ? decodePolicyRow(row) : undefined;
}

/** 追加一条决策审计事实，返回库内分配的 sequence。副作用：插入一行。 */
export function decisionAuditAppend(db: PgConnection, record: DecisionAuditRecord): number {
  const row = db
    .prepare(
      `INSERT INTO decision_audit(run_id,work_id,action,scenario_id,role_id,autonomy_level,rejected,reason,basis,policy_version,correlation_id,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING sequence`,
    )
    .get(
      record.runId ?? null, record.workId ?? null, record.action, record.scenarioId ?? null,
      record.roleId ?? null, record.autonomyLevel, record.rejected ? 1 : 0, record.reason ?? null,
      record.basis, record.policyVersion ?? null, record.correlationId ?? null, record.createdAt,
    );
  return Number(row?.sequence ?? 0);
}

/** 读取某 Run 某动作最近一条「未拒绝」的决策审计（供派发门回查创建时的人工批准事实）；
 *  没有返回 undefined。只读。 */
export function decisionAuditLatestForRun(
  db: PgConnection,
  runId: string,
  action: string,
): DecisionAuditRecord | undefined {
  const row = db
    .prepare('SELECT * FROM decision_audit WHERE run_id=? AND action=? AND rejected=0 ORDER BY sequence DESC LIMIT 1')
    .get(runId, action);
  return row ? decodeAuditRow(row) : undefined;
}

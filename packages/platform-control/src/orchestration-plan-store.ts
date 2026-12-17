/** 编排计划的持久化（orchestration-plan-store）：orchestration_plans 表的读写。计划按
 *  (plan_id, version) 保存不可变版本，同一 work 只有 status='ACTIVE' 的最高版本参与调度。
 *  全部函数收 db 参数，供 PlatformStore 一行委托；多语句方法不自带事务。 */
import type { PgConnection } from './pg/pg-connection.js';

/** 计划状态的封闭枚举：ACTIVE 参与调度，SUPERSEDED 被新版本取代，CONSERVATIVE 保守回退。 */
export type OrchestrationPlanStatus = 'ACTIVE' | 'SUPERSEDED' | 'CONSERVATIVE';

/** orchestration_plans 一行的内存形态；可空列与 DDL 一致，缺省以 null 显式表达。 */
export interface OrchestrationPlanRecord {
  workId: string;
  planId: string;
  version: number;
  /** 上一版本号；首个版本为 null。 */
  parentVersion: number | null;
  scenarioId: string;
  /** 触发本版计划的观察引用；非观察触发为 null。 */
  triggerObservationRef: string | null;
  /** 相对上一版的变化原因；首个版本可为 null。 */
  changeReason: string | null;
  status: OrchestrationPlanStatus;
  digest: string;
  /** 编排计划的规范化 JSON 字符串。 */
  document: string;
  createdAt: string;
}

const PLAN_STATUSES: readonly OrchestrationPlanStatus[] = ['ACTIVE', 'SUPERSEDED', 'CONSERVATIVE'];

/** 把行里的 status 收敛到封闭枚举；越界值在这里显式报错而不是悄悄带出去。 */
function planStatusOf(value: unknown): OrchestrationPlanStatus {
  const text = String(value);
  const hit = PLAN_STATUSES.find((item) => item === text);
  if (hit === undefined) throw new Error(`ORCHESTRATION_PLAN_ROW_INVALID status=${text}`);
  return hit;
}

/** 可空文本列：SQL NULL 映射为 null，其余转字符串。 */
function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** 可空整数列：SQL NULL 映射为 null，其余转数字。 */
function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/** orchestration_plans 一行的解码；可空列按 DDL 如实还原为 null。 */
const decodePlanRow = (row: Record<string, unknown>): OrchestrationPlanRecord => ({
  workId: String(row.work_id),
  planId: String(row.plan_id),
  version: Number(row.version),
  parentVersion: nullableNumber(row.parent_version),
  scenarioId: String(row.scenario_id),
  triggerObservationRef: nullableText(row.trigger_observation_ref),
  changeReason: nullableText(row.change_reason),
  status: planStatusOf(row.status),
  digest: String(row.digest),
  document: String(row.document),
  createdAt: String(row.created_at),
});

/** 插入一版编排计划；主键 (plan_id, version) 重复由 UNIQUE 当场拒绝（原始 SqliteError 向上抛）。
 *  不自带事务。副作用：插一行。 */
export function orchestrationPlanInsert(db: PgConnection, record: OrchestrationPlanRecord): void {
  db.prepare(
    `INSERT INTO orchestration_plans(work_id,plan_id,version,parent_version,scenario_id,trigger_observation_ref,change_reason,status,digest,document,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    record.workId, record.planId, record.version, record.parentVersion, record.scenarioId,
    record.triggerObservationRef, record.changeReason, record.status, record.digest, record.document,
    record.createdAt,
  );
}

/** 按 (plan_id, version) 取一版计划；不存在返回 undefined。只读。 */
export function orchestrationPlanGet(
  db: PgConnection,
  planId: string,
  version: number,
): OrchestrationPlanRecord | undefined {
  const row = db.prepare('SELECT * FROM orchestration_plans WHERE plan_id=? AND version=?').get(planId, version);
  return row ? decodePlanRow(row) : undefined;
}

/** 某 work 当前参与调度的计划：status='ACTIVE' 中 version 最大的一条；没有返回 undefined。只读。 */
export function orchestrationPlanActive(db: PgConnection, workId: string): OrchestrationPlanRecord | undefined {
  const row = db
    .prepare("SELECT * FROM orchestration_plans WHERE work_id=? AND status='ACTIVE' ORDER BY version DESC LIMIT 1")
    .get(workId);
  return row ? decodePlanRow(row) : undefined;
}

/** 某 work 的全部计划版本，按 version 升序（同版本按 plan_id 稳定排序）；没有返回空数组。只读。 */
export function orchestrationPlanList(db: PgConnection, workId: string): OrchestrationPlanRecord[] {
  const rows = db
    .prepare('SELECT * FROM orchestration_plans WHERE work_id=? ORDER BY version, plan_id')
    .all(workId);
  return rows.map((row) => decodePlanRow(row));
}

/** 状态 CAS：仅当当前 status 等于 expected 时改为 status；返回是否改动一行。不自带事务。
 *  副作用：成功时改一行 status，失败时零写入。 */
export function orchestrationPlanStatusSet(
  db: PgConnection,
  planId: string,
  version: number,
  status: OrchestrationPlanStatus,
  expected: OrchestrationPlanStatus,
): boolean {
  const result = db
    .prepare('UPDATE orchestration_plans SET status=? WHERE plan_id=? AND version=? AND status=?')
    .run(status, planId, version, expected);
  return Number(result.changes) === 1;
}

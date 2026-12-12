/** PostgreSQL 版角色 × 场景评测集（role_evaluation_sets / role_evaluation_runs）读写：SQL 文本
 *  与语义和 SQLite 版（training/role-evaluation-store.ts）同口径，差异集中在：
 *  - BIGINT 列经 pg 驱动回读为字符串，解码处统一 Number()；
 *  - 可空 BIGINT/DOUBLE PRECISION 列如实给 null；
 *  - JSON 列仍是 TEXT，编解码与 SQLite 版一致。
 *  全部函数收 conn 参数；多语句方法不自带事务（与 SQLite 版一致）。 */
import type { PgConnection, PgRow } from '../pg-connection.js';
import { PlatformError } from '../../registry.js';
import type {
  RoleEvaluationEntries, RoleEvaluationRunRecord, RoleEvaluationSetRecord, RoleEvaluationSetState,
} from '../../training/role-evaluation-store.js';

const STATES: readonly RoleEvaluationSetState[] = ['DRAFT', 'LOCKED'];

/** 把行里的 state 收敛到封闭枚举；越界值在这里显式报错而不是悄悄带出去。 */
function stateOf(value: unknown): RoleEvaluationSetState {
  const text = String(value);
  const hit = STATES.find((item) => item === text);
  if (hit === undefined) throw new Error(`ROLE_EVALUATION_SET_ROW_INVALID state=${text}`);
  return hit;
}

/** entries 列的解码；缺字段按空数组处理，形状错误由服务层校验拦住。 */
function entriesOf(value: unknown): RoleEvaluationEntries {
  const parsed = JSON.parse(String(value)) as Partial<RoleEvaluationEntries>;
  return {
    cases: Array.isArray(parsed.cases) ? parsed.cases : [],
    holdoutCaseIds: Array.isArray(parsed.holdoutCaseIds) ? parsed.holdoutCaseIds : [],
  };
}

/** role_evaluation_sets 一行的解码。 */
const decodeSetRow = (row: PgRow): RoleEvaluationSetRecord => ({
  setId: String(row.set_id),
  roleId: String(row.role_id),
  scenarioId: String(row.scenario_id),
  revision: Number(row.revision),
  state: stateOf(row.state),
  lockedAt: row.locked_at === null || row.locked_at === undefined ? null : String(row.locked_at),
  entries: entriesOf(row.entries),
  masterDigest: String(row.master_digest),
  minPassRate: Number(row.min_pass_rate),
  minSamples: Number(row.min_samples),
  createdBy: String(row.created_by),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

/** role_evaluation_runs 一行的解码；可空列如实给 null。 */
const decodeRunRow = (row: PgRow): RoleEvaluationRunRecord => ({
  runId: String(row.run_id),
  setId: String(row.set_id),
  setRevision: Number(row.set_revision),
  roleId: String(row.role_id),
  scenarioId: String(row.scenario_id),
  samples: row.samples === null || row.samples === undefined ? null : Number(row.samples),
  passRate: row.pass_rate === null || row.pass_rate === undefined ? null : Number(row.pass_rate),
  verdict: String(row.verdict),
  actor: String(row.actor),
  createdAt: String(row.created_at),
});

/** 按 set_id 读取一套评测集；不存在返回 undefined。只读。 */
export function roleEvaluationSetGetById(
  conn: PgConnection,
  setId: string,
): RoleEvaluationSetRecord | undefined {
  const row = conn.prepare('SELECT * FROM role_evaluation_sets WHERE set_id=?').get(setId);
  return row ? decodeSetRow(row) : undefined;
}

/** 按角色 + 场景读取评测集（每个组合至多一套）；不存在返回 undefined。只读。 */
export function roleEvaluationSetGetByRoleScenario(
  conn: PgConnection,
  roleId: string,
  scenarioId: string,
): RoleEvaluationSetRecord | undefined {
  const row = conn.prepare('SELECT * FROM role_evaluation_sets WHERE role_id=? AND scenario_id=?')
    .get(roleId, scenarioId);
  return row ? decodeSetRow(row) : undefined;
}

/** 插入一套评测集；set_id 重复或角色 + 场景重复由唯一约束当场拒绝。不自带事务。
 *  副作用：插一行。 */
export function roleEvaluationSetInsert(conn: PgConnection, record: RoleEvaluationSetRecord): void {
  conn.prepare(
    `INSERT INTO role_evaluation_sets(set_id,role_id,scenario_id,revision,state,locked_at,entries,master_digest,min_pass_rate,min_samples,created_by,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    record.setId, record.roleId, record.scenarioId, record.revision, record.state, record.lockedAt,
    JSON.stringify(record.entries), record.masterDigest, record.minPassRate, record.minSamples,
    record.createdBy, record.createdAt, record.updatedAt,
  );
}

/** 整体更新一套评测集的 state/locked_at/entries/master_digest/min_pass_rate/min_samples/updated_at，
 *  要求当前 revision 等于 expectedRevision（不符抛 ROLE_EVALUATION_REVISION_STALE，零写入），
 *  命中后把 revision 置为 expectedRevision + 1 并返回。不自带事务。副作用：至多改一行。 */
export function roleEvaluationSetUpdate(
  conn: PgConnection,
  record: RoleEvaluationSetRecord,
  expectedRevision: number,
): number {
  const current = conn.prepare('SELECT revision FROM role_evaluation_sets WHERE set_id=?').get(record.setId);
  const currentRevision = current === undefined ? null : Number(current.revision);
  if (currentRevision !== expectedRevision) {
    throw new PlatformError(
      'ROLE_EVALUATION_REVISION_STALE',
      `评测集 ${record.setId} 修订号不符：期望 ${String(expectedRevision)}，实际 ${String(currentRevision)}`,
    );
  }
  const nextRevision = expectedRevision + 1;
  const result = conn.prepare(
    `UPDATE role_evaluation_sets
        SET revision=?, state=?, locked_at=?, entries=?, master_digest=?, min_pass_rate=?, min_samples=?, updated_at=?
      WHERE set_id=? AND revision=?`,
  ).run(
    nextRevision, record.state, record.lockedAt, JSON.stringify(record.entries), record.masterDigest,
    record.minPassRate, record.minSamples, record.updatedAt, record.setId, expectedRevision,
  );
  // 读取与写入之间可能被别的连接抢先改了同一行：零命中即修订号已过期，不能把未落库的 nextRevision 报成功。
  if (result.changes !== 1) {
    throw new PlatformError(
      'ROLE_EVALUATION_REVISION_STALE',
      `评测集 ${record.setId} 修订号已被并发更新：期望 ${String(expectedRevision)}`,
    );
  }
  return nextRevision;
}

/** 把一套评测集标记为 LOCKED：要求当前 revision 等于 expectedRevision（不符抛
 *  ROLE_EVALUATION_REVISION_STALE，零写入），只改 state/locked_at/updated_at，不动 revision
 *  与条目——冻结不改变条目版本，评测记录按此 revision 落库。不自带事务。副作用：至多改一行。 */
export function roleEvaluationSetMarkLocked(
  conn: PgConnection,
  record: RoleEvaluationSetRecord,
  expectedRevision: number,
): void {
  const current = conn.prepare('SELECT revision FROM role_evaluation_sets WHERE set_id=?').get(record.setId);
  const currentRevision = current === undefined ? null : Number(current.revision);
  if (currentRevision !== expectedRevision) {
    throw new PlatformError(
      'ROLE_EVALUATION_REVISION_STALE',
      `评测集 ${record.setId} 修订号不符：期望 ${String(expectedRevision)}，实际 ${String(currentRevision)}`,
    );
  }
  const result = conn
    .prepare('UPDATE role_evaluation_sets SET state=?, locked_at=?, updated_at=? WHERE set_id=? AND revision=?')
    .run(record.state, record.lockedAt, record.updatedAt, record.setId, expectedRevision);
  // 与整体更新同口径：零命中说明修订号已被并发改动，冻结没有落库，不能报告 LOCKED。
  if (result.changes !== 1) {
    throw new PlatformError(
      'ROLE_EVALUATION_REVISION_STALE',
      `评测集 ${record.setId} 修订号已被并发更新：期望 ${String(expectedRevision)}`,
    );
  }
}

/** 列出评测集，可按 roleId / scenarioId 过滤，按 role_id、scenario_id 稳定排序；
 *  没有返回空数组。只读。 */
export function roleEvaluationSetList(
  conn: PgConnection,
  filter: { roleId?: string; scenarioId?: string } = {},
): RoleEvaluationSetRecord[] {
  const where: string[] = [];
  const params: string[] = [];
  if (filter.roleId !== undefined) {
    where.push('role_id=?');
    params.push(filter.roleId);
  }
  if (filter.scenarioId !== undefined) {
    where.push('scenario_id=?');
    params.push(filter.scenarioId);
  }
  const clause = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`;
  const rows = conn
    .prepare(`SELECT * FROM role_evaluation_sets${clause} ORDER BY role_id, scenario_id`)
    .all(...params);
  return rows.map((row) => decodeSetRow(row));
}

/** 插入一条评测运行记录；run_id 重复由唯一约束当场拒绝。不自带事务。副作用：插一行。 */
export function roleEvaluationRunInsert(conn: PgConnection, record: RoleEvaluationRunRecord): void {
  conn.prepare(
    `INSERT INTO role_evaluation_runs(run_id,set_id,set_revision,role_id,scenario_id,samples,pass_rate,verdict,actor,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    record.runId, record.setId, record.setRevision, record.roleId, record.scenarioId,
    record.samples, record.passRate, record.verdict, record.actor, record.createdAt,
  );
}

/** 某套评测集的全部运行记录，按落库序号升序（同一毫秒内的多次评测也保持落库先后）；
 *  没有返回空数组。只读。 */
export function roleEvaluationRunListFor(conn: PgConnection, setId: string): RoleEvaluationRunRecord[] {
  const rows = conn.prepare(
    'SELECT * FROM role_evaluation_runs WHERE set_id=? ORDER BY sequence',
  ).all(setId);
  return rows.map((row) => decodeRunRow(row));
}

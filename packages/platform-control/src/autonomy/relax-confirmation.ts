/** 首次放宽的待确认决定包登记（AUT-05）：战绩驱动的放宽在第一次生效前必须经人确认，
 *  这里只承载「哪个包在等哪一对岗位×场景×动作的放宽」与确认结果，不改变档位计算本身。
 *  一张表 CREATE TABLE IF NOT EXISTS，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

/** 放宽确认状态：待确认 / 已确认 / 已驳回。 */
export type RelaxationState = 'PENDING' | 'CONFIRMED' | 'REJECTED';

/** 一条放宽确认登记：包号、岗位×场景×动作与状态。 */
export interface RelaxationRecord {
  packageId: string;
  roleId: string;
  scenarioId: string;
  action: string;
  state: RelaxationState;
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
}

/** 建表：一条待确认放宽一行，包号为主键。 */
export function applyAutonomyRelaxSchema(db: PgConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS autonomy_relaxations(
    package_id TEXT PRIMARY KEY,
    role_id TEXT NOT NULL,
    scenario_id TEXT NOT NULL,
    action TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by TEXT,
    CHECK(state IN ('PENDING','CONFIRMED','REJECTED'))
  )`);
}

const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new PlatformError('AUTONOMY_RELAX_INVALID', field);
  return value.trim();
};

/** 登记一条待确认放宽；键为空抛 AUTONOMY_RELAX_INVALID（零写入）。不自带事务。 */
export function relaxationOpen(
  db: PgConnection,
  input: { packageId: string; roleId: string; scenarioId: string; action: string; createdAt: string },
): RelaxationRecord {
  const record: RelaxationRecord = {
    packageId: requireText(input.packageId, 'packageId'),
    roleId: requireText(input.roleId, 'roleId'),
    scenarioId: requireText(input.scenarioId, 'scenarioId'),
    action: requireText(input.action, 'action'),
    state: 'PENDING',
    createdAt: input.createdAt,
  };
  db.prepare(
    `INSERT INTO autonomy_relaxations(package_id,role_id,scenario_id,action,state,created_at)
     VALUES(?,?,?,?,?,?)`,
  ).run(record.packageId, record.roleId, record.scenarioId, record.action, record.state, record.createdAt);
  return record;
}

const decode = (row: Record<string, unknown>): RelaxationRecord => ({
  packageId: String(row.package_id),
  roleId: String(row.role_id),
  scenarioId: String(row.scenario_id),
  action: String(row.action),
  state: String(row.state) as RelaxationState,
  createdAt: String(row.created_at),
  ...(row.decided_at !== null && row.decided_at !== undefined ? { decidedAt: String(row.decided_at) } : {}),
  ...(row.decided_by !== null && row.decided_by !== undefined ? { decidedBy: String(row.decided_by) } : {}),
});

/** 取一对岗位×场景×动作最近一条放宽登记；没有返回 undefined。只读。 */
export function relaxationOf(
  db: PgConnection,
  query: { roleId: string; scenarioId: string; action: string },
): RelaxationRecord | undefined {
  // rowid 在 PG 无对应物：改用 package_id 列定序（主键，与插入序等价的确定序列）。
  const row = db.prepare(
    `SELECT * FROM autonomy_relaxations WHERE role_id=? AND scenario_id=? AND action=?
     ORDER BY created_at DESC, package_id DESC LIMIT 1`,
  ).get(query.roleId, query.scenarioId, query.action);
  return row === undefined ? undefined : decode(row);
}

/** 按包号读放宽登记；不是放宽包返回 undefined。只读。 */
export function relaxationPackageOf(db: PgConnection, packageId: string): RelaxationRecord | undefined {
  const row = db.prepare('SELECT * FROM autonomy_relaxations WHERE package_id=?').get(packageId);
  return row === undefined ? undefined : decode(row);
}

/** 回写确认结果：只允许 PENDING → CONFIRMED/REJECTED；已决行不覆盖（返回 false）。 */
export function relaxationDecide(
  db: PgConnection,
  packageId: string,
  state: 'CONFIRMED' | 'REJECTED',
  decidedBy: string,
  decidedAt: string,
): boolean {
  const result = db.prepare(
    `UPDATE autonomy_relaxations SET state=?, decided_by=?, decided_at=?
     WHERE package_id=? AND state='PENDING'`,
  ).run(state, decidedBy, decidedAt, packageId);
  return Number(result.changes) === 1;
}

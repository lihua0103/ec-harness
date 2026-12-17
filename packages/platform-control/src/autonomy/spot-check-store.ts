/** 抽检样本与误判挂起的持久化（spot-check-store）：spot_checks 与 spot_check_holds 两张表的读写。
 *  「同一来源只采一次」由 UNIQUE(source_kind, source_ref) 在库内强制；裁决只允许从 PENDING 迁移。
 *  全部函数收 db 参数，供 PlatformStore 一行委托；多语句方法不自带事务。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

/** 样本来源种类：决策审计行、决定包、自动处置审计事件。 */
export type SpotCheckSourceKind = 'DECISION_AUDIT' | 'DECISION_PACKAGE' | 'AUTO_DISPOSITION';

/** 入选原因：三条内核原因外加自动处置的异常入选。 */
export type SpotCheckReason = 'RANDOM' | 'HIGH_APPROVAL_RATE' | 'SHORT_REVIEW' | 'ABNORMAL_DISPOSITION';

/** 样本状态：PENDING 待裁决、CORRECT 判为正确、MISJUDGED 判为误判。 */
export type SpotCheckStatus = 'PENDING' | 'CORRECT' | 'MISJUDGED';

/** 挂起对象种类：Run 或 Work。 */
export type SpotCheckHoldObjectKind = 'RUN' | 'WORK';

/** 挂起状态：ACTIVE 生效中、RELEASED 已解除。 */
export type SpotCheckHoldStatus = 'ACTIVE' | 'RELEASED';

/** spot_checks 一行的内存形态；可空列如实给 null，不补默认值。 */
export interface SpotCheckRecord {
  sampleId: string;
  sourceKind: SpotCheckSourceKind;
  /** 来源标识：决策审计的 sequence、决定包的 packageId、自动处置的 event_id。 */
  sourceRef: string;
  runId: string | null;
  workId: string | null;
  action: string | null;
  level: string;
  roleId: string | null;
  scenarioId: string | null;
  /** 样本主题：一眼能认出抽的是什么（动作名或包主题）。 */
  subject: string;
  reason: SpotCheckReason;
  sampledAt: string;
  status: SpotCheckStatus;
  verdictBy: string | null;
  verdictAt: string | null;
  verdictNote: string | null;
  /** 误判处置计划（规范化 JSON 字符串），裁决为 MISJUDGED 时写入。 */
  planJson: string | null;
  appliedAt: string | null;
}

/** spot_check_holds 一行的内存形态。 */
export interface SpotCheckHoldRecord {
  holdId: string;
  sampleId: string;
  objectKind: SpotCheckHoldObjectKind;
  objectId: string;
  status: SpotCheckHoldStatus;
  createdAt: string;
  releasedAt: string | null;
}

/** 裁决入参：结论（CORRECT / MISJUDGED）、裁决人、时刻与可选备注和处置计划。 */
export interface SpotCheckVerdict {
  status: Exclude<SpotCheckStatus, 'PENDING'>;
  verdictBy: string;
  verdictAt: string;
  verdictNote?: string;
  planJson?: string;
}

/** 一页样本：items 是本页行，total 是忽略窗口后的命中总数。 */
export interface SpotCheckPage {
  items: SpotCheckRecord[];
  total: number;
}

/** autonomy_overrides 一行的内存形态：角色×场景的档位上限覆盖，sample_id 是触发降档的样本。 */
export interface AutonomyOverrideRecord {
  roleId: string;
  scenarioId: string;
  maxLevel: string;
  sampleId: string;
  reason: string;
  createdAt: string;
}

const SOURCE_KINDS: readonly SpotCheckSourceKind[] = ['DECISION_AUDIT', 'DECISION_PACKAGE', 'AUTO_DISPOSITION'];
const REASONS: readonly SpotCheckReason[] = ['RANDOM', 'HIGH_APPROVAL_RATE', 'SHORT_REVIEW', 'ABNORMAL_DISPOSITION'];
const STATUSES: readonly SpotCheckStatus[] = ['PENDING', 'CORRECT', 'MISJUDGED'];
const HOLD_OBJECT_KINDS: readonly SpotCheckHoldObjectKind[] = ['RUN', 'WORK'];
const HOLD_STATUSES: readonly SpotCheckHoldStatus[] = ['ACTIVE', 'RELEASED'];

/** 把行里的封闭域字段收敛到联合类型；越界值在这里显式报错而不是悄悄带出去。 */
function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  const text = String(value);
  const hit = allowed.find((item) => item === text);
  if (hit === undefined) throw new PlatformError('SPOT_CHECK_ROW_INVALID', `${field}=${text}`);
  return hit;
}

const nullableText = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** spot_checks 一行的解码；可空列缺省如实给 null。 */
const decodeRow = (row: Record<string, unknown>): SpotCheckRecord => ({
  sampleId: String(row.sample_id),
  sourceKind: oneOf(row.source_kind, SOURCE_KINDS, 'source_kind'),
  sourceRef: String(row.source_ref),
  runId: nullableText(row.run_id),
  workId: nullableText(row.work_id),
  action: nullableText(row.action),
  level: String(row.level),
  roleId: nullableText(row.role_id),
  scenarioId: nullableText(row.scenario_id),
  subject: String(row.subject),
  reason: oneOf(row.reason, REASONS, 'reason'),
  sampledAt: String(row.sampled_at),
  status: oneOf(row.status, STATUSES, 'status'),
  verdictBy: nullableText(row.verdict_by),
  verdictAt: nullableText(row.verdict_at),
  verdictNote: nullableText(row.verdict_note),
  planJson: nullableText(row.plan_json),
  appliedAt: nullableText(row.applied_at),
});

/** spot_check_holds 一行的解码；released_at 可空。 */
const decodeHoldRow = (row: Record<string, unknown>): SpotCheckHoldRecord => ({
  holdId: String(row.hold_id),
  sampleId: String(row.sample_id),
  objectKind: oneOf(row.object_kind, HOLD_OBJECT_KINDS, 'object_kind'),
  objectId: String(row.object_id),
  status: oneOf(row.status, HOLD_STATUSES, 'status'),
  createdAt: String(row.created_at),
  releasedAt: nullableText(row.released_at),
});

/** 保存点序号：同一连接上的嵌套调用需要互不重名的保存点。 */
let savepointSeq = 0;

/** 契约：在一个写事务里执行 action，已在事务中时改用保存点；失败回滚并原样抛出异常。 */
export function withTransaction<T>(db: PgConnection, action: () => T): T {
  if (db.isTransaction) {
    savepointSeq += 1;
    const savepoint = `spot_check_sp_${savepointSeq}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = action();
      db.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      db.exec(`ROLLBACK TO ${savepoint}`);
      db.exec(`RELEASE ${savepoint}`);
      throw error;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
    throw error;
  }
}

/** 只读快照：多条 SELECT 看到同一状态；已在事务中时直接复用外层事务。 */
function withSnapshot<T>(db: PgConnection, action: () => T): T {
  if (db.isTransaction) return action();
  db.exec('BEGIN');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
    throw error;
  }
}

/** 插入一条抽检样本；sample_id 重复或同一来源重复采样由主键与唯一约束当场拒绝。
 *  不自带事务。副作用：插一行。 */
export function spotCheckInsert(db: PgConnection, record: SpotCheckRecord): void {
  db.prepare(
    `INSERT INTO spot_checks(sample_id,source_kind,source_ref,run_id,work_id,action,level,role_id,scenario_id,
       subject,reason,sampled_at,status,verdict_by,verdict_at,verdict_note,plan_json,applied_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    record.sampleId, record.sourceKind, record.sourceRef, record.runId, record.workId, record.action,
    record.level, record.roleId, record.scenarioId, record.subject, record.reason, record.sampledAt,
    record.status, record.verdictBy, record.verdictAt, record.verdictNote, record.planJson, record.appliedAt,
  );
}

/** 按 sample_id 读取一条样本；不存在返回 undefined。只读。 */
export function spotCheckGet(db: PgConnection, sampleId: string): SpotCheckRecord | undefined {
  const row = db.prepare('SELECT * FROM spot_checks WHERE sample_id=?').get(sampleId);
  return row ? decodeRow(row) : undefined;
}

/** 该来源是否已被采过样；用于适配器跳过已采样行。只读。 */
export function spotCheckExists(
  db: PgConnection,
  sourceKind: SpotCheckSourceKind,
  sourceRef: string,
): boolean {
  const row = db.prepare('SELECT 1 AS hit FROM spot_checks WHERE source_kind=? AND source_ref=?')
    .get(sourceKind, sourceRef);
  return row !== undefined;
}

/** 按状态分页列出样本，按 sampled_at、sample_id 升序；limit/offset 必填。
 *  total 是忽略窗口的命中总数。只读。 */
export function spotCheckListByStatus(
  db: PgConnection,
  status: SpotCheckStatus,
  limit: number,
  offset: number,
): SpotCheckPage {
  const rows = db.prepare(
    'SELECT * FROM spot_checks WHERE status=? ORDER BY sampled_at, sample_id LIMIT ? OFFSET ?',
  ).all(status, limit, offset);
  const total = Number(
    (db.prepare('SELECT COUNT(*) AS count FROM spot_checks WHERE status=?').get(status) ?? { count: 0 }).count,
  );
  return { items: rows.map((row) => decodeRow(row)), total };
}

/** 列表过滤条件：状态与来源可选，窗口必填；缺省与上限归一由调用方负责。 */
export interface SpotCheckListFilter {
  status?: SpotCheckStatus;
  sourceKind?: SpotCheckSourceKind;
  limit: number;
  offset: number;
}

/** 按可选状态与来源分页列出样本，按 sampled_at、sample_id 升序；total 是忽略窗口的命中总数。
 *  items 与 total 在同一个事务里读，取同一快照。只读。 */
export function spotCheckList(db: PgConnection, filter: SpotCheckListFilter): SpotCheckPage {
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (filter.status !== undefined) {
    where.push('status=?');
    args.push(filter.status);
  }
  if (filter.sourceKind !== undefined) {
    where.push('source_kind=?');
    args.push(filter.sourceKind);
  }
  const clause = where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`;
  return withSnapshot(db, () => {
    const rows = db.prepare(
      `SELECT * FROM spot_checks${clause} ORDER BY sampled_at, sample_id LIMIT ? OFFSET ?`,
    ).all(...args, filter.limit, filter.offset);
    const total = Number(
      (db.prepare(`SELECT COUNT(*) AS count FROM spot_checks${clause}`).get(...args) ?? { count: 0 }).count,
    );
    return { items: rows.map((row) => decodeRow(row)), total };
  });
}

/** 写入裁决：只允许从 PENDING 迁移；命中 0 行时重读，行不存在抛 SPOT_CHECK_NOT_FOUND、
 *  已裁决抛 SPOT_CHECK_ALREADY_VERDICTED。不自带事务。副作用：至多改一行。 */
export function spotCheckVerdict(db: PgConnection, sampleId: string, verdict: SpotCheckVerdict): SpotCheckRecord {
  const result = db.prepare(
    "UPDATE spot_checks SET status=?, verdict_by=?, verdict_at=?, verdict_note=?, plan_json=?"
    + " WHERE sample_id=? AND status='PENDING'",
  ).run(
    verdict.status, verdict.verdictBy, verdict.verdictAt, verdict.verdictNote ?? null,
    verdict.planJson ?? null, sampleId,
  );
  const current = spotCheckGet(db, sampleId);
  if (current === undefined) throw new PlatformError('SPOT_CHECK_NOT_FOUND', sampleId);
  if (Number(result.changes) !== 1) throw new PlatformError('SPOT_CHECK_ALREADY_VERDICTED', sampleId);
  return current;
}

/** 标记误判处置已执行：只允许已判 MISJUDGED 且尚未标记的样本；命中 0 行时重读，
 *  行不存在抛 SPOT_CHECK_NOT_FOUND、状态不符抛 SPOT_CHECK_NOT_MISJUDGED。
 *  appliedSummaryJson 给出时一并写入处置汇总列。不自带事务。副作用：至多改一行。 */
export function spotCheckMarkApplied(
  db: PgConnection,
  sampleId: string,
  appliedAt: string,
  appliedSummaryJson?: string,
): SpotCheckRecord {
  const result = appliedSummaryJson === undefined
    ? db.prepare(
      "UPDATE spot_checks SET applied_at=? WHERE sample_id=? AND status='MISJUDGED' AND applied_at IS NULL",
    ).run(appliedAt, sampleId)
    : db.prepare(
      "UPDATE spot_checks SET applied_at=?, applied_summary_json=?"
      + " WHERE sample_id=? AND status='MISJUDGED' AND applied_at IS NULL",
    ).run(appliedAt, appliedSummaryJson, sampleId);
  const current = spotCheckGet(db, sampleId);
  if (current === undefined) throw new PlatformError('SPOT_CHECK_NOT_FOUND', sampleId);
  if (Number(result.changes) !== 1) throw new PlatformError('SPOT_CHECK_NOT_MISJUDGED', sampleId);
  return current;
}

/** 写入角色×场景的档位上限覆盖：同键整行替换（后一次降档覆盖前一次）。
 *  不自带事务。副作用：至多插一行或改一行。 */
export function autonomyOverridePut(db: PgConnection, record: AutonomyOverrideRecord): void {
  db.prepare(
    `INSERT INTO autonomy_overrides(role_id,scenario_id,max_level,sample_id,reason,created_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(role_id, scenario_id) DO UPDATE SET
       max_level=excluded.max_level, sample_id=excluded.sample_id,
       reason=excluded.reason, created_at=excluded.created_at`,
  ).run(record.roleId, record.scenarioId, record.maxLevel, record.sampleId, record.reason, record.createdAt);
}

/** 按角色×场景读取档位上限覆盖；没有返回 undefined。只读。 */
export function autonomyOverrideOf(
  db: PgConnection,
  roleId: string,
  scenarioId: string,
): AutonomyOverrideRecord | undefined {
  const row = db.prepare('SELECT * FROM autonomy_overrides WHERE role_id=? AND scenario_id=?')
    .get(roleId, scenarioId);
  if (row === undefined) return undefined;
  return {
    roleId: String(row.role_id),
    scenarioId: String(row.scenario_id),
    maxLevel: String(row.max_level),
    sampleId: String(row.sample_id),
    reason: String(row.reason),
    createdAt: String(row.created_at),
  };
}

/** 插入一条挂起记录；hold_id 重复由主键当场拒绝。不自带事务。副作用：插一行。 */
export function spotCheckHoldInsert(db: PgConnection, record: SpotCheckHoldRecord): void {
  db.prepare(
    'INSERT INTO spot_check_holds(hold_id,sample_id,object_kind,object_id,status,created_at,released_at)'
    + ' VALUES(?,?,?,?,?,?,?)',
  ).run(
    record.holdId, record.sampleId, record.objectKind, record.objectId, record.status,
    record.createdAt, record.releasedAt,
  );
}

/** 全部生效中的挂起，按 created_at、hold_id 升序；没有返回空数组。只读。 */
export function spotCheckHoldListActive(db: PgConnection): SpotCheckHoldRecord[] {
  const rows = db.prepare("SELECT * FROM spot_check_holds WHERE status='ACTIVE' ORDER BY created_at, hold_id")
    .all();
  return rows.map((row) => decodeHoldRow(row));
}

/** 按对象查生效中的挂起；没有返回空数组。只读。 */
export function spotCheckHoldFindActive(
  db: PgConnection,
  objectKind: SpotCheckHoldObjectKind,
  objectId: string,
): SpotCheckHoldRecord[] {
  const rows = db.prepare(
    "SELECT * FROM spot_check_holds WHERE status='ACTIVE' AND object_kind=? AND object_id=?"
    + ' ORDER BY created_at, hold_id',
  ).all(objectKind, objectId);
  return rows.map((row) => decodeHoldRow(row));
}

/** 按样本整体解除挂起，返回本次解除的条数；已是 RELEASED 的行不再改动。
 *  不自带事务。副作用：至多改多行。 */
export function spotCheckHoldReleaseBySample(
  db: PgConnection,
  sampleId: string,
  releasedAt: string,
): number {
  const result = db.prepare(
    "UPDATE spot_check_holds SET status='RELEASED', released_at=? WHERE sample_id=? AND status='ACTIVE'",
  ).run(releasedAt, sampleId);
  return Number(result.changes);
}

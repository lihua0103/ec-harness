/** WB-07 / ENT-07 用量报告 schema：usage_reports 一张表与两条查询索引。
 *  按 Work + 来源 + report_id 幂等接收外部来源上报的用量，payload 原文与摘要同存；摘要不同即视为冲突。
 *  DDL 风格与 store.ts 一致；STRICT 已去掉（SQLite 专有，PG 不支持）。 */
import { DatabaseSync } from 'node:sqlite';

/** usage_reports 的 DDL 原文（含两条查询索引），由 applyUsageReportSchema 执行。 */
export const USAGE_REPORT_SCHEMA_DDL = `
    -- 幂等键是 work_id + source + report_id：不同 Work 可以复用同一个 report_id；
    -- 同键 payload_digest 判同，摘要不同判冲突。
    CREATE TABLE IF NOT EXISTS usage_reports(
      report_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      work_id TEXT NOT NULL,
      run_id TEXT,
      source TEXT NOT NULL,
      role_id TEXT,
      model_id TEXT,
      model_version TEXT,
      completeness TEXT NOT NULL CHECK (completeness IN ('COMPLETE','PARTIAL')),
      payload TEXT NOT NULL,
      payload_digest TEXT NOT NULL,
      reported_at TEXT NOT NULL,
      received_at TEXT NOT NULL,
      PRIMARY KEY(work_id, source, report_id)
    );
    CREATE INDEX IF NOT EXISTS usage_reports_work ON usage_reports(work_id, reported_at);
    CREATE INDEX IF NOT EXISTS usage_reports_project ON usage_reports(project_id, received_at);
`;

/** usage_reports 在库里的三种形态：表不存在、已是复合主键、仍是旧单列主键。 */
export type UsageReportsShape = 'MISSING' | 'COMPOSITE' | 'LEGACY';

/** 复合主键的三列，顺序与 DDL 的 PRIMARY KEY 一致。 */
const USAGE_REPORT_PRIMARY_KEY = ['work_id', 'source', 'report_id'] as const;

/** 重建期间旧表占用的名字；只在重建事务内存在，提交前删除。 */
const USAGE_REPORT_LEGACY_TABLE = 'usage_reports_pre_composite';

/** 读 usage_reports 的库侧形态：表不存在为 MISSING；主键列恰好是
 *  (work_id, source, report_id) 为 COMPOSITE；其余（含 report_id 单列主键的旧形状）为 LEGACY。
 *  只按 PRAGMA table_info 的 pk 标志位判断，不读行数据。只读。 */
export function usageReportsShapeOf(db: DatabaseSync): UsageReportsShape {
  const columns = db.prepare('PRAGMA table_info(usage_reports)').all() as Array<{ name: string; pk: number }>;
  if (columns.length === 0) return 'MISSING';
  const primaryKey = columns.filter((column) => Number(column.pk) > 0).map((column) => String(column.name));
  const composite = primaryKey.length === USAGE_REPORT_PRIMARY_KEY.length
    && USAGE_REPORT_PRIMARY_KEY.every((name) => primaryKey.includes(name));
  return composite ? 'COMPOSITE' : 'LEGACY';
}

/** 把旧单列主键形状的 usage_reports 就地重建为复合主键形状，行数据原样保留。
 *
 *  @returns 真的重建过为 true；表已是复合主键或尚不存在时为 false，不做任何写入。
 *  同一事务内：旧表改名让位 → 丢掉旧表的显式索引（索引名全库唯一，留着会占住新表要建的名字）
 *  → 按 DDL 原文建新表与两条索引 → 整表拷入 → 删旧表。任一步失败回滚到进入前并原样抛出，
 *  所以调用方看到异常时库仍是旧形状，不会半迁移。 */
export function migrateUsageReportsPrimaryKey(db: DatabaseSync): boolean {
  if (usageReportsShapeOf(db) !== 'LEGACY') return false;
  const legacyColumns = (db.prepare('PRAGMA table_info(usage_reports)').all() as Array<{ name: string }>)
    .map((column) => String(column.name));
  db.exec('SAVEPOINT usage_reports_rebuild');
  try {
    db.exec(`ALTER TABLE usage_reports RENAME TO ${USAGE_REPORT_LEGACY_TABLE}`);
    const legacyIndexes = db.prepare(`PRAGMA index_list(${JSON.stringify(USAGE_REPORT_LEGACY_TABLE)})`)
      .all() as Array<{ name: string; origin: string }>;
    for (const index of legacyIndexes) {
      if (index.origin === 'c') db.exec(`DROP INDEX ${JSON.stringify(String(index.name))}`);
    }
    db.exec(USAGE_REPORT_SCHEMA_DDL);
    const columns = (db.prepare('PRAGMA table_info(usage_reports)').all() as Array<{ name: string }>)
      .map((column) => String(column.name))
      .filter((name) => legacyColumns.includes(name));
    if (columns.length > 0) {
      const list = columns.join(',');
      db.exec(`INSERT INTO usage_reports(${list}) SELECT ${list} FROM ${USAGE_REPORT_LEGACY_TABLE}`);
    }
    db.exec(`DROP TABLE ${USAGE_REPORT_LEGACY_TABLE}`);
    db.exec('RELEASE usage_reports_rebuild');
    return true;
  } catch (error) {
    try {
      db.exec('ROLLBACK TO usage_reports_rebuild');
      db.exec('RELEASE usage_reports_rebuild');
    } catch { /* the savepoint was already unwound: nothing to undo */ }
    throw error;
  }
}

/** 执行 usage_reports 的 CREATE TABLE IF NOT EXISTS 与两条索引，再把旧形状的表重建为复合主键。
 *  建表语句对已存在的旧表不生效，所以形状收敛靠 migrateUsageReportsPrimaryKey；
 *  三种入口（新库、旧形状库、已迁移库）重复执行都无副作用。 */
export function applyUsageReportSchema(db: DatabaseSync): void {
  db.exec(USAGE_REPORT_SCHEMA_DDL);
  migrateUsageReportsPrimaryKey(db);
}

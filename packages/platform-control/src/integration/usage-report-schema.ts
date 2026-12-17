/** WB-07 / ENT-07 用量报告 schema：usage_reports 一张表与两条查询索引。
 *  按 Work + 来源 + report_id 幂等接收外部来源上报的用量，payload 原文与摘要同存；摘要不同即视为冲突。
 *  DDL 风格与 store.ts 一致；STRICT 已去掉（SQLite 专有，PG 不支持）。 */
import type { PgConnection } from '../pg/pg-connection.js';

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
 *  PG 无 PRAGMA：表在性走 information_schema.tables，主键列走 table_constraints + key_column_usage
 *  （ordinal_position 即键内序）。只读。 */
export function usageReportsShapeOf(db: PgConnection): UsageReportsShape {
  const table = db.prepare(
    "SELECT 1 AS one FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='usage_reports'",
  ).get();
  if (table === undefined) return 'MISSING';
  const primaryKey = (
    db.prepare(
      `SELECT kcu.column_name AS name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
       WHERE tc.table_schema = current_schema() AND tc.table_name = 'usage_reports' AND tc.constraint_type = 'PRIMARY KEY'
       ORDER BY kcu.ordinal_position`,
    ).all() as Array<{ name: string }>
  ).map((row) => String(row.name));
  const composite = primaryKey.length === USAGE_REPORT_PRIMARY_KEY.length
    && USAGE_REPORT_PRIMARY_KEY.every((name) => primaryKey.includes(name));
  return composite ? 'COMPOSITE' : 'LEGACY';
}

/** 把旧单列主键形状的 usage_reports 就地重建为复合主键形状，行数据原样保留。
 *
 *  @returns 真的重建过为 true；表已是复合主键或尚不存在时为 false，不做任何写入。
 *  同一事务内：旧表改名让位 → 丢掉旧表的约束索引（主键与 UNIQUE 表约束）与显式索引（PG 索引名
 *  schema 内唯一，旧索引留着会占住新表自动索引的名字）
 *  → 按 DDL 原文建新表与两条索引 → 整表拷入 → 删旧表。任一步失败回滚到进入前并原样抛出，
 *  所以调用方看到异常时库仍是旧形状，不会半迁移。 */
export function migrateUsageReportsPrimaryKey(db: PgConnection): boolean {
  if (usageReportsShapeOf(db) !== 'LEGACY') return false;
  // PG 的 SAVEPOINT 只在事务块内合法；裸连接进入时先开顶层事务（与 epoch-fence 同一处理）。
  const rebuild = (): boolean => {
    const legacyColumns = (
      db.prepare(
        "SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='usage_reports' ORDER BY ordinal_position",
      ).all() as Array<{ name: string }>
    ).map((row) => String(row.name));
    db.exec('SAVEPOINT usage_reports_rebuild');
    try {
      db.exec(`ALTER TABLE usage_reports RENAME TO ${USAGE_REPORT_LEGACY_TABLE}`);
      // 约束背书的索引（主键与 UNIQUE 表约束）连同自动索引一并 DROP CONSTRAINT，剩下的才是显式索引。
      const legacyConstraints = (
        db.prepare(
          `SELECT tc.constraint_name AS name
           FROM information_schema.table_constraints tc
           WHERE tc.table_schema = current_schema() AND tc.table_name = '${USAGE_REPORT_LEGACY_TABLE}'
             AND tc.constraint_type IN ('PRIMARY KEY','UNIQUE')`,
        ).all() as Array<{ name: string }>
      ).map((row) => String(row.name));
      for (const name of legacyConstraints) db.exec(`ALTER TABLE ${USAGE_REPORT_LEGACY_TABLE} DROP CONSTRAINT ${name}`);
      const legacyIndexes = (
        db.prepare(
          `SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = '${USAGE_REPORT_LEGACY_TABLE}'`,
        ).all() as Array<{ name: string }>
      ).map((row) => String(row.name));
      for (const name of legacyIndexes) db.exec(`DROP INDEX ${name}`);
      db.exec(USAGE_REPORT_SCHEMA_DDL);
      const columns = (
        db.prepare(
          "SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='usage_reports' ORDER BY ordinal_position",
        ).all() as Array<{ name: string }>
      ).map((row) => String(row.name))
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
  };
  return db.isTransaction ? rebuild() : db.transaction(rebuild);
}

/** 执行 usage_reports 的 CREATE TABLE IF NOT EXISTS 与两条索引，再把旧形状的表重建为复合主键。
 *  建表语句对已存在的旧表不生效，所以形状收敛靠 migrateUsageReportsPrimaryKey；
 *  三种入口（新库、旧形状库、已迁移库）重复执行都无副作用。 */
export function applyUsageReportSchema(db: PgConnection): void {
  db.exec(USAGE_REPORT_SCHEMA_DDL);
  migrateUsageReportsPrimaryKey(db);
}

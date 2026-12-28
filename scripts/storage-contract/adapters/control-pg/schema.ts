/** schema 类合同（PG）：空库建到最新且版本标记一致、旧库重放阶梯补齐缺对象并保行、版本高于代码的库拒开。
 *
 *  版本机制（ADR-0007 D1 / :654 对照表「user_version → 迁移工具的版本表」）：
 *  - `pg/identity.sql` 的 store_identity.schema_version 记录当前 CONTROL_SCHEMA_VERSION；
 *  - `pg/schema-ladder.sql` 是 v1..v9 的幂等阶梯（CREATE TABLE IF NOT EXISTS +
 *    ALTER TABLE ... ADD COLUMN IF NOT EXISTS），每级在 schema_migrations 记一行；
 *  - 高版本拒开由 schema-ladder.sql 的 assert_schema_version(supported) 在库侧抛
 *    PLATFORM_STORE_IDENTITY_MISMATCH，与 SQLite assertStoreIdentity 同语义。 */
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { allocatePhysicalFixture } from './pg-fixture.ts';
import { join } from 'node:path';
import {
  PACKAGE_ROOT,
  captureError,
  countOf,
  createTestDb,
  openDb,
  queryAll,
  runProbe,
  type ContractResult,
} from './support.ts';

const CONTROL_SCHEMA_VERSION = 11;
const IDENTITY_SQL = join(PACKAGE_ROOT, 'pg', 'identity.sql');
const LADDER_SQL = join(PACKAGE_ROOT, 'pg', 'schema-ladder.sql');
const CONTROL_SCHEMA_SQL = join(PACKAGE_ROOT, 'pg', 'control-schema.sql');

/** 读 SQL 文件并去掉 psql 元命令（`\encoding` 等），PgConnection.exec 只接受 SQL。 */
const readSql = (path: string): string =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');

/** 期望表清单取自 control-schema.sql（生成源）的 CREATE TABLE 语句，不另维护数字常数：
 *  阶梯与生成源同集合才算 PASS，避免两边同时缺表时数字仍相等。 */
const schemaTableNames = (): string[] => {
  const names = new Set<string>();
  // 先剔除 -- 行注释再匹配，避免把说明文字中的 if 误当表名。
  const ddl = readSql(CONTROL_SCHEMA_SQL).split(String.fromCharCode(10)).map((line) => line.replace(/--.*$/, '')).join(String.fromCharCode(10));
  for (const match of ddl.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?([A-Za-z_][A-Za-z0-9_]*)/gi)) {
    names.add(match[1].toLowerCase());
  }
  names.delete('schema_migrations');
  names.delete('store_identity');
  return [...names].sort();
};

const applyLadder = (conn: ReturnType<typeof openDb>): void => {
  conn.exec(readSql(IDENTITY_SQL));
  conn.exec(readSql(LADDER_SQL));
};

/** 真正空库（不克隆模板）：库名带随机段（同名碰撞概率可忽略，建库前不做任何防御性删库语句），
 *  万一撞名 CREATE 失败由 runProbe 原样报 ERROR；物理库名与回收由独立夹具处理。 */
const createEmptyDb = (label: string): string => {
  const name = `ecctlx_${label}_${process.pid}_${randomBytes(4).toString('hex')}_empty`.toLowerCase();
  return allocatePhysicalFixture('stgempty', name);
};

/** CTL-SCH-01：空库一次建到最新，store_identity.schema_version 等于 CONTROL_SCHEMA_VERSION。 */
const probeFreshBuild = (): ContractResult => {
  const db = createEmptyDb('sch01');
  const conn = openDb(db);
  try {
    applyLadder(conn);
    const actualTables = queryAll(
      conn,
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name NOT IN ('store_identity','schema_migrations') ORDER BY table_name",
    ).map((row) => String(row.name).toLowerCase());
    const tables = actualTables.length;
    const expectedTables = schemaTableNames();
    const missing = expectedTables.filter((name) => !actualTables.includes(name));
    const extra = actualTables.filter((name) => !expectedTables.includes(name));
    const indexes = countOf(conn, "SELECT COUNT(*) AS n FROM pg_indexes WHERE schemaname='public'");
    const version = countOf(conn, "SELECT schema_version AS n FROM store_identity WHERE store_kind='platform-control'");
    const pass = missing.length === 0 && extra.length === 0 && version === CONTROL_SCHEMA_VERSION;
    return {
      id: 'CTL-SCH-01',
      status: pass ? 'PASS' : 'GAP',
      observed: `空库建表 ${tables} 表 / ${indexes} 索引（期望 ${expectedTables.length} 表，缺 ${missing.length}、多 ${extra.length}），store_identity.schema_version=${version}，CONTROL_SCHEMA_VERSION=${CONTROL_SCHEMA_VERSION}。`,
      evidence: '对独立空库（不克隆模板）执行 pg/identity.sql + pg/schema-ladder.sql，查 information_schema.tables/pg_indexes 与 store_identity；期望表清单从 pg/control-schema.sql 的 CREATE TABLE 语句动态解析，与实际表名逐一对齐（缺/多均为 0）。',
    };
  } finally {
    conn.close();
  }
};

/** CTL-SCH-02：旧版库（阶梯记到 v7）重放阶梯能补齐 v8 缺表且保留已有行。 */
const probeUpgradeKeepsRows = (): ContractResult => {
  const db = createTestDb('sch02');
  const conn = openDb(db);
  try {
    applyLadder(conn);
    const at = '2026-01-01T00:00:00.000Z';
    const sha = 'd'.repeat(64);
    conn
      .prepare(
        `INSERT INTO runs(run_id,work_id,idempotency_key,dispatched_through,result_body,app_id,app_version,release_digest,plan_digest,state,revision,input_digest,input_body,body,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run('run-keep', null, null, null, null, 'syn-app', '1.0.0', sha, sha, 'QUEUED', 1, sha, '{}', '{}', at, at);
    // 造「旧版库」：把 v8 新增的 role_model_routing 改名挪走（测试库反正是用完即弃的一次性库，
    // 改名不删表，残余表随延迟删库一并消失），再把阶梯账本退回 v7（先计数确认恰 1 行，带明确 WHERE，≤100 行）。
    conn.exec('ALTER TABLE role_model_routing RENAME TO role_model_routing_retired_sch02');
    const ledgerRowsAtV8 = countOf(conn, 'SELECT COUNT(*) AS n FROM schema_migrations WHERE version=8');
    if (ledgerRowsAtV8 !== 1) throw new Error(`schema_migrations v8 应恰 1 行，实测 ${ledgerRowsAtV8}，拒绝删除`);
    conn.exec('DELETE FROM schema_migrations WHERE version=8');
    const missingBefore = countOf(
      conn,
      "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema='public' AND table_name='role_model_routing'",
    );
    const replayError = captureError(() => applyLadder(conn));
    const missingAfter = countOf(
      conn,
      "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema='public' AND table_name='role_model_routing'",
    );
    const rowsKept = countOf(conn, "SELECT COUNT(*) AS n FROM runs WHERE run_id='run-keep'");
    const ladderRows = countOf(conn, 'SELECT COUNT(*) AS n FROM schema_migrations');
    const pass =
      replayError === null && missingBefore === 0 && missingAfter === 1 && rowsKept === 1 && ladderRows === CONTROL_SCHEMA_VERSION;
    return {
      id: 'CTL-SCH-02',
      status: pass ? 'PASS' : 'GAP',
      observed: `挪走 v8 表并回退账本后重放阶梯：错误=${replayError === null ? '无' : replayError.slice(0, 80)}，缺表 ${missingBefore}→${missingAfter}，已有 runs 行保留 ${rowsKept} 条，schema_migrations ${ladderRows} 级。`,
      evidence: '测试库应用阶梯后写一行 runs，ALTER TABLE 把 role_model_routing 改名挪走并按计数守卫 DELETE schema_migrations(8)，整段重放 pg/schema-ladder.sql，查表存在性、runs 行数与账本级数。',
    };
  } finally {
    conn.close();
  }
};

/** CTL-SCH-03：store_identity.schema_version 高于支持版本时 assert_schema_version 拒绝。 */
const probeNewerSchemaRefused = (): ContractResult => {
  const db = createTestDb('sch03');
  const conn = openDb(db);
  try {
    applyLadder(conn);
    conn.exec("UPDATE store_identity SET schema_version=99 WHERE store_kind='platform-control'");
    const refused = captureError(() => conn.exec(`SELECT assert_schema_version(${CONTROL_SCHEMA_VERSION})`));
    conn.exec(`UPDATE store_identity SET schema_version=${CONTROL_SCHEMA_VERSION} WHERE store_kind='platform-control'`);
    const accepted = captureError(() => conn.exec(`SELECT assert_schema_version(${CONTROL_SCHEMA_VERSION})`));
    const pass = refused !== null && refused.includes('PLATFORM_STORE_IDENTITY_MISMATCH') && accepted === null;
    return {
      id: 'CTL-SCH-03',
      status: pass ? 'PASS' : 'GAP',
      observed: `schema_version=99 时 assert_schema_version(${CONTROL_SCHEMA_VERSION}) ${refused === null ? '未拒绝' : `拒绝：${refused.slice(0, 90)}`}；恢复 ${CONTROL_SCHEMA_VERSION} 后 ${accepted === null ? '通过' : `仍拒绝：${accepted.slice(0, 60)}`}。`,
      evidence: '把 store_identity.schema_version 抬到 99，调用 pg/schema-ladder.sql 的 assert_schema_version(supported)，再恢复为当前版本复测。',
    };
  } finally {
    conn.close();
  }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runSchema = (): ContractResult[] => [
  runProbe('CTL-SCH-01', probeFreshBuild),
  runProbe('CTL-SCH-02', probeUpgradeKeepsRows),
  runProbe('CTL-SCH-03', probeNewerSchemaRefused),
];

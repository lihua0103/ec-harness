/** KnowledgeStore 门面（src/store.ts）的 PG 命名空间引导：派生库名、模板库克隆供给。
 *
 *  SQLite 文件口退役后，`constructor(path)` 的字符串路径不再对应磁盘文件，而是按契约解析
 *  PostgreSQL 数据库名（命名空间）。命名与 URL 解析独立在 store-target.ts（./pg 公开导出
 *  resolveKnowledgeStoreTarget，控制面可复用）：普通路径派生稳定库名 ecpknw_<sha256 前 24 位>
 *  （不含 PID，重启/跨进程读同一库），显式 KNOWLEDGE_PG_DB_MAP 只读消费、永不写回。
 *
 *  供给走「模板库克隆」提速（与 control 包同款改造，但模板名/锁键两侧可区分）：
 *  ① 模板库一次性建：确定性命名 `ecknw_tmpl_<knowledge-schema 摘要前 8 位>`（schema 变更自动换新模板），
 *     pg_advisory_lock 互斥防并发重建，灌完 pg/knowledge-schema.sql 后关闭连接保持空闲，不自动 drop；
 *  ② 每个门面库 = `CREATE DATABASE ... TEMPLATE 模板库`（约 1–2 秒），不逐库灌 700 行 DDL；
 *  ③ 克隆撞上模板被其他会话占用（55006 等）时指数退避重试；
 *  ④ 模板库与门面库都不自动 drop，测试库清理由测试自身负责。
 *  连接目标：KNOWLEDGE_PG_URL > EC_CLINICAL_PG_URL > DATABASE_URL（见 resolveKnowledgePgBase），
 *  全缺显式报错，不再回落带口令的缺省串。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgWorkerBridge } from './pg-knowledge-store.js';
import { resolvePgModulePath } from './pg-store-options.js';
import {
  isLegacyKnowledgePgCandidate,
  isStableKnowledgePgDatabase,
  legacyKnowledgePgCandidatePrefix,
  readKnowledgePgDbMap,
  resolveKnowledgePgBase,
  resolveKnowledgePgDatabaseName,
  withKnowledgePgDatabase,
} from './store-target.js';
import type { PgRow } from './store/connection.js';

/** 模板库前缀：ecknw_tmpl_<schema 摘要前 8 位>——与门面库前缀 ecpknw_ 可区分。 */
const TEMPLATE_PREFIX = 'ecknw_tmpl_';
/** 模板库构建互斥的 advisory lock 键（int4；control 包模板用不同名字与键，互不阻塞）。 */
const TEMPLATE_LOCK_KEY = 735710001;
/** schema 重放互斥的会话级 advisory lock（与 audit-meta.ts 同款 hashtextextended 键风格，按 schema 区分）。 */
const SCHEMA_APPLY_LOCK_SQL =
  "SELECT pg_advisory_lock(hashtextextended(current_schema() || ':knowledge-schema-apply', 0))";
const SCHEMA_APPLY_UNLOCK_SQL =
  "SELECT pg_advisory_unlock(hashtextextended(current_schema() || ':knowledge-schema-apply', 0))";
/** 克隆撞锁（模板正被占用）的最大重试次数与退避上限。 */
const CLONE_RETRIES = 6;
const CLONE_BACKOFF_CAP_MS = 3200;

/** 同步休眠：本包的 PG 访问全走同步桥（Atomics.wait），退避等待沿用同一原语。 */
function syncSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 字符串路径 → PG 库名（KnowledgeStore 门面的命名契约；store.ts 构造沿用的兼容入口）。
 *  契约与显式映射语义见 store-target.ts（resolveKnowledgePgDatabaseName）：普通路径 = 稳定
 *  ecpknw_<sha256 前 24 位>，':memory:' 每次随机临时库名，显式映射优先且校验库名。只派生名字，不建库。 */
export function deriveKnowledgePgDatabase(path: string): string {
  return resolveKnowledgePgDatabaseName(path);
}

/** 从本模块位置向上找最近的含 package.json 的目录（即本包根），pg/*.sql 在其下。 */
function pgPackageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error('KNOWLEDGE_PG_SCHEMA_NOT_FOUND');
    dir = parent;
  }
}

function pgSchemaPath(): string {
  return join(pgPackageRoot(), 'pg', 'knowledge-schema.sql');
}

/** 检索索引层（方案 D：body_bigrams/body_chars 列 + GIN/trigram 索引 + zh 切片函数）。
 *  corpus.ts / search.ts 的写入与检索 SQL 都引用这些列，schema 装配必须带上本文件。 */
function pgSearchIndexPath(): string {
  return join(pgPackageRoot(), 'pg', 'search-indexes.sql');
}

/** 资产字节列（knowledge_assets.bytes bytea）：templates.ts 的写入面引用该列，装配必须带上本文件。 */
function pgAssetBytesPath(): string {
  return join(pgPackageRoot(), 'pg', 'asset-bytes.sql');
}

/** EL-09 决策证据/收件箱增量 DDL（expand-only、可重放）：decision-evidence 写入面引用，装配必须带上。 */
function pgEl09DecisionEvidencePath(): string {
  return join(pgPackageRoot(), 'pg', 'migrations', 'el-09-decision-evidence.sql');
}

/** EL-09 决策范围增量 DDL（expand-only、可重放，依赖 decision-evidence 先建表）：decision-evidence 写入面引用 org_id/region_id，装配必须带上。 */
function pgEl09DecisionScopePath(): string {
  return join(pgPackageRoot(), 'pg', 'migrations', 'el-09-decision-scope.sql');
}

/** EL-10 经验模式增量 DDL（expand-only、可重放）：experience-pattern 写入面引用，装配必须带上。 */
function pgEl10ExperiencePatternPath(): string {
  return join(pgPackageRoot(), 'pg', 'migrations', 'el-10-experience-pattern.sql');
}

/** UK-01 统一知识库增量 DDL（expand-only、可重放）：决策点/依赖边/自动录入/模板授权写入面引用，装配必须带上。 */
function pgUk01UnifiedKnowledgePath(): string {
  return join(pgPackageRoot(), 'pg', 'migrations', 'uk-01-unified-knowledge.sql');
}

/** UK-02 统一知识库作用域/风险/有效期/反馈增量 DDL（expand-only、可重放，AC-19/21/22/24）。 */
function pgUk02UnifiedScopeRiskPath(): string {
  return join(pgPackageRoot(), 'pg', 'migrations', 'uk-02-unified-scope-risk.sql');
}

/** UK-03 统一知识库候选修订状态增量 DDL（expand-only、可重放，M1/D01）。 */
function pgUk03UnifiedCandidatePath(): string {
  return join(pgPackageRoot(), 'pg', 'migrations', 'uk-03-unified-candidate.sql');
}

/** UK-04 统一知识库学习信号入口增量 DDL（expand-only、可重放，M2/D03）。 */
function pgUk04UnifiedSignalIntakePath(): string {
  return join(pgPackageRoot(), 'pg', 'migrations', 'uk-04-unified-signal-intake.sql');
}

/** UK-05 统一知识库跨项目复用增量 DDL（expand-only、可重放，M5）：角色镜头/再验证/血缘/补盲队列列。 */
function pgUk05UnifiedReusePath(): string {
  return join(pgPackageRoot(), 'pg', 'migrations', 'uk-05-unified-reuse.sql');
}

/** schema 集（knowledge-schema.sql + search-indexes.sql + asset-bytes.sql + el-09 evidence/scope + el-10 迁移）的内容摘要前 8 位：进模板库名，任一变更自动落到新模板。 */
function pgSchemaDigest(): string {
  const hash = createHash('sha256').update(readFileSync(pgSchemaPath()));
  hash.update('\n--search-indexes\n').update(readFileSync(pgSearchIndexPath()));
  hash.update('\n--asset-bytes\n').update(readFileSync(pgAssetBytesPath()));
  hash.update('\n--el-09-decision-evidence\n').update(readFileSync(pgEl09DecisionEvidencePath()));
  hash.update('\n--el-09-decision-scope\n').update(readFileSync(pgEl09DecisionScopePath()));
  hash.update('\n--el-10-experience-pattern\n').update(readFileSync(pgEl10ExperiencePatternPath()));
  hash.update('\n--uk-01-unified-knowledge\n').update(readFileSync(pgUk01UnifiedKnowledgePath()));
  hash.update('\n--uk-02-unified-scope-risk\n').update(readFileSync(pgUk02UnifiedScopeRiskPath()));
  hash.update('\n--uk-03-unified-candidate\n').update(readFileSync(pgUk03UnifiedCandidatePath()));
  hash.update('\n--uk-04-unified-signal-intake\n').update(readFileSync(pgUk04UnifiedSignalIntakePath()));
  hash.update('\n--uk-05-unified-reuse\n').update(readFileSync(pgUk05UnifiedReusePath()));
  return hash.digest('hex').slice(0, 8);
}

function databaseExists(admin: PgWorkerBridge, database: string): boolean {
  return (admin.call('query', {
    // 直连 worker 桥不经主类的 toPgPlaceholders：占位符按 PG 原生 $1 写。
    sql: 'SELECT 1 AS present FROM pg_database WHERE datname=$1',
    params: [database],
  }) as { rows: PgRow[] }).rows.length > 0;
}

/** 现存库最小完整性校验的必需表：门面构造器首触即写 knowledge_audit_meta、存量知识行落在
 *  knowledge_revisions、按 knowledge_events（含 prev_hash 唯一索引）定审计链状态；writer_lease
 *  可选（缺表跳过）不强求。 */
const REQUIRED_EXISTING_TABLES = ['knowledge_audit_meta', 'knowledge_revisions', 'knowledge_events'] as const;
/** 现存库 store_identity 版本兼容上限：与 src/store.ts SCHEMA_VERSION（schema-ladder v24）按值对齐
 *  （store.ts 不导出该常量，两处变更须同步；EL-09/EL-10 走 expand-only 级外重放块不抬版，
 *  instance-org.ts 生产版本钉死同步调整前阶梯保持 24）。 */
const IDENTITY_COMPAT_MAX_VERSION = 24;

/** 现存库只读最小完整性校验（fail closed：绝不重灌/删除损坏库，只拒绝）：必需表缺一或
 *  knowledge_events_prev_hash 索引缺席 → KNOWLEDGE_PG_SCHEMA_MISSING；store_identity 在场才读
 *  schema_version——低于上限按阶梯兼容放行（与 schema-ladder assert_schema_version「只拒高于
 *  受支持版本」同一合同），高于上限、行缺失或非整数 → KNOWLEDGE_PG_IDENTITY_INCOMPATIBLE。
 *  新模板装配不含 store_identity，表缺席不构成失败。查询只读（to_regclass/pg_indexes/select）。 */
function validateExistingSchema(pgPath: string, target: string): void {
  const bridge = new PgWorkerBridge(pgPath, target);
  try {
    const probe = (bridge.call('query', {
      sql: `SELECT ${REQUIRED_EXISTING_TABLES.map((name) => `to_regclass('${name}') AS ${name}`).join(', ')}, to_regclass('store_identity') AS store_identity`,
    }) as { rows: PgRow[] }).rows;
    const present = probe[0];
    if (!present || REQUIRED_EXISTING_TABLES.some((name) => present[name] === null || present[name] === undefined)) {
      throw new Error('KNOWLEDGE_PG_SCHEMA_MISSING');
    }
    const index = (bridge.call('query', {
      sql: "SELECT 1 AS present FROM pg_indexes WHERE schemaname=current_schema() AND indexname='knowledge_events_prev_hash'",
    }) as { rows: PgRow[] }).rows;
    if (index.length === 0) throw new Error('KNOWLEDGE_PG_SCHEMA_MISSING');
    if (present.store_identity === null || present.store_identity === undefined) return;
    const identity = (bridge.call('query', {
      sql: "SELECT schema_version FROM store_identity WHERE store_kind='platform-knowledge'",
    }) as { rows: PgRow[] }).rows;
    const version = identity[0]?.schema_version;
    if (typeof version !== 'number' || !Number.isInteger(version) || version > IDENTITY_COMPAT_MAX_VERSION) {
      throw new Error('KNOWLEDGE_PG_IDENTITY_INCOMPATIBLE');
    }
  } finally {
    bridge.close();
  }
}

/** 现存库关键结构体检：核心表 knowledge_revisions 与审计链元数据表 knowledge_audit_meta
 *  必须在任何补齐动作之前存在，缺失按原错误码 KNOWLEDGE_PG_SCHEMA_MISSING 拒绝（指错库或
 *  结构损坏时静默补建会掩盖问题）。 */
export function assertExistingCoreStructure(bridge: PgWorkerBridge): void {
  const probe = (bridge.call('query', {
    sql: "SELECT to_regclass('knowledge_revisions') AS knowledge_revisions, to_regclass('knowledge_audit_meta') AS knowledge_audit_meta",
  }) as { rows: PgRow[] }).rows[0];
  if (!probe || probe.knowledge_revisions === null || probe.knowledge_revisions === undefined
      || probe.knowledge_audit_meta === null || probe.knowledge_audit_meta === undefined) {
    throw new Error('KNOWLEDGE_PG_SCHEMA_MISSING');
  }
}

/** 目标库补齐 schema：六个幂等 DDL 文件（全量建表 + 检索索引层 + 资产字节列 + EL-09 证据/范围 + EL-10 经验模式迁移）按文件头注顺序
 *  无条件重放——新建库、模板库、旧克隆库与线上旧库都靠这一步补齐缺失的表/列/索引；
 *  全部语句均为 IF NOT EXISTS / OR REPLACE / 条件 DO 块，可在已有数据的库上重复执行。 */
export function applySchemaIfMissing(bridge: PgWorkerBridge): void {
  // 多进程并发打开同一库时 DDL 重放会并发 ALTER/CREATE 撞 XX000 tuple concurrently updated；
  // DDL 文件自带 begin/commit 不能外层再包事务，用会话级 advisory lock 串行化整段重放。
  bridge.call('sql', { sql: SCHEMA_APPLY_LOCK_SQL });
  try {
    // knowledge-schema.sql 是多语句 DDL：走无参数的简单查询协议（'sql' op），一次应用整个文件。
    bridge.call('sql', { sql: stripPsqlMeta(readFileSync(pgSchemaPath(), 'utf8')) });
    // 五个增量文件各自幂等（可重放），按文件头注规定的顺序在其后应用；scope 依赖 evidence 先建表故紧随其后。
    bridge.call('sql', { sql: stripPsqlMeta(readFileSync(pgSearchIndexPath(), 'utf8')) });
    bridge.call('sql', { sql: stripPsqlMeta(readFileSync(pgAssetBytesPath(), 'utf8')) });
    bridge.call('sql', { sql: stripPsqlMeta(readFileSync(pgEl09DecisionEvidencePath(), 'utf8')) });
    bridge.call('sql', { sql: stripPsqlMeta(readFileSync(pgEl09DecisionScopePath(), 'utf8')) });
    bridge.call('sql', { sql: stripPsqlMeta(readFileSync(pgEl10ExperiencePatternPath(), 'utf8')) });
    bridge.call('sql', { sql: stripPsqlMeta(readFileSync(pgUk01UnifiedKnowledgePath(), 'utf8')) });
    bridge.call('sql', { sql: stripPsqlMeta(readFileSync(pgUk02UnifiedScopeRiskPath(), 'utf8')) });
    bridge.call('sql', { sql: stripPsqlMeta(readFileSync(pgUk03UnifiedCandidatePath(), 'utf8')) });
    bridge.call('sql', { sql: stripPsqlMeta(readFileSync(pgUk04UnifiedSignalIntakePath(), 'utf8')) });
    bridge.call('sql', { sql: stripPsqlMeta(readFileSync(pgUk05UnifiedReusePath(), 'utf8')) });
  } finally {
    // 失败时连接可能停在 aborted 事务：先回滚再解锁；连接已销毁则吞错，不掩盖原异常。
    try { bridge.call('sql', { sql: 'ROLLBACK' }); } catch { /* 无事务或连接已销毁 */ }
    try { bridge.call('sql', { sql: SCHEMA_APPLY_UNLOCK_SQL }); } catch { /* 连接已销毁时锁随会话释放 */ }
  }
}

/** 剥离 psql 元命令行（\encoding 等）：桥的 'sql' op 走简单查询协议，不认反斜杠命令。 */
function stripPsqlMeta(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('\\'))
    .join('\n');
}

/** 模板库就位（幂等）：确定性命名 + advisory lock 互斥；缺表补灌 DDL，灌完关连接保持空闲。
 *  模板永不 drop；schema 变更由库名里的摘要段自然换新模板，旧模板留作历史命名空间。 */
function ensureTemplateDatabase(admin: PgWorkerBridge, pgPath: string, base: string): string {
  const template = `${TEMPLATE_PREFIX}${pgSchemaDigest()}`;
  admin.call('sql', { sql: `SELECT pg_advisory_lock(${TEMPLATE_LOCK_KEY})` });
  try {
    if (!databaseExists(admin, template)) {
      admin.call('sql', { sql: `CREATE DATABASE "${template}"` });
    }
    const loader = new PgWorkerBridge(pgPath, withKnowledgePgDatabase(base, template));
    try {
      applySchemaIfMissing(loader);
    } finally {
      loader.close();
    }
  } finally {
    admin.call('sql', { sql: `SELECT pg_advisory_unlock(${TEMPLATE_LOCK_KEY})` });
  }
  return template;
}

/** 门面库克隆：CREATE DATABASE ... TEMPLATE 模板库；模板正被占用（55006/55004）按指数退避重试。 */
function cloneFromTemplate(admin: PgWorkerBridge, database: string, template: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      admin.call('sql', { sql: `CREATE DATABASE "${database}" TEMPLATE "${template}"` });
      return;
    } catch (error) {
      const code = (error as { code?: string }).code;
      const retriable = code === '55006' || code === '55004';
      if (attempt >= CLONE_RETRIES || !retriable) throw error;
      syncSleep(Math.min(200 * 2 ** attempt, CLONE_BACKOFF_CAP_MS));
    }
  }
}

/** 进程内已确认「库在场且供给完成」的缓存键（完整实例 + 库的摘要）。同进程重复构造同一目标
 *  （重开语义）不再起 admin 连接抢模板锁，也不再重放增量 DDL。契约：门面从不 drop 库；稳定库名
 *  不含 PID，同名库只可能由本进程或其他进程（同一部署、同一命名契约）建出——库存在即供给完成，
 *  缓存按实例+库摘要隔离（换基础连接串即换实例，绝不跨实例别名），进程结束即失效。 */
const ensuredDatabases = new Set<string>();

/** 「实例 + 库」的缓存摘要：基础连接串（含实例坐标）与库名合拼后取 sha256。摘要只用于进程内
 *  Set 键，绝不输出（连接串含凭据）。 */
function ensureCacheKey(base: string, database: string): string {
  return createHash('sha256').update(`${base}\n${database}`).digest('hex');
}

/** 确保解析出的门面库存在且已应用知识 schema，返回目标库连接串。
 *  进程内已供给过（同实例同库）→ 直接返回；库已存在 → 先过只读最小完整性校验
 *  （validateExistingSchema：缺必需表/索引抛 KNOWLEDGE_PG_SCHEMA_MISSING，store_identity 在场
 *  且版本不兼容抛 KNOWLEDGE_PG_IDENTITY_INCOMPATIBLE），通过才补内存缓存，跳过模板锁与 DDL 重放；
 *  显式映射指向的库不存在 → 拒绝并抛
 *  KNOWLEDGE_PG_MAP_TARGET_MISSING（绝不克隆空库顶替旧项目）；稳定派生库不存在但同路径旧
 *  PID 派生库在场 → 抛 KNOWLEDGE_PG_LEGACY_DATABASE_PRESENT 要求显式映射（绝不猜测接手，
 *  也绝不另建空库顶替）；都不命中 →（模板库就位后）按模板克隆，克隆天然携带全量 schema，供给
 *  成功后才写缓存。绝不 drop 任何库（模板库、门面库、测试库都不动）。 */
export function ensurePgKnowledgeDatabase(database: string): string {
  const pgPath = resolvePgModulePath();
  const base = resolveKnowledgePgBase();
  const target = withKnowledgePgDatabase(base, database);
  const cacheKey = ensureCacheKey(base, database);
  if (ensuredDatabases.has(cacheKey)) return target;
  const mappedNames = new Set(Object.values(readKnowledgePgDbMap()));
  const admin = new PgWorkerBridge(pgPath, withKnowledgePgDatabase(base, 'postgres'));
  try {
    if (databaseExists(admin, database)) {
      // 「库存在即供给完成」不再盲信：现存库先做关键结构体检（缺核心表/审计元表仍拒绝），
      // 通过后再重放幂等建表脚本补齐缺失的表/列/索引（线上旧库与旧模板克隆），最后过最小完整性校验。
      const bootstrapping = new PgWorkerBridge(pgPath, target);
      try {
        assertExistingCoreStructure(bootstrapping);
        applySchemaIfMissing(bootstrapping);
      } finally {
        bootstrapping.close();
      }
      validateExistingSchema(pgPath, target);
      ensuredDatabases.add(cacheKey);
      return target;
    }
    // 正式实例须先由 DBA 完成建库和单机构绑定，拒绝以缺库为由自动建空库。
    if (process.env.NODE_ENV === 'production') throw new Error('KNOWLEDGE_CONFIG_INVALID:instanceOrg');
    if (mappedNames.has(database)) {
      // 显式映射指向的库不在场：按契约拒绝，绝不克隆空库顶替旧项目。
      throw new Error('KNOWLEDGE_PG_MAP_TARGET_MISSING');
    }
    if (isStableKnowledgePgDatabase(database)) {
      // 同路径旧 PID 派生库（ecpknw_<sha8>_<pid>）在场：说明旧版本已写过数据，接手或另建都
      // 属于猜测——要求显式 KNOWLEDGE_PG_DB_MAP 定位，禁止误建空库。
      const rows = (admin.call('query', {
        sql: 'SELECT datname FROM pg_database WHERE datname LIKE $1',
        params: [`${legacyKnowledgePgCandidatePrefix(database)}%`],
      }) as { rows: PgRow[] }).rows;
      const legacy = rows.map((row) => String(row.datname)).find((name) => isLegacyKnowledgePgCandidate(database, name));
      if (legacy !== undefined) throw new Error('KNOWLEDGE_PG_LEGACY_DATABASE_PRESENT');
    }
    const template = ensureTemplateDatabase(admin, pgPath, base);
    cloneFromTemplate(admin, database, template);
  } finally {
    admin.close();
  }
  const bridge = new PgWorkerBridge(pgPath, target);
  try {
    applySchemaIfMissing(bridge);
  } finally {
    bridge.close();
  }
  ensuredDatabases.add(cacheKey);
  return target;
}

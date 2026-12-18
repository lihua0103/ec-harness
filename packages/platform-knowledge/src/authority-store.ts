/** 知识权威存储装配点（WP-A 第一步）：PG 为唯一现役存储。缺省按连接串装配 PG 权威库；
 *  显式传 storePath 时，路径作为 PG 命名空间派生 KnowledgeStore（见 store.ts 门面），不再有文件库口。
 *
 *  连接串解析与控制面 bootstrap 同序（platform-control/src/bootstrap.ts resolveKnowledgePgUrl）：
 *  显式配置 → KNOWLEDGE_PG_URL → EC_CLINICAL_PG_URL；全缺 = 显式失败（AUTHORITY_STORE_PG_REQUIRED）。
 *  绑定库只读校验 knowledge_audit_meta 中的权威身份；开发库保留 authority_store_meta 握手，
 *  保证库形态与升级判定有据可查；握手失败一律 AUTHORITY_STORE_HANDSHAKE_FAILED（带原因码），失败关闭。
 *  错误沿用包内 `new Error(CODE)` 约定。 */
import { randomUUID } from 'node:crypto';
import { KnowledgeStore } from './store.js';
import { PgKnowledgeStore } from './pg/index.js';

/** 权威库握手元数据的 schema 版本：库内 authority_store_meta.schema_version 必须等于该值，不一致即拒绝装配。 */
import { AUTHORITY_STORE_SCHEMA_VERSION } from './pg/store/instance-org.js';
export { AUTHORITY_STORE_SCHEMA_VERSION };

export interface KnowledgeAuthorityStoreOptions {
  /** PG 连接串（部署配置 knowledgePgUrl 同位）；缺省读 KNOWLEDGE_PG_URL / EC_CLINICAL_PG_URL。 */
  connectionString?: string;
  /** PG 命名空间派生路径（等价 KnowledgeStore 门面的 path 语义）：显式传入才按该路径派生命名空间。 */
  storePath?: string;
}

/** 连接串解析（同 bootstrap 顺序）：显式配置优先，其次 KNOWLEDGE_PG_URL，再 EC_CLINICAL_PG_URL；全缺返回 undefined。 */
export function resolveKnowledgePgUrl(connectionString?: string): string | undefined {
  return connectionString ?? process.env.KNOWLEDGE_PG_URL ?? process.env.EC_CLINICAL_PG_URL;
}

/** 权威库握手：建 authority_store_meta（key/value 两列），写入或校验 schema_version，
 *  并保证 authority_id 存在（首次随机生成后复读）。任一步失败即抛握手错误码，不吞错。 */
function handshakeAuthorityStore(store: PgKnowledgeStore): void {
  const conn = store.getConnection();
  // 单机构权威库由 DBA 预装握手元数据，应用只读校验，不要求 CREATE 或元表 UPDATE。
  // PgKnowledgeStore 在获取写者租约之前已完成该校验。
  if (conn.instanceOrgId !== undefined) return;
  conn.execute('CREATE TABLE IF NOT EXISTS authority_store_meta(key text primary key, value text)');
  const version = conn.query("SELECT value FROM authority_store_meta WHERE key = 'schema_version'");
  if (version.length === 0) {
    conn.execute("INSERT INTO authority_store_meta(key, value) VALUES('schema_version', ?)", [AUTHORITY_STORE_SCHEMA_VERSION]);
  } else if (String(version[0]!.value) !== AUTHORITY_STORE_SCHEMA_VERSION) {
    throw new Error('AUTHORITY_STORE_HANDSHAKE_FAILED:SCHEMA_VERSION_MISMATCH');
  }
  const authorityId = conn.query("SELECT value FROM authority_store_meta WHERE key = 'authority_id'");
  if (authorityId.length === 0) conn.execute("INSERT INTO authority_store_meta(key, value) VALUES('authority_id', ?)", [randomUUID()]);
  if (conn.query("SELECT value FROM authority_store_meta WHERE key = 'authority_id'").length !== 1) {
    throw new Error('AUTHORITY_STORE_HANDSHAKE_FAILED:AUTHORITY_ID_UNAVAILABLE');
  }
}

/** 权威存储工厂：显式 storePath → 按该路径派生 PG 命名空间的 KnowledgeStore 门面；否则解析 PG 连接串，
 *  缺配置抛 AUTHORITY_STORE_PG_REQUIRED，命中即建 PgKnowledgeStore 并握手。
 *  返回声明为 KnowledgeStore：service 构造口当前只认该类型；门面即 PgKnowledgeStore 子类，运行时实例可用 instanceof 区分。 */
export function createKnowledgeAuthorityStore(options: KnowledgeAuthorityStoreOptions = {}): KnowledgeStore {
  if (options.storePath !== undefined) {
    return new KnowledgeStore(options.storePath);
  }
  const connectionString = resolveKnowledgePgUrl(options.connectionString);
  if (connectionString === undefined) throw new Error('AUTHORITY_STORE_PG_REQUIRED');
  const store = new PgKnowledgeStore({ connectionString });
  try {
    handshakeAuthorityStore(store);
  } catch (error) {
    store.close();
    if (error instanceof Error && error.message.startsWith('AUTHORITY_STORE_HANDSHAKE_FAILED:')) throw error;
    throw new Error(`AUTHORITY_STORE_HANDSHAKE_FAILED:PG_QUERY_FAILED:${error instanceof Error ? error.message : 'UNKNOWN'}`);
  }
  return store as unknown as KnowledgeStore;
}

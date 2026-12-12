/** 种子导入台账：seedImport / seedState / setSeedState。
 *
 *  从 store.ts 的同名方法搬移（store.ts:2182-2206），SQL 未改语义：导入台账按
 *  (plugin_id,package_version) 主键去重、同版本不同摘要报 KNOWLEDGE_SEED_VERSION_CHANGED；
 *  种子状态按 (plugin_id,knowledge_id) 主键覆盖写（`ON CONFLICT DO UPDATE` 替代
 *  `INSERT ... ON CONFLICT ... DO UPDATE` 的 SQLite 写法）。
 */
import type { PgKnowledgeConn } from './connection.js';

/** 登记一次种子包导入：同版本同摘要返回 existing，同版本不同摘要视为包被改写并报错。 */
export function seedImport(conn: PgKnowledgeConn, pluginId: string, version: string, hash: string): 'new' | 'existing' {
  const row = conn.query('SELECT digest FROM knowledge_seed_imports WHERE plugin_id=? AND package_version=?', [pluginId, version])[0];
  if (row) {
    if (String(row.digest) !== hash) throw new Error('KNOWLEDGE_SEED_VERSION_CHANGED');
    return 'existing';
  }
  conn.execute('INSERT INTO knowledge_seed_imports(plugin_id,package_version,digest) VALUES(?,?,?)', [pluginId, version, hash]);
  return 'new';
}

export function seedState(conn: PgKnowledgeConn, pluginId: string, knowledgeId: string): { digest: string; packageVersion: string } | undefined {
  const row = conn.query('SELECT digest,package_version FROM knowledge_seed_states WHERE plugin_id=? AND knowledge_id=?', [
    pluginId, knowledgeId,
  ])[0];
  return row ? { digest: String(row.digest), packageVersion: String(row.package_version) } : undefined;
}

export function setSeedState(conn: PgKnowledgeConn, pluginId: string, knowledgeId: string, digest: string, packageVersion: string): void {
  conn.execute(
    'INSERT INTO knowledge_seed_states(plugin_id,knowledge_id,digest,package_version) VALUES(?,?,?,?) ON CONFLICT(plugin_id,knowledge_id) DO UPDATE SET digest=excluded.digest,package_version=excluded.package_version',
    [pluginId, knowledgeId, digest, packageVersion],
  );
}

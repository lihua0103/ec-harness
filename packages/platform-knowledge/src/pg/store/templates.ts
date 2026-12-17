/** 模板资产域：templateInsert / templateResolveLatest / templateList / templateSetPin。
 *
 *  从 store.ts 的同名方法搬移（store.ts:2801-2895），SQL 按 PG 方言改写：`INSERT OR IGNORE`
 *  → `ON CONFLICT DO NOTHING`，pinned 为 BIGINT 按 1/0 读写，版本号用 `MAX(version)+1` 分配。
 *
 *  资产字节差异：SQLite 把字节落在库外内容寻址目录（knowledge-assets/<sha256>.bin），PG 侧
 *  没有资产根目录，故字节落在 knowledge_assets.bytes（bytea，见 pg/asset-bytes.sql）；元数据
 *  （sha256/byte_size/relative_path）照常登记。写入不带字节时只登记元数据；读取遇到 bytes 为空
 *  仍显式失败（KNOWLEDGE_ASSET_BYTES_UNAVAILABLE），不返回空 Buffer 冒充内容。
 */
import type { TemplateRegistryRecord, TemplateRegistrySummary } from '../../store.js';
import type { PgKnowledgeConn } from './connection.js';

const TEMPLATE_MEDIA_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** 登记一版模板：同 (plugin,tenant,asset_id) 幂等返回原版本；否则按 MAX+1 分配新版本。
 *  入参带字节时一并写入 knowledge_assets.bytes；不带则只登记元数据（见文件头）。 */
export function templateInsert(
  conn: PgKnowledgeConn,
  record: Omit<TemplateRegistryRecord, 'version' | 'pinned' | 'orgId' | 'region'> & { orgId: string; region: string; asset: Buffer },
): { version: number; duplicate: boolean } {
  if (!/^[a-f0-9]{64}$/.test(record.sha256)) throw new Error('ASSET_ID_INVALID');
  const hasBytes = record.asset !== undefined && record.asset !== null;
  return conn.transaction(() => {
    const existing = conn.query(
      'SELECT version FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND asset_id=?',
      [record.pluginId, record.orgId, record.region, record.sha256],
    )[0];
    if (existing) return { version: Number(existing.version), duplicate: true };
    const head = conn.query(
      'SELECT MAX(version) AS head FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=?',
      [record.pluginId, record.orgId, record.region],
    )[0];
    const version = Number(head?.head ?? 0) + 1;
    conn.execute(
      `INSERT INTO knowledge_assets(asset_id,sha256,byte_size,media_type,relative_path,created_at${hasBytes ? ',bytes' : ''}) VALUES(?,?,?,?,?,?${hasBytes ? ',?' : ''}) ON CONFLICT DO NOTHING`,
      [
        record.sha256, record.sha256, hasBytes ? record.asset.length : 0, TEMPLATE_MEDIA_TYPE,
        `knowledge-assets/${record.sha256}.bin`, record.registeredAt,
        ...(hasBytes ? [record.asset] : []),
      ],
    );
    conn.execute(
      'INSERT INTO knowledge_asset_versions(owner_plugin_id,org_id,region,version,asset_id,source_project,note,registered_by,registered_at,pinned) VALUES(?,?,?,?,?,?,?,?,?,0)',
      [
        record.pluginId, record.orgId, record.region, version, record.sha256,
        record.sourceProject ?? null, record.note ?? null, record.registeredBy ?? null, record.registeredAt,
      ],
    );
    return { version, duplicate: false };
  });
}

/** 按条件取单版本（templateByDigest / templateGetVersion 共用）：行映射与 templateResolveLatest 一致，
 *  bytes 为空同样显式失败关闭，不返回空 Buffer 冒充内容。 */
function assetVersionRow(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  pluginId: string,
  predicate: string,
  value: string | number,
): (TemplateRegistryRecord & { asset: Buffer }) | undefined {
  const row = conn.query(
    `SELECT v.*, a.bytes AS asset_bytes FROM knowledge_asset_versions v
       LEFT JOIN knowledge_assets a ON a.asset_id=v.asset_id
      WHERE v.owner_plugin_id=? AND v.org_id=? AND v.region=? AND ${predicate}`,
    [pluginId, tenant.orgId ?? '', tenant.region ?? '', value],
  )[0];
  if (!row) return undefined;
  if (row.asset_bytes === null || row.asset_bytes === undefined) throw new Error('KNOWLEDGE_ASSET_BYTES_UNAVAILABLE');
  // 同步桥经 structuredClone 回传：pg 的 Buffer 到了主线程是 Uint8Array，统一转回 Buffer。
  const asset = Buffer.isBuffer(row.asset_bytes) ? row.asset_bytes : Buffer.from(row.asset_bytes as Uint8Array);
  return {
    pluginId: String(row.owner_plugin_id),
    orgId: String(row.org_id),
    region: String(row.region),
    version: Number(row.version),
    sha256: String(row.asset_id),
    asset,
    ...(row.source_project === null || row.source_project === undefined ? {} : { sourceProject: String(row.source_project) }),
    ...(row.note === null || row.note === undefined ? {} : { note: String(row.note) }),
    registeredBy: row.registered_by === null || row.registered_by === undefined ? '' : String(row.registered_by),
    registeredAt: String(row.registered_at),
    pinned: Number(row.pinned) === 1,
  };
}

/** 按内容摘要取版本（store.ts templateByDigest 同契约）：asset_id 即 sha256。 */
export function templateByDigest(conn: PgKnowledgeConn, tenant: { orgId?: string; region?: string }, pluginId: string, sha256: string): (TemplateRegistryRecord & { asset: Buffer }) | undefined {
  return assetVersionRow(conn, tenant, pluginId, 'v.asset_id=?', sha256);
}

/** 按版本号取版本（store.ts templateGetVersion 同契约）。 */
export function templateGetVersion(conn: PgKnowledgeConn, tenant: { orgId?: string; region?: string }, pluginId: string, version: number): (TemplateRegistryRecord & { asset: Buffer }) | undefined {
  return assetVersionRow(conn, tenant, pluginId, 'v.version=?', version);
}

/** 解析生效版本：有 pin 用 pin（pin 指向不存在的版本时回退最新），都没有则返回 undefined。
 *  版本行存在但 bytes 为空（只登记了元数据）：显式失败关闭（抛 KNOWLEDGE_ASSET_BYTES_UNAVAILABLE），
 *  不返回空 Buffer、也不假装未登记（见文件头）。 */
export function templateResolveLatest(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  pluginId: string,
): { record: TemplateRegistryRecord & { asset: Buffer }; pinnedVersion: number | null } | undefined {
  const orgId = tenant.orgId ?? '';
  const region = tenant.region ?? '';
  const pinned = conn.query(
    'SELECT version FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND pinned=1',
    [pluginId, orgId, region],
  )[0];
  const pinnedExists = pinned
    ? conn.query(
        'SELECT 1 AS present FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND version=?',
        [pluginId, orgId, region, Number(pinned.version)],
      ).length > 0
    : false;
  let version: number;
  let pinnedVersion: number | null = null;
  if (pinnedExists) {
    version = Number(pinned.version);
    pinnedVersion = version;
  } else {
    const head = conn.query(
      'SELECT MAX(version) AS head FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=?',
      [pluginId, orgId, region],
    )[0];
    if (head?.head === null || head?.head === undefined) return undefined;
    version = Number(head.head);
  }
  const row = conn.query(
    `SELECT v.*, a.bytes AS asset_bytes FROM knowledge_asset_versions v
       LEFT JOIN knowledge_assets a ON a.asset_id=v.asset_id
      WHERE v.owner_plugin_id=? AND v.org_id=? AND v.region=? AND v.version=?`,
    [pluginId, orgId, region, version],
  )[0];
  if (!row) return undefined;
  if (row.asset_bytes === null || row.asset_bytes === undefined) throw new Error('KNOWLEDGE_ASSET_BYTES_UNAVAILABLE');
  // 同步桥经 structuredClone 回传：pg 的 Buffer 到了主线程是 Uint8Array，统一转回 Buffer。
  const asset = Buffer.isBuffer(row.asset_bytes) ? row.asset_bytes : Buffer.from(row.asset_bytes as Uint8Array);
  return {
    record: {
      pluginId: String(row.owner_plugin_id),
      orgId: String(row.org_id),
      region: String(row.region),
      version: Number(row.version),
      sha256: String(row.asset_id),
      asset,
      ...(row.source_project === null || row.source_project === undefined ? {} : { sourceProject: String(row.source_project) }),
      ...(row.note === null || row.note === undefined ? {} : { note: String(row.note) }),
      registeredBy: row.registered_by === null || row.registered_by === undefined ? '' : String(row.registered_by),
      registeredAt: String(row.registered_at),
      pinned: Number(row.pinned) === 1,
    },
    pinnedVersion,
  };
}

/** 版本清单（元数据面，不含字节）：按 version 升序。 */
export function templateList(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  pluginId: string,
): TemplateRegistrySummary[] {
  return conn
    .query(
      'SELECT version,asset_id,source_project,note,registered_by,registered_at,pinned FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? ORDER BY version',
      [pluginId, tenant.orgId ?? '', tenant.region ?? ''],
    )
    .map((row) => ({
      pluginId,
      version: Number(row.version),
      sha256: String(row.asset_id),
      ...(row.source_project !== null && row.source_project !== undefined ? { sourceProject: String(row.source_project) } : {}),
      ...(row.note !== null && row.note !== undefined ? { note: String(row.note) } : {}),
      registeredBy: row.registered_by === null || row.registered_by === undefined ? '' : String(row.registered_by),
      registeredAt: String(row.registered_at),
      pinned: Number(row.pinned) === 1,
    }));
}

/** 设置/清除 pin：先清同租户全部 pin，再置目标版本（版本不存在则报错）。 */
export function templateSetPin(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  pluginId: string,
  version: number | null,
): void {
  conn.transaction(() => {
    conn.execute(
      'UPDATE knowledge_asset_versions SET pinned=0 WHERE owner_plugin_id=? AND org_id=? AND region=? AND pinned=1',
      [pluginId, tenant.orgId ?? '', tenant.region ?? ''],
    );
    if (version !== null) {
      const exists = conn.query(
        'SELECT 1 AS present FROM knowledge_asset_versions WHERE owner_plugin_id=? AND org_id=? AND region=? AND version=?',
        [pluginId, tenant.orgId ?? '', tenant.region ?? '', version],
      )[0];
      if (!exists) throw new Error('TEMPLATE_VERSION_NOT_FOUND');
      conn.execute(
        'UPDATE knowledge_asset_versions SET pinned=1 WHERE owner_plugin_id=? AND org_id=? AND region=? AND version=?',
        [pluginId, tenant.orgId ?? '', tenant.region ?? '', version],
      );
    }
    return true;
  });
}

/** ENT-04 企业资产目录：企业级模型、工具、插件、知识发布与提示模板的联合登记。
 *  每条资产记录所有者、用途、来源、区域、版本/摘要、依赖、评测、批准、退役与影响清单；
 *  准入只看登记事实：未批准或已退役不可新派发，错误区域/未获批准供应方一律拒绝。
 *  资产目录是全局登记表（无 org_id、不启用 RLS），书面豁免见 ASSET_CATALOG_RLS_EXEMPTION。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError, identifier } from '../registry.js';

/** asset_catalog 的 DDL 原文；CREATE TABLE IF NOT EXISTS，可重放。 */
export const ASSET_CATALOG_SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS asset_catalog(
      asset_id TEXT PRIMARY KEY,
      asset_type TEXT NOT NULL CHECK(asset_type IN ('MODEL','TOOL','PLUGIN','KNOWLEDGE','PROMPT_TEMPLATE')),
      version TEXT NOT NULL,
      digest TEXT NOT NULL,
      owner TEXT NOT NULL,
      purpose TEXT NOT NULL,
      source TEXT NOT NULL,
      region TEXT NOT NULL,
      provider TEXT NOT NULL,
      dependencies TEXT NOT NULL,
      evaluation TEXT NOT NULL,
      impact TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('DRAFT','APPROVED','DEPRECATED','RETIRED')),
      approved_by TEXT,
      approved_at TEXT,
      retired_at TEXT,
      updated_at TEXT NOT NULL
    );
`;

/** 书面豁免理由：资产目录是全局登记，不按租户分行。 */
export const ASSET_CATALOG_RLS_EXEMPTION =
  '企业资产主数据，无上级租户维度：全局登记表，不建 org_id、不启用行级安全；访问受发布受众与授权策略约束';

export type AssetType = 'MODEL' | 'TOOL' | 'PLUGIN' | 'KNOWLEDGE' | 'PROMPT_TEMPLATE';
export type AssetStatus = 'DRAFT' | 'APPROVED' | 'DEPRECATED' | 'RETIRED';

/** 登记入参：依赖、评测与影响清单以 JSON 文本存，缺一即拒（生产资产须齐备）。 */
export interface AssetCatalogInput {
  assetId: string; assetType: AssetType; version: string; digest: string; owner: string;
  purpose: string; source: string; region: string; provider: string;
  dependencies: string; evaluation: string; impact: string;
}
/** 资产目录的一行：批准与退役各自带时间戳，便于事后核对。 */
export interface AssetCatalogRecord extends AssetCatalogInput {
  status: AssetStatus; approvedBy: string | null; approvedAt: string | null; retiredAt: string | null; updatedAt: string;
}
/** 准入判定入参：目标区域与允许供应方清单，任一不符即拒。 */
export interface AssetAdmissionRequest { assetId: string; region: string; allowedProviders: readonly string[] }
/** 准入结论：admitted=false 时 refusal 给出拒绝码，供路由与告警记录。 */
export interface AssetAdmissionOutcome { admitted: boolean; assetId: string; refusal?: string }

const ASSET_COLUMNS = 'asset_id,asset_type,version,digest,owner,purpose,source,region,provider,dependencies,evaluation,impact,status,approved_by,approved_at,retired_at,updated_at';

/** 行 → 记录；可空列保留 null。 */
function toAsset(row: Record<string, unknown>): AssetCatalogRecord {
  const nullable = (value: unknown): string | null => (value === null ? null : String(value));
  return {
    assetId: String(row.asset_id), assetType: String(row.asset_type) as AssetType, version: String(row.version),
    digest: String(row.digest), owner: String(row.owner), purpose: String(row.purpose), source: String(row.source),
    region: String(row.region), provider: String(row.provider), dependencies: String(row.dependencies),
    evaluation: String(row.evaluation), impact: String(row.impact), status: String(row.status) as AssetStatus,
    approvedBy: nullable(row.approved_by), approvedAt: nullable(row.approved_at),
    retiredAt: nullable(row.retired_at), updatedAt: String(row.updated_at),
  };
}

/** 建表；副作用：可能建表，重复执行无副作用。 */
export function applyAssetCatalogSchema(conn: PgConnection): void {
  conn.exec(ASSET_CATALOG_SCHEMA_DDL);
}

/** 读一条资产；不存在返回 null。 */
export function assetCatalogGet(conn: PgConnection, assetId: string): AssetCatalogRecord | null {
  const row = conn.prepare(`SELECT ${ASSET_COLUMNS} FROM asset_catalog WHERE asset_id=?`).get(assetId);
  return row === undefined ? null : toAsset(row);
}

/** 读一条资产，不存在时抛 ASSET_CATALOG_NOT_FOUND。 */
export function requireAsset(conn: PgConnection, assetId: string): AssetCatalogRecord {
  const record = assetCatalogGet(conn, assetId);
  if (record === null) throw new PlatformError('ASSET_CATALOG_NOT_FOUND', assetId);
  return record;
}

/** 登记资产：初始 DRAFT、未批准；已存在则抛 ASSET_CATALOG_EXISTS。 */
export function assetCatalogRegister(conn: PgConnection, input: AssetCatalogInput, now: string): AssetCatalogRecord {
  const assetId = identifier(input.assetId);
  const result = conn.prepare(
    `INSERT INTO asset_catalog(${ASSET_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'DRAFT',NULL,NULL,NULL,?)
     ON CONFLICT(asset_id) DO NOTHING`,
  ).run(assetId, input.assetType, input.version, input.digest, input.owner, input.purpose, input.source,
    input.region, input.provider, input.dependencies, input.evaluation, input.impact, now);
  if (Number(result.changes) !== 1) throw new PlatformError('ASSET_CATALOG_EXISTS', assetId);
  return requireAsset(conn, assetId);
}

/** 批准资产：置 APPROVED 并记批准人与时刻；已退役的资产拒绝重新批准。 */
export function assetCatalogApprove(conn: PgConnection, assetId: string, approvedBy: string, now: string): AssetCatalogRecord {
  if (requireAsset(conn, assetId).status === 'RETIRED') throw new PlatformError('ASSET_CATALOG_RETIRED', assetId);
  conn.prepare('UPDATE asset_catalog SET status=?,approved_by=?,approved_at=?,updated_at=? WHERE asset_id=?')
    .run('APPROVED', approvedBy, now, now, assetId);
  return requireAsset(conn, assetId);
}

/** 退役资产：置 RETIRED 并记退役时刻；退役版本此后不可新派发。 */
export function assetCatalogRetire(conn: PgConnection, assetId: string, now: string): AssetCatalogRecord {
  requireAsset(conn, assetId);
  conn.prepare('UPDATE asset_catalog SET status=?,retired_at=?,updated_at=? WHERE asset_id=?')
    .run('RETIRED', now, now, assetId);
  return requireAsset(conn, assetId);
}

/** 按类型/状态列资产；两个过滤条件都可省略。 */
export function assetCatalogList(conn: PgConnection, assetType?: AssetType, status?: AssetStatus): AssetCatalogRecord[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (assetType !== undefined) { clauses.push('asset_type=?'); params.push(assetType); }
  if (status !== undefined) { clauses.push('status=?'); params.push(status); }
  const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`;
  return conn.prepare(`SELECT ${ASSET_COLUMNS} FROM asset_catalog${where} ORDER BY asset_id`).all(...params).map(toAsset);
}

/** 准入判定：未批准 / 区域不符 / 供应方未获批准，任一命中即拒。纯函数，不写库。 */
export function assetAdmissionOf(asset: AssetCatalogRecord, request: AssetAdmissionRequest): AssetAdmissionOutcome {
  if (asset.status !== 'APPROVED') return { admitted: false, assetId: request.assetId, refusal: 'ASSET_NOT_APPROVED' };
  if (asset.region !== request.region) return { admitted: false, assetId: request.assetId, refusal: 'ASSET_REGION_MISMATCH' };
  if (!request.allowedProviders.includes(asset.provider)) {
    return { admitted: false, assetId: request.assetId, refusal: 'ASSET_PROVIDER_NOT_ALLOWED' };
  }
  return { admitted: true, assetId: request.assetId };
}

/** 读库后做准入判定；资产不存在按未登记拒绝，不抛异常（路由据此拒绝派发）。 */
export function assetCatalogAdmit(conn: PgConnection, request: AssetAdmissionRequest): AssetAdmissionOutcome {
  const asset = assetCatalogGet(conn, request.assetId);
  if (asset === null) return { admitted: false, assetId: request.assetId, refusal: 'ASSET_CATALOG_NOT_FOUND' };
  if (asset.status === 'RETIRED') return { admitted: false, assetId: request.assetId, refusal: 'ASSET_RETIRED' };
  return assetAdmissionOf(asset, request);
}

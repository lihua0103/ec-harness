/** ENT-04：资产影响清单的逐项处置——模型换版/工具退役时，把 impact 清单里的每一项
 *  落成可核对的处置动作，而不是只拦新派发。
 *
 *  清单是登记时写入的 JSON 数组，元素形如 `"app:qa"`/`"run:<runId>"`/`"cache:binding"`。
 *  处置口径：
 *  - `run:` 在途（QUEUED/STARTING/RUNNING）→ 停止请求（STOP_REQUESTED）；已终态 → 无需处置（NOOP）；
 *  - `cache:` → 清进程内缓存（CACHE_CLEARED）；
 *  - `app:`/其它 → 记录待重做（REDO_REQUIRED），由运维按其发布节奏重跑受影响的 Work。
 *  本模块只解析与登记，不自己执行停止/清缓存——执行在服务层，动作行保证逐项有痕。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError, identifier } from '../registry.js';

export type AssetImpactKind = 'app' | 'run' | 'cache';
export type AssetImpactDisposition = 'STOP_REQUESTED' | 'NOOP' | 'CACHE_CLEARED' | 'REDO_REQUIRED';
export type AssetImpactStatus = 'PENDING' | 'APPLIED' | 'FAILED';

/** 清单里的一个元素：kind + id，原文保留便于核对。 */
export interface AssetImpactItem { kind: AssetImpactKind; id: string; raw: string }

/** 一条处置动作的读回形态。 */
export interface AssetImpactAction {
  assetId: string;
  impactRef: string;
  kind: AssetImpactKind;
  targetId: string;
  disposition: AssetImpactDisposition;
  status: AssetImpactStatus;
  detail: string | null;
  actor: string;
  createdAt: string;
}

const CREATE = `CREATE TABLE IF NOT EXISTS asset_impact_actions(
  asset_id TEXT NOT NULL,
  impact_ref TEXT NOT NULL,
  kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  disposition TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(asset_id, impact_ref)
)`;

/** 建表（CREATE TABLE IF NOT EXISTS，重复执行无副作用）。 */
export function applyAssetImpactSchema(db: PgConnection): void {
  db.exec(CREATE);
}

/** 解析影响清单：必须是 JSON 数组，每项 `kind:id` 且 kind 在封闭词汇表内。 */
export function parseAssetImpact(text: string): AssetImpactItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PlatformError('ASSET_IMPACT_INVALID', 'impact: not JSON');
  }
  if (!Array.isArray(parsed)) throw new PlatformError('ASSET_IMPACT_INVALID', 'impact: not an array');
  return parsed.map((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new PlatformError('ASSET_IMPACT_INVALID', 'impact: entry not a string');
    }
    const index = entry.indexOf(':');
    const kind = index < 0 ? '' : entry.slice(0, index);
    const id = index < 0 ? '' : entry.slice(index + 1);
    if (kind !== 'app' && kind !== 'run' && kind !== 'cache') {
      throw new PlatformError('ASSET_IMPACT_INVALID', `impact: unknown kind ${entry}`);
    }
    if (id.trim() === '') throw new PlatformError('ASSET_IMPACT_INVALID', `impact: empty id ${entry}`);
    return { kind, id, raw: entry };
  });
}

const IN_FLIGHT = new Set(['QUEUED', 'STARTING', 'RUNNING']);

/** 计划处置：只按给定事实判定，不读库、不读时钟。 */
export function planAssetImpact(
  items: readonly AssetImpactItem[],
  facts: { runState: (runId: string) => string | undefined; cacheAvailable: boolean },
): Array<{ item: AssetImpactItem; disposition: AssetImpactDisposition; detail?: string }> {
  return items.map((item) => {
    if (item.kind === 'run') {
      const state = facts.runState(item.id);
      if (state === undefined) return { item, disposition: 'NOOP', detail: 'run not found' };
      return IN_FLIGHT.has(state)
        ? { item, disposition: 'STOP_REQUESTED', detail: state }
        : { item, disposition: 'NOOP', detail: state };
    }
    if (item.kind === 'cache') {
      return facts.cacheAvailable
        ? { item, disposition: 'CACHE_CLEARED' }
        : { item, disposition: 'REDO_REQUIRED', detail: 'no in-process cache registered' };
    }
    return { item, disposition: 'REDO_REQUIRED', detail: 'app-level impact' };
  });
}

/** 登记一条处置动作（同资产同清单项覆盖写，保留最后一次结果）。 */
export function recordAssetImpactAction(db: PgConnection, action: AssetImpactAction): void {
  if (!db.migratedControlSchema) applyAssetImpactSchema(db);
  identifier(action.assetId);
  db.prepare(
    `INSERT INTO asset_impact_actions(asset_id, impact_ref, kind, target_id, disposition, status, detail, actor, created_at)
     VALUES(?,?,?,?,?,?,?,?,?)
     ON CONFLICT(asset_id, impact_ref) DO UPDATE SET kind=excluded.kind, target_id=excluded.target_id,
       disposition=excluded.disposition, status=excluded.status, detail=excluded.detail,
       actor=excluded.actor, created_at=excluded.created_at`,
  ).run(action.assetId, action.impactRef, action.kind, action.targetId, action.disposition,
    action.status, action.detail, action.actor, action.createdAt);
}

/** 读某资产的全部处置动作（按清单原文排序）。 */
export function assetImpactActionsOf(db: PgConnection, assetId: string): AssetImpactAction[] {
  if (!db.migratedControlSchema) applyAssetImpactSchema(db);
  return (db.prepare('SELECT * FROM asset_impact_actions WHERE asset_id=? ORDER BY impact_ref').all(assetId) as Array<Record<string, unknown>>)
    .map((row) => ({
      assetId: String(row.asset_id),
      impactRef: String(row.impact_ref),
      kind: String(row.kind) as AssetImpactKind,
      targetId: String(row.target_id),
      disposition: String(row.disposition) as AssetImpactDisposition,
      status: String(row.status) as AssetImpactStatus,
      detail: row.detail === null ? null : String(row.detail),
      actor: String(row.actor),
      createdAt: String(row.created_at),
    }));
}

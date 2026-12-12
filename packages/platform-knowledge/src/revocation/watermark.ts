/** FAL-10：区域撤回水位守卫（纯判定 + 账本）。
 *
 *  撤回台账按区域落墓碑；读取方在服务读取前必须能核对**该区域的可信撤回水位**：
 *  - 该区域没有撤回台账 → 没有需要传播的撤回，读取放行（不是“未知”，是确实没有撤回）；
 *  - 该区域未登记外部水位 → 以本库台账为准（台账本身就是可信水位），读取按条目失效处理；
 *  - 登记过外部水位但缺失/低于台账最大修订 → 无法证明撤回已传播，关闭有关读取（fail-closed）；
 *  - 水位不低于台账最大修订 → 放行，后续按绑定/消费许可逐条失效。
 *  缓存与副本（内嵌快照）命中不豁免：读取入口同一判定，关闭时给出稳定码而不是继续返回旧正文。
 */
import type { DatabaseSync } from 'node:sqlite';

/** 关闭读取的稳定码（HTTP 409；调用方必须按失败处理，不得回落本地副本）。 */
export const REGION_WATERMARK_UNTRUSTED = 'KNOWLEDGE_REGION_WATERMARK_UNTRUSTED';

/** 区域撤回台账与可信水位现状。 */
export interface RegionWatermarkState {
  /** 该区域撤回台账行数（0 表示没有撤回需要传播）。 */
  revocations: number;
  /** 台账里最大的撤回水位（无台账时为 0）。 */
  floor: number;
  /** 已登记的区域可信水位；未登记时缺省。 */
  watermark?: number;
  /** 该区域是否登记过外部撤回水位（false = 以本库台账为准，不要求外部水位）。 */
  enrolled: boolean;
}

/** 读取判定：只有 OPEN 才允许继续读取。 */
export type RegionWatermarkVerdict =
  | { status: 'OPEN' }
  | { status: 'CLOSED'; code: typeof REGION_WATERMARK_UNTRUSTED; detail: 'MISSING' | 'STALE' };

/** 纯判定：见文件头口径。 */
export function regionWatermarkVerdict(state: RegionWatermarkState): RegionWatermarkVerdict {
  if (state.revocations <= 0) return { status: 'OPEN' };
  // 没登记外部水位的区域以本库台账为准：台账本身就是可信水位，读取按条目失效处理。
  if (!state.enrolled) return { status: 'OPEN' };
  if (state.watermark === undefined) return { status: 'CLOSED', code: REGION_WATERMARK_UNTRUSTED, detail: 'MISSING' };
  if (state.watermark < state.floor) return { status: 'CLOSED', code: REGION_WATERMARK_UNTRUSTED, detail: 'STALE' };
  return { status: 'OPEN' };
}

/** FAL-10 表：区域可信撤回水位（只新增表；按 org+region 唯一，水位只升不降）。 */
export function applyRegionWatermarkSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_region_watermarks(
    org_id TEXT NOT NULL,
    region TEXT NOT NULL,
    watermark INTEGER NOT NULL,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY(org_id, region)
  ) STRICT;`);
}

/** 读区域现状：撤回台账行数、台账最大水位、已登记的可信水位。只读。 */
export function regionWatermarkState(db: DatabaseSync, orgId: string, region: string): RegionWatermarkState {
  applyRegionWatermarkSchema(db);
  const row = db
    .prepare(
      'SELECT COUNT(*) AS revocations, COALESCE(MAX(watermark),0) AS floor FROM knowledge_release_tombstones WHERE org_id=? AND region=?',
    )
    .get(orgId, region) as { revocations: number; floor: number } | undefined;
  const recorded = db
    .prepare('SELECT watermark FROM knowledge_region_watermarks WHERE org_id=? AND region=?')
    .get(orgId, region) as { watermark: number } | undefined;
  return {
    revocations: Number(row?.revocations ?? 0),
    floor: Number(row?.floor ?? 0),
    ...(recorded !== undefined ? { watermark: Number(recorded.watermark) } : {}),
    enrolled: recorded !== undefined,
  };
}

/** 登记区域可信水位：只升不降（回退水位会被拒绝，避免悄悄放宽已关闭的读取）。 */
export function regionWatermarkRecord(
  db: DatabaseSync,
  orgId: string,
  region: string,
  watermark: number,
  recordedAt: string,
): { watermark: number; raised: boolean } {
  if (!Number.isSafeInteger(watermark) || watermark < 0) throw new Error('KNOWLEDGE_WATERMARK_INVALID');
  applyRegionWatermarkSchema(db);
  const result = db
    .prepare(
      'INSERT INTO knowledge_region_watermarks(org_id,region,watermark,recorded_at) VALUES(?,?,?,?)' +
        ' ON CONFLICT(org_id,region) DO UPDATE SET watermark=excluded.watermark, recorded_at=excluded.recorded_at' +
        ' WHERE excluded.watermark > knowledge_region_watermarks.watermark',
    )
    .run(orgId, region, watermark, recordedAt);
  const current = db
    .prepare('SELECT watermark FROM knowledge_region_watermarks WHERE org_id=? AND region=?')
    .get(orgId, region) as { watermark: number } | undefined;
  return { watermark: Number(current?.watermark ?? watermark), raised: Number(result.changes) === 1 };
}

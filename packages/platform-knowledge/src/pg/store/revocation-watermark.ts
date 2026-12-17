/** FAL-10：区域撤回水位守卫（账本读写）的 PG 版。
 *
 *  与 SQLite 侧 revocation/watermark.ts 的 regionWatermarkState/regionWatermarkRecord 同语义：
 *  - 撤回台账行数与最大水位照 knowledge_release_tombstones（org/region 列）聚合；
 *  - knowledge_region_watermarks 表：SQLite 口按 applyRegionWatermarkSchema 惰性建表，
 *    PG 口同样在函数内 CREATE TABLE IF NOT EXISTS（幂等），pg/knowledge-schema.sql 与
 *    pg/schema-ladder.sql 亦有同形 DDL（新库一次性建出）；
 *  - 水位只升不降：ON CONFLICT ... WHERE excluded.watermark > 现值（回退写不命中，raised=false）。
 *  纯判定 regionWatermarkVerdict 在 SQLite 侧已是纯函数，直接复用。
 */
import { regionWatermarkVerdict, type RegionWatermarkState } from '../../revocation/watermark.js';
import type { PgKnowledgeConn } from './connection.js';

export { regionWatermarkVerdict };

/** 惰性建表（幂等，与 SQLite 口 applyRegionWatermarkSchema 同职责）。 */
function applySchema(conn: PgKnowledgeConn): void {
  conn.execute(`CREATE TABLE IF NOT EXISTS knowledge_region_watermarks(
    org_id TEXT NOT NULL,
    region TEXT NOT NULL,
    watermark BIGINT NOT NULL,
    recorded_at TEXT NOT NULL,
    PRIMARY KEY(org_id, region)
  )`);
}

/** 读区域现状：撤回台账行数、台账最大水位、已登记的可信水位。只读。 */
export function regionRevocationState(conn: PgKnowledgeConn, orgId: string, region: string): RegionWatermarkState {
  applySchema(conn);
  const row = conn.query(
    'SELECT COUNT(*) AS revocations, COALESCE(MAX(watermark),0) AS floor FROM knowledge_release_tombstones WHERE org_id=? AND region=?',
    [orgId, region],
  )[0];
  const recorded = conn.query('SELECT watermark FROM knowledge_region_watermarks WHERE org_id=? AND region=?', [orgId, region])[0];
  return {
    revocations: Number(row?.revocations ?? 0),
    floor: Number(row?.floor ?? 0),
    ...(recorded !== undefined ? { watermark: Number(recorded.watermark) } : {}),
    enrolled: recorded !== undefined,
  };
}

/** 登记区域可信水位：只升不降（回退水位会被拒绝，避免悄悄放宽已关闭的读取）。 */
export function regionWatermarkRecord(
  conn: PgKnowledgeConn,
  orgId: string,
  region: string,
  watermark: number,
  recordedAt: string,
): { watermark: number; raised: boolean } {
  if (!Number.isSafeInteger(watermark) || watermark < 0) throw new Error('KNOWLEDGE_WATERMARK_INVALID');
  applySchema(conn);
  const raised = conn.execute(
    'INSERT INTO knowledge_region_watermarks(org_id,region,watermark,recorded_at) VALUES(?,?,?,?)' +
      ' ON CONFLICT(org_id,region) DO UPDATE SET watermark=excluded.watermark, recorded_at=excluded.recorded_at' +
      ' WHERE excluded.watermark > knowledge_region_watermarks.watermark',
    [orgId, region, watermark, recordedAt],
  ) === 1;
  const current = conn.query('SELECT watermark FROM knowledge_region_watermarks WHERE org_id=? AND region=?', [orgId, region])[0];
  return { watermark: Number(current?.watermark ?? watermark), raised };
}

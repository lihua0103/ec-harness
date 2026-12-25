/** PostgreSQL 版「召回请求」存储函数（W4 召回持久化）：recall_requests 表的读写。请求按
 *  (org_id, region, defect_digest) 幂等落库，PENDING → CLAIMED → DONE/DEAD 推进；claim_epoch
 *  做领取围栏，过期未确认的认领可回收再派。全部函数收 PgConnection 参数，供 PgPlatformStore
 *  一行委托；除单语句外不自带事务（入队与审计由服务层放同一事务）。
 *
 *  与 delivery-outbox / run_command_outbox 的差异：无 next_attempt_at 与 last_error 列——重试
 *  即回 PENDING 交给下一拍，失败原因走审计行，不落本表；表列按 DDL 固定十列。
 *
 *  与 PG 版一致的两条口径：BIGINT 列（attempts/claim_epoch/excluded_count）经驱动回读为字符串，
 *  解码处统一 Number()；时间列是 TEXT，不做显式类型转换。 */
import type { PgConnection } from '../pg-connection.js';

/** 召回请求状态的封闭枚举：PENDING 待消费、CLAIMED 已领取、DONE 已发布、DEAD 死信。 */
export type RecallRequestState = 'PENDING' | 'CLAIMED' | 'DONE' | 'DEAD';

/** 入队时由调用方给出的字段；state/attempts/claim_epoch 由本模块按初始语义补齐。 */
export interface RecallRequestRecord {
  /** 发起租户（org）：幂等键第一段。 */
  orgId: string;
  /** 驻留区域：幂等键第二段；身份未供给时为空串。 */
  region: string;
  /** 幂等键第三段：sha256(规范缺陷引用)。 */
  defectDigest: string;
  /** 登记时冻结的影响结论（规范 JSON）；同键幂等按整串比对，异结论拒绝。 */
  impactJson: string;
  /** 影响面遍历时按 principal 逐包过滤跳过的包数（越权包不暴露包 id）。 */
  excludedCount: number;
  createdAt: string;
}

/** recall_requests 一行的内存形态。 */
export interface RecallRequestRow {
  orgId: string;
  region: string;
  defectDigest: string;
  impactJson: string;
  excludedCount: number;
  state: RecallRequestState;
  attempts: number;
  claimEpoch: number;
  createdAt: string;
  updatedAt: string;
}

/** 幂等键三元组（领取/确认/重试按它定位唯一一行）。 */
export interface RecallRequestKey {
  orgId: string;
  region: string;
  defectDigest: string;
}

/** 重试上限：attempts 超 3（即第 4 次认领仍失败）落 DEAD，照 run_command_outbox 先例。 */
export const RECALL_REQUEST_MAX_ATTEMPTS = 4;

const decodeRow = (row: Record<string, unknown>): RecallRequestRow => ({
  orgId: String(row.org_id),
  region: String(row.region),
  defectDigest: String(row.defect_digest),
  impactJson: String(row.impact_json),
  excludedCount: Number(row.excluded_count),
  state: String(row.state) as RecallRequestState,
  attempts: Number(row.attempts),
  claimEpoch: Number(row.claim_epoch),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

/** 入队一条召回请求：初始 state=PENDING、attempts=0、claim_epoch=0，updated_at 取 createdAt。
 *  幂等键 (org_id, region, defect_digest) 已存在时不再插行：impact_json 整串相等返回 DUPLICATE
 *  （幂等），不等返回 CONFLICT（同键异影响结论拒绝）。不自带事务：调用方要把入队与审计放同一
 *  事务。副作用：新键插一行，重复键零写入。 */
export function recallRequestInsert(conn: PgConnection, record: RecallRequestRecord): 'ENQUEUED' | 'DUPLICATE' | 'CONFLICT' {
  const inserted = conn
    .prepare(
      `INSERT INTO recall_requests(org_id,region,defect_digest,impact_json,excluded_count,state,attempts,claim_epoch,created_at,updated_at)
       VALUES(?,?,?,?,?,'PENDING',0,0,?,?)
       ON CONFLICT(org_id, region, defect_digest) DO NOTHING`,
    )
    .run(record.orgId, record.region, record.defectDigest, record.impactJson, record.excludedCount, record.createdAt, record.createdAt);
  if (Number(inserted.changes) === 1) return 'ENQUEUED';
  const existing = conn
    .prepare('SELECT impact_json FROM recall_requests WHERE org_id=? AND region=? AND defect_digest=?')
    .get(record.orgId, record.region, record.defectDigest) as { impact_json?: unknown } | undefined;
  return String(existing?.impact_json) === record.impactJson ? 'DUPLICATE' : 'CONFLICT';
}

/** 待消费的召回请求：state='PENDING'，按 created_at、org_id、region、defect_digest 升序取前
 *  limit 条（无 next_attempt_at 列，到期即到）。没有返回空数组。只读。 */
export function recallRequestDue(conn: PgConnection, limit: number, orgId?: string, region?: string): RecallRequestRow[] {
  const rows = conn
    .prepare(
      "SELECT * FROM recall_requests WHERE state='PENDING' AND (?::text IS NULL OR org_id=?) AND (?::text IS NULL OR region=?) ORDER BY created_at, org_id, region, defect_digest LIMIT ?",
    )
    .all(orgId ?? null, orgId ?? null, region ?? null, region ?? null, limit) as Array<Record<string, unknown>>;
  return rows.map(decodeRow);
}

/** 有到期召回请求的租户清单（W4 RLS 消费拍入口）：state='PENDING' 的去重 org_id，按 org_id
 *  升序取前 limit 条——消费拍先逐租户进租户事务（app.set_tenant），事务内 recallRequestDue
 *  只会看见本租户的行（行级安全失败关闭）。到期口径与 recallRequestDue 相同。没有返回空
 *  数组。C-19：基表带 FORCE 行级安全，未绑租户连接直接查表恒零行，故发现走专用只读视图
 *  recall_request_due_tenants（pg/rls-policies.sql 建出，视图属主具 BYPASSRLS）。只读。 */
export function recallRequestDueTenants(conn: PgConnection, limit: number): string[] {
  const rows = conn
    .prepare('SELECT org_id FROM recall_request_due_tenants ORDER BY org_id LIMIT ?')
    .all(limit) as Array<Record<string, unknown>>;
  return rows.map((row) => String(row.org_id));
}

/** 认领一条请求：仅从 PENDING 认领，成功时 attempts+1、claim_epoch+1、state='CLAIMED'；返回
 *  认领后的行（单条 UPDATE ... RETURNING，原子）。非 PENDING 或不存在返回 undefined 且零写入。 */
export function recallRequestClaim(conn: PgConnection, key: RecallRequestKey, now: string): RecallRequestRow | undefined {
  const rows = conn
    .prepare(
      `UPDATE recall_requests SET state='CLAIMED', attempts=attempts+1, claim_epoch=claim_epoch+1, updated_at=?
       WHERE org_id=? AND region=? AND defect_digest=? AND state='PENDING'
       RETURNING *`,
    )
    .all(now, key.orgId, key.region, key.defectDigest) as Array<Record<string, unknown>>;
  return rows.length === 1 ? decodeRow(rows[0]) : undefined;
}

/** 确认发布完成：仅当 state='CLAIMED' 且 claim_epoch 与认领时一致才置 DONE；返回是否改动一行。
 *  epoch 过期（被回收后再认领）返回 false 且零写入。 */
export function recallRequestAck(conn: PgConnection, key: RecallRequestKey, claimEpoch: number, now: string): boolean {
  const rows = conn
    .prepare(
      `UPDATE recall_requests SET state='DONE', updated_at=?
       WHERE org_id=? AND region=? AND defect_digest=? AND state='CLAIMED' AND claim_epoch=?
       RETURNING org_id`,
    )
    .all(now, key.orgId, key.region, key.defectDigest, claimEpoch) as Array<Record<string, unknown>>;
  return rows.length === 1;
}

/** 失败重试：仅当 CLAIMED 且 epoch 一致才处理；attempts 超限（RECALL_REQUEST_MAX_ATTEMPTS）置
 *  DEAD，否则回 PENDING 交给下一拍再认领。返回最终状态；围栏不符返回 false 且零写入。 */
export function recallRequestRetry(conn: PgConnection, key: RecallRequestKey, claimEpoch: number, now: string): 'PENDING' | 'DEAD' | false {
  const claimed = conn
    .prepare(
      "SELECT attempts FROM recall_requests WHERE org_id=? AND region=? AND defect_digest=? AND state='CLAIMED' AND claim_epoch=?",
    )
    .get(key.orgId, key.region, key.defectDigest, claimEpoch) as { attempts?: unknown } | undefined;
  if (!claimed) return false;
  if (Number(claimed.attempts) >= RECALL_REQUEST_MAX_ATTEMPTS) {
    const dead = conn
      .prepare(
        `UPDATE recall_requests SET state='DEAD', updated_at=?
         WHERE org_id=? AND region=? AND defect_digest=? AND state='CLAIMED' AND claim_epoch=?
         RETURNING org_id`,
      )
      .run(now, key.orgId, key.region, key.defectDigest, claimEpoch);
    return Number(dead.changes) === 1 ? 'DEAD' : false;
  }
  const retried = conn
    .prepare(
      `UPDATE recall_requests SET state='PENDING', updated_at=?
       WHERE org_id=? AND region=? AND defect_digest=? AND state='CLAIMED' AND claim_epoch=?
       RETURNING org_id`,
    )
    .run(now, key.orgId, key.region, key.defectDigest, claimEpoch);
  return Number(retried.changes) === 1 ? 'PENDING' : false;
}

/** 创建命令幂等记录的读写（idempotency_records）：先查后插，由调用方的事务包住，
 *  与业务行同一次提交。同键同体返回原引用；同键异体由调用方抛 IDEMPOTENCY_KEY_CONFLICT（409），
 *  不触发副作用。 */
import { createHash } from 'node:crypto';
import type { PgConnection } from '../pg/pg-connection.js';
import { canonical } from '../store.js';
import { IDEMPOTENCY_SCHEMA_DDL } from './idempotency-schema.js';

/** 五段唯一键：租户、主体、动作、资源、幂等键（幂等键只在同一段内唯一）。 */
export interface IdempotencyScope {
  readonly tenant: string;
  readonly subject: string;
  readonly action: string;
  readonly resource: string;
  readonly idempotencyKey: string;
}

/** 调用方拿到的幂等上下文：键与主体身份，动作/资源由各创建命令自己声明。 */
export interface IdempotencyContext {
  readonly key: string;
  readonly tenant: string;
  readonly subject: string;
}

/** 已登记的一次创建结果：规范化请求摘要与已提交资源引用。 */
export interface IdempotentRecord {
  readonly requestDigest: string;
  readonly resultRef: string;
}

/** 把幂等上下文与本次动作/资源拼成五段唯一键。 */
export function idempotencyScope(context: IdempotencyContext, action: string, resource: string): IdempotencyScope {
  return {
    tenant: context.tenant,
    subject: context.subject,
    action,
    resource,
    idempotencyKey: context.key,
  };
}

/** 规范化 JSON 摘要：键排序后 sha256，同体不同字段序视为同体。 */
export function digestOf(body: unknown): string {
  return createHash('sha256').update(canonical(body), 'utf8').digest('hex');
}

const ensured = new WeakSet<PgConnection>();
/** 存量库补表：已宣称第 7 级的库不再重跑 base 步，首次用到本表时补一次（CREATE TABLE IF NOT EXISTS
 *  幂等，进程内每连接只尝试一次）。副作用：可能建表。 */
function ensureSchema(db: PgConnection): void {
  if (db.migratedControlSchema || ensured.has(db)) return;
  db.exec(IDEMPOTENCY_SCHEMA_DDL);
  ensured.add(db);
}

/** 幂等记录保留窗口（C-11）：键只需覆盖客户端重试窗口，到期即失效并被清理，表不再无界增长。 */
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** 过期清理节流：登记写入时顺带清理，同进程至少间隔该值才再扫一次（避免每次登记都全表删）。 */
const IDEMPOTENCY_PURGE_INTERVAL_MS = 60 * 60 * 1000;
let lastPurgeAtMs = 0;

/** 按五段唯一键取已登记结果；无记录返回 null。已过期（含超过 TTL 的存量 NULL 行）一律忽略。
 *  只读。 */
export function findIdempotent(db: PgConnection, scope: IdempotencyScope): IdempotentRecord | null {
  ensureSchema(db);
  const now = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT request_digest, result_ref FROM idempotency_records
        WHERE tenant=? AND subject=? AND action=? AND resource=? AND idempotency_key=?
          AND ((expires_at IS NOT NULL AND expires_at > ?) OR (expires_at IS NULL AND created_at > ?))`,
    )
    .get(scope.tenant, scope.subject, scope.action, scope.resource, scope.idempotencyKey, now, now) as
    | { request_digest: string; result_ref: string }
    | undefined;
  return row ? { requestDigest: String(row.request_digest), resultRef: String(row.result_ref) } : null;
}

/** 登记一次已提交结果；同键已存在时保留先落的那一行（并发下第二个事务撞到唯一键不覆盖）。
 *  写入按策略带 expires_at（created_at+TTL），并按节流间隔顺带清理已过期行（清理失败原样
 *  上抛，不静默吞掉——登记与清理同在调用方事务内，失败即命令失败）。 */
export function recordIdempotent(
  db: PgConnection,
  scope: IdempotencyScope,
  requestDigest: string,
  resultRef: string,
): void {
  ensureSchema(db);
  const nowMs = Date.now();
  if (nowMs - lastPurgeAtMs >= IDEMPOTENCY_PURGE_INTERVAL_MS) {
    lastPurgeAtMs = nowMs;
    // 存量行的 expires_at 为 NULL：按 created_at+TTL 等效过期，一并在窗口外清掉（C-11 收口）。
    db.prepare(
      `DELETE FROM idempotency_records
        WHERE (expires_at IS NOT NULL AND expires_at <= ?) OR (expires_at IS NULL AND created_at <= ?)`,
    ).run(new Date(nowMs).toISOString(), new Date(nowMs - IDEMPOTENCY_TTL_MS).toISOString());
  }
  db.prepare(
    `INSERT INTO idempotency_records(tenant,subject,action,resource,idempotency_key,request_digest,result_ref,created_at,expires_at)
     VALUES(?,?,?,?,?,?,?,?,?)
     ON CONFLICT(tenant,subject,action,resource,idempotency_key) DO NOTHING`,
  ).run(
    scope.tenant,
    scope.subject,
    scope.action,
    scope.resource,
    scope.idempotencyKey,
    requestDigest,
    resultRef,
    new Date(nowMs).toISOString(),
    new Date(nowMs + IDEMPOTENCY_TTL_MS).toISOString(),
  );
}

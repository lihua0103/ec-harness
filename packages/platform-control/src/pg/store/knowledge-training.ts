/** PostgreSQL 版「知识 outbox / usage 队列 + 确定性评估 + 学习个案」存储函数。
 *
 *  与 SQLite `PlatformStore`（src/store.ts）同口径，差异只在方言：
 *  - 原子认领用 `FOR UPDATE SKIP LOCKED` + 行内更新，取代 SQLite 的 BEGIN IMMEDIATE + 逐行 CAS；
 *  - `INSERT OR IGNORE` → `ON CONFLICT(message_id) DO NOTHING`；
 *  - BIGINT 列经 pg 驱动回读为字符串，解码处统一 Number()。 */
import { randomUUID } from 'node:crypto';
import type { PgConnection } from '../pg-connection.js';
import { canonical } from '../../canonical.js';
import { PlatformError } from '../../registry.js';
import type { EvaluationRunRecord, EvaluationSetRecord, KnowledgeOutboxMessage,
  LearningEpisodeRecord, OutboxState } from '../../store.js';

const decodeKnowledgeOutbox = (row: Record<string, unknown>): KnowledgeOutboxMessage => ({
  messageId: String(row.message_id),
  kind: String(row.kind),
  eventId: String(row.event_id),
  state: String(row.state) as OutboxState,
  attempts: Number(row.attempts),
  nextAttemptAt: String(row.next_attempt_at),
  ...(row.claimed_by ? { claimedBy: String(row.claimed_by) } : {}),
  ...(row.claim_expires_at ? { claimExpiresAt: String(row.claim_expires_at) } : {}),
  ...(row.claim_token ? { claimToken: String(row.claim_token) } : {}),
  ...(row.claim_epoch !== undefined && row.claim_epoch !== null ? { claimEpoch: Number(row.claim_epoch) } : {}),
  payload: JSON.parse(String(row.payload)),
  ...(row.last_error ? { lastError: String(row.last_error) } : {}),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const decodeLearningEpisodeRow = (row: Record<string, unknown>): LearningEpisodeRecord => ({
  episodeId: String(row.episode_id),
  sourceEventId: String(row.source_event_id),
  contributor: String(row.contributor),
  projectionVersion: String(row.projection_version),
  runId: String(row.run_id),
  pluginId: String(row.plugin_id),
  ...(row.project_id ? { projectId: String(row.project_id) } : {}),
  state: String(row.state) as LearningEpisodeRecord['state'],
  budget: row.budget ? JSON.parse(String(row.budget)) : { max: 0, used: 0 },
  ...(row.lease_holder ? { leaseHolder: String(row.lease_holder) } : {}),
  claimEpoch: Number(row.claim_epoch),
  ...(row.expires_at ? { expiresAt: String(row.expires_at) } : {}),
  ...(row.decision_digest ? { decisionDigest: String(row.decision_digest) } : {}),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

// ── 知识捕获 outbox（H02-03 泵）────────────────────────────────────────────

/** 共享协调表自身无租户列。只用 payload.runId 作定位键，归属由受 RLS 保护的 Run 和部署配置共同确定。
 *  Run 的租户取其创建时冻结的知识绑定（body.knowledge.orgId/region）——runs 建表无独立 org_id 列
 *  （生产侧由 rls-policies.sql 统一补租户键，与绑定口径一致）。缺来源、非法 JSON、空租户和其他
 *  机构的消息不认领、不回收、不重放。 */
export interface CaptureScope { orgId: string; region: string }

export function captureFilter(scope?: CaptureScope): { condition: string; args: string[] } {
  if (!scope) return { condition: '', args: [] };
  return {
    condition: ` AND EXISTS (
      SELECT 1 FROM runs AS origin
      WHERE origin.body::jsonb#>>'{knowledge,orgId}' = current_setting('app.org_id', true)
        AND origin.body::jsonb#>>'{knowledge,orgId}' = ?
        AND origin.run_id = CASE WHEN pg_input_is_valid(knowledge_capture_outbox.payload, 'jsonb')
          THEN knowledge_capture_outbox.payload::jsonb->>'runId' END
        AND origin.body::jsonb#>>'{knowledge,region}' = ?
    )`,
    args: [scope.orgId, scope.region],
  };
}

/** 原子认领：先回收过期租约，再用 `FOR UPDATE SKIP LOCKED` 锁定到期 PENDING 行，
 *  逐行分配新 claim_token 并递增 claim_epoch（fencing）；并发认领者跳过已锁行。 */
export function knowledgeOutboxClaim(conn: PgConnection, nowIso: string, limit: number, claimTtlMs: number, scope?: CaptureScope): KnowledgeOutboxMessage[] {
  const { condition, args } = captureFilter(scope);
  return conn.transaction(() => {
    conn
      .prepare(
        "UPDATE knowledge_capture_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, claim_token=NULL, updated_at=? WHERE state='CLAIMED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?" + condition,
      )
      .run(nowIso, nowIso, ...args);
    const expires = new Date(Date.parse(nowIso) + claimTtlMs).toISOString();
    const due = conn
      .prepare(
        "SELECT message_id FROM knowledge_capture_outbox WHERE state='PENDING' AND next_attempt_at<=?" + condition +
          " ORDER BY next_attempt_at, created_at LIMIT ? FOR UPDATE SKIP LOCKED",
      )
      .all(nowIso, ...args, limit) as Array<{ message_id: string }>;
    const claim = conn.prepare(
      "UPDATE knowledge_capture_outbox SET state='CLAIMED', claimed_by='knowledge-pump', claim_expires_at=?, claim_token=?, claim_epoch=claim_epoch+1, attempts=attempts+1, updated_at=? WHERE message_id=? AND state='PENDING' RETURNING *",
    );
    const claimed: KnowledgeOutboxMessage[] = [];
    for (const row of due) {
      const updated = claim.all(expires, randomUUID(), nowIso, String(row.message_id)) as Array<Record<string, unknown>>;
      if (updated.length === 1) claimed.push(decodeKnowledgeOutbox(updated[0]));
    }
    return claimed;
  });
}

/** 完结必须携带领取时分配的 claim_token；不匹配则 changes=0，不覆盖他人终态。 */
export function knowledgeOutboxComplete(conn: PgConnection, messageId: string, claimToken: string | undefined): boolean {
  const result = conn
    .prepare(
      "UPDATE knowledge_capture_outbox SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, claim_token=NULL, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claim_token=?",
    )
    .run(new Date().toISOString(), messageId, claimToken ?? null);
  return Number(result.changes) === 1;
}

export function knowledgeOutboxRetry(
  conn: PgConnection,
  messageId: string,
  claimToken: string | undefined,
  error: string,
  nextAttemptAt: string,
): boolean {
  const result = conn
    .prepare(
      "UPDATE knowledge_capture_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, claim_token=NULL, last_error=?, next_attempt_at=?, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claim_token=?",
    )
    .run(error.slice(0, 2000), nextAttemptAt, new Date().toISOString(), messageId, claimToken ?? null);
  return Number(result.changes) === 1;
}

export function knowledgeOutboxDeadLetter(conn: PgConnection, messageId: string, claimToken: string | undefined, error: string): boolean {
  const result = conn
    .prepare(
      "UPDATE knowledge_capture_outbox SET state='DEAD', claimed_by=NULL, claim_expires_at=NULL, claim_token=NULL, last_error=?, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claim_token=?",
    )
    .run(error.slice(0, 2000), new Date().toISOString(), messageId, claimToken ?? null);
  return Number(result.changes) === 1;
}

/** 人工重放：DEAD 回到 PENDING 并重置预算；证据不删（last_error 保留）。 */
export function knowledgeOutboxReplayDead(conn: PgConnection, nowIso: string, scope?: CaptureScope): number {
  const { condition, args } = captureFilter(scope);
  const result = conn
    .prepare(
      "UPDATE knowledge_capture_outbox SET state='PENDING', attempts=0, next_attempt_at=?, claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE state='DEAD'" + condition,
    )
    .run(nowIso, nowIso, ...args);
  return Number(result.changes);
}

// ── A2 知识 usage 推送重试队列 ─────────────────────────────────────────────

export function knowledgeUsageEnqueue(
  conn: PgConnection,
  value: { messageId: string; runId: string; payload: unknown; at: string },
): void {
  conn
    .prepare(
      'INSERT INTO knowledge_usage_outbox(message_id,run_id,state,attempts,next_attempt_at,payload,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(message_id) DO NOTHING',
    )
    .run(value.messageId, value.runId, 'PENDING', 0, value.at, JSON.stringify(value.payload), value.at, value.at);
}

/** 过期认领回收：租约已过的 CLAIMED 回 PENDING；attempts 不递增（回收不是投递失败）。 */
export function knowledgeUsageReclaimStale(conn: PgConnection, nowIso: string): number {
  const result = conn
    .prepare(
      "UPDATE knowledge_usage_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE state='CLAIMED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?",
    )
    .run(nowIso, nowIso);
  return Number(result.changes);
}

export function knowledgeUsageClaim(
  conn: PgConnection,
  nowIso: string,
  limit: number,
  claimTtlMs: number,
): Array<{ messageId: string; runId: string; payload: string; attempts: number; claimToken: string }> {
  return conn.transaction(() => {
    knowledgeUsageReclaimStale(conn, nowIso);
    const until = new Date(Date.parse(nowIso) + claimTtlMs).toISOString();
    const rows = conn
      .prepare(
        "SELECT message_id,run_id,payload,attempts FROM knowledge_usage_outbox WHERE state='PENDING' AND next_attempt_at<=? ORDER BY created_at LIMIT ? FOR UPDATE SKIP LOCKED",
      )
      .all(nowIso, limit) as Array<{ message_id: string; run_id: string; payload: string; attempts: string | number }>;
    const claim = conn.prepare(
      "UPDATE knowledge_usage_outbox SET state='CLAIMED', claimed_by=?, claim_expires_at=?, updated_at=? WHERE message_id=? AND state='PENDING'",
    );
    const claimed: Array<{ messageId: string; runId: string; payload: string; attempts: number; claimToken: string }> = [];
    for (const row of rows) {
      // 每次认领分配唯一 claim token（claimed_by 列承载）：完结/重试/死信必须凭同 token 写，
      // 过期 worker 持旧 token 零命中并显式报 stale，覆盖不了新认领（C-17）。
      const claimToken = randomUUID();
      const result = claim.run(claimToken, until, nowIso, row.message_id);
      if (Number(result.changes) === 1) {
        claimed.push({
          messageId: row.message_id,
          runId: row.run_id,
          payload: row.payload,
          attempts: Number(row.attempts),
          claimToken,
        });
      }
    }
    return claimed;
  });
}

/** 认领围栏校验（C-17）：完结/重试/死信必须命中恰好一行，否则认领已被回收或易主，显式抛
 *  KNOWLEDGE_USAGE_CLAIM_STALE 且零写入，绝不静默吞掉。 */
const assertClaimHit = (result: { changes: number | string }, messageId: string): void => {
  if (Number(result.changes) !== 1) throw new PlatformError('KNOWLEDGE_USAGE_CLAIM_STALE', messageId);
};

export function knowledgeUsageComplete(conn: PgConnection, messageId: string, claimToken: string, at: string): void {
  const result = conn
    .prepare(
      "UPDATE knowledge_usage_outbox SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claimed_by=?",
    )
    .run(at, messageId, claimToken);
  assertClaimHit(result, messageId);
}

export function knowledgeUsageRetry(
  conn: PgConnection,
  messageId: string,
  claimToken: string,
  error: string,
  nextAttemptAt: string,
  at: string,
): void {
  const result = conn
    .prepare(
      "UPDATE knowledge_usage_outbox SET state='PENDING', attempts=attempts+1, next_attempt_at=?, last_error=?, claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claimed_by=?",
    )
    .run(nextAttemptAt, error.slice(0, 300), at, messageId, claimToken);
  assertClaimHit(result, messageId);
}

export function knowledgeUsageDeadLetter(conn: PgConnection, messageId: string, claimToken: string, error: string, at: string): void {
  const result = conn
    .prepare(
      "UPDATE knowledge_usage_outbox SET state='DEAD', last_error=?, claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claimed_by=?",
    )
    .run(error.slice(0, 300), at, messageId, claimToken);
  assertClaimHit(result, messageId);
}

// ── 确定性评估（E2-1）─────────────────────────────────────────────────────

export function evaluationSetGet(conn: PgConnection, evaluationSetId: string): EvaluationSetRecord | undefined {
  const row = conn.prepare('SELECT body FROM evaluation_sets WHERE evaluation_set_id=?').get(evaluationSetId) as
    | { body: string }
    | undefined;
  return row ? (JSON.parse(row.body) as EvaluationSetRecord) : undefined;
}

export function evaluationSetsByApp(conn: PgConnection, appId: string | undefined): EvaluationSetRecord[] {
  const rows = (appId === undefined
    ? conn.prepare('SELECT body FROM evaluation_sets ORDER BY created_at').all()
    : conn.prepare('SELECT body FROM evaluation_sets WHERE app_id=? ORDER BY created_at').all(appId)) as Array<{ body: string }>;
  return rows.map((row) => JSON.parse(row.body) as EvaluationSetRecord);
}

export function evaluationSetInsert(conn: PgConnection, record: EvaluationSetRecord): void {
  conn
    .prepare('INSERT INTO evaluation_sets(evaluation_set_id,app_id,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(record.evaluationSetId, record.appId, record.state, canonical(record), record.createdAt, record.updatedAt);
}

export function evaluationSetUpdate(conn: PgConnection, record: EvaluationSetRecord): void {
  conn
    .prepare('UPDATE evaluation_sets SET state=?, body=?, updated_at=? WHERE evaluation_set_id=?')
    .run(record.state, canonical(record), record.updatedAt, record.evaluationSetId);
}

export function evaluationRunGet(conn: PgConnection, evaluationRunId: string): EvaluationRunRecord | undefined {
  const row = conn.prepare('SELECT body FROM evaluation_runs WHERE evaluation_run_id=?').get(evaluationRunId) as
    | { body: string }
    | undefined;
  return row ? (JSON.parse(row.body) as EvaluationRunRecord) : undefined;
}

export function evaluationRunsBySet(conn: PgConnection, evaluationSetId: string): EvaluationRunRecord[] {
  return conn
    .prepare('SELECT body FROM evaluation_runs WHERE evaluation_set_id=? ORDER BY created_at DESC, evaluation_run_id')
    .all(evaluationSetId)
    .map((row) => JSON.parse(String((row as { body: string }).body)) as EvaluationRunRecord);
}

export function evaluationRunInsert(conn: PgConnection, record: EvaluationRunRecord): void {
  conn
    .prepare('INSERT INTO evaluation_runs(evaluation_run_id,evaluation_set_id,run_id,app_id,body,created_at) VALUES(?,?,?,?,?,?)')
    .run(record.evaluationRunId, record.evaluationSetId, record.runId, record.appId, canonical(record), record.createdAt);
}

// ── H03-03 学习个案 ───────────────────────────────────────────────────────

export function learningEpisodeGet(conn: PgConnection, episodeId: string): LearningEpisodeRecord | undefined {
  const row = conn.prepare('SELECT * FROM learning_episodes WHERE episode_id=?').get(episodeId) as
    | Record<string, unknown>
    | undefined;
  return row ? decodeLearningEpisodeRow(row) : undefined;
}

/** 回收过期租约：LEASED 且 expires_at<=now 回 PENDING_ANALYSIS，claim_epoch 不变（旧持有者结算仍被拒）。 */
export function learningEpisodeReclaimExpired(conn: PgConnection, nowIso: string): number {
  const rows = conn
    .prepare(
      `UPDATE learning_episodes SET state='PENDING_ANALYSIS', lease_holder=NULL, expires_at=NULL, updated_at=?
       WHERE state='LEASED' AND expires_at IS NOT NULL AND expires_at<=? RETURNING episode_id`,
    )
    .all(nowIso, nowIso) as Array<{ episode_id: string }>;
  return rows.length;
}

/** CAS 领取：行锁下校验 PENDING_ANALYSIS 与预算，再以 `claim_epoch` 围栏更新，分配新 epoch + 租约。 */
export function learningEpisodeClaim(
  conn: PgConnection,
  episodeId: string,
  holder: string,
  expiresAt: string,
  at: string,
  budgetCost: number,
): { record: LearningEpisodeRecord | null; claimed: boolean; reason?: 'LEASE_NOT_AVAILABLE' | 'BUDGET_EXHAUSTED' } {
  return conn.transaction(() => {
    const row = conn.prepare('SELECT * FROM learning_episodes WHERE episode_id=? FOR UPDATE').get(episodeId) as
      | Record<string, unknown>
      | undefined;
    const current = row ? decodeLearningEpisodeRow(row) : undefined;
    if (!current || current.state !== 'PENDING_ANALYSIS') {
      return { record: current ?? null, claimed: false, reason: 'LEASE_NOT_AVAILABLE' as const };
    }
    if (current.budget.used + budgetCost > current.budget.max) {
      return { record: current, claimed: false, reason: 'BUDGET_EXHAUSTED' as const };
    }
    const next: LearningEpisodeRecord = {
      ...current,
      state: 'LEASED',
      leaseHolder: holder,
      claimEpoch: current.claimEpoch + 1,
      expiresAt,
      budget: { ...current.budget, used: current.budget.used + budgetCost },
      updatedAt: at,
    };
    const updated = conn
      .prepare(
        `UPDATE learning_episodes SET state=?, lease_holder=?, claim_epoch=?, expires_at=?, budget=?, updated_at=?
         WHERE episode_id=? AND state='PENDING_ANALYSIS' AND claim_epoch=? RETURNING *`,
      )
      .all(
        next.state, next.leaseHolder ?? null, next.claimEpoch, next.expiresAt ?? null,
        canonical(next.budget), next.updatedAt, episodeId, current.claimEpoch,
      ) as Array<Record<string, unknown>>;
    if (updated.length !== 1) {
      return { record: learningEpisodeGet(conn, episodeId) ?? null, claimed: false, reason: 'LEASE_NOT_AVAILABLE' as const };
    }
    return { record: next, claimed: true };
  });
}

/** CAS 推进（fencing token）：仅 claim_epoch 匹配且状态为 LEASED 才生效；否则 advanced=false（STALE_LEASE）。 */
export function learningEpisodeAdvance(
  conn: PgConnection,
  episodeId: string,
  claimEpoch: number,
  next: { state: LearningEpisodeRecord['state']; decisionDigest?: string; at: string },
): { record: LearningEpisodeRecord | null; advanced: boolean } {
  return conn.transaction(() => {
    const current = learningEpisodeGet(conn, episodeId);
    if (!current || current.state !== 'LEASED' || current.claimEpoch !== claimEpoch) {
      return { record: current ?? null, advanced: false };
    }
    const updated: LearningEpisodeRecord = {
      ...current,
      state: next.state,
      ...(next.decisionDigest !== undefined ? { decisionDigest: next.decisionDigest } : {}),
      ...(next.state !== 'LEASED' ? { leaseHolder: undefined, expiresAt: undefined } : {}),
      updatedAt: next.at,
    };
    const result = conn
      .prepare(
        `UPDATE learning_episodes SET state=?, decision_digest=?, lease_holder=?, expires_at=?, updated_at=?
         WHERE episode_id=? AND claim_epoch=? AND state='LEASED'`,
      )
      .run(
        updated.state, updated.decisionDigest ?? null,
        updated.leaseHolder ?? null, updated.expiresAt ?? null,
        updated.updatedAt, episodeId, claimEpoch,
      );
    if (Number(result.changes) !== 1) {
      return { record: learningEpisodeGet(conn, episodeId) ?? null, advanced: false };
    }
    return { record: updated, advanced: true };
  });
}

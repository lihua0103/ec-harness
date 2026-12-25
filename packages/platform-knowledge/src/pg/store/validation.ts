/** 验证任务与结局投影：validationTaskInsert / Claim / UpdateLease / Complete / validationTasks /
 *  validationOutcomeAppend / validationOutcomes。
 *
 *  从 pg-knowledge-store.ts 逐字搬移，逻辑与 SQL 未改。结局投影幂等键唯一，只追加不改写；
 *  sequence 由 identity 默认分配（schema 侧 setval 与历史显式值对齐）。
 */
import { canonical } from '../../schema.js';
import type { ValidationOutcomeKind, ValidationOutcomeRow, ValidationTaskRow } from '../../store.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

function decodeValidationTask(row: PgRow): ValidationTaskRow {
  return {
    taskId: String(row.task_id), idempotencyKey: String(row.idempotency_key), pluginId: String(row.plugin_id),
    orgId: String(row.org_id), region: String(row.region),
    ...(row.project_id !== null ? { projectId: String(row.project_id) } : {}),
    knowledgeId: String(row.knowledge_id), revision: Number(row.revision), candidateDigest: String(row.candidate_digest),
    validatorId: String(row.validator_id), state: String(row.state) as ValidationTaskRow['state'], attempt: Number(row.attempt),
    executionEpoch: Number(row.execution_epoch), ...(row.executor_id !== null ? { executorId: String(row.executor_id) } : {}),
    ...(row.lease_expires_at !== null ? { leaseExpiresAt: String(row.lease_expires_at) } : {}),
    ...(row.request_id !== null ? { requestId: String(row.request_id) } : {}), nextAttemptAt: String(row.next_attempt_at),
    ...(row.outcome !== null ? { outcome: String(row.outcome) } : {}), ...(row.reason !== null ? { reason: String(row.reason) } : {}),
    ...(row.detail !== null ? { detail: JSON.parse(String(row.detail)) } : {}), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

export function validationTaskInsert(conn: PgKnowledgeConn, value: ValidationTaskRow): boolean {
  const changes = conn.execute(
    `INSERT INTO knowledge_validation_tasks
     (task_id,idempotency_key,plugin_id,org_id,region,project_id,knowledge_id,revision,candidate_digest,validator_id,state,attempt,execution_epoch,next_attempt_at,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?) ON CONFLICT DO NOTHING`,
    [
      value.taskId, value.idempotencyKey, value.pluginId, value.orgId, value.region, value.projectId ?? null,
      value.knowledgeId, value.revision, value.candidateDigest, value.validatorId, value.state,
      value.executionEpoch, value.nextAttemptAt, value.createdAt, value.updatedAt,
    ],
  );
  return changes === 1;
}

/** 按任务标识读回（store.ts validationTask 同契约）。 */
export function validationTask(conn: PgKnowledgeConn, taskId: string): ValidationTaskRow | undefined {
  const row = conn.query('SELECT * FROM knowledge_validation_tasks WHERE task_id=?', [taskId])[0];
  return row ? decodeValidationTask(row) : undefined;
}

/** 按幂等键读回（store.ts validationTaskByKey 同契约）。 */
export function validationTaskByKey(conn: PgKnowledgeConn, idempotencyKey: string): ValidationTaskRow | undefined {
  const row = conn.query('SELECT * FROM knowledge_validation_tasks WHERE idempotency_key=?', [idempotencyKey])[0];
  return row ? decodeValidationTask(row) : undefined;
}

export function validationTaskClaim(conn: PgKnowledgeConn, executorId: string, now: string, leaseExpiresAt: string): ValidationTaskRow | undefined {
  // 可认领条件必须同时出现在外层 WHERE：并发 UPDATE 等锁后 PostgreSQL 只重检外层条件（EvalPlanQual），
  // 子查询仍取旧快照结果；只靠子查询会让两个认领者都更新同一行、epoch 连加两次（SQLite 整库写锁无此问题）。
  const row = conn.query(
    `UPDATE knowledge_validation_tasks
     SET state='LEASED',attempt=attempt+1,execution_epoch=execution_epoch+1,executor_id=?,lease_expires_at=?,updated_at=?
     WHERE task_id=(SELECT task_id FROM knowledge_validation_tasks
       WHERE (state IN ('QUEUED','RETRY') AND next_attempt_at<=?) OR (state='LEASED' AND lease_expires_at<=?)
       ORDER BY next_attempt_at,created_at,task_id LIMIT 1)
       AND ((state IN ('QUEUED','RETRY') AND next_attempt_at<=?) OR (state='LEASED' AND lease_expires_at<=?))
     RETURNING *`,
    [executorId, leaseExpiresAt, now, now, now, now, now],
  )[0];
  return row ? decodeValidationTask(row) : undefined;
}

export function validationTaskUpdateLease(conn: PgKnowledgeConn, taskId: string, executorId: string, epoch: number, leaseExpiresAt: string, updatedAt: string): boolean {
  return conn.execute(
    "UPDATE knowledge_validation_tasks SET lease_expires_at=?,updated_at=? WHERE task_id=? AND state='LEASED' AND executor_id=? AND execution_epoch=?",
    [leaseExpiresAt, updatedAt, taskId, executorId, epoch],
  ) === 1;
}

export function validationTaskComplete(conn: PgKnowledgeConn, taskId: string, executorId: string, epoch: number, requestId: string, outcome: string, detail: unknown, updatedAt: string): boolean {
  return conn.execute(
    "UPDATE knowledge_validation_tasks SET state='COMPLETED',request_id=?,outcome=?,detail=?,lease_expires_at=NULL,updated_at=? WHERE task_id=? AND state='LEASED' AND executor_id=? AND execution_epoch=?",
    [requestId, outcome, canonical(detail), updatedAt, taskId, executorId, epoch],
  ) === 1;
}

/** 任务重试/死刑（store.ts validationTaskRetry 同契约）：仍持租约且 epoch 匹配才改写，被接管的旧执行器不能提交。 */
export function validationTaskRetry(conn: PgKnowledgeConn, taskId: string, executorId: string, epoch: number, nextAttemptAt: string, reason: string, dead: boolean, updatedAt: string): boolean {
  return conn.execute(
    "UPDATE knowledge_validation_tasks SET state=?,reason=?,next_attempt_at=?,lease_expires_at=NULL,updated_at=? WHERE task_id=? AND state='LEASED' AND executor_id=? AND execution_epoch=?",
    [dead ? 'DEAD' : 'RETRY', reason, nextAttemptAt, updatedAt, taskId, executorId, epoch],
  ) === 1;
}

export function validationTasks(conn: PgKnowledgeConn, limit = 100): ValidationTaskRow[] {
  return conn.query('SELECT * FROM knowledge_validation_tasks ORDER BY created_at LIMIT ?', [limit]).map(decodeValidationTask);
}

/** 结局投影：幂等键唯一，只追加不改写；sequence 由 identity 默认分配（并发安全，无 MAX+1 竞态）。
 *  冲突只按幂等键吞掉；返回 false 供调用方识别重复，不静默丢行。 */
export function validationOutcomeAppend(conn: PgKnowledgeConn, value: ValidationOutcomeRow): boolean {
  const changes = conn.execute(
    `INSERT INTO knowledge_validation_outcomes
     (idempotency_key,plugin_id,knowledge_id,revision,candidate_digest,kind,receipt_digest,reason,detail,recorded_at)
     VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT (idempotency_key) DO NOTHING`,
    [
      value.idempotencyKey, value.pluginId, value.knowledgeId, value.revision, value.candidateDigest, value.kind,
      value.receiptDigest ?? null, value.reason ?? null, canonical(value.detail), value.recordedAt,
    ],
  );
  return changes === 1;
}

export function validationOutcomes(conn: PgKnowledgeConn, knowledgeId: string, revision?: number): ValidationOutcomeRow[] {
  const rows = revision === undefined
    ? conn.query('SELECT * FROM knowledge_validation_outcomes WHERE knowledge_id=? ORDER BY sequence', [knowledgeId])
    : conn.query('SELECT * FROM knowledge_validation_outcomes WHERE knowledge_id=? AND revision=? ORDER BY sequence', [knowledgeId, revision]);
  return rows.map((row) => ({
    sequence: Number(row.sequence),
    idempotencyKey: String(row.idempotency_key),
    pluginId: String(row.plugin_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    candidateDigest: String(row.candidate_digest),
    kind: String(row.kind) as ValidationOutcomeKind,
    ...(row.receipt_digest !== null ? { receiptDigest: String(row.receipt_digest) } : {}),
    ...(row.reason !== null ? { reason: String(row.reason) } : {}),
    detail: JSON.parse(String(row.detail)),
    recordedAt: String(row.recorded_at),
  }));
}

/** PostgreSQL 版自治/编排与启动尝试（attempt/租约）方法：独立函数收 PgConnection，
 *  语义与 SQLite `PlatformStore` 逐个对齐。差别集中在：
 *  - BIGINT 列经 pg 驱动回读为字符串，解码处统一 Number()；
 *  - 租约续期 / 状态推进用 `UPDATE ... WHERE 原值 RETURNING` 判行数（CAS）；
 *  - TEXT 时间列与 SQLite 同为一律 ISO 串，比较仍按字典序。
 */
import { canonical } from '../../canonical.js';
import type {
  AttemptState, InteractionRecord, LaunchAttempt, ProjectLedgerEntry, ProjectLedgerRecord,
  ProjectLedgerState, ReviewRecord, RunRecord,
} from '../../store.js';
import type { GlobalStopRecord } from '../../global-stop-store.js';
import type { AutonomyAuditQuery, AutonomyAuditRecord, AutonomyAuditRow } from '../../autonomy-audit-store.js';
import { basisColumnText } from '../../autonomy-audit-store.js';
import type { DecisionPackageRecord, DecisionPackageStatus } from '../../decision-package-store.js';
import type { LaunchExitEvidenceRecord } from '../../exit-evidence-store.js';
import { PlatformError } from '../../registry.js';
import type { OrchestrationPlanRecord, OrchestrationPlanStatus } from '../../orchestration-plan-store.js';
import type { RecoveryFencePhase, RecoveryFenceState } from '../../recovery/epoch-fence.js';
import type { PgConnection, PgRow } from '../pg-connection.js';

/** 可空文本列：SQL NULL 映射为 null，其余转字符串。 */
const nullableText = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));

/** 可空整数列：SQL NULL 映射为 null，其余转数字（BIGINT 回读为字符串）。 */
const nullableNumber = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

/** launch_attempts 一行的解码；可空列按 DDL 如实还原。 */
const decodeAttempt = (row: PgRow): LaunchAttempt => ({
  launchId: String(row.launch_id),
  runId: String(row.run_id),
  fencingToken: Number(row.fencing_token),
  state: String(row.state) as AttemptState,
  startedAt: String(row.started_at),
  ...(row.ended_at ? { endedAt: String(row.ended_at) } : {}),
  ...(row.detail ? { detail: String(row.detail) } : {}),
  ...(row.lease_owner ? { leaseOwner: String(row.lease_owner) } : {}),
  ...(row.lease_expires_at ? { leaseExpiresAt: String(row.lease_expires_at) } : {}),
  ...(row.heartbeat_at ? { heartbeatAt: String(row.heartbeat_at) } : {}),
  ...(row.executor_key ? { executorKey: String(row.executor_key) } : {}),
  ...(row.pid !== null && row.pid !== undefined ? { pid: Number(row.pid) } : {}),
  ...(row.process_identity ? { processIdentity: String(row.process_identity) } : {}),
  ...(row.process_mode ? { processMode: String(row.process_mode) as 'in-process' | 'child-process' } : {}),
  ...(row.domain_control_path ? { domainControlPath: String(row.domain_control_path) } : {}),
});

/** runs 一行的解码，口径与 PlatformStore.decodeRun 一致（body 为主，列为覆盖）。 */
const decodeRun = (row: PgRow): RunRecord => {
  const body = JSON.parse(String(row.body)) as RunRecord;
  if (body.runId !== String(row.run_id) || body.snapshot.revision !== Number(row.revision)) {
    throw new Error('RUN_RECORD_CHANGED');
  }
  return {
    ...body,
    workId: body.workId ?? (row.work_id ? String(row.work_id) : null),
    ...(body.idempotencyKey === undefined && row.idempotency_key
      ? { idempotencyKey: String(row.idempotency_key) }
      : {}),
    model: body.model ?? null,
    dispatchedThrough:
      row.dispatched_through === null || row.dispatched_through === undefined
        ? body.dispatchedThrough ?? null
        : Number(row.dispatched_through),
    result:
      row.result_body === null || row.result_body === undefined
        ? body.result ?? null
        : (JSON.parse(String(row.result_body)) as RunRecord['result']),
  };
};

/** run_interactions 一行的解码，口径与 store.ts 的 interactionRow 一致。 */
const decodeInteraction = (row: PgRow): InteractionRecord => ({
  interactionId: String(row.interaction_id),
  runId: String(row.run_id),
  sessionId: String(row.session_id),
  requestId: String(row.request_id),
  kind: 'user-question',
  body: JSON.parse(String(row.body)),
  state: String(row.state) as InteractionRecord['state'],
  createdAt: String(row.created_at),
  ...(row.resolved_at ? { resolvedAt: String(row.resolved_at) } : {}),
  ...(row.answer !== null && row.answer !== undefined ? { answer: JSON.parse(String(row.answer)) } : {}),
});

/** 项目账本记录体：只有这几个字段进 body，其余是列。 */
type LedgerBody = Pick<ProjectLedgerRecord, 'ledgerId' | 'entries' | 'createdBy' | 'reviewedBy'>;

/** 项目账本 body 的规范化编码（与 PgPlatformStore 同口径）。 */
const encodeProjectLedger = (record: ProjectLedgerRecord): string =>
  canonical({
    ledgerId: record.ledgerId,
    entries: record.entries,
    createdBy: record.createdBy,
    ...(record.reviewedBy !== undefined ? { reviewedBy: record.reviewedBy } : {}),
  });

/** project_experience_ledgers 一行的解码。 */
const decodeLedgerRow = (row: PgRow): ProjectLedgerRecord => {
  const body = JSON.parse(String(row.body)) as LedgerBody;
  return {
    ledgerId: String(row.ledger_id),
    projectId: String(row.project_id),
    runId: String(row.run_id),
    inputRevision: String(row.input_revision),
    status: String(row.status) as ProjectLedgerState,
    version: Number(row.version),
    entries: body.entries ?? [],
    createdBy: String(row.created_by),
    ...(row.reviewed_by ? { reviewedBy: String(row.reviewed_by) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
};

const PLAN_STATUSES: readonly OrchestrationPlanStatus[] = ['ACTIVE', 'SUPERSEDED', 'CONSERVATIVE'];

/** 把行里的 status 收敛到封闭枚举；越界值显式报错。 */
const planStatusOf = (value: unknown): OrchestrationPlanStatus => {
  const text = String(value);
  const hit = PLAN_STATUSES.find((item) => item === text);
  if (hit === undefined) throw new Error(`ORCHESTRATION_PLAN_ROW_INVALID status=${text}`);
  return hit;
};

/** orchestration_plans 一行的解码，与 orchestration-plan-store 同口径。 */
const decodePlanRow = (row: PgRow): OrchestrationPlanRecord => ({
  workId: String(row.work_id),
  planId: String(row.plan_id),
  version: Number(row.version),
  parentVersion: nullableNumber(row.parent_version),
  scenarioId: String(row.scenario_id),
  triggerObservationRef: nullableText(row.trigger_observation_ref),
  changeReason: nullableText(row.change_reason),
  status: planStatusOf(row.status),
  digest: String(row.digest),
  document: String(row.document),
  createdAt: String(row.created_at),
});

/** 读已安装代次；没有栅栏行视为第 0 代。 */
const recoveryEpochOf = (conn: PgConnection): number => {
  const row = conn.prepare('SELECT installed_epoch FROM recovery_fence WHERE fence_id=1').get();
  return row ? Number(row.installed_epoch) : 0;
};

// ── attempt / 租约 ──────────────────────────────────────────────────────────

/** 插入一条启动尝试；主键重复由 UNIQUE 当场拒绝。 */
export function attemptInsert(conn: PgConnection, attempt: LaunchAttempt): void {
  conn.prepare(
    'INSERT INTO launch_attempts(launch_id,run_id,fencing_token,state,started_at,lease_owner,lease_expires_at,heartbeat_at,pid,process_identity,process_mode,executor_key,recovery_epoch) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    attempt.launchId,
    attempt.runId,
    attempt.fencingToken,
    attempt.state,
    attempt.startedAt,
    attempt.leaseOwner ?? null,
    attempt.leaseExpiresAt ?? null,
    attempt.heartbeatAt ?? null,
    attempt.pid ?? null,
    attempt.processIdentity ?? null,
    attempt.processMode ?? null,
    attempt.executorKey ?? null,
    recoveryEpochOf(conn),
  );
}

/** 记录真正运行该 launch 的宿主进程；身份不能只是一个可复用的 pid。 */
export function attemptSetProcess(conn: PgConnection, launchId: string, process: {
  pid?: number;
  identity?: string;
  mode?: 'in-process' | 'child-process';
  domainControlPath?: string;
}): void {
  conn.prepare('UPDATE launch_attempts SET pid=?, process_identity=?, process_mode=?, domain_control_path=? WHERE launch_id=?')
    .run(process.pid ?? null, process.identity ?? null, process.mode ?? null, process.domainControlPath ?? null, launchId);
}

/** 按 launch_id 取一条尝试；不存在返回 undefined。 */
export function attemptGet(conn: PgConnection, launchId: string): LaunchAttempt | undefined {
  const row = conn.prepare('SELECT * FROM launch_attempts WHERE launch_id=?').get(launchId);
  return row ? decodeAttempt(row) : undefined;
}

/** 推进尝试状态；终止态写 ended_at，非终止态清空。 */
export function attemptUpdate(conn: PgConnection, launchId: string, state: AttemptState, detail?: string): void {
  const terminal = state === 'SUCCEEDED' || state === 'FAILED' || state === 'CANCELLED' || state === 'UNKNOWN';
  conn.prepare('UPDATE launch_attempts SET state=?, ended_at=?, detail=? WHERE launch_id=?')
    .run(state, terminal ? new Date().toISOString() : null, detail ?? null, launchId);
}

/** 取得或替换在途 launch 的监督租约；返回是否命中一行。 */
export function attemptSetLease(conn: PgConnection, launchId: string, owner: string, expiresAt: string): boolean {
  const result = conn
    .prepare('UPDATE launch_attempts SET lease_owner=?, lease_expires_at=?, heartbeat_at=? WHERE launch_id=? RETURNING launch_id')
    .run(owner, expiresAt, new Date().toISOString(), launchId);
  return result.changes === 1;
}

/** 仅当租约仍归本 owner 且尝试在途时续期；被抢走/已过期的租约不静默续上。返回是否命中一行。 */
export function attemptHeartbeat(conn: PgConnection, launchId: string, owner: string, expiresAt: string): boolean {
  const result = conn
    .prepare(
      "UPDATE launch_attempts SET lease_expires_at=?, heartbeat_at=? WHERE launch_id=? AND lease_owner=? AND state IN ('STARTING','RUNNING') RETURNING launch_id",
    )
    .run(expiresAt, new Date().toISOString(), launchId, owner);
  return result.changes === 1;
}

/** 清空租约（保留尝试行）。 */
export function attemptClearLease(conn: PgConnection, launchId: string): void {
  conn.prepare('UPDATE launch_attempts SET lease_owner=NULL, lease_expires_at=NULL WHERE launch_id=?').run(launchId);
}

/** 记录「进程退出已证明」事实。 */
export function attemptSetExitProven(conn: PgConnection, launchId: string, proven: boolean): void {
  conn.prepare('UPDATE launch_attempts SET exit_proven=? WHERE launch_id=?').run(proven ? 1 : 0, launchId);
}

/** 读退出证明：没有行或列为 NULL 返回 null。 */
export function attemptExitProven(conn: PgConnection, launchId: string): boolean | null {
  const row = conn.prepare('SELECT exit_proven FROM launch_attempts WHERE launch_id=?').get(launchId);
  if (!row || row.exit_proven === null || row.exit_proven === undefined) return null;
  return Number(row.exit_proven) === 1;
}

/** 把某 run 所有在途尝试统一推进到给定状态。 */
export function attemptUpdateOpenByRun(conn: PgConnection, runId: string, state: AttemptState, detail: string): void {
  conn.prepare(
    "UPDATE launch_attempts SET state=?, ended_at=?, detail=? WHERE run_id=? AND (state='STARTING' OR state='RUNNING')",
  ).run(state, new Date().toISOString(), detail, runId);
}

/** 某 run 的全部尝试，按 started_at 升序。 */
export function attempts(conn: PgConnection, runId: string): LaunchAttempt[] {
  const rows = conn.prepare('SELECT * FROM launch_attempts WHERE run_id=? ORDER BY started_at').all(runId);
  return rows.map(decodeAttempt);
}

/** 租约已过期的在途 launch；时间列同为 ISO 文本，按字典序比较。 */
export function expiredAttempts(conn: PgConnection, now: string, limit = 100): LaunchAttempt[] {
  const rows = conn
    .prepare(
      "SELECT * FROM launch_attempts WHERE state IN ('STARTING','RUNNING') AND (lease_expires_at IS NULL OR lease_expires_at<=?) ORDER BY started_at LIMIT ?",
    )
    .all(now, limit);
  return rows.map(decodeAttempt);
}

/** 在途（STARTING/RUNNING）launch，按 started_at 升序。 */
export function openAttempts(conn: PgConnection, limit = 100): LaunchAttempt[] {
  const rows = conn
    .prepare("SELECT * FROM launch_attempts WHERE state IN ('STARTING','RUNNING') ORDER BY started_at LIMIT ?")
    .all(limit);
  return rows.map(decodeAttempt);
}

// ── 自治/编排 ──────────────────────────────────────────────────────────────

/** 某项目非终止 run 数（并发配额用）；聚合值统一 Number()。 */
export function activeRunCountForProject(conn: PgConnection, projectId: string): number {
  const row = conn
    .prepare(
      `SELECT COUNT(*) AS count FROM runs JOIN works ON runs.work_id=works.work_id
       WHERE works.project_id=? AND runs.state IN ('QUEUED','STARTING','RUNNING')`,
    )
    .get(projectId) as { count: unknown } | undefined;
  return Number(row?.count ?? 0);
}

/** 同 Work 准入：最多一条非终止且未对账的 Run。 */
export function activeRunForWork(conn: PgConnection, workId: string): RunRecord | undefined {
  const rows = conn
    .prepare(
      "SELECT * FROM runs WHERE work_id=? AND state IN ('QUEUED','STARTING','RUNNING','UNKNOWN') ORDER BY created_at",
    )
    .all(workId);
  return rows.map(decodeRun).find((run) => !run.reconciledAt);
}

/** 全部仍待回答的问题，最旧优先。 */
export function pendingInteractions(conn: PgConnection, limit = 200): InteractionRecord[] {
  const rows = conn
    .prepare("SELECT * FROM run_interactions WHERE state='PENDING' ORDER BY created_at ASC, interaction_id ASC LIMIT ?")
    .all(limit);
  return rows.map(decodeInteraction);
}

/** 全部待评审（REQUESTED）的评审，最旧优先。 */
export function openReviews(conn: PgConnection, limit = 200): ReviewRecord[] {
  return conn
    .prepare("SELECT body FROM delivery_reviews WHERE state='REQUESTED' ORDER BY created_at LIMIT ?")
    .all(limit)
    .map((row) => JSON.parse(String(row.body)) as ReviewRecord);
}

/** 读全局停止状态；没有行时返回全零值，不写库。 */
export function globalStopGet(conn: PgConnection): GlobalStopRecord {
  const row = conn.prepare('SELECT * FROM global_stop WHERE id=1').get();
  if (!row) {
    return { active: false, epoch: 0, triggeredBy: null, triggeredAt: null, releasedBy: null, releasedAt: null };
  }
  const confirmation = row.confirmation_by === null || row.confirmation_by === undefined
    ? undefined
    : String(row.confirmation_by);
  return {
    active: Number(row.active) === 1,
    epoch: Number(row.epoch),
    triggeredBy: nullableText(row.triggered_by),
    triggeredAt: nullableText(row.triggered_at),
    releasedBy: nullableText(row.released_by),
    releasedAt: nullableText(row.released_at),
    ...(confirmation === undefined ? {} : { confirmationBy: confirmation }),
  };
}

/** 读已安装的恢复栅栏；从未装过返回 undefined。 */
export function recoveryFenceRead(conn: PgConnection): RecoveryFenceState | undefined {
  const row = conn.prepare('SELECT * FROM recovery_fence WHERE fence_id=1').get();
  if (!row) return undefined;
  return {
    installedEpoch: Number(row.installed_epoch),
    phase: String(row.phase) as RecoveryFencePhase,
    installedAt: String(row.installed_at),
    actor: String(row.actor),
    ...(row.reason === null || row.reason === undefined ? {} : { reason: String(row.reason) }),
  };
}

/** 插入一版编排计划；主键 (plan_id, version) 重复由 UNIQUE 当场拒绝。 */
export function orchestrationPlanInsert(conn: PgConnection, record: OrchestrationPlanRecord): void {
  conn.prepare(
    `INSERT INTO orchestration_plans(work_id,plan_id,version,parent_version,scenario_id,trigger_observation_ref,change_reason,status,digest,document,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    record.workId, record.planId, record.version, record.parentVersion, record.scenarioId,
    record.triggerObservationRef, record.changeReason, record.status, record.digest, record.document,
    record.createdAt,
  );
}

/** 按 (plan_id, version) 取一版计划；不存在返回 undefined。 */
export function orchestrationPlanGet(conn: PgConnection, planId: string, version: number): OrchestrationPlanRecord | undefined {
  const row = conn.prepare('SELECT * FROM orchestration_plans WHERE plan_id=? AND version=?').get(planId, version);
  return row ? decodePlanRow(row) : undefined;
}

/** 某 work 当前参与调度的计划：status='ACTIVE' 中 version 最大的一条。 */
export function orchestrationPlanActive(conn: PgConnection, workId: string): OrchestrationPlanRecord | undefined {
  const row = conn
    .prepare("SELECT * FROM orchestration_plans WHERE work_id=? AND status='ACTIVE' ORDER BY version DESC LIMIT 1")
    .get(workId);
  return row ? decodePlanRow(row) : undefined;
}

/** 某 work 的全部计划版本，按 version 升序（同版本按 plan_id 稳定排序）。 */
export function orchestrationPlanList(conn: PgConnection, workId: string): OrchestrationPlanRecord[] {
  return conn
    .prepare('SELECT * FROM orchestration_plans WHERE work_id=? ORDER BY version, plan_id')
    .all(workId)
    .map(decodePlanRow);
}

/** 状态 CAS：仅当当前 status 等于 expected 时改为 status；返回是否改动一行。 */
export function orchestrationPlanStatusSet(
  conn: PgConnection,
  planId: string,
  version: number,
  status: OrchestrationPlanStatus,
  expected: OrchestrationPlanStatus,
): boolean {
  const result = conn
    .prepare('UPDATE orchestration_plans SET status=? WHERE plan_id=? AND version=? AND status=? RETURNING plan_id')
    .run(status, planId, version, expected);
  return result.changes === 1;
}

/** 某项目的全部经验账本，按 created_at 升序。 */
export function projectLedgersByProject(conn: PgConnection, projectId: string): ProjectLedgerRecord[] {
  return conn
    .prepare('SELECT * FROM project_experience_ledgers WHERE project_id=? ORDER BY created_at')
    .all(projectId)
    .map(decodeLedgerRow);
}

/** CAS 推进账本状态（OPEN→SEALED→REVIEWED）。expectedVersion 不匹配返回 null。 */
export function projectLedgerAdvance(
  conn: PgConnection,
  ledgerId: string,
  expectedVersion: number,
  next: { status: ProjectLedgerState; entries?: ProjectLedgerEntry[]; reviewedBy?: string; at: string },
): ProjectLedgerRecord | null {
  return conn.transaction(() => {
    const row = conn.prepare('SELECT * FROM project_experience_ledgers WHERE ledger_id=?').get(ledgerId);
    if (!row) return null;
    const current = decodeLedgerRow(row);
    if (current.version !== expectedVersion) return null;
    const updated: ProjectLedgerRecord = {
      ...current,
      status: next.status,
      version: current.version + 1,
      ...(next.entries !== undefined ? { entries: next.entries } : {}),
      ...(next.reviewedBy !== undefined ? { reviewedBy: next.reviewedBy } : {}),
      updatedAt: next.at,
    };
    const result = conn
      .prepare(
        `UPDATE project_experience_ledgers SET status=?, version=?, body=?, reviewed_by=?, updated_at=?
         WHERE ledger_id=? AND version=? RETURNING ledger_id`,
      )
      .run(
        updated.status, updated.version, encodeProjectLedger(updated),
        updated.reviewedBy ?? null, updated.updatedAt, ledgerId, expectedVersion,
      );
    return result.changes === 1 ? updated : null;
  });
}

// ── 全局停止 / 自主审计 / 退出证据 ─────────────────────────────────────────────

/** 存量库补 confirmation_by 列（与 SQLite 版 ensureConfirmationColumn 同口径）；列已有则不动，
 *  重复执行无副作用。新库的建表 DDL 不带该列，首次写入时按需补上。 */
const ensureConfirmationColumn = (conn: PgConnection): void => {
  const row = conn
    .prepare(
      "SELECT 1 AS present FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='global_stop' AND column_name='confirmation_by'",
    )
    .get();
  if (row === undefined) conn.exec('ALTER TABLE global_stop ADD COLUMN IF NOT EXISTS confirmation_by TEXT');
};

/** 对 id=1 做 UPSERT，覆盖整行状态；解除确认人非空时一并写入。
 *  不自带事务。副作用：可能补一列、插入或覆盖一行。 */
export function globalStopSet(conn: PgConnection, record: GlobalStopRecord): void {
  ensureConfirmationColumn(conn);
  conn.prepare(
    `INSERT INTO global_stop(id,active,epoch,triggered_by,triggered_at,released_by,released_at,confirmation_by)
     VALUES(1,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET active=excluded.active, epoch=excluded.epoch, triggered_by=excluded.triggered_by,
       triggered_at=excluded.triggered_at, released_by=excluded.released_by, released_at=excluded.released_at,
       confirmation_by=excluded.confirmation_by`,
  ).run(
    record.active ? 1 : 0, record.epoch, record.triggeredBy, record.triggeredAt, record.releasedBy, record.releasedAt,
    record.confirmationBy ?? null,
  );
}

/** 追加一条审计事实，返回该事实的 sequence：新写入时为库内新分配的号，event_id 已存在时
 *  不写第二行、返回既有行的 sequence（同一条事实重放幂等）。不自带事务。 */
export function autonomyAuditAppend(conn: PgConnection, record: AutonomyAuditRecord): number {
  const row = conn
    .prepare(
      `INSERT INTO autonomy_audit_events(event_id,trace_id,event_type,tenant_id,actor,action,autonomy_level,basis,outcome,at,document)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(event_id) DO NOTHING
       RETURNING sequence`,
    )
    .get(
      record.eventId, record.traceId, record.eventType, record.tenantId, record.actor, record.action,
      record.autonomyLevel, basisColumnText(record), record.outcome, record.at, record.document,
    );
  if (row !== undefined) return Number(row.sequence);
  const existing = conn
    .prepare('SELECT sequence FROM autonomy_audit_events WHERE event_id=?')
    .get(record.eventId);
  if (existing === undefined) throw new Error(`audit append lost the existing row for event_id=${record.eventId}`);
  return Number(existing.sequence);
}

/** 三态列解码：0→false、1→true、NULL→null；其余值视为脏行（BIGINT 回读为字符串）。 */
function triStateOf(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  if (number === 0) return false;
  if (number === 1) return true;
  throw new Error(`EXIT_EVIDENCE_ROW_INVALID process_tree_exited=${String(value)}`);
}

/** launch_exit_evidence 一行的解码；可空列如实给 null。 */
const decodeExitEvidenceRow = (row: PgRow): LaunchExitEvidenceRecord => ({
  launchId: String(row.launch_id),
  runId: String(row.run_id),
  exitScope: String(row.exit_scope),
  processTreeExited: triStateOf(row.process_tree_exited),
  evidenceRef: nullableText(row.evidence_ref),
  observedAt: String(row.observed_at),
});

/** 按 launch_id 读取一条退出证据；不存在返回 undefined。只读。 */
export function launchExitEvidenceGet(
  conn: PgConnection,
  launchId: string,
): LaunchExitEvidenceRecord | undefined {
  const row = conn.prepare('SELECT * FROM launch_exit_evidence WHERE launch_id=?').get(launchId);
  return row ? decodeExitEvidenceRow(row) : undefined;
}

/** 按 launch_id 做 UPSERT，覆盖整条证据；不自带事务。副作用：插入或覆盖一行。 */
export function launchExitEvidencePut(conn: PgConnection, record: LaunchExitEvidenceRecord): void {
  conn.prepare(
    `INSERT INTO launch_exit_evidence(launch_id,run_id,exit_scope,process_tree_exited,evidence_ref,observed_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(launch_id) DO UPDATE SET run_id=excluded.run_id, exit_scope=excluded.exit_scope,
       process_tree_exited=excluded.process_tree_exited, evidence_ref=excluded.evidence_ref,
       observed_at=excluded.observed_at`,
  ).run(
    record.launchId, record.runId, record.exitScope,
    record.processTreeExited === null ? null : record.processTreeExited ? 1 : 0,
    record.evidenceRef, record.observedAt,
  );
}

/** 某 Run 的全部退出证据，按 observed_at、launch_id 升序；没有返回空数组。只读。 */
export function launchExitEvidenceListByRun(conn: PgConnection, runId: string): LaunchExitEvidenceRecord[] {
  const rows = conn
    .prepare('SELECT * FROM launch_exit_evidence WHERE run_id=? ORDER BY observed_at, launch_id')
    .all(runId);
  return rows.map((row) => decodeExitEvidenceRow(row));
}

/** decision_packages 一行的解码；可空列如实给 null。 */
const decodeDecisionPackageRow = (row: PgRow): DecisionPackageRecord => ({
  packageId: String(row.package_id),
  runId: String(row.run_id),
  workId: nullableText(row.work_id),
  scenarioId: String(row.scenario_id),
  subject: String(row.subject),
  status: packageStatusOf(row.status),
  level: Number(row.level),
  validUntil: nullableText(row.valid_until),
  document: String(row.document),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const PACKAGE_STATUSES: readonly DecisionPackageStatus[] = [
  'PENDING', 'ESCALATED', 'DECIDED', 'EXPIRED', 'WITHDRAWN',
];

/** 把行里的 status 收敛到封闭枚举；越界值在这里显式报错而不是悄悄带出去。 */
function packageStatusOf(value: unknown): DecisionPackageStatus {
  const text = String(value);
  const hit = PACKAGE_STATUSES.find((item) => item === text);
  if (hit === undefined) throw new PlatformError('DECISION_PACKAGE_DOCUMENT_INVALID', `status=${text}`);
  return hit;
}

/** 全部未决（PENDING/ESCALATED）决定包，按 created_at、package_id 升序；没有返回空数组。只读。 */
export function decisionPackageListOpen(conn: PgConnection): DecisionPackageRecord[] {
  const rows = conn.prepare(
    "SELECT * FROM decision_packages WHERE status IN ('PENDING','ESCALATED') ORDER BY created_at, package_id",
  ).all();
  return rows.map((row) => decodeDecisionPackageRow(row));
}

/** autonomy_audit_events 一行的解码；可空列如实给 null。
 *  basis 列有值时才带上该键，旧记录（列为 NULL）保持既有行形状。 */
const decodeAuditRow = (row: PgRow): AutonomyAuditRow => ({
  sequence: Number(row.sequence),
  eventId: String(row.event_id),
  traceId: nullableText(row.trace_id),
  eventType: String(row.event_type),
  tenantId: nullableText(row.tenant_id),
  actor: nullableText(row.actor),
  action: nullableText(row.action),
  autonomyLevel: nullableText(row.autonomy_level),
  outcome: nullableText(row.outcome),
  at: String(row.at),
  document: String(row.document),
  ...(row.basis === null || row.basis === undefined ? {} : { basis: String(row.basis) }),
});

/** 按 event_id 读取一条审计事实；不存在返回 undefined。只读。 */
export function autonomyAuditGet(conn: PgConnection, eventId: string): AutonomyAuditRow | undefined {
  const row = conn.prepare('SELECT * FROM autonomy_audit_events WHERE event_id=?').get(eventId);
  return row ? decodeAuditRow(row) : undefined;
}

/** 等值筛选值：空串与纯空白按「未传」处理，返回 undefined 表示跳过该条件。 */
const filterValue = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === '' ? undefined : value;

/** 多值筛选：去掉空串与纯空白项后去重保序；空清单按「未传」处理。 */
const filterValues = (values: readonly string[] | undefined): string[] => {
  if (values === undefined) return [];
  return [...new Set(values.filter((value) => value.trim() !== ''))];
};

/** 校验分页参数：limit 必须是正整数，offset 若给出必须是非负整数；不合法抛 AUTONOMY_AUDIT_QUERY_INVALID。 */
const assertAuditPage = (query: AutonomyAuditQuery): void => {
  if (!Number.isSafeInteger(query.limit) || query.limit < 1) {
    throw new PlatformError('AUTONOMY_AUDIT_QUERY_INVALID', `limit=${String(query.limit)}`);
  }
  if (query.offset !== undefined && (!Number.isSafeInteger(query.offset) || query.offset < 0)) {
    throw new PlatformError('AUTONOMY_AUDIT_QUERY_INVALID', `offset=${String(query.offset)}`);
  }
};

/** 由过滤条件拼出 WHERE 子句与参数：条件全部下推到 SQL。 */
const buildAuditWhere = (
  query: AutonomyAuditQuery,
): { clause: string; values: Array<string | number> } => {
  const where: string[] = [];
  const values: Array<string | number> = [];
  const pushEquals = (column: string, value: string | undefined): void => {
    const filter = filterValue(value);
    if (filter === undefined) return;
    where.push(`${column}=?`);
    values.push(filter);
  };
  pushEquals('trace_id', query.traceId);
  pushEquals('event_type', query.eventType);
  const eventTypes = filterValues(query.eventTypes);
  if (eventTypes.length > 0) {
    where.push(`event_type IN (${eventTypes.map(() => '?').join(',')})`);
    values.push(...eventTypes);
  }
  pushEquals('tenant_id', query.tenantId);
  pushEquals('actor', query.actor);
  pushEquals('action', query.action);
  pushEquals('autonomy_level', query.autonomyLevel);
  pushEquals('basis', query.basis);
  const from = filterValue(query.from);
  if (from !== undefined) {
    where.push('at>=?');
    values.push(from);
  }
  const to = filterValue(query.to);
  if (to !== undefined) {
    where.push('at<=?');
    values.push(to);
  }
  return { clause: where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`, values };
};

/** 按可选条件（trace_id / event_type 或 eventTypes 多值 / tenant_id / actor / action /
 *  autonomy_level / basis 等值、at 闭区间）列出审计事实，按 sequence 倒序，最多 limit 条、
 *  可跳 offset 条；没有返回空数组。空串筛选等同未传；limit / offset 不合法抛
 *  AUTONOMY_AUDIT_QUERY_INVALID。 */
export function autonomyAuditList(conn: PgConnection, query: AutonomyAuditQuery): AutonomyAuditRow[] {
  assertAuditPage(query);
  const { clause, values } = buildAuditWhere(query);
  const rows = conn
    .prepare(`SELECT * FROM autonomy_audit_events${clause} ORDER BY sequence DESC LIMIT ? OFFSET ?`)
    .all(...values, query.limit, query.offset ?? 0);
  return rows.map((row) => decodeAuditRow(row));
}

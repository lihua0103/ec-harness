/** PostgreSQL 版「项目 / 工作区 / 审计 / 发布审批 / 模型治理 / 交互 / Run 辅助」读写：
 *  从 SQLite PlatformStore 逐个移植的独立函数，签名与 store.ts 同名方法一致。
 *
 *  与 SQLite 版的差异集中在：
 *  - `?` 占位符交给 PgConnection.prepare 里的 toPgPlaceholders 转换；
 *  - `ORDER BY rowid` 没有对应物：projects / project_workspaces 改用 body 里的 createdAt
 *    （插入时写入，排序口径与 rowid 等价）；
 *  - `json_extract(body,'$.a.b')` → `(body::jsonb)#>>'{a,b}'`；
 *  - 审批表的 revision 列在 PG 建表 DDL 里没有，首次写入前按需补列（information_schema 探测）；
 *  - BIGINT 列（sequence/revision/count）经驱动回读为字符串，解码处统一 Number()；
 *  - `result.changes` 由 PgConnection.run 换算行数（rowCount）。 */
import { appendApproval, currentApproval, currentApprovals, historyEnabled } from './approval-history.js';
import type { PgConnection } from '../pg-connection.js';
import { approvalRevisionOf, canonical } from '../../canonical.js';
import type {
  AppDefaultReleaseRecord, AuditEntry, InputBaselineRecord, InteractionRecord,
  InteractionState, ModelApprovalRecord, ModelHealthRecord, ModelHealthState,
  ProjectRecord, ReleaseApprovalRecord, ReleaseWithdrawalRecord, RunRecord, SpawnPermit, SpawnPermitState,
  WorkspaceRecord, WorkSessionBindingRecord,
} from '../../store.js';
import { PlatformError } from '../../registry.js';

/** 审计行的解码，口径与 store.ts 的 decodeAuditRow 一致。 */
const decodeAuditRow = (row: Record<string, unknown>): AuditEntry => ({
  sequence: Number(row.sequence),
  actor: String(row.actor),
  action: String(row.action),
  target: String(row.target),
  details: JSON.parse(String(row.details)),
  createdAt: String(row.created_at),
  ...(row.correlation_id ? { correlationId: String(row.correlation_id) } : {}),
});

/** 审批 body 的解码：存量 body 没有 revision 时补 1，不抛错。 */
const decodeApprovalBody = (body: string): ReleaseApprovalRecord => {
  const record = JSON.parse(body) as ReleaseApprovalRecord;
  return { ...record, revision: approvalRevisionOf(record) };
};

/** model_health 行的解码，口径与 store.ts 的 decodeModelHealth 一致。 */
const decodeModelHealth = (row: Record<string, unknown>): ModelHealthRecord => ({
  selectionId: String(row.selection_id),
  state: String(row.state) as ModelHealthState,
  ...(row.reason ? { reason: String(row.reason) } : {}),
  checkedAt: String(row.checked_at),
  ...(row.catalog_digest ? { catalogDigest: String(row.catalog_digest) } : {}),
  revision: Number(row.revision),
});

/** run_interactions 行的解码，口径与 store.ts 的 interactionRow 一致。 */
const decodeInteraction = (row: Record<string, unknown>): InteractionRecord => ({
  interactionId: String(row.interaction_id),
  runId: String(row.run_id),
  sessionId: String(row.session_id),
  requestId: String(row.request_id),
  kind: 'user-question',
  body: JSON.parse(String(row.body)),
  state: String(row.state) as InteractionState,
  createdAt: String(row.created_at),
  ...(row.resolved_at ? { resolvedAt: String(row.resolved_at) } : {}),
  ...(row.answer !== null && row.answer !== undefined ? { answer: JSON.parse(String(row.answer)) } : {}),
});

/** runs 一行的解码，口径与 PlatformStore.decodeRun 一致（body 为主，列为覆盖）。 */
const decodeRun = (row: Record<string, unknown>): RunRecord => {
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

/** 存量库补 revision 列；列已有则不动，重复执行无副作用（替代 PRAGMA table_info 探测）。 */
const ensureApprovalRevisionColumn = (conn: PgConnection): void => {
  const hit = conn
    .prepare(
      "SELECT 1 AS hit FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='release_approvals' AND column_name='revision'",
    )
    .get();
  if (!hit) conn.exec('ALTER TABLE release_approvals ADD COLUMN revision BIGINT NOT NULL DEFAULT 1');
};

// ── 项目 / 工作区 ────────────────────────────────────────────────────────────

export function projectGet(conn: PgConnection, projectId: string): ProjectRecord | undefined {
  const row = conn.prepare('SELECT body FROM projects WHERE project_id=?').get(projectId);
  return row ? (JSON.parse(String(row.body)) as ProjectRecord) : undefined;
}

/** rowid 无对应物：按 body 里的 createdAt 倒序，与 SQLite 的插入序倒序等价。 */
export function projectList(conn: PgConnection): ProjectRecord[] {
  return conn
    .prepare("SELECT body FROM projects ORDER BY (body::jsonb)->>'createdAt' DESC")
    .all()
    .map((row) => JSON.parse(String(row.body)) as ProjectRecord);
}

export function projectInsert(conn: PgConnection, project: ProjectRecord): void {
  conn.prepare('INSERT INTO projects(project_id,body) VALUES(?,?)').run(project.projectId, canonical(project));
}

export function workspaceGet(conn: PgConnection, workspaceId: string): WorkspaceRecord | undefined {
  const row = conn.prepare('SELECT body FROM project_workspaces WHERE workspace_id=?').get(workspaceId);
  return row ? (JSON.parse(String(row.body)) as WorkspaceRecord) : undefined;
}

/** rowid 无对应物：按 body 里的 createdAt 正序，与 SQLite 的插入序等价。 */
export function workspaceList(conn: PgConnection, projectId: string): WorkspaceRecord[] {
  return conn
    .prepare("SELECT body FROM project_workspaces WHERE project_id=? ORDER BY (body::jsonb)->>'createdAt'")
    .all(projectId)
    .map((row) => JSON.parse(String(row.body)) as WorkspaceRecord);
}

export function workspaceInsert(conn: PgConnection, workspace: WorkspaceRecord): void {
  conn
    .prepare('INSERT INTO project_workspaces(workspace_id,project_id,directory,body) VALUES(?,?,?,?)')
    .run(workspace.workspaceId, workspace.projectId, workspace.directory, canonical(workspace));
}

// ── 审计 ────────────────────────────────────────────────────────────────────

/** 服务级审计 action：目标是发布/应用级主键（如 releaseId），不在 owners 资源集里，
 *  按 details 里的 orgId 划租户（缺省 legacy 口径，与 release_withdrawals 同一归一）；
 *  未设租户上下文（单机构部署）时只放行无租户行。 */
const SERVICE_LEVEL_AUDIT_ACTIONS = [
  'RELEASE_WITHDRAWAL_INTENT',
  'RELEASE_WITHDRAWAL_REJECTED',
  'RELEASE_WITHDRAWAL_WATERMARK_PENDING',
  'RELEASE_WITHDRAWAL_WATERMARK_BACKFILLED',
] as const;

/** 先由资源主键还原项目，再排序、计数或分页。没有项目或目标有歧义的事件只供全域审计。
 *  不使用可由调用方填写的审计详情推断归属。导出与列表共用同一组可见行。 */
export function projectAuditRows(
  conn: PgConnection, projectIds: readonly string[],
  query: { offset: number; limit: number; target?: string; action?: string } | { target?: string; after: number; limit: number },
): { items: AuditEntry[]; total: number } {
  if (!projectIds.length) return { items: [], total: 0 };
  const projects = JSON.stringify(projectIds);
  const scope = `WITH run_projects AS (
      SELECT r.run_id, r.work_id, w.project_id FROM runs r JOIN works w ON r.work_id=w.work_id
      WHERE COALESCE(r.body::jsonb #>> '{workspace,projectId}',w.project_id)=w.project_id
        AND COALESCE(r.body::jsonb #>> '{knowledge,projectId}',w.project_id)=w.project_id
    ), owners(target,project_id) AS (
      SELECT project_id,project_id FROM projects
      UNION ALL SELECT workspace_id,project_id FROM project_workspaces
      UNION ALL SELECT work_id,project_id FROM works
      UNION ALL SELECT run_id,project_id FROM run_projects
      UNION ALL SELECT review_id,r.project_id FROM delivery_reviews JOIN run_projects r USING(run_id)
      UNION ALL SELECT correction_id,r.project_id FROM run_corrections JOIN run_projects r USING(run_id)
      UNION ALL SELECT package_id,r.project_id FROM delivery_packages JOIN run_projects r USING(run_id,work_id)
    ), visible AS (
      SELECT target FROM owners GROUP BY target
      HAVING count(*)=1 AND min(project_id) IN (SELECT jsonb_array_elements_text(?::jsonb))
      UNION
      SELECT target FROM audit_events
      WHERE action IN ('${SERVICE_LEVEL_AUDIT_ACTIONS.join("','")}')
        AND COALESCE(details::jsonb->>'orgId','legacy')
          = COALESCE(current_setting('app.org_id', true), 'legacy')
    )`;
  const source = ' FROM audit_events a JOIN visible USING(target)';
  if ('offset' in query) {
    const where = source + ' WHERE TRUE' + (query.target ? ' AND a.target=?' : '') + (query.action ? ' AND a.action=?' : '');
    const args = [projects, ...(query.target ? [query.target] : []), ...(query.action ? [query.action] : [])];
    const rows = conn.prepare(scope + ' SELECT a.*' + where + ' ORDER BY a.sequence DESC LIMIT ? OFFSET ?')
      .all(...args, query.limit, query.offset);
    const count = conn.prepare(scope + ' SELECT COUNT(*) AS n' + where).get(...args);
    return { items: rows.map(decodeAuditRow), total: Number(count?.n ?? 0) };
  }
  const clause = query.target === undefined ? '' : ' AND a.target=?';
  const rows = conn.prepare(scope + ' SELECT a.*' + source + ' WHERE a.sequence>?' + clause +
    ' ORDER BY a.sequence ASC LIMIT ?')
    .all(projects, query.after, ...(query.target === undefined ? [] : [query.target]), query.limit);
  return { items: rows.map(decodeAuditRow), total: rows.length };
}

export function auditRowsForTarget(conn: PgConnection, target: string, limit = 1000): AuditEntry[] {
  const rows = conn
    .prepare('SELECT * FROM audit_events WHERE target=? ORDER BY sequence ASC LIMIT ?')
    .all(target, limit) as Array<Record<string, unknown>>;
  return rows.map(decodeAuditRow);
}

/** 按 action 读审计行（sequence 升序）：撤回水位对账从 RELEASE_WITHDRAWAL_WATERMARK_PENDING
 *  行取持久候选队列用。只读。 */
export function auditRowsByAction(conn: PgConnection, action: string, limit = 1000): AuditEntry[] {
  const rows = conn
    .prepare('SELECT * FROM audit_events WHERE action=? ORDER BY sequence ASC LIMIT ?')
    .all(action, limit) as Array<Record<string, unknown>>;
  return rows.map(decodeAuditRow);
}

/** 从全量审计中仅加载未补记的撤回，不受首屏条数或已完成记录数影响。 */
export function pendingWithdrawalRows(conn: PgConnection): AuditEntry[] {
  return conn.prepare(`SELECT p.* FROM audit_events p
    WHERE p.action='RELEASE_WITHDRAWAL_WATERMARK_PENDING'
    AND NOT EXISTS (SELECT 1 FROM audit_events b WHERE b.action='RELEASE_WITHDRAWAL_WATERMARK_BACKFILLED'
      AND b.details::jsonb->>'pendingSequence'=p.sequence::text)
    ORDER BY p.sequence`).all().map(decodeAuditRow);
}

/** 仅统计尚未落水位、尚未明确拒绝、且不在旧补记队列中的未决意图。 */
export function uncertainWithdrawalCount(conn: PgConnection): number {
  const row = conn.prepare(`SELECT count(DISTINCT (e.target,e.details::jsonb->>'orgId',e.details::jsonb->>'region')) AS n
    FROM audit_events e WHERE e.action='RELEASE_WITHDRAWAL_INTENT'
    AND NOT EXISTS (SELECT 1 FROM release_withdrawals w WHERE w.release_id=e.target
      AND w.org_id=COALESCE(e.details::jsonb->>'orgId','legacy') AND w.region=COALESCE(e.details::jsonb->>'region',''))
    AND NOT EXISTS (SELECT 1 FROM audit_events r WHERE r.target=e.target AND (
      (r.action='RELEASE_WITHDRAWAL_REJECTED' AND r.details::jsonb->>'intentId'=e.details::jsonb->>'intentId')
      OR (r.action='RELEASE_WITHDRAWAL_WATERMARK_PENDING' AND r.details::jsonb->>'orgId' IS NOT DISTINCT FROM e.details::jsonb->>'orgId'
      AND r.details::jsonb->>'region' IS NOT DISTINCT FROM e.details::jsonb->>'region')))`).get();
  return Number(row?.n ?? 0);
}

// ── 默认发布指针 ────────────────────────────────────────────────────────────

export function defaultReleaseGet(conn: PgConnection, appId: string): AppDefaultReleaseRecord | undefined {
  const row = conn.prepare('SELECT * FROM app_default_releases WHERE app_id=?').get(appId) as
    | Record<string, unknown>
    | undefined;
  return row
    ? {
        appId: String(row.app_id),
        appVersion: String(row.app_version),
        releaseDigest: String(row.release_digest),
        revision: Number(row.revision),
        updatedBy: String(row.updated_by),
        updatedAt: String(row.updated_at),
      }
    : undefined;
}

export function defaultReleaseList(conn: PgConnection): AppDefaultReleaseRecord[] {
  const rows = conn.prepare('SELECT * FROM app_default_releases ORDER BY app_id').all() as Array<
    Record<string, unknown>
  >;
  return rows.map((row) => ({
    appId: String(row.app_id),
    appVersion: String(row.app_version),
    releaseDigest: String(row.release_digest),
    revision: Number(row.revision),
    updatedBy: String(row.updated_by),
    updatedAt: String(row.updated_at),
  }));
}

/** CAS 写默认指针；`expectedRevision: null` 表示要求尚无记录，数字表示要求修订号相等。
 *  与 SQLite 版一样在事务里做读-比-写（内层调用走 SAVEPOINT）。 */
export function defaultReleaseSet(
  conn: PgConnection,
  appId: string,
  appVersion: string,
  releaseDigest: string,
  updatedBy: string,
  updatedAt: string,
  expectedRevision: number | null,
): AppDefaultReleaseRecord | null {
  return conn.transaction(() => {
    const current = defaultReleaseGet(conn, appId);
    if (current) {
      if (expectedRevision === null || current.revision !== expectedRevision) return null;
      const result = conn
        .prepare(
          `UPDATE app_default_releases SET app_version=?, release_digest=?, revision=revision+1,
         updated_by=?, updated_at=? WHERE app_id=? AND revision=?`,
        )
        .run(appVersion, releaseDigest, updatedBy, updatedAt, appId, expectedRevision);
      if (Number(result.changes) !== 1) return null;
    } else {
      if (expectedRevision !== null) return null;
      conn
        .prepare(
          'INSERT INTO app_default_releases(app_id,app_version,release_digest,revision,updated_by,updated_at) VALUES(?,?,?,1,?,?)',
        )
        .run(appId, appVersion, releaseDigest, updatedBy, updatedAt);
    }
    return defaultReleaseGet(conn, appId) ?? null;
  });
}

// ── 模型偏好 ────────────────────────────────────────────────────────────────

export function modelPreferenceGet(
  conn: PgConnection,
  actorId: string,
): { selectionId: string; updatedAt: string } | undefined {
  const row = conn
    .prepare('SELECT selection_id, updated_at FROM model_preferences WHERE actor_id=?')
    .get(actorId) as { selection_id: string; updated_at: string } | undefined;
  return row ? { selectionId: row.selection_id, updatedAt: row.updated_at } : undefined;
}

export function modelPreferenceSet(
  conn: PgConnection,
  actorId: string,
  selectionId: string,
  updatedAt: string,
): void {
  conn
    .prepare(
      `INSERT INTO model_preferences(actor_id,selection_id,updated_at) VALUES(?,?,?)
         ON CONFLICT(actor_id) DO UPDATE SET selection_id=excluded.selection_id, updated_at=excluded.updated_at`,
    )
    .run(actorId, selectionId, updatedAt);
}

// ── Run 辅助 ────────────────────────────────────────────────────────────────

/** 在创建事务内把幂等键写入列与记录体，使唯一约束与读出的 Run 记录一致。 */
export function runAttachIdempotencyKey(conn: PgConnection, runId: string, idempotencyKey: string): void {
  const row = conn.prepare('SELECT * FROM runs WHERE run_id=?').get(runId);
  if (!row) throw new Error('RUN_NOT_FOUND');
  const next: RunRecord = { ...decodeRun(row), idempotencyKey };
  const update = conn
    .prepare('UPDATE runs SET idempotency_key=?, body=? WHERE run_id=?')
    .run(idempotencyKey, canonical(next), runId);
  if (Number(update.changes) !== 1) throw new Error('RUN_NOT_FOUND');
}

export function runsForWork(
  conn: PgConnection,
  workId: string,
  offset: number,
  limit: number,
): { items: RunRecord[]; total: number } {
  const rows = conn
    .prepare('SELECT * FROM runs WHERE work_id=? ORDER BY created_at DESC, run_id LIMIT ? OFFSET ?')
    .all(workId, limit, offset) as Array<Record<string, unknown>>;
  const total = Number(
    (conn.prepare('SELECT COUNT(*) AS count FROM runs WHERE work_id=?').get(workId) as { count: unknown }).count,
  );
  return { total, items: rows.map(decodeRun) };
}

/** 发布撤回影响面（T06）：绑定该发布的 Run 待复核清单（不重写运行事实）。 */
export function runsBoundToRelease(conn: PgConnection, releaseId: string): string[] {
  return conn
    .prepare(
      "SELECT run_id FROM runs WHERE (body::jsonb)#>>'{knowledge,release,releaseId}'=? ORDER BY created_at DESC LIMIT 500",
    )
    .all(releaseId)
    .map((row) => String(row.run_id));
}

/** 发布撤回水位的租户口径归一（R2）：org/region 缺省按 legacy/''（无租户遗留行与新库列默认一致）。 */
const withdrawalScope = (orgId: string | undefined, region: string | undefined): [string, string] => [
  orgId ?? 'legacy',
  region ?? '',
];

/** 尚无水位行时也锁定同一租户发布键，避免先查无行、撤回提交、再登记送出的空隙。
 *  只在短事务内获取，不跨知识服务网络请求持锁。 */
export function lockWithdrawal(conn: PgConnection, orgId: string | undefined, region: string | undefined, releaseId: string): void {
  const key = JSON.stringify(['withdrawal', ...withdrawalScope(orgId, region), releaseId]);
  const lock = conn.prepare('SELECT pg_try_advisory_xact_lock(hashtextextended(?,0)) AS held').get(key);
  if (lock?.held !== true) throw new PlatformError('DELIVERY_RELEASE_BUSY');
}

/** 发布撤回水位（FAL-10）：撤回时按 (org,region,release) 落一行；重复撤回覆盖时刻与原因，
 *  不产生第二行。跨 org 同 releaseId 各占一行，互不串扰。 */
export function releaseWithdrawalUpsert(
  conn: PgConnection,
  orgId: string | undefined,
  region: string | undefined,
  releaseId: string,
  withdrawnAt: string,
  reason?: string,
): void {
  const [org, reg] = withdrawalScope(orgId, region);
  lockWithdrawal(conn, orgId, region, releaseId);
  conn
    .prepare(
      'INSERT INTO release_withdrawals(org_id,region,release_id,withdrawn_at,reason) VALUES(?,?,?,?,?) ON CONFLICT (org_id,region,release_id) DO UPDATE SET withdrawn_at=excluded.withdrawn_at, reason=excluded.reason',
    )
    .run(org, reg, releaseId, withdrawnAt, reason ?? null);
}

/** 读一条发布撤回水位（按租户范围精确匹配）；没有撤回记录返回 undefined。只读。 */
export function releaseWithdrawalGet(
  conn: PgConnection,
  orgId: string | undefined,
  region: string | undefined,
  releaseId: string,
): ReleaseWithdrawalRecord | undefined {
  const [org, reg] = withdrawalScope(orgId, region);
  const row = conn
    .prepare('SELECT release_id, withdrawn_at, reason FROM release_withdrawals WHERE org_id=? AND region=? AND release_id=?')
    .get(org, reg, releaseId) as { release_id: string; withdrawn_at: string; reason: string | null } | undefined;
  if (row === undefined) return undefined;
  return {
    releaseId: String(row.release_id),
    withdrawnAt: String(row.withdrawn_at),
    ...(row.reason === null ? {} : { reason: String(row.reason) }),
  };
}

/** 仅供交付事务使用。兼容升级前未补记的旧审计，权威响应未明的撤回意图也必须保持阻断。 */
export function releaseWithdrawalGetForUpdate(
  conn: PgConnection,
  orgId: string | undefined,
  region: string | undefined,
  releaseId: string,
): ReleaseWithdrawalRecord | undefined {
  const [org, reg] = withdrawalScope(orgId, region);
  lockWithdrawal(conn, orgId, region, releaseId);
  const row = conn
    .prepare('SELECT release_id, withdrawn_at, reason FROM release_withdrawals WHERE org_id=? AND region=? AND release_id=? FOR UPDATE')
    .get(org, reg, releaseId) as { release_id: string; withdrawn_at: string; reason: string | null } | undefined;
  if (row === undefined) {
    const unresolved = conn.prepare(`SELECT 1 FROM audit_events e
      WHERE e.target=? AND e.action IN ('RELEASE_WITHDRAWAL_WATERMARK_PENDING','RELEASE_WITHDRAWAL_INTENT')
      AND COALESCE(e.details::jsonb->>'orgId','legacy')=? AND COALESCE(e.details::jsonb->>'region','')=?
      AND NOT EXISTS (SELECT 1 FROM audit_events r WHERE r.action='RELEASE_WITHDRAWAL_REJECTED'
        AND r.target=e.target AND r.details::jsonb->>'intentId'=e.details::jsonb->>'intentId')
      LIMIT 1`).get(releaseId, org, reg);
    if (unresolved) throw new PlatformError('DELIVERY_RELEASE_WITHDRAWN', releaseId);
    return undefined;
  }
  return {
    releaseId: String(row.release_id),
    withdrawnAt: String(row.withdrawn_at),
    ...(row.reason === null ? {} : { reason: String(row.reason) }),
  };
}

/** 列一个 org 的全部撤回水位（跨 region）；对账与巡检读口。只读。 */
export function releaseWithdrawalListByOrg(
  conn: PgConnection,
  orgId: string | undefined,
): Array<ReleaseWithdrawalRecord & { region: string }> {
  const [org] = withdrawalScope(orgId, undefined);
  return (conn
    .prepare('SELECT region, release_id, withdrawn_at, reason FROM release_withdrawals WHERE org_id=? ORDER BY region, release_id')
    .all(org) as Array<Record<string, unknown>>).map((row) => ({
    releaseId: String(row.release_id),
    withdrawnAt: String(row.withdrawn_at),
    region: String(row.region),
    ...(row.reason === null || row.reason === undefined ? {} : { reason: String(row.reason) }),
  }));
}

// ── 交互 ────────────────────────────────────────────────────────────────────

export function interactionInsert(conn: PgConnection, record: InteractionRecord): void {
  conn
    .prepare(
      'INSERT INTO run_interactions(interaction_id,run_id,session_id,request_id,kind,body,state,created_at) VALUES(?,?,?,?,?,?,?,?)',
    )
    .run(
      record.interactionId,
      record.runId,
      record.sessionId,
      record.requestId,
      record.kind,
      JSON.stringify(record.body),
      record.state,
      record.createdAt,
    );
}

export function interactionGet(conn: PgConnection, interactionId: string): InteractionRecord | null {
  const row = conn.prepare('SELECT * FROM run_interactions WHERE interaction_id=?').get(interactionId) as
    | Record<string, unknown>
    | undefined;
  return row ? decodeInteraction(row) : null;
}

export function interactionsForRun(conn: PgConnection, runId: string): InteractionRecord[] {
  const rows = conn
    .prepare('SELECT * FROM run_interactions WHERE run_id=? ORDER BY created_at ASC, interaction_id ASC')
    .all(runId) as Array<Record<string, unknown>>;
  return rows.map(decodeInteraction);
}

/** CAS：只有 PENDING 的交互能被回答或作废；返回本次调用是否成功。 */
export function interactionResolve(
  conn: PgConnection,
  interactionId: string,
  state: InteractionState,
  answer: unknown,
): boolean {
  const result = conn
    .prepare("UPDATE run_interactions SET state=?, answer=?, resolved_at=? WHERE interaction_id=? AND state='PENDING'")
    .run(
      state,
      answer === null || answer === undefined ? null : JSON.stringify(answer),
      new Date().toISOString(),
      interactionId,
    );
  return Number(result.changes) === 1;
}

// ── 发布审批 ────────────────────────────────────────────────────────────────

export function approvalGet(
  conn: PgConnection,
  appId: string,
  appVersion: string,
): ReleaseApprovalRecord | undefined {
  if (historyEnabled(conn)) {
    const body = currentApproval(conn, 'release', appId, appVersion);
    return body === undefined ? undefined : decodeApprovalBody(body);
  }
  const row = conn
    .prepare('SELECT body FROM release_approvals WHERE app_id=? AND app_version=?')
    .get(appId, appVersion) as { body: string } | undefined;
  return row ? decodeApprovalBody(row.body) : undefined;
}

export function approvalList(conn: PgConnection): ReleaseApprovalRecord[] {
  if (historyEnabled(conn)) return currentApprovals(conn, 'release').map(decodeApprovalBody);
  return conn
    .prepare('SELECT body FROM release_approvals ORDER BY created_at DESC')
    .all()
    .map((row) => decodeApprovalBody(String(row.body)));
}

/** 写入一条发布审批：不传 expectedRevision 则整条 UPSERT；null 要求新建；数字按修订号 CAS。
 *  比对不符一律抛 APP_APPROVAL_REVISION_STALE 且零写入。不自带事务。 */
export function approvalPut(
  conn: PgConnection,
  record: ReleaseApprovalRecord,
  expectedRevision?: number | null,
): void {
  if (historyEnabled(conn)) return appendApproval(conn, record, expectedRevision);
  ensureApprovalRevisionColumn(conn);
  const current = approvalGet(conn, record.appId, record.appVersion);
  if (expectedRevision === undefined) {
    conn
      .prepare(
        `INSERT INTO release_approvals(app_id,app_version,approval_id,release_digest,state,body,created_at,updated_at,revision)
           VALUES(?,?,?,?,?,?,?,?,?)
           ON CONFLICT(app_id,app_version) DO UPDATE SET
             approval_id=excluded.approval_id,
             release_digest=excluded.release_digest,
             state=excluded.state,
             body=excluded.body,
             updated_at=excluded.updated_at,
             revision=excluded.revision`,
      )
      .run(
        record.appId,
        record.appVersion,
        record.approvalId,
        record.releaseDigest,
        record.state,
        canonical(record),
        record.approvedAt,
        record.revokedAt ?? record.approvedAt,
        approvalRevisionOf(record),
      );
    return;
  }
  if (expectedRevision === null) {
    if (current !== undefined) {
      throw new PlatformError(
        'APP_APPROVAL_REVISION_STALE',
        `审批 ${record.appId}@${record.appVersion} 已存在：期望新建，实际修订号 ${String(approvalRevisionOf(current))}`,
      );
    }
    const next: ReleaseApprovalRecord = { ...record, revision: 1 };
    const result = conn
      .prepare(
        `INSERT INTO release_approvals(app_id,app_version,approval_id,release_digest,state,body,created_at,updated_at,revision)
           VALUES(?,?,?,?,?,?,?,?,?)
           ON CONFLICT(app_id,app_version) DO NOTHING`,
      )
      .run(
        next.appId,
        next.appVersion,
        next.approvalId,
        next.releaseDigest,
        next.state,
        canonical(next),
        next.approvedAt,
        next.revokedAt ?? next.approvedAt,
        next.revision,
      );
    if (Number(result.changes) !== 1) {
      throw new PlatformError(
        'APP_APPROVAL_REVISION_STALE',
        `审批 ${record.appId}@${record.appVersion} 已存在：期望新建，实际修订号 ${String(
          approvalRevisionOf(approvalGet(conn, record.appId, record.appVersion) ?? next),
        )}`,
      );
    }
    return;
  }
  const actual = current === undefined ? undefined : approvalRevisionOf(current);
  if (actual !== expectedRevision) {
    throw new PlatformError(
      'APP_APPROVAL_REVISION_STALE',
      `审批 ${record.appId}@${record.appVersion} 修订号不符：期望 ${String(expectedRevision)}，实际 ${String(actual)}`,
    );
  }
  const next: ReleaseApprovalRecord = { ...record, revision: expectedRevision + 1 };
  // 条件更新带 revision 护栏：并发写已推进修订号时本写零命中、显式报 stale，不覆盖先提交者。
  const result = conn
    .prepare(
      `UPDATE release_approvals SET approval_id=?, release_digest=?, state=?, body=?, updated_at=?, revision=?
         WHERE app_id=? AND app_version=? AND revision=?`,
    )
    .run(
      next.approvalId,
      next.releaseDigest,
      next.state,
      canonical(next),
      next.revokedAt ?? next.approvedAt,
      next.revision,
      next.appId,
      next.appVersion,
      expectedRevision,
    );
  if (Number(result.changes) !== 1) {
    throw new PlatformError(
      'APP_APPROVAL_REVISION_STALE',
      `审批 ${record.appId}@${record.appVersion} 修订号不符：期望 ${String(expectedRevision)}，实际 ${String(
        approvalRevisionOf(approvalGet(conn, record.appId, record.appVersion) ?? next),
      )}`,
    );
  }
}

// ── 模型审批 ────────────────────────────────────────────────────────────────

export function modelApprovalGet(conn: PgConnection, selectionId: string): ModelApprovalRecord | undefined {
  if (historyEnabled(conn)) {
    const body = currentApproval(conn, 'model', selectionId);
    return body === undefined ? undefined : JSON.parse(body) as ModelApprovalRecord;
  }
  const row = conn.prepare('SELECT body FROM model_approvals WHERE selection_id=?').get(selectionId) as
    | { body: string }
    | undefined;
  return row ? (JSON.parse(row.body) as ModelApprovalRecord) : undefined;
}

export function modelApprovalList(conn: PgConnection): ModelApprovalRecord[] {
  if (historyEnabled(conn)) return currentApprovals(conn, 'model').map(body => JSON.parse(body) as ModelApprovalRecord);
  return conn
    .prepare('SELECT body FROM model_approvals ORDER BY created_at DESC')
    .all()
    .map((row) => JSON.parse(String(row.body)) as ModelApprovalRecord);
}

export function modelApprovalPut(conn: PgConnection, record: ModelApprovalRecord): void {
  if (historyEnabled(conn)) return appendApproval(conn, record);
  conn
    .prepare(
      `INSERT INTO model_approvals(selection_id,approval_id,state,body,created_at,updated_at)
         VALUES(?,?,?,?,?,?)
         ON CONFLICT(selection_id) DO UPDATE SET
           approval_id=excluded.approval_id,
           state=excluded.state,
           body=excluded.body,
           updated_at=excluded.updated_at`,
    )
    .run(
      record.selectionId,
      record.approvalId,
      record.state,
      canonical(record),
      record.approvedAt,
      record.revokedAt ?? record.approvedAt,
    );
}

// ── 模型健康事实 ────────────────────────────────────────────────────────────

export function modelHealthGet(conn: PgConnection, selectionId: string): ModelHealthRecord | undefined {
  const row = conn.prepare('SELECT * FROM model_health WHERE selection_id=?').get(selectionId) as
    | Record<string, unknown>
    | undefined;
  return row ? decodeModelHealth(row) : undefined;
}

export function modelHealthList(conn: PgConnection): ModelHealthRecord[] {
  const rows = conn.prepare('SELECT * FROM model_health ORDER BY selection_id').all() as Array<
    Record<string, unknown>
  >;
  return rows.map(decodeModelHealth);
}

export function modelHealthPut(conn: PgConnection, record: ModelHealthRecord): void {
  conn
    .prepare(
      `INSERT INTO model_health(selection_id,state,reason,checked_at,catalog_digest,revision) VALUES(?,?,?,?,?,?)
         ON CONFLICT(selection_id) DO UPDATE SET
           state=excluded.state,
           reason=excluded.reason,
           checked_at=excluded.checked_at,
           catalog_digest=excluded.catalog_digest,
           revision=excluded.revision`,
    )
    .run(
      record.selectionId,
      record.state,
      record.reason ?? null,
      record.checkedAt,
      record.catalogDigest ?? null,
      record.revision,
    );
}

// ── 输入基线（T07，只追加） ─────────────────────────────────────────────────

/** 按 revision 升序读回某个 Work 的基线历史，口径与 store.ts 的同名方法一致。 */
export function baselinesForWork(conn: PgConnection, workId: string): InputBaselineRecord[] {
  const rows = conn.prepare('SELECT body FROM input_baselines WHERE work_id=? ORDER BY revision').all(workId) as Array<
    Record<string, unknown>
  >;
  return rows.map((row) => JSON.parse(String(row.body)) as InputBaselineRecord);
}

export function baselineInsert(conn: PgConnection, baseline: InputBaselineRecord): void {
  conn
    .prepare('INSERT INTO input_baselines(baseline_id,work_id,revision,body,created_at) VALUES(?,?,?,?,?)')
    .run(baseline.baselineId, baseline.workId, baseline.revision, canonical(baseline), baseline.createdAt);
}

// ── 零散方法（spawn permit / attempt / binding / baseline / outbox / knowledge usage） ──

/** spawn_permits 行的解码，口径与 store.ts 的 decodeSpawnPermit 一致。 */
const decodeSpawnPermit = (row: Record<string, unknown>): SpawnPermit => ({
  permitId: String(row.permit_id),
  runId: String(row.run_id),
  launchId: String(row.launch_id),
  fencingToken: Number(row.fencing_token),
  state: String(row.state) as SpawnPermitState,
  grantedAt: String(row.granted_at),
  ...(row.consumed_at ? { consumedAt: String(row.consumed_at) } : {}),
  ...(row.ended_at ? { endedAt: String(row.ended_at) } : {}),
  ...(row.reason ? { reason: String(row.reason) } : {}),
});

/** 仍占用许可的启动账本条目（GRANTED/CONSUMED），按授予时间升序；对账只依据这个账本。 */
export function spawnPermitsOpen(conn: PgConnection): SpawnPermit[] {
  return (conn
    .prepare("SELECT * FROM spawn_permits WHERE state IN ('GRANTED','CONSUMED') ORDER BY granted_at")
    .all() as Array<Record<string, unknown>>).map(decodeSpawnPermit);
}

/** A2：把监管控制文件路径写进启动尝试，供跨重启读证据；缺行抛 LAUNCH_ATTEMPT_NOT_FOUND。 */
export function attemptSetDomain(conn: PgConnection, launchId: string, domainControlPath: string): void {
  const result = conn
    .prepare('UPDATE launch_attempts SET domain_control_path=? WHERE launch_id=?')
    .run(domainControlPath, launchId);
  if (Number(result.changes) !== 1) throw new Error('LAUNCH_ATTEMPT_NOT_FOUND');
}

/** 按 id 读回 Work-Session 绑定的记录体；未命中返回 undefined。 */
export function bindingGet(conn: PgConnection, bindingId: string): WorkSessionBindingRecord | undefined {
  const row = conn.prepare('SELECT body FROM work_session_bindings WHERE binding_id=?').get(bindingId) as
    | { body: string }
    | undefined;
  return row ? (JSON.parse(String(row.body)) as WorkSessionBindingRecord) : undefined;
}

/** 某个 Work 名下绑定条数；COUNT 在 PG 里回读为字符串，统一 Number()。 */
export function bindingCount(conn: PgConnection, workId: string): number {
  const row = conn.prepare('SELECT COUNT(*) AS count FROM work_session_bindings WHERE work_id=?').get(workId) as {
    count: unknown;
  };
  return Number(row.count);
}

/** 按 id 读回输入基线记录体；未命中返回 undefined。 */
export function baselineGet(conn: PgConnection, baselineId: string): InputBaselineRecord | undefined {
  const row = conn.prepare('SELECT body FROM input_baselines WHERE baseline_id=?').get(baselineId) as
    | { body: string }
    | undefined;
  return row ? (JSON.parse(String(row.body)) as InputBaselineRecord) : undefined;
}

/** 某个 Work 的最新基线修订号；没有基线时返回 0（MAX 的 NULL 与 BIGINT 字符串都归一为数字）。 */
export function baselineLatestRevision(conn: PgConnection, workId: string): number {
  // append 在建 Run 的事务内分配修订。先锁住同一 Work，使并行岗位看到已提交的公共基线。
  conn.prepare('SELECT work_id FROM works WHERE work_id=? FOR UPDATE').get(workId);
  const row = conn.prepare('SELECT MAX(revision) AS value FROM input_baselines WHERE work_id=?').get(workId) as
    | { value: unknown }
    | undefined;
  return Number(row?.value ?? 0);
}

/** 已不能再派发的 Run（取消/终态/归档）离开队列：PENDING/CLAIMED 置 DONE，返回受影响行数。 */
export function outboxCancelRun(conn: PgConnection, runId: string, reason: string): number {
  const result = conn
    .prepare(
      "UPDATE outbox_messages SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, last_error=?, updated_at=? WHERE run_id=? AND state IN ('PENDING','CLAIMED')",
    )
    .run(reason.slice(0, 2000), new Date().toISOString(), runId);
  return Number(result.changes);
}

/** 知识捕获 outbox 的过期回收：租约已到期的 CLAIMED 退回 PENDING 并清掉领取证据。 */
export function knowledgeOutboxReclaimStale(conn: PgConnection, nowIso: string): void {
  conn
    .prepare(
      "UPDATE knowledge_capture_outbox SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, claim_token=NULL, updated_at=? WHERE state='CLAIMED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?",
    )
    .run(nowIso, nowIso);
}

/** 知识 usage 推送队列按状态计数；COUNT 回读为字符串，统一 Number()。 */
export function knowledgeUsageCounts(conn: PgConnection): Record<string, number> {
  const rows = conn
    .prepare('SELECT state, COUNT(*) AS count FROM knowledge_usage_outbox GROUP BY state')
    .all() as Array<{ state: unknown; count: unknown }>;
  return Object.fromEntries(rows.map((row) => [String(row.state), Number(row.count)]));
}

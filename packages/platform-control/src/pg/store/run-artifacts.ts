/** PostgreSQL 版「运行/工件/发现项」方法（第二批），从 SQLite `PlatformStore` 逐个移植。
 *
 *  函数形态：`(conn, ...原参数) => 原返回类型`，参数与返回类型与 store.ts 完全一致。
 *  方言差异集中在：
 *  - `INSERT OR IGNORE` → `ON CONFLICT DO NOTHING`；
 *  - BIGINT 列（count/revision/sequence/bytes）经 pg 驱动回读为字符串，解码处统一 Number()；
 *  - `json_extract(col, '$.key')` → `(col::jsonb)->>'key'`；
 *  - SQLite `sqlite_master` 存在性探测 → PostgreSQL `to_regclass(...)`。 */
import { PgConnection } from '../pg-connection.js';
import { canonical, decodeCursor, encodeCursor, type ArtifactRecord, type InputCommit, type InputState, type RunRecord } from '../../store.js';
import type { RunEvent, RunSnapshot } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../../registry.js';
import type { RunFinding } from '../../service.js';
import type { ReadReceipt } from '../../controlled-files.js';
import type { RunCommandMessage } from '../../command-outbox-store.js';

/** 与 PgPlatformStore.decodeRun 同口径的行解码（本文件独立函数，无法复用私有方法）。 */
function decodeRun(row: Record<string, unknown>): RunRecord {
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
}

function readRun(conn: PgConnection, runId: string): RunRecord | undefined {
  const row = conn.prepare('SELECT * FROM runs WHERE run_id=?').get(runId);
  return row ? decodeRun(row as Record<string, unknown>) : undefined;
}

export function artifactInsert(conn: PgConnection, runId: string, artifact: ArtifactRecord): void {
  conn
    .prepare(
      'INSERT INTO run_artifacts(run_id,name,digest,bytes,media_type,sealed_path,sealed_at,created_at) VALUES(?,?,?,?,?,?,?,?)',
    )
    .run(
      runId,
      artifact.name,
      artifact.digest,
      artifact.bytes,
      artifact.mediaType ?? null,
      artifact.sealedPath ?? null,
      artifact.sealedAt ?? null,
      artifact.createdAt,
    );
}

export function artifacts(conn: PgConnection, runId: string): ArtifactRecord[] {
  const rows = conn.prepare('SELECT * FROM run_artifacts WHERE run_id=? ORDER BY name').all(runId) as Array<
    Record<string, unknown>
  >;
  return rows.map((row) => ({
    name: String(row.name),
    digest: String(row.digest),
    bytes: Number(row.bytes),
    ...(row.media_type ? { mediaType: String(row.media_type) } : {}),
    ...(row.sealed_path ? { sealedPath: String(row.sealed_path) } : {}),
    ...(row.sealed_at ? { sealedAt: String(row.sealed_at) } : {}),
    createdAt: String(row.created_at),
  }));
}

export function artifactCount(conn: PgConnection): number {
  return Number((conn.prepare('SELECT COUNT(*) AS count FROM run_artifacts').get() as { count: unknown }).count);
}

/** Replace one run's contributed findings wholesale，与 SQLite 版同事务语义。 */
export function findingsReplace(conn: PgConnection, runId: string, findings: RunFinding[]): void {
  conn.transaction(() => {
    conn.prepare('DELETE FROM run_findings WHERE run_id=?').run(runId);
    const insert = conn.prepare(
      'INSERT INTO run_findings(run_id,finding_key,kind,severity,summary,fields,location,evidence_refs,recommendation,bound_candidate_revision,escalation_level,created_at) ' +
        'VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    const now = new Date().toISOString();
    for (const finding of findings) {
      insert.run(
        runId,
        finding.key,
        finding.kind,
        finding.severity ?? null,
        finding.summary ?? null,
        finding.fields !== undefined ? canonical(finding.fields) : null,
        finding.location ?? null,
        finding.evidenceRefs !== undefined ? canonical(finding.evidenceRefs) : null,
        finding.recommendation ?? null,
        finding.boundCandidateRevision ?? null,
        finding.escalationLevel ?? null,
        now,
      );
    }
    // 回答表的行不随发现项整批替换消失：key 已不在本次上报里的回答一并删掉。缺表时跳过。
    const answerTable = conn.prepare("SELECT to_regclass('finding_answers') AS reg").get();
    if (answerTable !== undefined && answerTable.reg !== null && answerTable.reg !== undefined) {
      conn
        .prepare(
          'DELETE FROM finding_answers WHERE run_id=? AND finding_key NOT IN ' +
            '(SELECT finding_key FROM run_findings WHERE run_id=?)',
        )
        .run(runId, runId);
    }
  });
}

export function findings(conn: PgConnection, runId: string): RunFinding[] {
  const rows = conn
    .prepare('SELECT * FROM run_findings WHERE run_id=? ORDER BY kind ASC, finding_key ASC')
    .all(runId) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const fields = row.fields ? JSON.parse(String(row.fields)) as Record<string, string | number | boolean> : undefined;
    const evidenceRefs = row.evidence_refs ? JSON.parse(String(row.evidence_refs)) as string[] : undefined;
    return {
      key: String(row.finding_key),
      kind: String(row.kind),
      ...(row.severity ? { severity: row.severity as RunFinding['severity'] } : {}),
      ...(row.summary ? { summary: String(row.summary) } : {}),
      ...(fields !== undefined ? { fields } : {}),
      ...(row.location ? { location: String(row.location) } : {}),
      ...(evidenceRefs !== undefined ? { evidenceRefs } : {}),
      ...(row.recommendation ? { recommendation: String(row.recommendation) } : {}),
      ...(row.bound_candidate_revision ? { boundCandidateRevision: String(row.bound_candidate_revision) } : {}),
      ...(row.escalation_level ? { escalationLevel: row.escalation_level as RunFinding['escalationLevel'] } : {}),
    };
  });
}

export function clinicalJudgmentsReplace(conn: PgConnection, runId: string, body: unknown): void {
  conn.transaction(() => {
    conn
      .prepare(
        'INSERT INTO run_clinical_judgments(run_id,body,created_at) VALUES(?,?,?) ' +
          'ON CONFLICT(run_id) DO UPDATE SET body=excluded.body, created_at=excluded.created_at',
      )
      .run(runId, canonical(body), new Date().toISOString());
  });
}

export function clinicalJudgmentsGet(conn: PgConnection, runId: string): unknown {
  const row = conn.prepare('SELECT body FROM run_clinical_judgments WHERE run_id=?').get(runId) as
    | { body: string }
    | undefined;
  return row ? JSON.parse(row.body) : undefined;
}

export function insertReadReceipt(conn: PgConnection, receipt: ReadReceipt): boolean {
  const result = conn
    .prepare(`INSERT INTO run_read_receipts(run_id,tool,logical_name,content_digest,at,recorded_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
    .run(
      receipt.runId,
      receipt.tool,
      receipt.logicalName,
      receipt.contentDigest,
      receipt.at,
      new Date().toISOString(),
    );
  return Number(result.changes) > 0;
}

export function readReceipts(conn: PgConnection, runId: string): ReadReceipt[] {
  const rows = conn
    .prepare('SELECT run_id,tool,logical_name,content_digest,at FROM run_read_receipts WHERE run_id=? ORDER BY recorded_at, tool, logical_name')
    .all(runId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    runId: String(row.run_id),
    tool: String(row.tool),
    logicalName: String(row.logical_name),
    contentDigest: String(row.content_digest),
    at: String(row.at),
  }));
}

export function runList(
  conn: PgConnection,
  appId: string | undefined,
  offset: number,
  limit: number,
  projectIds?: string[],
): { items: RunRecord[]; total: number } {
  const clauses: string[] = [];
  const args: Array<string | number> = [];
  if (appId) { clauses.push('app_id=?'); args.push(appId); }
  if (projectIds !== undefined) {
    if (projectIds.length === 0) return { total: 0, items: [] };
    clauses.push(`work_id IN (SELECT work_id FROM works WHERE project_id IN (${projectIds.map(() => '?').join(',')}))`);
    args.push(...projectIds);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = conn
    .prepare(`SELECT * FROM runs ${where} ORDER BY updated_at DESC, run_id LIMIT ? OFFSET ?`)
    .all(...args, limit, offset) as Array<Record<string, unknown>>;
  const total = Number(
    (conn.prepare(`SELECT COUNT(*) AS count FROM runs ${where}`).get(...args) as { count: unknown }).count,
  );
  return { total, items: rows.map((row) => decodeRun(row)) };
}

export function runQuery(
  conn: PgConnection,
  filter: { appId?: string; workId?: string; projectId?: string; projectIds?: string[]; state?: string; q?: string },
  cursor: string | null,
  limit: number,
): { items: RunRecord[]; nextCursor: string | null } {
  const clauses: string[] = [];
  const args: Array<string | number> = [];
  if (filter.appId !== undefined) { clauses.push('app_id=?'); args.push(filter.appId); }
  if (filter.workId !== undefined) { clauses.push('work_id=?'); args.push(filter.workId); }
  if (filter.projectId !== undefined) {
    clauses.push('work_id IN (SELECT work_id FROM works WHERE project_id=?)');
    args.push(filter.projectId);
  }
  if (filter.projectIds !== undefined) {
    if (filter.projectIds.length === 0) return { items: [], nextCursor: null };
    clauses.push(
      `work_id IN (SELECT work_id FROM works WHERE project_id IN (${filter.projectIds.map(() => '?').join(',')}))`,
    );
    args.push(...filter.projectIds);
  }
  if (filter.state !== undefined) { clauses.push('state=?'); args.push(filter.state); }
  if (filter.q !== undefined) {
    clauses.push("(input_body::jsonb)->>'goal' LIKE ? ESCAPE '\\'");
    args.push(`%${filter.q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`);
  }
  const key = cursor ? decodeCursor(cursor) : null;
  if (cursor && !key) throw new PlatformError('RUN_PAGE_INVALID', 'cursor');
  if (key) {
    clauses.push('(updated_at < ? OR (updated_at = ? AND run_id > ?))');
    args.push(key.t, key.t, key.id);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = conn
    .prepare(`SELECT * FROM runs ${where} ORDER BY updated_at DESC, run_id LIMIT ?`)
    .all(...args, limit + 1) as Array<Record<string, unknown>>;
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const items = page.map((row) => decodeRun(row));
  const last = hasMore ? items.at(-1) : undefined;
  return { items, nextCursor: last ? encodeCursor(last.updatedAt, last.runId) : null };
}

/** 公平队列扫描：最老的 QUEUED 优先，与更新的终态行多少无关；最多 limit 条。只读。 */
export function queuedRuns(conn: PgConnection, limit: number): RunRecord[] {
  const rows = conn
    .prepare("SELECT * FROM runs WHERE state='QUEUED' ORDER BY created_at ASC, run_id LIMIT ?")
    .all(limit) as Array<Record<string, unknown>>;
  return rows.map((row) => decodeRun(row));
}

/** 与 delivery-outbox 的 decodeRunCommandRow 同口径（该函数未导出，本文件独立解码）。 */
const decodeRunCommandRow = (row: Record<string, unknown>): RunCommandMessage => ({
  messageId: String(row.message_id),
  kind: String(row.kind),
  runId: String(row.run_id),
  idempotencyKey: String(row.idempotency_key),
  payloadVersion: Number(row.payload_version),
  payloadDigest: String(row.payload_digest),
  payload: String(row.payload),
  state: String(row.state) as RunCommandMessage['state'],
  attempts: Number(row.attempts),
  nextAttemptAt: String(row.next_attempt_at),
  claimedBy: row.claimed_by === null || row.claimed_by === undefined ? null : String(row.claimed_by),
  claimExpiresAt: row.claim_expires_at === null || row.claim_expires_at === undefined
    ? null
    : String(row.claim_expires_at),
  claimEpoch: Number(row.claim_epoch),
  lastError: row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
  expectedRevision: row.expected_revision === null || row.expected_revision === undefined
    ? null
    : Number(row.expected_revision),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

/** 某运行的全部命令消息，按 created_at、message_id 升序；没有返回空数组。只读。 */
export function runCommandList(conn: PgConnection, runId: string): RunCommandMessage[] {
  const rows = conn
    .prepare('SELECT * FROM run_command_outbox WHERE run_id=? ORDER BY created_at, message_id')
    .all(runId) as Array<Record<string, unknown>>;
  return rows.map((row) => decodeRunCommandRow(row));
}

export function runCounts(conn: PgConnection): Record<string, number> {
  const rows = conn.prepare('SELECT state, COUNT(*) AS count FROM runs GROUP BY state').all() as Array<{
    state: string;
    count: unknown;
  }>;
  return Object.fromEntries(rows.map((row) => [String(row.state), Number(row.count)]));
}

export function runCountForProjectDay(conn: PgConnection, projectId: string, dayPrefix: string): number {
  const row = conn
    .prepare(
      `SELECT COUNT(*) AS count FROM runs JOIN works ON runs.work_id=works.work_id
         WHERE works.project_id=? AND runs.created_at LIKE ?`,
    )
    .get(projectId, `${dayPrefix}%`) as { count: unknown };
  return Number(row.count);
}

export function runSetResult(conn: PgConnection, runId: string, result: RunRecord['result']): void {
  const update = conn
    .prepare('UPDATE runs SET result_body=?, updated_at=? WHERE run_id=?')
    .run(result === null ? null : JSON.stringify(result), new Date().toISOString(), runId);
  if (Number(update.changes) !== 1) throw new Error('RUN_NOT_FOUND');
}

export function runMarkReconciled(conn: PgConnection, runId: string, at: string): void {
  const current = readRun(conn, runId);
  if (!current) throw new Error('RUN_NOT_FOUND');
  const next: RunRecord = { ...current, reconciledAt: at, updatedAt: at };
  const update = conn.prepare('UPDATE runs SET body=?, updated_at=? WHERE run_id=?')
    .run(canonical(next), at, runId);
  if (Number(update.changes) !== 1) throw new Error('RUN_NOT_FOUND');
}

export function runEventsAfter(
  conn: PgConnection,
  runId: string,
  after: number,
  limit: number,
): Array<{ sequence: number; revision: number; event: unknown; actor: string; createdAt: string }> {
  const rows = conn
    .prepare('SELECT * FROM run_events WHERE run_id=? AND sequence>? ORDER BY sequence ASC LIMIT ?')
    .all(runId, after, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    sequence: Number(row.sequence),
    revision: Number(row.revision),
    event: JSON.parse(String(row.event)),
    actor: String(row.actor),
    createdAt: String(row.created_at),
  }));
}

/* ------------------------------------------------------------------------------------------------
 * 第三批：run 生命周期写口 + input 域 + run_events 分页（7 个方法）。
 * 语义与 SQLite `PlatformStore` 同名方法一致；PG 侧差异见各函数注释。
 * ---------------------------------------------------------------------------------------------- */

/** 同目录互斥：返回该目录下未结算（reconciledAt 为空）的非终态 Run。
 *  workspace 存在 body JSON 内，PG 侧不做 JSON 过滤，先取非终态行再在解码后筛选（与 SQLite 版同口径）。 */
export function activeRunForDirectory(conn: PgConnection, directory: string): RunRecord | undefined {
  const rows = conn
    .prepare("SELECT * FROM runs WHERE state IN ('QUEUED','STARTING','RUNNING','UNKNOWN')")
    .all() as Array<Record<string, unknown>>;
  return rows
    .map((row) => decodeRun(row))
    .find((run) => !run.reconciledAt && run.workspace?.directory === directory);
}

/** CAS 推进快照：revision 不符抛 RUN_REVISION_STALE，Run 不存在抛 RUN_NOT_FOUND；
 *  成功后同一事务语义下追加一条 run_events（sequence 由 identity 列生成）。 */
export function runUpdate(
  conn: PgConnection,
  snapshot: RunSnapshot,
  expectedRevision: number,
  event: RunEvent,
  actor: string,
): RunRecord {
  const current = readRun(conn, snapshot.runId);
  if (!current) throw new Error('RUN_NOT_FOUND');
  if (current.snapshot.revision !== expectedRevision) throw new Error('RUN_REVISION_STALE');
  const updatedAt = new Date().toISOString();
  const next: RunRecord = { ...current, snapshot, updatedAt };
  const update = conn
    .prepare('UPDATE runs SET state=?, revision=?, body=?, updated_at=? WHERE run_id=? AND revision=?')
    .run(next.snapshot.state, next.snapshot.revision, canonical(next), updatedAt, next.runId, expectedRevision);
  if (Number(update.changes) !== 1) throw new Error('RUN_REVISION_STALE');
  conn
    .prepare('INSERT INTO run_events(run_id,revision,event,actor,created_at) VALUES(?,?,?,?,?)')
    .run(next.runId, next.snapshot.revision, canonical(event), actor, updatedAt);
  return next;
}

/** 已派发输入水位：只前进不回退。through 不大于已记录值时静默忽略（不刷新 updated_at）；
 *  Run 不存在仍抛 RUN_NOT_FOUND（与 SQLite 版一致）。 */
export function runSetDispatchedThrough(conn: PgConnection, runId: string, through: number): void {
  const update = conn
    .prepare(
      'UPDATE runs SET dispatched_through=?, updated_at=? WHERE run_id=? AND (dispatched_through IS NULL OR dispatched_through < ?)',
    )
    .run(through, new Date().toISOString(), runId, through);
  if (Number(update.changes) === 1) return;
  if (!readRun(conn, runId)) throw new Error('RUN_NOT_FOUND');
}

/** 某 Run 的输入提交分页：按 sequence 升序；BIGINT/COUNT 回读统一转 number，body 反序列化。 */
export function inputs(
  conn: PgConnection,
  runId: string,
  offset: number,
  limit: number,
): { items: InputCommit[]; total: number } {
  const rows = conn
    .prepare('SELECT * FROM run_inputs WHERE run_id=? ORDER BY sequence LIMIT ? OFFSET ?')
    .all(runId, limit, offset) as Array<Record<string, unknown>>;
  const total = Number(
    (conn.prepare('SELECT COUNT(*) AS count FROM run_inputs WHERE run_id=?').get(runId) as { count: unknown }).count,
  );
  return {
    total,
    items: rows.map((row) => ({
      commitId: String(row.commit_id),
      runId: String(row.run_id),
      sequence: Number(row.sequence),
      contentDigest: String(row.content_digest),
      body: JSON.parse(String(row.body)),
      state: String(row.state) as InputState,
      createdAt: String(row.created_at),
    })),
  };
}

/** 下一个输入序号。并发单调性：schema 没有每 Run 的计数器列/序列（只有 UNIQUE(run_id,sequence)），
 *  因此用 `runs` 行锁把同一 Run 的「取号 + 写入」串行化到调用方事务提交点：
 *  后一个事务的 SELECT ... FOR UPDATE 会等前一个提交，再在 READ COMMITTED 下看到新行得到下一号。
 *  必须在调用方事务内使用（runs.ts 的 appendInput 即如此）；自动提交时锁随语句释放，仅保证单次正确。 */
export function inputNextSequence(conn: PgConnection, runId: string): number {
  conn.prepare('SELECT run_id FROM runs WHERE run_id=? FOR UPDATE').get(runId);
  const row = conn.prepare('SELECT MAX(sequence) AS value FROM run_inputs WHERE run_id=?').get(runId) as {
    value: unknown;
  };
  return Number(row.value ?? 0) + 1;
}

/** 标记输入提交状态；命中 0 行抛 RUN_INPUT_NOT_FOUND（与 SQLite 版一致）。 */
export function inputMark(conn: PgConnection, runId: string, commitId: string, state: InputState): void {
  const result = conn
    .prepare('UPDATE run_inputs SET state=? WHERE run_id=? AND commit_id=?')
    .run(state, runId, commitId);
  if (Number(result.changes) !== 1) throw new Error('RUN_INPUT_NOT_FOUND');
}

/** 某 Run 的事件分页：按 sequence 降序；total 为总数，BIGINT 回读统一转 number。 */
export function runEvents(
  conn: PgConnection,
  runId: string,
  offset: number,
  limit: number,
): {
  items: Array<{ sequence: number; revision: number; event: unknown; actor: string; createdAt: string }>;
  total: number;
} {
  const rows = conn
    .prepare('SELECT * FROM run_events WHERE run_id=? ORDER BY sequence DESC LIMIT ? OFFSET ?')
    .all(runId, limit, offset) as Array<Record<string, unknown>>;
  const total = Number(
    (conn.prepare('SELECT COUNT(*) AS count FROM run_events WHERE run_id=?').get(runId) as { count: unknown }).count,
  );
  return {
    total,
    items: rows.map((row) => ({
      sequence: Number(row.sequence),
      revision: Number(row.revision),
      event: JSON.parse(String(row.event)),
      actor: String(row.actor),
      createdAt: String(row.created_at),
    })),
  };
}

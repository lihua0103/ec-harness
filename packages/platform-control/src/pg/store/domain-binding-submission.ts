/** PostgreSQL 版「执行域 / Work-Session 绑定 / 提交意图」方法，从 SQLite `PlatformStore` 逐个移植。
 *
 *  函数形态：`(conn, ...原参数) => 原返回类型`，参数与返回类型与 store.ts 完全一致。
 *  方言差异集中在：
 *  - `?` 占位符交给 PgConnection.prepare 里的 toPgPlaceholders 转换；
 *  - 三张表的 DDL 里没有 revision 列，修订号只存在 body 里，CAS 更新先读 body 比修订号再写；
 *  - `result.changes` 由 PgConnection.run 换算行数（rowCount），CAS 失败即 0 行；
 *  - 排序口径与 SQLite 版一致：created_at 升序，primary 绑定取 created_at 降序首条。 */
import { PgConnection } from '../pg-connection.js';
import { canonical } from '../../canonical.js';
import type {
  ExecutionDomainRecord,
  GovernedSessionSubjectRecord,
  SubmissionRecord,
  SubmissionState,
  WorkSessionBindingRecord,
} from '../../store.js';

const decodeBody = <T>(row: Record<string, unknown> | undefined): T | undefined =>
  row ? (JSON.parse(String(row.body)) as T) : undefined;

/** bindingUpdate 需要按 id 回读当前 body；与 SQLite 版 bindingGet 同口径，不对外导出。 */
const readBinding = (conn: PgConnection, bindingId: string): WorkSessionBindingRecord | undefined =>
  decodeBody<WorkSessionBindingRecord>(
    conn.prepare('SELECT body FROM work_session_bindings WHERE binding_id=?').get(bindingId) as
      | Record<string, unknown>
      | undefined,
  );

// ── 执行域 ──────────────────────────────────────────────────────────────────

export function domainGet(conn: PgConnection, domainId: string): ExecutionDomainRecord | undefined {
  return decodeBody<ExecutionDomainRecord>(
    conn.prepare('SELECT body FROM execution_domains WHERE domain_id=?').get(domainId) as
      | Record<string, unknown>
      | undefined,
  );
}

export function domainList(conn: PgConnection, owner: string): ExecutionDomainRecord[] {
  return conn
    .prepare('SELECT body FROM execution_domains WHERE owner=? ORDER BY created_at')
    .all(owner)
    .map((row) => JSON.parse(String((row as { body: string }).body)) as ExecutionDomainRecord);
}

export function domainInsert(conn: PgConnection, domain: ExecutionDomainRecord): void {
  conn
    .prepare('INSERT INTO execution_domains(domain_id,owner,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?)')
    .run(domain.domainId, domain.owner, domain.state, canonical(domain), domain.createdAt, domain.updatedAt);
}

/** 按修订号做 CAS；修订号过期返回 false 且零写入。 */
export function domainUpdate(
  conn: PgConnection,
  domain: ExecutionDomainRecord,
  expectedRevision: number,
): boolean {
  return conn.transaction(() => {
    // 行锁读（PG-only 连接）：先读后改与并发 CAS 串行化，关闭丢失更新窗口。
    const row = conn.prepare('SELECT body FROM execution_domains WHERE domain_id=? FOR UPDATE').get(domain.domainId) as
      | Record<string, unknown>
      | undefined;
    const current = row === undefined ? undefined : decodeBody<ExecutionDomainRecord>(row);
    if (!current || current.revision !== expectedRevision) return false;
    const result = conn
      .prepare('UPDATE execution_domains SET owner=?,state=?,body=?,updated_at=? WHERE domain_id=?')
      .run(domain.owner, domain.state, canonical(domain), domain.updatedAt, domain.domainId);
    return Number(result.changes) === 1;
  });
}

// ── Work ↔ Session 绑定 ─────────────────────────────────────────────────────

export function bindingsForWork(conn: PgConnection, workId: string): WorkSessionBindingRecord[] {
  return conn
    .prepare('SELECT body FROM work_session_bindings WHERE work_id=? ORDER BY created_at')
    .all(workId)
    .map((row) => JSON.parse(String((row as { body: string }).body)) as WorkSessionBindingRecord);
}

/** Work 当前的唯一 primary 绑定（relation='primary'，取最新一条）。 */
export function primaryBindingForWork(conn: PgConnection, workId: string): WorkSessionBindingRecord | undefined {
  return decodeBody<WorkSessionBindingRecord>(
    conn
      .prepare(
        "SELECT body FROM work_session_bindings WHERE work_id=? AND relation='primary' ORDER BY created_at DESC LIMIT 1",
      )
      .get(workId) as Record<string, unknown> | undefined,
  );
}

export function bindingForSession(
  conn: PgConnection,
  domainId: string,
  sessionId: string,
): WorkSessionBindingRecord | undefined {
  return decodeBody<WorkSessionBindingRecord>(
    conn
      .prepare('SELECT body FROM work_session_bindings WHERE domain_id=? AND session_id=? ORDER BY created_at LIMIT 1')
      .get(domainId, sessionId) as Record<string, unknown> | undefined,
  );
}

export function bindingInsert(conn: PgConnection, binding: WorkSessionBindingRecord): void {
  conn
    .prepare(
      'INSERT INTO work_session_bindings(binding_id,work_id,domain_id,session_id,release_digest,relation,body,created_at) VALUES(?,?,?,?,?,?,?,?)',
    )
    .run(
      binding.bindingId, binding.workId, binding.domainId, binding.sessionId,
      binding.releaseDigest, binding.relation, canonical(binding), binding.createdAt,
    );
}

/** 按修订号做 CAS；成功时只改 body 与 relation，与 SQLite 版一致。 */
export function bindingUpdate(
  conn: PgConnection,
  binding: WorkSessionBindingRecord,
  expectedRevision: number,
): boolean {
  return conn.transaction(() => {
    // 行锁读（PG-only 连接）：先读后改与并发 CAS 串行化，关闭丢失更新窗口。
    const current = decodeBody<WorkSessionBindingRecord>(
      conn.prepare('SELECT body FROM work_session_bindings WHERE binding_id=? FOR UPDATE').get(binding.bindingId) as
        | Record<string, unknown>
        | undefined,
    );
    if (!current || current.revision !== expectedRevision) return false;
    const result = conn
      .prepare('UPDATE work_session_bindings SET body=?, relation=? WHERE binding_id=?')
      .run(canonical(binding), binding.relation, binding.bindingId);
    return Number(result.changes) === 1;
  });
}

// ── 提交意图 ────────────────────────────────────────────────────────────────

export function submissionGet(conn: PgConnection, submissionId: string): SubmissionRecord | undefined {
  return decodeBody<SubmissionRecord>(
    conn.prepare('SELECT body FROM submissions WHERE submission_id=?').get(submissionId) as
      | Record<string, unknown>
      | undefined,
  );
}

/** 唯一自然键 (domainId, sessionId, requestId)：重试命中同一条意图。 */
export function submissionByRequest(
  conn: PgConnection,
  domainId: string,
  sessionId: string,
  requestId: string,
): SubmissionRecord | undefined {
  return decodeBody<SubmissionRecord>(
    conn
      .prepare('SELECT body FROM submissions WHERE domain_id=? AND session_id=? AND request_id=?')
      .get(domainId, sessionId, requestId) as Record<string, unknown> | undefined,
  );
}

export function submissionInsert(conn: PgConnection, submission: SubmissionRecord): void {
  conn
    .prepare(
      'INSERT INTO submissions(submission_id,work_id,domain_id,session_id,request_id,input_digest,submitted_by,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    )
    .run(
      submission.submissionId, submission.workId, submission.domainId, submission.sessionId,
      submission.requestId, submission.inputDigest, submission.submittedBy, submission.state,
      canonical(submission), submission.createdAt, submission.updatedAt,
    );
}

/** 按期望状态做 CAS：只有当前状态等于 expectedState 才推进，终态不会被盲目改写。 */
export function submissionUpdate(
  conn: PgConnection,
  submission: SubmissionRecord,
  expectedState: SubmissionState,
): boolean {
  const result = conn
    .prepare('UPDATE submissions SET state=?, body=?, updated_at=? WHERE submission_id=? AND state=?')
    .run(submission.state, canonical(submission), submission.updatedAt, submission.submissionId, expectedState);
  return Number(result.changes) === 1;
}

export function submissionsForWork(conn: PgConnection, workId: string): SubmissionRecord[] {
  return conn
    .prepare('SELECT body FROM submissions WHERE work_id=? ORDER BY created_at')
    .all(workId)
    .map((row) => JSON.parse(String((row as { body: string }).body)) as SubmissionRecord);
}

/** 治理在途处置用：按提交主体列出其全部意图（含各状态），供撤权联动判定影响面。 */
export function submissionsForSubject(conn: PgConnection, submittedBy: string): SubmissionRecord[] {
  return conn
    .prepare('SELECT body FROM submissions WHERE submitted_by=? ORDER BY created_at')
    .all(submittedBy)
    .map((row) => JSON.parse(String((row as { body: string }).body)) as SubmissionRecord);
}

// ── 治理登记（ADR-0014 §5 平台侧主体撤权）────────────────────────────────────

const decodeGovernedSubject = (row: Record<string, unknown> | undefined): GovernedSessionSubjectRecord | undefined =>
  row
    ? {
        subjectId: String(row.subject_id),
        state: String(row.state) as GovernedSessionSubjectRecord['state'],
        reason: String(row.reason),
        revision: Number(row.revision),
        createdBy: String(row.created_by),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
      }
    : undefined;

export function governedSubjectGet(conn: PgConnection, subjectId: string): GovernedSessionSubjectRecord | undefined {
  return decodeGovernedSubject(
    conn.prepare('SELECT * FROM governed_session_subjects WHERE subject_id=?').get(subjectId) as
      | Record<string, unknown>
      | undefined,
  );
}

export function governedSubjectList(conn: PgConnection): GovernedSessionSubjectRecord[] {
  return (conn.prepare('SELECT * FROM governed_session_subjects ORDER BY created_at, subject_id').all() as Array<Record<string, unknown>>)
    .map((row) => decodeGovernedSubject(row)!);
}

export function governedSubjectInsert(conn: PgConnection, record: GovernedSessionSubjectRecord): void {
  conn
    .prepare(
      'INSERT INTO governed_session_subjects(subject_id,state,reason,revision,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
    )
    .run(record.subjectId, record.state, record.reason, record.revision, record.createdBy, record.createdAt, record.updatedAt);
}

/** 按修订号做 CAS；撤权/恢复的过期写不能暗中获胜，与 SQLite 版一致。 */
export function governedSubjectUpdate(
  conn: PgConnection,
  record: GovernedSessionSubjectRecord,
  expectedRevision: number,
): boolean {
  const result = conn
    .prepare('UPDATE governed_session_subjects SET state=?, reason=?, revision=?, updated_at=? WHERE subject_id=? AND revision=?')
    .run(record.state, record.reason, record.revision, record.updatedAt, record.subjectId, expectedRevision);
  return Number(result.changes) === 1;
}

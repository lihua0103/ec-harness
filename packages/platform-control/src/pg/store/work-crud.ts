/** PostgreSQL 版「工作项 / 应用 / 复核 / 草稿」读写：从 SQLite PlatformStore 移植的独立函数。
 *
 *  每个函数收 PgConnection 作第一个参数，参数与返回类型和 store.ts 里的同名方法保持一致，
 *  装配方按方法名一行委托即可。与 SQLite 版的差异集中在：
 *  - `?` 占位符交给 PgConnection.prepare 里的 toPgPlaceholders 转换；
 *  - `json_extract(body,'$.x')` → `(body::jsonb)->>'x'`；
 *  - SQLite 的 LIKE 对 ASCII 不区分大小写，这里用 ILIKE 保持同口径；
 *  - `result.changes` 由 PgConnection.run 换算行数（rowCount）；
 *  - `BEGIN IMMEDIATE` 的评论插入改用 connection.transaction（PG 侧由唯一约束兜底 seq 冲突）。 */
import type { PgConnection } from '../pg-connection.js';
import { canonical, decodeCursor, encodeCursor, workRevisionOf } from '../../canonical.js';
import type {
  AppRecord, AppState, ProjectRecord, ReviewRecord, StoredAppBody,
  WorkDraftRecord, WorkFacetBucket, WorkFacets, WorkFilter, WorkRecord, WorkState,
  WorkspaceRecord,
} from '../../store.js';
import type {
  WorkCommentInsertInput, WorkCommentPage, WorkCommentRecord,
} from '../../collaboration/work-comment-store.js';
import { PlatformError } from '../../registry.js';

/** work_comments 的作者长度上限（与 collaboration/work-comment-store.ts 一致）。 */
const AUTHOR_MAX = 200;
/** work_comments 的正文长度上限（按去掉首尾空白后的字符数计）。 */
const BODY_MAX = 4000;
/** 评论单页上限；人工翻页入口，超过上限直接拒绝而不截断。 */
const LIST_LIMIT_MAX = 200;

/** 可空列的取值：缺省与 null 一律视为无值。 */
const optionalText = (value: unknown): string | undefined =>
  (value === null || value === undefined ? undefined : String(value));

/** work_comments 一行的解码。 */
const decodeCommentRow = (row: Record<string, unknown>): WorkCommentRecord => {
  const record: WorkCommentRecord = {
    commentId: String(row.comment_id),
    workId: String(row.work_id),
    seq: Number(row.seq),
    author: String(row.author),
    body: String(row.body),
    createdAt: String(row.created_at),
  };
  const editedAt = optionalText(row.edited_at);
  const withdrawnAt = optionalText(row.withdrawn_at);
  if (editedAt !== undefined) record.editedAt = editedAt;
  if (withdrawnAt !== undefined) record.withdrawnAt = withdrawnAt;
  return record;
};

/** 正文校验：去首尾空白后非空且不超过 BODY_MAX，返回规范化后的正文。 */
function normalizeBody(value: string): string {
  if (typeof value !== 'string') throw new PlatformError('WORK_COMMENT_INVALID', 'body');
  const body = value.trim();
  if (body.length === 0 || body.length > BODY_MAX) throw new PlatformError('WORK_COMMENT_INVALID', 'body');
  return body;
}

/** 作者校验：非空且不超过 AUTHOR_MAX。 */
function assertAuthor(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > AUTHOR_MAX) {
    throw new PlatformError('WORK_COMMENT_INVALID', 'author');
  }
}

/** 应用发布行的解码（对齐 store.ts 的 decodeApp）：body 与列不一致时拒绝读取。 */
function decodeAppRow(row: Record<string, unknown>): AppRecord {
  const body = JSON.parse(String(row.body)) as StoredAppBody;
  const record: AppRecord = {
    ...body,
    appId: String(row.app_id),
    appVersion: String(row.app_version),
    state: String(row.state) as AppState,
    createdAt: String(row.created_at),
    ...(row.revoked_at ? { revokedAt: String(row.revoked_at) } : {}),
    ...(row.revoke_reason ? { revokeReason: String(row.revoke_reason) } : {}),
  };
  if (canonical(record.draft) !== canonical(body.draft) || record.releaseDigest !== String(row.release_digest)) {
    throw new Error('APP_RECORD_CHANGED');
  }
  return record;
}

/** 项目名（workFacets 的 projectId 维度标签）；projectGet 不在本批，直接读同一条 SELECT。 */
function projectNameOf(conn: PgConnection, projectId: string): string | undefined {
  const row = conn.prepare('SELECT body FROM projects WHERE project_id=?').get(projectId) as
    | { body: string }
    | undefined;
  return row ? (JSON.parse(String(row.body)) as ProjectRecord).name : undefined;
}

/** 工作区名（workFacets 的 workspaceId 维度标签）；workspaceGet 不在本批，直接读同一条 SELECT。 */
function workspaceNameOf(conn: PgConnection, workspaceId: string): string | undefined {
  const row = conn.prepare('SELECT body FROM project_workspaces WHERE workspace_id=?').get(workspaceId) as
    | { body: string }
    | undefined;
  return row ? (JSON.parse(String(row.body)) as WorkspaceRecord).name : undefined;
}

/** 读一条工作；不存在返回 undefined。只读。 */
export function workGet(conn: PgConnection, workId: string): WorkRecord | undefined {
  const row = conn.prepare('SELECT body FROM works WHERE work_id=?').get(workId) as { body: string } | undefined;
  return row ? (JSON.parse(row.body) as WorkRecord) : undefined;
}

/** 按过滤条件倒序（updated_at, work_id）键集分页；游标不合法抛 WORK_PAGE_INVALID。只读。 */
export function workQuery(
  conn: PgConnection,
  filter: { projectId?: string; projectIds?: string[]; appId?: string; batch?: string; workspaceId?: string;
    state?: WorkState; q?: string; assignee?: string | null },
  cursor: string | null,
  limit: number,
): { items: WorkRecord[]; nextCursor: string | null } {
  const clauses: string[] = [];
  const args: Array<string | number> = [];
  if (filter.projectId !== undefined) { clauses.push('project_id=?'); args.push(filter.projectId); }
  if (filter.projectIds !== undefined) {
    if (filter.projectIds.length === 0) return { items: [], nextCursor: null };
    clauses.push(`project_id IN (${filter.projectIds.map(() => '?').join(',')})`);
    args.push(...filter.projectIds);
  }
  if (filter.appId !== undefined) { clauses.push('app_id=?'); args.push(filter.appId); }
  if (filter.batch !== undefined) {
    clauses.push("(body::jsonb)->>'batch' = ?");
    args.push(filter.batch);
  }
  if (filter.workspaceId !== undefined) {
    clauses.push("(body::jsonb)->>'workspaceId' = ?");
    args.push(filter.workspaceId);
  }
  if (filter.state !== undefined) { clauses.push('state=?'); args.push(filter.state); }
  if (filter.assignee !== undefined) {
    // 负责人只在 body 里：null 表示「没有负责人」，字段缺省与显式 null 一并命中。
    if (filter.assignee === null) clauses.push("(body::jsonb)->>'assignee' IS NULL");
    else { clauses.push("(body::jsonb)->>'assignee' = ?"); args.push(filter.assignee); }
  }
  if (filter.q !== undefined) {
    // 只搜标题：标题在 JSON body 里，目标正文可能十万字，不做检索索引。
    clauses.push("(body::jsonb)->>'title' ILIKE ? ESCAPE '\\'");
    args.push(`%${filter.q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`);
  }
  const key = cursor ? decodeCursor(cursor) : null;
  if (cursor && !key) throw new PlatformError('WORK_PAGE_INVALID', 'cursor');
  if (key) {
    clauses.push('(updated_at < ? OR (updated_at = ? AND work_id > ?))');
    args.push(key.t, key.t, key.id);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  // 多取一行做前瞻：满页且已是末页时 nextCursor=null，不产生尾随的空页。
  const rows = conn
    .prepare(`SELECT body FROM works ${where} ORDER BY updated_at DESC, work_id LIMIT ?`)
    .all(...args, limit + 1) as Array<{ body: string }>;
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const items = page.map((row) => JSON.parse(row.body) as WorkRecord);
  const last = hasMore ? items.at(-1) : undefined;
  return { items, nextCursor: last ? encodeCursor(last.updatedAt, last.workId) : null };
}

/** 整体覆盖一条 Work；expectedRevision 不符抛 WORK_REVISION_STALE 且零写入，成功更新后修订号加一。 */
export function workUpdate(conn: PgConnection, work: WorkRecord, expectedRevision?: number): void {
  conn.transaction(() => {
    // 行锁读（PG-only 连接）：先读后写与并发更新串行化，关闭丢失更新窗口。
    const row = conn.prepare('SELECT body FROM works WHERE work_id=? FOR UPDATE').get(work.workId) as
      | { body: string }
      | undefined;
    const current: WorkRecord | undefined = row ? (JSON.parse(row.body) as WorkRecord) : undefined;
    if (expectedRevision !== undefined) {
      if (!current) throw new Error('WORK_NOT_FOUND');
      if (workRevisionOf(current) !== expectedRevision) {
        throw new PlatformError(
          'WORK_REVISION_STALE',
          `工作 ${work.workId} 修订号不符：期望 ${String(expectedRevision)}，实际 ${String(workRevisionOf(current))}`,
        );
      }
    }
    const next: WorkRecord = current === undefined ? work : { ...work, revision: workRevisionOf(current) + 1 };
    const result = conn
      .prepare('UPDATE works SET state=?, body=?, updated_at=? WHERE work_id=?')
      .run(next.state, canonical(next), next.updatedAt, next.workId);
    if (Number(result.changes) !== 1) throw new Error('WORK_NOT_FOUND');
  });
}

/** 五个维度的 key/count 桶；projectIds null 表示不受限，各维度按 count 降序、key 升序截断 100 桶。只读。 */
export function workFacets(conn: PgConnection, projectIds: string[] | null): WorkFacets {
  const clauses: string[] = [];
  const args: string[] = [];
  if (projectIds !== null) {
    if (projectIds.length === 0) return { states: [], appIds: [], projectIds: [], workspaces: [], batches: [] };
    clauses.push(`project_id IN (${projectIds.map(() => '?').join(',')})`);
    args.push(...projectIds);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = conn.prepare(`SELECT body FROM works ${where}`).all(...args) as Array<{ body: string }>;
  const counts = new Map<string, Map<string, number>>();
  const dimension = (name: keyof WorkFacets): Map<string, number> => {
    const existing = counts.get(name);
    if (existing) return existing;
    const created = new Map<string, number>();
    counts.set(name, created);
    return created;
  };
  const bump = (name: keyof WorkFacets, key: string): void => {
    const bucket = dimension(name);
    bucket.set(key, (bucket.get(key) ?? 0) + 1);
  };
  for (const row of rows) {
    const work = JSON.parse(row.body) as WorkRecord;
    bump('states', work.state);
    bump('appIds', work.appId);
    bump('projectIds', work.projectId);
    if (work.workspaceId !== undefined) bump('workspaces', work.workspaceId);
    if (typeof work.batch === 'string' && work.batch.length > 0) bump('batches', work.batch);
  }
  const bucketsOf = (name: keyof WorkFacets, labelOf?: (key: string) => string | undefined): WorkFacetBucket[] =>
    [...dimension(name).entries()]
      .map(([key, count]) => {
        const label = labelOf?.(key);
        return label === undefined ? { key, count } : { key, count, label };
      })
      .sort((left, right) => right.count - left.count || left.key.localeCompare(right.key))
      .slice(0, 100);
  return {
    states: bucketsOf('states'),
    appIds: bucketsOf('appIds'),
    projectIds: bucketsOf('projectIds', (key) => projectNameOf(conn, key)),
    workspaces: bucketsOf('workspaces', (key) => workspaceNameOf(conn, key)),
    batches: bucketsOf('batches'),
  };
}

/** 插入一条工作评论，seq 在工作内取当前最大值 + 1；comment_id 重复抛 WORK_COMMENT_ALREADY_EXISTS。 */
export function workCommentInsert(conn: PgConnection, input: WorkCommentInsertInput): WorkCommentRecord {
  assertAuthor(input.author);
  const body = normalizeBody(input.body);
  return conn.transaction(() => {
    if (conn.prepare('SELECT 1 AS hit FROM work_comments WHERE comment_id=?').get(input.commentId) !== undefined) {
      throw new PlatformError('WORK_COMMENT_ALREADY_EXISTS', input.commentId);
    }
    const counted = conn.prepare('SELECT COALESCE(MAX(seq),0) AS "maxSeq" FROM work_comments WHERE work_id=?')
      .get(input.workId) as { maxSeq: string | number } | undefined;
    const seq = Number(counted?.maxSeq ?? 0) + 1;
    conn.prepare(
      'INSERT INTO work_comments(comment_id,work_id,seq,author,body,created_at) VALUES(?,?,?,?,?,?)',
    ).run(input.commentId, input.workId, seq, input.author, body, input.createdAt);
    return {
      commentId: input.commentId,
      workId: input.workId,
      seq,
      author: input.author,
      body,
      createdAt: input.createdAt,
    };
  });
}

/** 某工作的评论按 seq 升序分页；limit 1..200、offset ≥ 0 的整数，越界抛 WORK_COMMENT_INVALID。只读。 */
export function workCommentsForWork(conn: PgConnection, workId: string, limit = 100, offset = 0): WorkCommentPage {
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) {
    throw new PlatformError('WORK_COMMENT_INVALID', 'limit');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new PlatformError('WORK_COMMENT_INVALID', 'offset');
  }
  const counted = conn.prepare('SELECT COUNT(*) AS total FROM work_comments WHERE work_id=?').get(workId) as
    | { total: string | number }
    | undefined;
  const total = Number(counted?.total ?? 0);
  const rows = conn.prepare('SELECT * FROM work_comments WHERE work_id=? ORDER BY seq ASC LIMIT ? OFFSET ?')
    .all(workId, limit, offset) as Array<Record<string, unknown>>;
  return { items: rows.map((row) => decodeCommentRow(row)), total };
}

/** 读一条应用发布；不给版本时取最新一条。不存在返回 undefined。只读。 */
export function appGet(conn: PgConnection, appId: string, appVersion?: string): AppRecord | undefined {
  const row = appVersion
    ? conn.prepare('SELECT * FROM app_releases WHERE app_id=? AND app_version=?').get(appId, appVersion)
    : conn
        .prepare('SELECT * FROM app_releases WHERE app_id=? ORDER BY created_at DESC, app_version DESC LIMIT 1')
        .get(appId);
  return row ? decodeAppRow(row as Record<string, unknown>) : undefined;
}

/** 读一条交付复核；不存在返回 undefined。只读。 */
export function reviewGet(conn: PgConnection, reviewId: string): ReviewRecord | undefined {
  const row = conn.prepare('SELECT body FROM delivery_reviews WHERE review_id=?').get(reviewId) as
    | { body: string }
    | undefined;
  return row ? (JSON.parse(row.body) as ReviewRecord) : undefined;
}

/** 某 Run 的全部复核，按 created_at 升序。只读。 */
export function reviewsForRun(conn: PgConnection, runId: string): ReviewRecord[] {
  return conn.prepare('SELECT body FROM delivery_reviews WHERE run_id=? ORDER BY created_at').all(runId)
    .map((row) => JSON.parse(String((row as { body: string }).body)) as ReviewRecord);
}

/** 某 Run 最近一条仍为 REQUESTED 的复核；没有返回 undefined。只读。 */
export function openReviewForRun(conn: PgConnection, runId: string): ReviewRecord | undefined {
  const row = conn
    .prepare("SELECT body FROM delivery_reviews WHERE run_id=? AND state='REQUESTED' ORDER BY created_at DESC LIMIT 1")
    .get(runId) as { body: string } | undefined;
  return row ? (JSON.parse(row.body) as ReviewRecord) : undefined;
}

/** 插入一条交付复核；manifest_digest 跟随记录体，老记录留 NULL。副作用：插一行。 */
export function reviewInsert(conn: PgConnection, record: ReviewRecord): void {
  conn
    .prepare(
      'INSERT INTO delivery_reviews(review_id,run_id,state,manifest_digest,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
    )
    .run(
      record.reviewId,
      record.runId,
      record.state,
      record.deliverable?.manifestDigest ?? null,
      canonical(record),
      record.createdAt,
      record.updatedAt,
    );
}

/** 复核的修订号 CAS：只允许改仍为 REQUESTED 且修订号相符的记录，不符返回 false 且零写入。 */
export function reviewUpdate(conn: PgConnection, record: ReviewRecord, expectedRevision: number): boolean {
  // 与锁定 Run 的服务入口相互独立，直接写入者也只能更新同一张尚未决定的请求。
  if (record.revision !== expectedRevision + 1 || record.state === 'REQUESTED') return false;
  const result = conn.prepare(`UPDATE delivery_reviews SET state=?,body=?,updated_at=?
    WHERE review_id=? AND run_id=? AND state='REQUESTED' AND manifest_digest IS NOT DISTINCT FROM ?
    AND (body::jsonb->>'revision')::bigint=?`)
    .run(record.state, canonical(record), record.updatedAt, record.reviewId, record.runId,
      record.deliverable?.manifestDigest ?? null, expectedRevision);
  return Number(result.changes) === 1;
}

/** 读某人对某工作的草稿；没有返回空文本第 0 修订。只读。 */
export function draftGet(conn: PgConnection, workId: string, actorId: string): WorkDraftRecord {
  const row = conn.prepare('SELECT text,revision,updated_at FROM work_drafts WHERE work_id=? AND actor_id=?')
    .get(workId, actorId) as { text: string; revision: string | number; updated_at: string } | undefined;
  return row
    ? { text: String(row.text), revision: Number(row.revision), updatedAt: String(row.updated_at) }
    : { text: '', revision: 0, updatedAt: '' };
}

/** 写草稿：修订号不符返回 null 且零写入，成功则修订号加一并返回新记录。
 *  比较同时下推为条件写（ON CONFLICT … WHERE revision=期望值）：READ COMMITTED 下
 *  并发写都通过读取比较时，条件写保证恰好一胜，败者零写入返回 null。 */
export function draftPut(
  conn: PgConnection,
  workId: string,
  actorId: string,
  text: string,
  expectedRevision: number,
): WorkDraftRecord | null {
  return conn.transaction(() => {
    const current = draftGet(conn, workId, actorId);
    if (current.revision !== expectedRevision) return null;
    const next = { text, revision: current.revision + 1, updatedAt: new Date().toISOString() };
    const row = conn.prepare(`INSERT INTO work_drafts(work_id,actor_id,text,revision,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(work_id,actor_id) DO UPDATE SET text=excluded.text,revision=excluded.revision,updated_at=excluded.updated_at
      WHERE work_drafts.revision=? RETURNING revision`)
      .get(workId, actorId, next.text, next.revision, next.updatedAt, expectedRevision) as { revision: string | number } | undefined;
    if (!row) return null;
    return { text, revision: Number(row.revision), updatedAt: next.updatedAt };
  });
}

/** 插入一条 Work；work_id 重复由主键拒绝。副作用：插一行。 */
export function workInsert(conn: PgConnection, work: WorkRecord): void {
  conn
    .prepare(
      'INSERT INTO works(work_id,project_id,app_id,app_version,state,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
    )
    .run(
      work.workId,
      work.projectId,
      work.appId,
      work.appVersion,
      work.state,
      canonical(work),
      work.createdAt,
      work.updatedAt,
    );
}

/** 按状态、可见项目与 body 内字段（batch/workspaceId/assignee）过滤，updated_at 倒序分页，
 *  返回当页与总数；可见性过滤在分页之前。只读。 */
export function workList(
  conn: PgConnection,
  state: WorkState | undefined,
  offset: number,
  limit: number,
  projectIds?: string[],
  filter: WorkFilter = {},
): { items: WorkRecord[]; total: number } {
  const clauses: string[] = [];
  const args: Array<string | number> = [];
  if (state) { clauses.push('state=?'); args.push(state); }
  if (filter.appId !== undefined) { clauses.push('app_id=?'); args.push(filter.appId); }
  if (filter.batch !== undefined) { clauses.push("(body::jsonb)->>'batch' = ?"); args.push(filter.batch); }
  if (filter.workspaceId !== undefined) {
    clauses.push("(body::jsonb)->>'workspaceId' = ?");
    args.push(filter.workspaceId);
  }
  if (filter.assignee !== undefined) {
    // 与 workQuery 同口径：null 命中「没有负责人」，其余按值等值匹配。
    if (filter.assignee === null) clauses.push("(body::jsonb)->>'assignee' IS NULL");
    else { clauses.push("(body::jsonb)->>'assignee' = ?"); args.push(filter.assignee); }
  }
  if (projectIds !== undefined) {
    if (projectIds.length === 0) return { total: 0, items: [] };
    clauses.push(`project_id IN (${projectIds.map(() => '?').join(',')})`);
    args.push(...projectIds);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = conn
    .prepare(`SELECT body FROM works ${where} ORDER BY updated_at DESC, work_id LIMIT ? OFFSET ?`)
    .all(...args, limit, offset) as Array<{ body: string }>;
  const total = Number(
    (conn.prepare(`SELECT COUNT(*) AS count FROM works ${where}`).get(...args) as { count: string | number }).count,
  );
  return { total, items: rows.map((row) => JSON.parse(row.body) as WorkRecord) };
}

/** 读一条仍为 ACTIVE 的应用发布；不存在或已撤权返回 undefined。只读。 */
export function appActive(conn: PgConnection, appId: string, appVersion: string): AppRecord | undefined {
  const record = appGet(conn, appId, appVersion);
  return record?.state === 'ACTIVE' ? record : undefined;
}

/** 全部（或指定状态的）应用发布，按 app_id、app_version 升序。只读。 */
export function appList(conn: PgConnection, state?: AppState): AppRecord[] {
  const rows = state
    ? conn.prepare('SELECT * FROM app_releases WHERE state=? ORDER BY app_id, app_version').all(state)
    : conn.prepare('SELECT * FROM app_releases ORDER BY app_id, app_version').all();
  return rows.map((row) => decodeAppRow(row));
}

/** 插入一条应用发布；主键冲突由数据库拒绝。副作用：插一行。 */
export function appInsert(conn: PgConnection, app: AppRecord): void {
  conn
    .prepare('INSERT INTO app_releases(app_id,app_version,release_digest,state,body,created_at) VALUES(?,?,?,?,?,?)')
    .run(app.appId, app.appVersion, app.releaseDigest, app.state, canonical(app), app.createdAt);
}

/** 撤权一条应用发布：置 REVOKED 并记时刻与原因；记录不存在时零写入、不报错。 */
export function appRevoke(
  conn: PgConnection,
  appId: string,
  appVersion: string,
  reason: string,
  revokedAt: string,
): void {
  conn
    .prepare("UPDATE app_releases SET state='REVOKED', revoked_at=?, revoke_reason=? WHERE app_id=? AND app_version=?")
    .run(revokedAt, reason, appId, appVersion);
}

/** 合同迁移（v1/v2 → v3，注册表核验审批内容一致）：只替换同一 appId@version 的信封字节
 *  （draft/plan/releaseDigest），state 与溯源列不动；调用方负责审计。记录不存在时零写入。 */
export function appReplaceEnvelope(conn: PgConnection, app: AppRecord): void {
  conn
    .prepare('UPDATE app_releases SET release_digest=?, body=? WHERE app_id=? AND app_version=?')
    .run(app.releaseDigest, canonical(app), app.appId, app.appVersion);
}

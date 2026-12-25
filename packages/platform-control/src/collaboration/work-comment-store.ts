/** 工作评论的持久化（WB-09 协作的评论部分）：work_comments 一张表的读写。
 *  seq 是工作内从 1 起的序号，插入时在同一事务里取该工作当前最大值 + 1；edited_at 做乐观并发，
 *  撤回不删行、保留正文供审计。全部函数收 db 参数，供装配方一行委托；除插入自带事务外都不启用事务。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

/** work_comments 一行的内存形态；可空列没有值时不给字段（不补 null）。 */
export interface WorkCommentRecord {
  commentId: string;
  workId: string;
  /** 工作内序号，从 1 严格递增；同一工作内不重号。 */
  seq: number;
  author: string;
  /** 评论正文，写入前已去掉首尾空白。 */
  body: string;
  createdAt: string;
  /** 最近一次编辑时刻；从未改过时没有该字段。 */
  editedAt?: string;
  /** 撤回时刻；未撤回时没有该字段，撤回后正文仍保留。 */
  withdrawnAt?: string;
}

/** 插入入参：seq 由本模块按工作内顺序分配，调用方不传。 */
export interface WorkCommentInsertInput {
  commentId: string;
  workId: string;
  author: string;
  body: string;
  createdAt: string;
}

/** 编辑入参：expectedEditedAt 是调用方读到的当前 edited_at，null 表示期望「从未改过」。 */
export interface WorkCommentEditInput {
  body: string;
  expectedEditedAt: string | null;
}

/** 一页评论：当页行按 seq 升序，total 是忽略窗口后的命中总数。 */
export interface WorkCommentPage {
  items: WorkCommentRecord[];
  total: number;
}

/** 作者长度上限。 */
const AUTHOR_MAX = 200;

/** 正文长度上限（按去掉首尾空白后的字符数计）。 */
const BODY_MAX = 4000;

/** 单页上限；人工翻页入口，超过上限直接拒绝而不截断。 */
const LIST_LIMIT_MAX = 200;

/** 可空列的取值：缺省与 null 一律视为无值。 */
const optionalText = (value: unknown): string | undefined =>
  (value === null || value === undefined ? undefined : String(value));

/** work_comments 一行的解码。 */
const decodeRow = (row: Record<string, unknown>): WorkCommentRecord => {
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

/** 正文校验：去首尾空白后非空且不超过 BODY_MAX，返回规范化后的正文；不合法抛
 *  WORK_COMMENT_INVALID（message 为字段名）。 */
function normalizeBody(value: string): string {
  if (typeof value !== 'string') throw new PlatformError('WORK_COMMENT_INVALID', 'body');
  const body = value.trim();
  if (body.length === 0 || body.length > BODY_MAX) throw new PlatformError('WORK_COMMENT_INVALID', 'body');
  return body;
}

/** 作者校验：非空且不超过 AUTHOR_MAX；不合法抛 WORK_COMMENT_INVALID（message 为字段名）。 */
function assertAuthor(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > AUTHOR_MAX) {
    throw new PlatformError('WORK_COMMENT_INVALID', 'author');
  }
}

/** 按 comment_id 读取一条评论；不存在返回 undefined。只读。 */
export function workCommentGet(db: PgConnection, commentId: string): WorkCommentRecord | undefined {
  const row = db.prepare('SELECT * FROM work_comments WHERE comment_id=?').get(commentId);
  return row ? decodeRow(row) : undefined;
}

/** CR-05：序号竞争冲突的平台码错误（重试预算耗尽时的唯一出口）。纯函数，便于测试。 */
export const workCommentSequenceConflictOf = (input: WorkCommentInsertInput): PlatformError =>
  new PlatformError(
    'WORK_COMMENT_SEQUENCE_CONFLICT',
    `评论 ${input.commentId} 在工作 ${input.workId} 内并发竞争序号，重试后仍未成功`,
  );

/** 插入一条评论：seq 在同一事务内取该工作当前最大值 + 1（没有则为 1），comment_id 重复抛
 *  WORK_COMMENT_ALREADY_EXISTS，正文去首尾空白后入库。不校验工作是否存在——装配方须先查。
 *  副作用：插一行；失败时事务回滚、零写入。 */
export function workCommentInsert(db: PgConnection, input: WorkCommentInsertInput): WorkCommentRecord {
  assertAuthor(input.author);
  const body = normalizeBody(input.body);
  // C-20：PG 下 BEGIN IMMEDIATE 不取写互斥，仅靠 MAX(seq)+1 并发会撞 UNIQUE(work_id, seq)。
  // 插入先 FOR UPDATE 锁住该工作当前最大 seq 行串行化常规路径；首评竞态等残余冲突按唯一
  // 约束撞车有限次重算重试，重试预算耗尽转 WORK_COMMENT_SEQUENCE_CONFLICT 平台码（CR-05，
  // 不静默丢评、不外抛裸 23505）。
  const INSERT_RETRY_MAX = 3;
  for (let attempt = 0; attempt < INSERT_RETRY_MAX; attempt++) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('SELECT 1 AS hit FROM work_comments WHERE comment_id=?').get(input.commentId) !== undefined) {
        throw new PlatformError('WORK_COMMENT_ALREADY_EXISTS', input.commentId);
      }
      // 行锁读同工作当前最大 seq 行；空表时锁不住行，残余并发交给 UNIQUE(work_id,seq) 兜底。
      const latest = db.prepare(
        'SELECT seq FROM work_comments WHERE work_id=? ORDER BY seq DESC LIMIT 1 FOR UPDATE',
      ).get(input.workId);
      const seq = Number(latest?.seq ?? 0) + 1;
      db.prepare(
        'INSERT INTO work_comments(comment_id,work_id,seq,author,body,created_at) VALUES(?,?,?,?,?,?)',
      ).run(input.commentId, input.workId, seq, input.author, body, input.createdAt);
      db.exec('COMMIT');
      return {
        commentId: input.commentId,
        workId: input.workId,
        seq,
        author: input.author,
        body,
        createdAt: input.createdAt,
      };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
      if ((error as { code?: string }).code === '23505') {
        continue;
      }
      throw error;
    }
  }
  // CR-05：重试预算耗尽转平台错误码，不外抛裸 PG 23505；细节带 comment/work 定位，不静默丢评。
  throw workCommentSequenceConflictOf(input);
}

/** 改一条未撤回评论的正文：当前 edited_at 必须等于 expectedEditedAt（null 表示从未改过），
 *  不符抛 WORK_COMMENT_REVISION_STALE 且零写入；评论不存在抛 WORK_COMMENT_NOT_FOUND，
 *  已撤回抛 WORK_COMMENT_WITHDRAWN。返回更新后的记录。副作用：至多改一行。 */
export function workCommentEdit(
  db: PgConnection,
  commentId: string,
  input: WorkCommentEditInput,
  editedAt: string,
): WorkCommentRecord {
  const body = normalizeBody(input.body);
  const current = workCommentGet(db, commentId);
  if (current === undefined) throw new PlatformError('WORK_COMMENT_NOT_FOUND', commentId);
  if (current.withdrawnAt !== undefined) throw new PlatformError('WORK_COMMENT_WITHDRAWN', commentId);
  const currentEditedAt = current.editedAt ?? null;
  if (currentEditedAt !== input.expectedEditedAt) {
    throw new PlatformError(
      'WORK_COMMENT_REVISION_STALE',
      `评论 ${commentId} 编辑时刻不符：期望 ${String(input.expectedEditedAt)}，实际 ${String(currentEditedAt)}`,
    );
  }
  // PG 里 IS 不能接参数，用 IS NOT DISTINCT FROM 保持与 SQLite 相同的 null 安全比较语义。
  // C-20：护栏命中零行即并发已被他人改过，显式报 stale 而不是回读他人结果冒充成功。
  const result = db
    .prepare('UPDATE work_comments SET body=?, edited_at=? WHERE comment_id=? AND edited_at IS NOT DISTINCT FROM ?')
    .run(body, editedAt, commentId, currentEditedAt);
  if (Number(result.changes) !== 1) {
    throw new PlatformError(
      'WORK_COMMENT_REVISION_STALE',
      `评论 ${commentId} 编辑时刻不符：期望 ${String(input.expectedEditedAt)}，实际已推进`,
    );
  }
  return workCommentGet(db, commentId) as WorkCommentRecord;
}

/** 撤回一条评论：标记 withdrawn_at，正文保留；已撤回的原样返回（幂等）；评论不存在抛
 *  WORK_COMMENT_NOT_FOUND。返回撤回后的记录。副作用：至多改一行。 */
export function workCommentWithdraw(
  db: PgConnection,
  commentId: string,
  withdrawnAt: string,
): WorkCommentRecord {
  const current = workCommentGet(db, commentId);
  if (current === undefined) throw new PlatformError('WORK_COMMENT_NOT_FOUND', commentId);
  if (current.withdrawnAt !== undefined) return current;
  // C-20：护栏命中零行时并发撤回已生效，幂等返回撤回后的行；行消失（理论上不发生）才报不存在。
  const result = db
    .prepare('UPDATE work_comments SET withdrawn_at=? WHERE comment_id=? AND withdrawn_at IS NULL')
    .run(withdrawnAt, commentId);
  if (Number(result.changes) !== 1) {
    const after = workCommentGet(db, commentId);
    if (after === undefined) throw new PlatformError('WORK_COMMENT_NOT_FOUND', commentId);
    return after;
  }
  return workCommentGet(db, commentId) as WorkCommentRecord;
}

/** 某工作的评论，按 seq 升序分页；total 是忽略窗口后的命中总数。limit 必须 1..200、offset 必须
 *  ≥ 0 的整数，越界抛 WORK_COMMENT_INVALID（message 为越界字段名）。只读。 */
export function workCommentListForWork(
  db: PgConnection,
  workId: string,
  limit = 50,
  offset = 0,
): WorkCommentPage {
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_LIMIT_MAX) {
    throw new PlatformError('WORK_COMMENT_INVALID', 'limit');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new PlatformError('WORK_COMMENT_INVALID', 'offset');
  }
  const counted = db.prepare('SELECT COUNT(*) AS total FROM work_comments WHERE work_id=?').get(workId);
  const total = Number(counted?.total ?? 0);
  const rows = db.prepare('SELECT * FROM work_comments WHERE work_id=? ORDER BY seq ASC LIMIT ? OFFSET ?')
    .all(workId, limit, offset);
  return { items: rows.map((row) => decodeRow(row)), total };
}

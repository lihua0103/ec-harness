/** 审计锚点：setExternalAuditAnchorSink / auditWitnessState / auditChainHead / recordAuditAnchor /
 *  auditAnchorRebaseline。
 *
 *  事件和锚点使用显式分配的序号，恢复时通过只追加水位越过已有最大 id。
 *  锚点表与 meta 保持 TEXT 原字节（ADR-0007 D7）。
 *
 *  **实例状态无法放在分批函数里**：sink 引用、装配期问题码、库标识缓存、排队中的库外锚点由主类持有的
 *  可变 AnchorState 承载，挂载时传入——setExternalAuditAnchorSink 写入 sink 并固化装配期结论，
 *  auditWitnessState 只读该结论。库外锚点在事务内排队、提交前由主类事务统一写出（写前见证，
 *  flushExternalAnchors）：事务回滚时排队项一并作废；锚点写不出则本事务整体回滚，最坏只留下
 *  「库外有、库内无」的可检测不一致（EXTERNAL_ANCHOR_MISSING_IN_DB，须经批准重设基线）。
 */
import { appendExternalTail, appendHighWater, auditHighWater, externalTailValue, lockAuditChain } from './audit-meta.js';
import { randomUUID } from 'node:crypto';
import { AUDIT_GENESIS, auditEventHash } from '../audit-hash.js';
import type { AuditAnchorRecord, AuditAnchorSink, ExternalAuditAnchorEntry } from '../../store.js';
import type { PgKnowledgeConn } from './connection.js';

/** 主类持有、分批函数读写的锚点面状态（等价于 store.ts 的 externalAnchorSink / anchorStartProblem / auditStoreIdValue）。 */
export interface AnchorState {
  sink?: AuditAnchorSink;
  /** 装配期发现的锚点面问题码；非空 = 本进程内审计写入失败关闭。 */
  startProblem?: string;
  /** 库标识缓存（audit_store_id 首次生成后固化）。 */
  storeId?: string;
  /** REG-07：事务内排队、提交前统一落盘的库外锚点（回滚即作废，保证「回滚的事务在库外不留记录」）。 */
  pending?: ExternalAuditAnchorEntry[];
}

const ANCHOR_FAULT_CODES = new Set([
  'KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE',
  'KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN',
  'KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH',
  'KNOWLEDGE_AUDIT_ANCHOR_REPLAY',
  'KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED',
  'KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN',
]);

function anchorFaultCode(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  return ANCHOR_FAULT_CODES.has(code) ? code : 'KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE';
}

/** 库外锚点记录的指纹（库内记忆「最后写出的是哪一条」的比较口径；只取不可变字段）。 */
function entryFingerprint(entry: ExternalAuditAnchorEntry): string {
  return JSON.stringify([
    entry.kind, entry.storeId, entry.at,
    entry.kind === 'anchor' && entry.anchor ? entry.anchor.anchorId : null,
    entry.ticket ?? null, entry.reason,
  ]);
}

function readExternalTail(conn: PgKnowledgeConn): { n: number; last: string | null } {
  const value = externalTailValue(conn);
  if (value === undefined) return { n: 0, last: null };
  try {
    const parsed = JSON.parse(String(value)) as { n?: unknown; last?: unknown };
    if (parsed && Number.isSafeInteger(parsed.n) && (parsed.n as number) >= 0) {
      return { n: parsed.n as number, last: typeof parsed.last === 'string' ? parsed.last : null };
    }
  } catch {
    // 元数据损坏：按不可信处理
  }
  return { n: Number.NaN, last: null };
}

/** 库标识的只读窥视（校验路径不借机创建标识）。 */
function peekAuditStoreId(conn: PgKnowledgeConn, state: AnchorState): string | null {
  if (state.storeId) return state.storeId;
  const row = conn.query("SELECT value FROM knowledge_audit_meta WHERE key='audit_store_id'")[0];
  return row ? String(row.value) : null;
}

/** 每个库一个不可变标识（首开时生成并固化）。 */
export function auditStoreId(conn: PgKnowledgeConn, state: AnchorState): string {
  let id = peekAuditStoreId(conn, state);
  if (id === null) {
    conn.execute("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_store_id',?) ON CONFLICT(key) DO NOTHING", [randomUUID()]);
    id = peekAuditStoreId(conn, state);
  }
  if (!id) throw new Error('KNOWLEDGE_AUDIT_META_INVALID');
  state.storeId = id;
  return id;
}

/** 锚点文件 vs 库内记忆（只读）。foreign：文件里有别的库的记录；truncated：文件比库里记的短；
 *  rewritten：文件不短于库里记的，但第 n 条不是库里记的那条，或库内记忆不可读。 */
function anchorFileState(
  conn: PgKnowledgeConn,
  entries: ExternalAuditAnchorEntry[],
  storeId: string | null,
): { foreign: boolean; truncated: boolean; rewritten: boolean; maxAnchorId: number } {
  const tail = readExternalTail(conn);
  const intactMeta = Number.isSafeInteger(tail.n) && tail.n >= 0;
  const truncated = intactMeta && entries.length < tail.n;
  const rewritten = !intactMeta
    || (tail.n > 0 && !truncated && (tail.last === null || entryFingerprint(entries[tail.n - 1]) !== tail.last));
  return {
    foreign: entries.some((entry) => entry.storeId !== storeId),
    truncated,
    rewritten,
    maxAnchorId: entries.reduce((max, entry) => (entry.kind === 'anchor' && entry.anchor ? Math.max(max, entry.anchor.anchorId) : max), 0),
  };
}

function readAuditChainHead(conn: PgKnowledgeConn): { headSequence: number; headHash: string | null; total: number } {
  const row = conn.query('SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence DESC LIMIT 1')[0];
  const total = Number(conn.query('SELECT COUNT(*) AS n FROM knowledge_events')[0]?.n ?? 0);
  const headHash = row
    ? auditEventHash(String(row.prev_hash ?? AUDIT_GENESIS), String(row.id), Number(row.revision), String(row.operation), String(row.details), String(row.created_at))
    : null;
  return { headSequence: row ? Number(row.sequence) : 0, headHash, total };
}

/** 库外锚点排队（写前见证的入队侧）：只排队不落盘，由 flushExternalAnchors 在提交前统一写出——
 *  事务回滚时排队项一并作废，「回滚的事务在库外不留任何记录」；锚点写不出则整体回滚。 */
function emitExternalAnchor(conn: PgKnowledgeConn, state: AnchorState, entry: ExternalAuditAnchorEntry): void {
  const sink = state.sink;
  if (!sink) return;
  state.pending = state.pending ?? [];
  state.pending.push(entry);
}

/** 库外锚点统一写出（提交前调用）：读回整份文件核对归属/截短/改写/回放，再逐条追加并记忆尾巴。 */
export function flushExternalAnchors(conn: PgKnowledgeConn, state: AnchorState): void {
  const pending = state.pending ?? [];
  if (pending.length === 0) return;
  const sink = state.sink;
  if (!sink) {
    state.pending = undefined;
    return;
  }
  const rebaselining = pending.some(entry => entry.kind === 'rebaseline');
  state.pending = undefined;
  try {
    const entries = sink.list();
    const fileState = anchorFileState(conn, entries, auditStoreId(conn, state));
    if (fileState.foreign) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH');
    if (!rebaselining) {
      if (fileState.truncated) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED');
      if (fileState.rewritten) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN');
    }
    let maxAnchorId = fileState.maxAnchorId;
    for (const entry of pending) {
      // 回放：库内新锚点 id 不大于文件里已有的最大 id = 本库落后于库外见证（被回滚/换成旧副本，
      // 或上一次写出中途失败后事务已回滚）。锚点 id 严格递增，出现回放即失败关闭。
      if (entry.kind === 'anchor' && entry.anchor && entry.anchor.anchorId <= maxAnchorId)
        throw new Error('KNOWLEDGE_AUDIT_ANCHOR_REPLAY');
      sink.append(entry);
      if (entry.kind === 'anchor' && entry.anchor) maxAnchorId = Math.max(maxAnchorId, entry.anchor.anchorId);
    }
    // 库内记忆与锚点行同一事务提交：记住写到了第几条、最后一条是什么。
    appendExternalTail(conn, JSON.stringify({ n: entries.length + pending.length, last: entryFingerprint(pending[pending.length - 1]) }));
  } catch (error) {
    // 锚点写不出去 = 审计链失去独立见证：本事务失败关闭，绝不静默降级为「只写库内」。
    // 已写出的前几条留在锚点文件里成为「库外有、库内无」的可检测记录（须经批准重设基线）。
    throw new Error(anchorFaultCode(error));
  }
}

/** 锚点面不可信（装配期发现不可读/损坏/不属于本库）或已登记其它失败关闭原因时拒绝写入。 */
export function assertAuditWritable(state: AnchorState): void {
  if (state.startProblem) throw new Error(state.startProblem);
}

/** 落一个锚点（库内一行 + 库外一条）。调用方负责事务与失败关闭；audit-chain 的周期锚点路径也走这里。 */
export function insertAuditAnchor(
  conn: PgKnowledgeConn,
  state: AnchorState,
  reason: string,
): { anchorId: number; headSequence: number; headHash: string | null; total: number; recordedAt: string; reason: string } {
  assertAuditWritable(state);
  lockAuditChain(conn);
  const head = readAuditChainHead(conn);
  const recordedAt = new Date().toISOString();
  // 锚点 id 显式分配（库内最大 id 与只增高水位的较大者 + 1），与事件 sequence 的 v19 口径一致：
  // PG IDENTITY 序列不随事务回滚（SQLite AUTOINCREMENT 参与），回滚后复用同一 id 是 REG-07
  // 回放守卫（REPLAY）的前提；重设基线越过锚点文件已有最大 id 也靠这一水位。
  const highWater = auditHighWater(conn, 'audit_anchor_max_id');
  const dbMax = Number(conn.query('SELECT COALESCE(MAX(anchor_id),0) AS n FROM knowledge_audit_anchors')[0]?.n ?? 0);
  const anchorId = Math.max(highWater, dbMax) + 1;
  conn.query(
    'INSERT INTO knowledge_audit_anchors(anchor_id,head_sequence,head_hash,total,recorded_at,reason) VALUES(?,?,?,?,?,?) RETURNING anchor_id',
    [anchorId, head.headSequence, head.headHash, head.total, recordedAt, reason],
  );
  appendHighWater(conn, 'audit_anchor_max_id', anchorId);
  const record: AuditAnchorRecord = {
    storeId: auditStoreId(conn, state),
    anchorId,
    ...head,
    recordedAt,
    reason,
  };
  const { storeId, ...anchor } = record;
  emitExternalAnchor(conn, state, { kind: 'anchor', storeId, at: recordedAt, reason, anchor });
  return { anchorId: record.anchorId, headSequence: head.headSequence, headHash: head.headHash, total: head.total, recordedAt, reason };
}

/** 装配库外锚点写入面并核对锚点文件；未装配 = 只有库内锚点。有排队中的锚点时不得更换写入面。 */
export function setExternalAuditAnchorSink(conn: PgKnowledgeConn, state: AnchorState, sink: AuditAnchorSink | undefined): void {
  if ((state.pending ?? []).length > 0) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_PENDING');
  state.sink = sink;
  state.startProblem = undefined;
  if (!sink) return;
  try {
    const fileState = anchorFileState(conn, sink.list(), auditStoreId(conn, state));
    state.startProblem = fileState.foreign
      ? 'KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH'
      : fileState.truncated
        ? 'KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED'
        : fileState.rewritten
          ? 'KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN'
          : undefined;
  } catch (error) {
    state.startProblem = anchorFaultCode(error);
  }
}

/** 锚点面状态（装配期核对结果；只读）。 */
export function auditWitnessState(state: AnchorState): { configured: boolean; problem?: string } {
  return state.sink === undefined
    ? { configured: false }
    : { configured: true, ...(state.startProblem ? { problem: state.startProblem } : {}) };
}

/** 审计链头（最大 sequence 事件的计算 hash；空库返回 null）。读取即追加持久锚点。 */
export function auditChainHead(conn: PgKnowledgeConn, state: AnchorState): { headSequence: number; headHash: string | null; total: number } {
  return conn.transaction(() => {
    const record = insertAuditAnchor(conn, state, 'chain_head');
    return { headSequence: record.headSequence, headHash: record.headHash, total: record.total };
  });
}

/** 持久锚点（只增）。 */
export function recordAuditAnchor(
  conn: PgKnowledgeConn,
  state: AnchorState,
  reason: string,
): { anchorId: number; headSequence: number; headHash: string | null; total: number; recordedAt: string; reason: string } {
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID');
  return conn.transaction(() => insertAuditAnchor(conn, state, reason.trim()));
}

/** 库外锚点比对（只读）。返回库外锚点里库内缺失/不一致的锚点 id，供校验与重设基线共用。 */
export function externalAnchorDiff(conn: PgKnowledgeConn, state: AnchorState): {
  entries: number;
  live: number;
  missing: number[];
  mismatched: number[];
  superseded: number[];
  foreignStore: boolean;
  fileTruncated: boolean;
  fileRewritten: boolean;
  maxSequence: number;
  maxTotal: number;
  maxAnchorIdInFile: number;
} {
  const empty = {
    entries: 0, live: 0, missing: [] as number[], mismatched: [] as number[], superseded: [] as number[],
    foreignStore: false, fileTruncated: false, fileRewritten: false, maxSequence: 0, maxTotal: 0, maxAnchorIdInFile: 0,
  };
  const sink = state.sink;
  if (!sink) return empty;
  const entries = sink.list();
  const fileState = anchorFileState(conn, entries, peekAuditStoreId(conn, state));
  const superseded = new Set<number>();
  for (const entry of entries) {
    if (entry.kind === 'rebaseline') for (const anchorId of entry.superseded ?? []) superseded.add(anchorId);
  }
  const result = {
    ...empty, entries: entries.length, superseded: [...superseded],
    foreignStore: fileState.foreign, fileTruncated: fileState.truncated, fileRewritten: fileState.rewritten,
    maxAnchorIdInFile: fileState.maxAnchorId,
  };
  const storeId = peekAuditStoreId(conn, state);
  for (const entry of entries) {
    // 别的库的锚点记录出现在这里 = 锚点文件被挪用，或库被换成了另一个库。
    if (entry.storeId !== storeId) continue;
    if (entry.kind !== 'anchor' || !entry.anchor) continue;
    const { anchorId, headSequence, headHash, total } = entry.anchor;
    if (superseded.has(anchorId)) continue;
    result.maxSequence = Math.max(result.maxSequence, headSequence);
    result.maxTotal = Math.max(result.maxTotal, total);
    const row = conn.query('SELECT head_sequence,head_hash,total FROM knowledge_audit_anchors WHERE anchor_id=?', [anchorId])[0];
    // live = 库内外一致、仍被追认的锚点数；库外有库内无的进 missing，不算 live。
    if (!row) result.missing.push(anchorId);
    else if (Number(row.head_sequence) !== headSequence || row.head_hash !== headHash || Number(row.total) !== total) result.mismatched.push(anchorId);
    else result.live += 1;
  }
  return result;
}

/** REG-07：库外锚点比对结果 → 校验问题码（store.ts 原版口径逐字搬移，供 audit-chain 校验合并）。 */
export function externalAnchorProblems(
  diff: ReturnType<typeof externalAnchorDiff>,
  headSequence: number,
  total: number,
): string[] {
  const problems: string[] = [];
  if (diff.foreignStore) problems.push('EXTERNAL_ANCHOR_STORE_MISMATCH');
  // 文件被清空/截短/改写：仅凭文件自身读回是「零条或另一套记录」，必须靠库内记忆才能发现。
  if (diff.fileTruncated) problems.push('EXTERNAL_ANCHOR_FILE_TRUNCATED');
  if (diff.fileRewritten) problems.push('EXTERNAL_ANCHOR_FILE_REWRITTEN');
  if (diff.missing.length) problems.push('EXTERNAL_ANCHOR_MISSING_IN_DB');
  if (diff.mismatched.length) problems.push('EXTERNAL_ANCHOR_MISMATCH');
  // 库内链头低于库外已见证的链头 = 库被回滚/替换成旧副本（整库替换时库内锚点自身是一致的）。
  if (headSequence < diff.maxSequence || total < diff.maxTotal) problems.push('TRUNCATED_BELOW_EXTERNAL_ANCHOR');
  return problems;
}

/** 经批准的恢复/回退之后重设基线：把库外已见证、库内确认不存在的锚点登记为不再追认。 */
export function auditAnchorRebaseline(
  conn: PgKnowledgeConn,
  state: AnchorState,
  reason: string,
  ticket: string,
): { superseded: number[]; head: { headSequence: number; headHash: string | null; total: number }; fileEntries: number } {
  if (!state.sink) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_NOT_CONFIGURED');
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID');
  if (typeof ticket !== 'string' || !ticket.trim() || ticket.length > 160) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_TICKET_REQUIRED');
  return conn.transaction(() => {
    lockAuditChain(conn);
    const diff = externalAnchorDiff(conn, state);
    // 锚点文件不属于本库：不能借重设基线把「别的库的见证」追认掉。
    if (diff.foreignStore) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH');
    const head = readAuditChainHead(conn);
    const superseded = [...new Set([...diff.missing, ...diff.mismatched])];
    const at = new Date().toISOString();
    // 重设基线自身的追加不受「截短/改写」守卫拦截（它正是对这两种状态的经批准处置）。
    emitExternalAnchor(conn, state, {
      kind: 'rebaseline',
      storeId: auditStoreId(conn, state),
      at,
      reason: reason.trim(),
      ticket: ticket.trim(),
      superseded,
      head,
      fileEntries: diff.entries,
    });
    // 重设基线后库内锚点 id 必须越过锚点文件里已有的最大 id，否则下一个锚点会触发回放守卫。
    const dbMax = Number(conn.query('SELECT COALESCE(MAX(anchor_id),0) AS n FROM knowledge_audit_anchors')[0]?.n ?? 0);
    const target = Math.max(dbMax, diff.maxAnchorIdInFile);
    if (target > auditHighWater(conn, 'audit_anchor_max_id')) {
      appendHighWater(conn, 'audit_anchor_max_id', target);
    }
    // 装配期记下的「截短/改写」问题至此解除；其它写入失败关闭的原因不受影响。
    if (state.startProblem === 'KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED' || state.startProblem === 'KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN') {
      state.startProblem = undefined;
    }
    return { superseded, head, fileEntries: diff.entries };
  });
}

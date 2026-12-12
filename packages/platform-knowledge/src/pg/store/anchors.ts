/** 审计锚点：setExternalAuditAnchorSink / auditWitnessState / auditChainHead / recordAuditAnchor /
 *  auditAnchorRebaseline。
 *
 *  从 store.ts 的同名方法与 REG-07 库外锚点面逐字搬移（store.ts:1093-1260、1331-1440），SQL 按 PG 改写：
 *  锚点 id 由 IDENTITY 生成（`INSERT ... RETURNING anchor_id`）；重设基线用 `setval` 把序列抬到
 *  锚点文件里已有最大 id 之上（PG 无 sqlite_sequence）；链头读取与 audit-chain.ts 同口径
 *  （末条事件 + 计算 hash，空表 null）。锚点表与 meta 保持 TEXT 原字节（ADR-0007 D7）。
 *
 *  **实例状态无法放在分批函数里**：sink 引用、装配期问题码、库标识缓存由主类持有的可变
 *  AnchorState 承载，挂载时传入——setExternalAuditAnchorSink 写入 sink 并固化装配期结论，
 *  auditWitnessState 只读该结论。没有排队队列：库外锚点在锚点行写入的同一事务内立即追加
 *  （写前见证；事务回滚时最坏留下「库外有、库内无」的可检测不一致，即 store.ts 所述的可接受方向）。
 */
import { randomUUID } from 'node:crypto';
import { AUDIT_GENESIS, auditEventHash } from '../../store.js';
import type { AuditAnchorRecord, AuditAnchorSink, ExternalAuditAnchorEntry } from '../../store.js';
import type { PgKnowledgeConn } from './connection.js';

/** 主类持有、分批函数读写的锚点面状态（等价于 store.ts 的 externalAnchorSink / anchorStartProblem / auditStoreIdValue）。 */
export interface AnchorState {
  sink?: AuditAnchorSink;
  /** 装配期发现的锚点面问题码；非空 = 本进程内审计写入失败关闭。 */
  startProblem?: string;
  /** 库标识缓存（audit_store_id 首次生成后固化）。 */
  storeId?: string;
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
  const row = conn.query("SELECT value FROM knowledge_audit_meta WHERE key='audit_external_tail'")[0];
  if (!row) return { n: 0, last: null };
  try {
    const parsed = JSON.parse(String(row.value)) as { n?: unknown; last?: unknown };
    if (parsed && Number.isSafeInteger(parsed.n) && (parsed.n as number) >= 0) {
      return { n: parsed.n as number, last: typeof parsed.last === 'string' ? parsed.last : null };
    }
  } catch {
    // 元数据损坏：按不可信处理
  }
  return { n: Number.NaN, last: null };
}

function writeExternalTail(conn: PgKnowledgeConn, n: number, last: string): void {
  conn.execute(
    "INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_external_tail',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [JSON.stringify({ n, last })],
  );
}

/** 库标识的只读窥视（校验路径不借机创建标识）。 */
function peekAuditStoreId(conn: PgKnowledgeConn, state: AnchorState): string | null {
  if (state.storeId) return state.storeId;
  const row = conn.query("SELECT value FROM knowledge_audit_meta WHERE key='audit_store_id'")[0];
  return row ? String(row.value) : null;
}

/** 每个库一个不可变标识（首开时生成并固化）。 */
function auditStoreId(conn: PgKnowledgeConn, state: AnchorState): string {
  if (state.storeId) return state.storeId;
  const row = conn.query("SELECT value FROM knowledge_audit_meta WHERE key='audit_store_id'")[0];
  if (row) {
    state.storeId = String(row.value);
    return state.storeId;
  }
  const id = randomUUID();
  conn.execute("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_store_id',?)", [id]);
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

function assertAuditWritable(state: AnchorState): void {
  if (state.startProblem) throw new Error(state.startProblem);
}

function readAuditChainHead(conn: PgKnowledgeConn): { headSequence: number; headHash: string | null; total: number } {
  const row = conn.query('SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence DESC LIMIT 1')[0];
  const total = Number(conn.query('SELECT COUNT(*) AS n FROM knowledge_events')[0]?.n ?? 0);
  const headHash = row
    ? auditEventHash(String(row.prev_hash ?? AUDIT_GENESIS), String(row.id), Number(row.revision), String(row.operation), String(row.details), String(row.created_at))
    : null;
  return { headSequence: row ? Number(row.sequence) : 0, headHash, total };
}

/** 库外锚点追加（写前见证）：读回整份文件核对归属/截短/改写/回放，再追加并记忆尾巴。 */
function emitExternalAnchor(conn: PgKnowledgeConn, state: AnchorState, entry: ExternalAuditAnchorEntry, rebaselining: boolean): void {
  const sink = state.sink;
  if (!sink) return;
  try {
    const entries = sink.list();
    const fileState = anchorFileState(conn, entries, auditStoreId(conn, state));
    if (fileState.foreign) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH');
    if (!rebaselining) {
      if (fileState.truncated) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED');
      if (fileState.rewritten) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN');
    }
    if (entry.kind === 'anchor' && entry.anchor && entry.anchor.anchorId <= fileState.maxAnchorId)
      throw new Error('KNOWLEDGE_AUDIT_ANCHOR_REPLAY');
    sink.append(entry);
    writeExternalTail(conn, entries.length + 1, entryFingerprint(entry));
  } catch (error) {
    // 锚点写不出去 = 审计链失去独立见证：本事务失败关闭，绝不静默降级为「只写库内」。
    throw new Error(anchorFaultCode(error));
  }
}

/** 落一个锚点（库内一行 + 库外一条）。调用方负责事务与失败关闭。 */
function insertAuditAnchor(
  conn: PgKnowledgeConn,
  state: AnchorState,
  reason: string,
): { anchorId: number; headSequence: number; headHash: string | null; total: number; recordedAt: string; reason: string } {
  assertAuditWritable(state);
  const head = readAuditChainHead(conn);
  const recordedAt = new Date().toISOString();
  const inserted = conn.query(
    'INSERT INTO knowledge_audit_anchors(head_sequence,head_hash,total,recorded_at,reason) VALUES(?,?,?,?,?) RETURNING anchor_id',
    [head.headSequence, head.headHash, head.total, recordedAt, reason],
  )[0];
  const record: AuditAnchorRecord = {
    storeId: auditStoreId(conn, state),
    anchorId: Number(inserted.anchor_id),
    ...head,
    recordedAt,
    reason,
  };
  const { storeId, ...anchor } = record;
  emitExternalAnchor(conn, state, { kind: 'anchor', storeId, at: recordedAt, reason, anchor }, false);
  return { anchorId: record.anchorId, headSequence: head.headSequence, headHash: head.headHash, total: head.total, recordedAt, reason };
}

/** 装配库外锚点写入面并核对锚点文件；未装配 = 只有库内锚点。 */
export function setExternalAuditAnchorSink(conn: PgKnowledgeConn, state: AnchorState, sink: AuditAnchorSink | undefined): void {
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
function externalAnchorDiff(conn: PgKnowledgeConn, state: AnchorState): {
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
    const diff = externalAnchorDiff(conn, state);
    // 锚点文件不属于本库：不能借重设基线把「别的库的见证」追认掉。
    if (diff.foreignStore) throw new Error('KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH');
    const head = readAuditChainHead(conn);
    const superseded = [...new Set([...diff.missing, ...diff.mismatched])];
    const at = new Date().toISOString();
    emitExternalAnchor(conn, state, {
      kind: 'rebaseline',
      storeId: auditStoreId(conn, state),
      at,
      reason: reason.trim(),
      ticket: ticket.trim(),
      superseded,
      head,
      fileEntries: diff.entries,
    }, true);
    // 重设基线后库内锚点 id 必须越过锚点文件里已有的最大 id，否则下一个锚点会触发回放守卫。
    const dbMax = Number(conn.query('SELECT COALESCE(MAX(anchor_id),0) AS n FROM knowledge_audit_anchors')[0]?.n ?? 0);
    const target = Math.max(dbMax, diff.maxAnchorIdInFile);
    if (target >= 1) {
      conn.query("SELECT setval(pg_get_serial_sequence('knowledge_audit_anchors','anchor_id'), ?, true) AS value", [target]);
    }
    // 装配期记下的「截短/改写」问题至此解除；其它写入失败关闭的原因不受影响。
    if (state.startProblem === 'KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED' || state.startProblem === 'KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN') {
      state.startProblem = undefined;
    }
    return { superseded, head, fileEntries: diff.entries };
  });
}

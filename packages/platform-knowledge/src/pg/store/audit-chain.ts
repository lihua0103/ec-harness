/** 审计链按 ADR-0007 D7 保持 TEXT 原字节。写前持有库内事务锁，唯一约束兜底。 */
import { appendHighWater, auditHighWater, hasPrevHashIndex, lockAuditChain } from './audit-meta.js';
import { normalizeTenantKey } from './tenant.js';
import { assertInstanceAuditContext } from './instance-org.js';
import { canonical } from '../../schema.js';
import { AUDIT_GENESIS, auditEventHash } from '../audit-hash.js';
import type { PgKnowledgeConn } from './connection.js';
import { assertAuditWritable, externalAnchorDiff, externalAnchorProblems, insertAuditAnchor, type AnchorState } from './anchors.js';

const AUDIT_ANCHOR_INTERVAL = 128;

function auditLegacyWatermark(conn: PgKnowledgeConn): number {
  const row = conn.query("SELECT value FROM knowledge_audit_meta WHERE key='audit_legacy_watermark'")[0];
  return row ? Number(row.value) : 0;
}

function readAuditChainHead(conn: PgKnowledgeConn): { headSequence: number; headHash: string | null; total: number } {
  const row = conn.query('SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence DESC LIMIT 1')[0];
  const total = Number(conn.query('SELECT COUNT(*) AS n FROM knowledge_events')[0]?.n ?? 0);
  const headHash = row
    ? auditEventHash(String(row.prev_hash ?? AUDIT_GENESIS), String(row.id), Number(row.revision), String(row.operation), String(row.details), String(row.created_at))
    : null;
  return { headSequence: row ? Number(row.sequence) : 0, headHash, total };
}

function isRetryableAuditConflict(error: unknown): boolean {
  const candidate = error as { code?: string; constraint?: string } | undefined;
  // 40P01 死锁 / 40001 序列化失败：并发追加审计链时 PG 会中止其中一个事务，重试即可。
  if (candidate?.code === '40P01' || candidate?.code === '40001') return true;
  if (candidate?.code !== '23505') return false;
  // v19：sequence 不再由 IDENTITY 分配（与 SQLite 同一显式分配口径）；并发下同序号会撞
  // knowledge_events_sequence / 主键，与 prev_hash 分叉一样重试即可。
  return !candidate.constraint
    || candidate.constraint === 'knowledge_events_prev_hash'
    || candidate.constraint === 'knowledge_events_sequence'
    || candidate.constraint === 'knowledge_events_pkey';
}

/** 写时审计链：读链头与追加同一事务；链头用 `FOR UPDATE` 锁行，空表首写/并发分叉由 prev_hash
 *  唯一索引兜底并重试。KNW-OOO-01 幂等短路：同 (org,id,revision,operation,details) 已落库直接返回。
 *  v19（STG-08）：事件带租户键（取自所属修订），去重与写入都含 org_id；sequence 仍全局唯一，
 *  审计链哈希输入不变。 */
export function event(conn: PgKnowledgeConn, anchorState: AnchorState, id: string, revision: number, operation: string, details: unknown, namespace?: {orgId: string; region: string}): void {
  // REG-07：锚点面不可信（装配时发现不可读/损坏/不属于本库）时，本事件写入失败关闭。
  assertAuditWritable(anchorState);
  const encoded = canonical(details);
  for (let attempt = 0; ; attempt++) {
    try {
      conn.transaction(() => {
        lockAuditChain(conn);
        const tenants = namespace
          ? conn.query("SELECT org_id,region FROM knowledge_revisions WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=?", [id, revision, namespace.orgId, namespace.region])
          : conn.query('SELECT org_id,region FROM knowledge_revisions WHERE id=? AND revision=? LIMIT 2', [id, revision]);
        if (tenants.length > 1 || (namespace && !tenants.length)) throw new Error('KNOWLEDGE_NOT_FOUND');
        const tenantRow = tenants[0];
        // K-13：缺省租户键统一走 normalizeTenantKey（''/NULL → 'default'），与读取侧共用同一函数。
        const orgId = normalizeTenantKey(tenantRow?.org_id as string | null | undefined);
        if (conn.instanceOrgId !== undefined && conn.instanceOrgId !== orgId) throw new Error('KNOWLEDGE_SCOPE_ESCALATION');
        const region = normalizeTenantKey(tenantRow?.region as string | null | undefined);
        const duplicate = conn.query('SELECT 1 AS d FROM knowledge_events WHERE org_id=? AND region=? AND id=? AND revision=? AND operation=? AND details=? LIMIT 1', [
          orgId, region, id, revision, operation, encoded,
        ]);
        if (duplicate.length > 0) return;
        const prev = conn.query('SELECT id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence DESC LIMIT 1 FOR UPDATE')[0];
        const prevHash = prev
          ? auditEventHash(String(prev.prev_hash ?? AUDIT_GENESIS), String(prev.id), Number(prev.revision), String(prev.operation), String(prev.details), String(prev.created_at))
          : AUDIT_GENESIS;
        let now = new Date().toISOString();
        if (prev && now <= String(prev.created_at)) {
          const bumped = Date.parse(String(prev.created_at));
          if (Number.isFinite(bumped)) now = new Date(bumped + 1).toISOString();
        }
        // v19：与 SQLite 同一序号分配口径——取「表内最大序号」与「只增高水位」较大者 +1。
        // 并发同序号由 knowledge_events_sequence/主键唯一约束兜底并重试；删尾行后高水位挡住序号复用。
        const highWater = auditHighWater(conn, 'audit_max_sequence');
        const maxSequence = Number(conn.query('SELECT COALESCE(MAX(sequence),0) AS n FROM knowledge_events')[0]?.n ?? 0);
        const sequence = Math.max(highWater, maxSequence) + 1;
        conn.execute(
          'INSERT INTO knowledge_events(org_id,region,sequence,id,revision,operation,details,created_at,prev_hash) VALUES(?,?,?,?,?,?,?,?,?)',
          [orgId, region, sequence, id, revision, operation, encoded, now, prevHash],
        );
        appendHighWater(conn, 'audit_max_sequence', sequence);
        // REG-07：周期锚点走 anchors.insertAuditAnchor——库内一行 + 库外一条（写前见证），与原 store 实例口径一致。
        if (sequence % AUDIT_ANCHOR_INTERVAL === 0) insertAuditAnchor(conn, anchorState, 'interval');
      });
      return;
    } catch (error) {
      if (attempt < conn.auditRetryLimit && isRetryableAuditConflict(error)) continue;
      throw error;
    }
  }
}

export function verifyAuditChain(conn: PgKnowledgeConn, anchorState?: AnchorState): {
  chainValid: boolean;
  total: number;
  breaks: Array<{ sequence: number; id: string; expectedPrevHash: string; actualPrevHash: string | null }>;
  problems: string[];
  genesis: string;
  legacyRows: number;
  watermark: number;
  headSequence: number;
  anchor: { anchorId: number; headSequence: number; headHash: string | null; total: number } | null;
  external: { configured: boolean; entries: number; live: number; missing: number[]; mismatched: number[]; superseded: number[]; problems: string[] };
} {
  assertInstanceAuditContext(conn);
  const rows = conn.query('SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence ASC');
  const watermark = auditLegacyWatermark(conn);
  const breaks: Array<{ sequence: number; id: string; expectedPrevHash: string; actualPrevHash: string | null }> = [];
  const problems: string[] = [];
  const computedBySequence = new Map<number, string>();
  let runningHash = AUDIT_GENESIS;
  let legacyRows = 0;
  for (const row of rows) {
    const computedHash = auditEventHash(
      String(row.prev_hash ?? AUDIT_GENESIS), String(row.id), Number(row.revision), String(row.operation), String(row.details), String(row.created_at),
    );
    computedBySequence.set(Number(row.sequence), computedHash);
    if (row.prev_hash === null) {
      if (Number(row.sequence) <= watermark) {
        legacyRows++;
      } else {
        problems.push('NULL_ANCHOR_AFTER_WATERMARK');
        breaks.push({ sequence: Number(row.sequence), id: String(row.id), expectedPrevHash: runningHash, actualPrevHash: null });
      }
    } else if (String(row.prev_hash) !== runningHash) {
      breaks.push({ sequence: Number(row.sequence), id: String(row.id), expectedPrevHash: runningHash, actualPrevHash: String(row.prev_hash) });
    }
    runningHash = computedHash;
  }
  const headSequence = rows.length ? Number(rows[rows.length - 1].sequence) : 0;
  const total = rows.length;
  const aggregate = conn.query('SELECT MAX(head_sequence) AS max_sequence, MAX(total) AS max_total, COUNT(*) AS n FROM knowledge_audit_anchors')[0];
  let anchor: { anchorId: number; headSequence: number; headHash: string | null; total: number } | null = null;
  if (Number(aggregate.n) > 0) {
    const strictest = conn.query(
      `SELECT anchor_id,head_sequence,head_hash,total FROM knowledge_audit_anchors
       WHERE head_sequence=(SELECT MAX(head_sequence) FROM knowledge_audit_anchors)
       ORDER BY total DESC, anchor_id DESC LIMIT 1`,
    )[0];
    anchor = {
      anchorId: Number(strictest.anchor_id),
      headSequence: Number(strictest.head_sequence),
      headHash: strictest.head_hash === null ? null : String(strictest.head_hash),
      total: Number(strictest.total),
    };
    if (headSequence < Number(aggregate.max_sequence ?? 0) || total < Number(aggregate.max_total ?? 0))
      problems.push('TRUNCATED_BELOW_ANCHOR');
    if (anchor.headSequence > 0 && anchor.headHash !== null) {
      const current = computedBySequence.get(anchor.headSequence);
      if (current === undefined) {
        if (!problems.includes('TRUNCATED_BELOW_ANCHOR')) problems.push('TRUNCATED_BELOW_ANCHOR');
      } else if (current !== anchor.headHash) {
        problems.push('ANCHOR_HEAD_HASH_MISMATCH');
      }
    }
  }
  if (headSequence < auditHighWater(conn, 'audit_max_sequence')) problems.push('TRUNCATED_BELOW_HIGH_WATER');
  // REG-07：库外锚点比对。库外不可读/损坏 = 锚点面不可信，一律判失败（绝不当成「没有锚点」）。
  const external: { configured: boolean; entries: number; live: number; missing: number[]; mismatched: number[]; superseded: number[]; problems: string[] } = {
    configured: anchorState?.sink !== undefined,
    entries: 0, live: 0, missing: [], mismatched: [], superseded: [], problems: [],
  };
  if (anchorState?.sink) {
    try {
      const diff = externalAnchorDiff(conn, anchorState);
      const externalProblems = externalAnchorProblems(diff, headSequence, total);
      problems.push(...externalProblems);
      external.entries = diff.entries;
      external.live = diff.live;
      external.missing = diff.missing;
      external.mismatched = diff.mismatched;
      external.superseded = diff.superseded;
      external.problems = externalProblems;
    } catch (error) {
      const code = error instanceof Error && error.message === 'KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE'
        ? 'EXTERNAL_ANCHOR_UNREADABLE'
        : 'EXTERNAL_ANCHOR_FILE_BROKEN';
      problems.push(code);
      external.problems.push(code);
    }
  }
  if (!hasPrevHashIndex(conn)) problems.push('PREV_HASH_UNIQUE_INDEX_UNAVAILABLE');
  return {
    chainValid: breaks.length === 0 && problems.length === 0,
    total,
    breaks,
    problems,
    genesis: AUDIT_GENESIS,
    legacyRows,
    watermark,
    headSequence,
    anchor,
    external,
  };
}

export function auditExport(conn: PgKnowledgeConn): Array<{
  sequence: number;
  id: string;
  revision: number;
  operation: string;
  details: unknown;
  createdAt: string;
  prevHash: string | null;
  computedHash: string;
  ok: boolean;
  legacy: boolean;
}> {
  assertInstanceAuditContext(conn);
  const rows = conn.query('SELECT sequence,id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence ASC');
  const watermark = auditLegacyWatermark(conn);
  let runningHash = AUDIT_GENESIS;
  const out: Array<{ sequence: number; id: string; revision: number; operation: string; details: unknown; createdAt: string; prevHash: string | null; computedHash: string; ok: boolean; legacy: boolean }> = [];
  for (const row of rows) {
    const computedHash = auditEventHash(
      String(row.prev_hash ?? AUDIT_GENESIS), String(row.id), Number(row.revision), String(row.operation), String(row.details), String(row.created_at),
    );
    const legacy = row.prev_hash === null && Number(row.sequence) <= watermark;
    const ok = row.prev_hash === null ? legacy : String(row.prev_hash) === runningHash;
    out.push({
      sequence: Number(row.sequence),
      id: String(row.id),
      revision: Number(row.revision),
      operation: String(row.operation),
      details: JSON.parse(String(row.details)),
      createdAt: String(row.created_at),
      prevHash: row.prev_hash === null ? null : String(row.prev_hash),
      computedHash,
      ok,
      legacy,
    });
    runningHash = computedHash;
  }
  return out;
}

export function countEvents(conn: PgKnowledgeConn, id: string): number {
  return Number(conn.query('SELECT COUNT(*) AS total FROM knowledge_events WHERE id=?', [id])[0]?.total ?? 0);
}

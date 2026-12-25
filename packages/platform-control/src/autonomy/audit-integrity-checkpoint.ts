/** 审计链完整性检查点读口与结论映射（OPS-02）：只读 audit_integrity_checkpoint 一行给
 *  「最近已验证结论」，不在请求线程重算全表。检查点由只读 worker（audit-integrity-worker.mjs）
 *  分批校验后写入；本模块在检查点缺失时仅对很小的表做有界同步首验（保持空库/新库语义），
 *  大表缺检查点时 fail-closed 返回未验证结论（chainConsistent=false），由后台 worker 推进。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { auditIntegrityOf, GENESIS_HEAD, type AuditChainBreak, type AuditIntegrity } from './audit-integrity.js';

/** 路由合同结论：既有链校验字段不变，另带验证进度（已验证到哪、何时验证、是否还有未验证尾部）。 */
export interface AuditIntegrityReport extends AuditIntegrity {
  /** 最后已验证的 audit_events 序号；尚无验证记录时为 0。 */
  verifiedThroughSequence: number;
  /** 验证时间（检查点 verified_at 或同步首验时间）ISO 8601；从未验证为 null。 */
  asOf: string | null;
  /** 是否存在未验证尾部或 worker 落后；为 true 时 chainConsistent 必须 fail-closed 为 false。 */
  pending: boolean;
}

/** 检查点行：与 audit_integrity_checkpoint 表列一一对应。 */
export interface AuditIntegrityCheckpoint {
  lastSequence: number;
  headDigest: string;
  count: number;
  chainConsistent: boolean;
  firstBrokenSequence?: number;
  firstBrokenReason?: AuditChainBreak['reason'];
  mode: 'incremental' | 'full' | 'sync';
  complete: boolean;
  verifiedAt: string;
}

/** 检查点缺失时允许同步首验的最大序号（缺省 2000，可经 AUDIT_INTEGRITY_SYNC_MAX_ROWS 覆盖）。 */
const SYNC_VERIFY_DEFAULT_MAX_ROWS = 2000;
const syncVerifyMaxRows = (): number => {
  const raw = process.env.AUDIT_INTEGRITY_SYNC_MAX_ROWS;
  if (raw === undefined || raw === '') return SYNC_VERIFY_DEFAULT_MAX_ROWS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : SYNC_VERIFY_DEFAULT_MAX_ROWS;
};

/** PG undefined_table：检查点表未建（迁移未落地）时的显式降级依据。 */
const isMissingTable = (error: unknown): boolean => (error as { code?: string }).code === '42P01';

/** 读检查点一行；表未建时返回 undefined（其余错误原样抛）。 */
export function readAuditIntegrityCheckpoint(db: PgConnection): AuditIntegrityCheckpoint | undefined {
  let row: Record<string, unknown> | undefined;
  try {
    row = db
      .prepare(`SELECT last_sequence, head_digest, verified_count, chain_consistent,
          first_broken_sequence, first_broken_reason, mode, complete, verified_at
        FROM audit_integrity_checkpoint WHERE singleton = 1`)
      .get() as Record<string, unknown> | undefined;
  } catch (error) {
    if (isMissingTable(error)) return undefined;
    throw error;
  }
  if (row === undefined) return undefined;
  const firstBrokenRaw = row.first_broken_sequence;
  const firstBroken = firstBrokenRaw === null || firstBrokenRaw === undefined ? undefined : Number(firstBrokenRaw);
  const reasonRaw = row.first_broken_reason;
  return {
    lastSequence: Number(row.last_sequence),
    headDigest: String(row.head_digest),
    count: Number(row.verified_count),
    chainConsistent: row.chain_consistent === true,
    ...(firstBroken === undefined ? {} : { firstBrokenSequence: firstBroken }),
    ...(reasonRaw === null || reasonRaw === undefined
      ? {}
      : { firstBrokenReason: String(reasonRaw) as AuditChainBreak['reason'] }),
    mode: String(row.mode) as AuditIntegrityCheckpoint['mode'],
    complete: row.complete === true,
    verifiedAt: String(row.verified_at),
  };
}

/** 读 audit_events 最大序号与行数（C-21：回退/清空判定需与检查点的 lastSequence/count 双向比对）；
 *  表未建与既有读口同口径返回 undefined，其余错误原样抛。 */
const readAuditEventStats = (db: PgConnection): { max: number; count: number } | undefined => {
  try {
    const row = db
      .prepare('SELECT max(sequence) AS "max", COUNT(*) AS "count" FROM audit_events')
      .get() as { max?: number | string | null; count?: number | string } | undefined;
    if (row === undefined || row.max === null || row.max === undefined) return undefined;
    return { max: Number(row.max), count: Number(row.count ?? 0) };
  } catch (error) {
    if (isMissingTable(error)) return undefined;
    throw error;
  }
};

/** 检查点 → 路由端口合同形状（breaks 只保留首个断裂点，与库内持久化字段同口径；检查点
 *  不持久化可解释空洞，gaps 恒为空，扫描期空洞由 worker 的 advance/full 结果另行披露）。
 *  pending 为 true 时 chainConsistent 按 fail-closed 置 false（有未验证尾部不得报通过）。 */
export function auditIntegrityOfCheckpoint(
  checkpoint: AuditIntegrityCheckpoint,
  anchorConfirmed: boolean,
  options: { pending?: boolean } = {},
): AuditIntegrityReport {
  const breaks: AuditChainBreak[] = checkpoint.firstBrokenSequence === undefined
    ? []
    : [{ sequence: checkpoint.firstBrokenSequence, reason: checkpoint.firstBrokenReason ?? 'NON_MONOTONIC' }];
  const pending = options.pending === true;
  return {
    count: checkpoint.count,
    headDigest: checkpoint.headDigest,
    chainConsistent: checkpoint.chainConsistent && breaks.length === 0 && !pending,
    breaks,
    gaps: [],
    anchor: anchorConfirmed ? 'CONFIRMED' : 'UNCONFIRMED',
    verifiedThroughSequence: checkpoint.lastSequence,
    asOf: checkpoint.verifiedAt,
    pending,
  };
}

/** 读最近已验证结论（不写库）：检查点存在直接映射，并以 max(sequence) 与 lastSequence 比较判定未验证
 *  尾部（或检查点 complete=false 的 worker 落后），pending=true 时 chainConsistent fail-closed 为 false；
 *  缺失时小表（max(sequence) ≤ 限额）同步首验，空表返回创世链头，大表 fail-closed 返回未验证且 pending
 *  的结论。expectedHead 给了就与链头比对。now 仅供同步/空表路径给 asOf（缺省当前时钟）。 */
export function readAuditIntegrity(
  db: PgConnection,
  options: { expectedHead?: string; anchorConfirmed?: boolean; now?: () => string } = {},
): AuditIntegrityReport {
  const anchorConfirmed = options.anchorConfirmed === true;
  const anchor: AuditIntegrity['anchor'] = anchorConfirmed ? 'CONFIRMED' : 'UNCONFIRMED';
  const now = options.now ?? (() => new Date().toISOString());
  const checkpoint = readAuditIntegrityCheckpoint(db);
  const stats = readAuditEventStats(db);
  const maxSequence = stats?.max;
  if (checkpoint !== undefined) {
    // C-21：双向比对——尾部前进（max > last）、链被截断回退（max < last）、表被清空（max 缺失
    // 而 last>0）、行数与检查点不符（中间被删/重排）都判 pending，fail-closed 不得报通过。
    const statsMismatch = stats === undefined
      ? checkpoint.lastSequence > 0
      : stats.max !== checkpoint.lastSequence || stats.count !== checkpoint.count;
    const pending = checkpoint.complete !== true || statsMismatch;
    const integrity = auditIntegrityOfCheckpoint(checkpoint, anchorConfirmed, { pending });
    const expected = options.expectedHead;
    return expected === undefined
      ? integrity
      : { ...integrity, chainConsistent: integrity.chainConsistent && expected === integrity.headDigest };
  }
  if (maxSequence === undefined) {
    return {
      count: 0, headDigest: GENESIS_HEAD, chainConsistent: true, breaks: [], gaps: [], anchor,
      verifiedThroughSequence: 0, asOf: now(), pending: false,
    };
  }
  if (maxSequence <= syncVerifyMaxRows()) {
    const verified = auditIntegrityOf(db, options);
    return { ...verified, verifiedThroughSequence: maxSequence, asOf: now(), pending: false };
  }
  // 大表且尚无检查点：拒绝在请求线程全表重算，也不谎报已验证（pending=true，fail-closed）。
  return {
    count: 0, headDigest: GENESIS_HEAD, chainConsistent: false, breaks: [], gaps: [], anchor,
    verifiedThroughSequence: 0, asOf: null, pending: true,
  };
}

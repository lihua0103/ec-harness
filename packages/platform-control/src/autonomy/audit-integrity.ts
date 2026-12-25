/** 审计链完整性：按序号流式重算操作审计链的链头，校验严格递增与重复，并把库外锚点的确认
 *  状态如实带出。口径与 service.auditExport 一致：首链头是 64 个 0，每条
 *  sha256(prev + canonicalJson(entry))；本模块只读 audit_events，不写、不改、不自带事务。 */
import { createHash } from 'node:crypto';
import type { PgConnection } from '../pg/pg-connection.js';
import type { AuditEntry } from '../store.js';

/** 空链的起始链头：64 个 0，与导出实现同一常量口径。 */
export const GENESIS_HEAD = '0'.repeat(64);

/** 与 store 的 canonical 同口径的规范化 JSON：对象键逐层排序后序列化；本模块用它算链头，
 *  保证与导出实现逐字节一致（改这里等于改链，不得随手调整）。 */
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, (item as Record<string, unknown>)[key]]),
      );
    }
    return item;
  });

/** 单条链节摘要：把上一条链头与本条条目的规范化正文拼起来做 sha256，返回十六进制链头。 */
const chainDigest = (previous: string, entry: AuditEntry): string =>
  createHash('sha256').update(previous).update(canonicalJson(entry)).digest('hex');

/** 链断裂点：序号与断裂原因（序号倒退或序号重复）；跳号不算断链，见 AuditChainGap。 */
export interface AuditChainBreak {
  sequence: number;
  reason: 'NON_MONOTONIC' | 'DUPLICATE_SEQUENCE';
}

/** 可解释序号空洞（C-12）：audit_events.sequence 为 IDENTITY 分配，并发事务回滚留下的跳号
 *  永久存在且可解释；链头摘要只依赖前一条链节，空洞不断链。expectedSequence 是按前一条
 *  应出现的序号，foundSequence 是实际读到的序号。 */
export interface AuditChainGap {
  expectedSequence: number;
  foundSequence: number;
}

/** 链校验结果：条目数、按传入顺序算出的链头、断裂点列表与可解释空洞列表。 */
export interface AuditChainCheck {
  count: number;
  computedHead: string;
  breaks: AuditChainBreak[];
  gaps: AuditChainGap[];
}

/** 流式算链头：按传入顺序逐条 sha256(prev + canonicalJson(entry))，空列表返回 64 个 0。
 *  纯函数：不改入参、不读时钟、无副作用。 */
export function auditChainHead(entries: readonly AuditEntry[]): string {
  let previous = GENESIS_HEAD;
  for (const entry of entries) previous = chainDigest(previous, entry);
  return previous;
}

/** 按序号校验一条链：相邻两条序号相等记 DUPLICATE_SEQUENCE，倒退记 NON_MONOTONIC；
 *  跳号（C-12：IDENTITY 序号不随回滚回收）只记入 gaps，不算断链、不影响 chainConsistent；
 *  首条不要求等于 1（分页导出的续传段本来就从中间开始）。同时返回按传入顺序算出的链头。
 *  纯函数：不改入参、不读时钟、无副作用。 */
export function verifyAuditChain(rows: readonly AuditEntry[]): AuditChainCheck {
  let previous = GENESIS_HEAD;
  const breaks: AuditChainBreak[] = [];
  const gaps: AuditChainGap[] = [];
  let lastSequence: number | undefined;
  for (const entry of rows) {
    if (lastSequence !== undefined) {
      if (entry.sequence === lastSequence) {
        breaks.push({ sequence: entry.sequence, reason: 'DUPLICATE_SEQUENCE' });
      } else if (entry.sequence < lastSequence) {
        breaks.push({ sequence: entry.sequence, reason: 'NON_MONOTONIC' });
      } else if (entry.sequence > lastSequence + 1) {
        gaps.push({ expectedSequence: lastSequence + 1, foundSequence: entry.sequence });
      }
    }
    lastSequence = entry.sequence;
    previous = chainDigest(previous, entry);
  }
  return { count: rows.length, computedHead: previous, breaks, gaps };
}

/** audit_events 一行的解码：details 从 JSON 文本还原，correlation_id 为空时不带该字段，
 *  与 store 的读口同一形状（形状不同就会算出不同链头）。 */
const decodeRow = (row: Record<string, unknown>): AuditEntry => ({
  sequence: Number(row.sequence),
  actor: String(row.actor),
  action: String(row.action),
  target: String(row.target),
  details: JSON.parse(String(row.details)),
  createdAt: String(row.created_at),
  ...(row.correlation_id ? { correlationId: String(row.correlation_id) } : {}),
});

/** 完整性结论：条目数、算出的链头、链是否一致、断裂点、可解释空洞与库外锚点状态。 */
export interface AuditIntegrity {
  count: number;
  headDigest: string;
  chainConsistent: boolean;
  breaks: AuditChainBreak[];
  /** C-12：扫描中遇到的可解释序号空洞（IDENTITY 分配不随回滚回收）；空洞不断链，
   *  只如实披露供运维对照，不参与 chainConsistent 判定。 */
  gaps: AuditChainGap[];
  /** CONFIRMED 只在调用方确有一份已核对的库外锚点时传入；库内自洽不能代替锚点。 */
  anchor: 'CONFIRMED' | 'UNCONFIRMED';
}

/** 读 audit_events 全表（按 sequence 升序）流式重算链头并给结论。expectedHead 给了就与算出的
 *  链头比对，不等或链有断裂（重复/倒退）都令 chainConsistent 为 false；跳号只记 gaps。
 *  anchorConfirmed 缺省 false，当前没有库外锚点来源，调用方如实传 false。
 *  只读：不写库、不改行、不自带事务。 */
export function auditIntegrityOf(
  db: PgConnection,
  options: { expectedHead?: string; anchorConfirmed?: boolean } = {},
): AuditIntegrity {
  let previous = GENESIS_HEAD;
  let count = 0;
  let lastSequence: number | undefined;
  const breaks: AuditChainBreak[] = [];
  const gaps: AuditChainGap[] = [];
  const rows = db
    .prepare('SELECT * FROM audit_events ORDER BY sequence ASC')
    .all() as Array<Record<string, unknown>>;
  for (const raw of rows) {
    const entry = decodeRow(raw);
    if (lastSequence !== undefined) {
      if (entry.sequence === lastSequence) {
        breaks.push({ sequence: entry.sequence, reason: 'DUPLICATE_SEQUENCE' });
      } else if (entry.sequence < lastSequence) {
        breaks.push({ sequence: entry.sequence, reason: 'NON_MONOTONIC' });
      } else if (entry.sequence > lastSequence + 1) {
        gaps.push({ expectedSequence: lastSequence + 1, foundSequence: entry.sequence });
      }
    }
    lastSequence = entry.sequence;
    previous = chainDigest(previous, entry);
    count += 1;
  }
  const expectedHead = options.expectedHead;
  const headMatches = expectedHead === undefined || expectedHead === previous;
  return {
    count,
    headDigest: previous,
    chainConsistent: breaks.length === 0 && headMatches,
    breaks,
    gaps,
    anchor: options.anchorConfirmed === true ? 'CONFIRMED' : 'UNCONFIRMED',
  };
}

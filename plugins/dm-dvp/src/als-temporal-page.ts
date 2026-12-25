/** A01-02 r10-I4P（产品 AC01-03/07、架构 ARCH01、QA D01/03/07、开发 DEV01-04 交叉闭环）：
 *  ALS 时间规则同源回执分页与校验纯模块（无 IO、不注册工具、不接 index）。
 *
 *  temporalSummary / temporalPage 直接消费 inputs 岗 deriveAlsInputExpectation 的返回（含 null），
 *  同步投影：状态、源 SHA 列表（绝不泄路径）、temporalDigest、动作表状态、全量 stats 与固定 notice；
 *  summary 不含 entries，page 额外给白名单 entries / offset / nextOffset（null 终止）。
 *
 *  temporalDigest = sha256(固定序规范 JSON)：源 sha256 列表（固定序 = expectation 顶层
 *  sourceSha256 给定序，与 sources 同序）+ temporalSupport + actionsSheetPresent + 白名单完整投影
 *  （temporalReceipt 全量，含 entries——仅参与摘要计算，不进 summary 输出）。同一 expectation
 *  摘要稳定；源内容/顺序、支持态、动作表状态、投影任一变化摘要即变（变源必须拒）。
 *
 *  r10-I4P 返工（QA T1-T3/架构复核）：源 SHA 只认 inputs 顶层 sourceSha256?: string[]——非空、
 *  与 sources 长度一致、每项小写 64 位十六进制；对象项兜底（逐项找 sha256）一律拒绝；
 *  缺失/错型/空数组/长度不等/空项/大写 → temporalDigest=null（reason=SOURCES_MISSING_SHA256），
 *  绝不冒充已核；已带摘要的请求因无法对账结构化拒绝。
 *
 *  fail-closed 口径：expectation 缺失/非对象/sources 非空数组 → 标
 *  COVERAGE_INPUT_EXPECTATION_UNAVAILABLE（沿用已登记码作状态）；temporalSupport 非 'SUPPORTED'
 *  （含缺席/未知值）→ 标 UNSUPPORTED；两种状态均不产 stats/entries（不造零、不伪称已核）。
 *
 *  分页：entries 一次 ≤10 条；整页 JSON UTF8 ≤ 8KiB（超限按条收缩，单条独超限显式拒绝，
 *  不裁剪不静默截断）；按序无漏（nextOffset 恰为下一页 offset）；首偏移 0；offset>0 必须带有效
 *  同源摘要；错型/越界/变源/显式非法摘要以本包 DvpError 结构化拒绝——码为本模块
 *  ALS_TEMPORAL_PAGE_ 前缀族本地 reason（不在 index 注册新外部码），报错不回显用户值。 */
import { createHash } from 'node:crypto';
import {
  temporalReceipt,
  type TemporalReceipt,
  type TemporalReceiptEntry,
  type TemporalReceiptStats,
} from './als-temporal-receipt.js';
import type { AlsDateWindow } from './als-date-window.js';
import type { AlsInputExpectation } from './inputs.js';
import { DvpError } from './parse.js';

export type TemporalPageStatus = 'COVERAGE_INPUT_EXPECTATION_UNAVAILABLE' | 'UNSUPPORTED' | 'SUPPORTED';

/** temporalDigest 缺席原因（本地可区分 reason，非外部登记码）。 */
export type TemporalDigestReason = 'SOURCES_MISSING_SHA256';

/** 结构化拒绝 reason（DvpError.code；本模块本地前缀族，不注册新外部码）。 */
export const TEMPORAL_PAGE_REASONS = {
  OFFSET_TYPE: 'ALS_TEMPORAL_PAGE_OFFSET_TYPE',
  OFFSET_RANGE: 'ALS_TEMPORAL_PAGE_OFFSET_RANGE',
  DIGEST_REQUIRED: 'ALS_TEMPORAL_PAGE_DIGEST_REQUIRED',
  DIGEST_TYPE: 'ALS_TEMPORAL_PAGE_DIGEST_TYPE',
  DIGEST_MISMATCH: 'ALS_TEMPORAL_PAGE_DIGEST_MISMATCH',
  DIGEST_UNVERIFIABLE: 'ALS_TEMPORAL_PAGE_DIGEST_UNVERIFIABLE',
  ENTRY_TOO_LARGE: 'ALS_TEMPORAL_PAGE_ENTRY_TOO_LARGE',
  CONTRADICTION: 'ALS_TEMPORAL_PAGE_CONTRADICTION',
} as const;

export const ALS_TEMPORAL_PAGE_SIZE_MAX = 10;
export const ALS_TEMPORAL_PAGE_JSON_UTF8_LIMIT = 8 * 1024;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const DIGEST_CANONICAL_KIND = 'ec-clinical/als-temporal-receipt-projection';
const DIGEST_CANONICAL_VERSION = 1;
const DIGEST_REASON_MISSING_SHA: TemporalDigestReason = 'SOURCES_MISSING_SHA256';
const PAGE_NOTICE =
  '本摘要/分页仅表示 ALS 源日期窗/时间规则已识别与未核计数的同源分页投影，不表示写簿放行、写簿使用或任何临床验证结论。';

export interface TemporalSummary {
  status: TemporalPageStatus;
  temporalSupport: 'SUPPORTED' | 'UNSUPPORTED' | null;
  actionsSheetPresent: boolean | null;
  /** 顶层 sourceSha256（与 sources 同序）；任一项不合规时为空列表（不冒充已核）。 */
  sourceSha256: string[];
  /** 同源摘要；null=未绑定（无源或缺必要 sha256），绝不冒充已核。 */
  temporalDigest: string | null;
  temporalDigestReason: TemporalDigestReason | null;
  /** 全量统计；仅 status=SUPPORTED 在场（真计数），其余状态 null（不造零）。 */
  stats: TemporalReceiptStats | null;
  /** 固定声明：仅识别计数投影，非写簿/临床验证结论。 */
  notice: string;
}

export interface TemporalPage extends TemporalSummary {
  /** 白名单分页条目（temporalReceipt 投影，额外键不进）。 */
  entries: TemporalReceiptEntry[];
  offset: number;
  returned: number;
  /** 下一页 offset；null=已终止。 */
  nextOffset: number | null;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const reject = (reason: string, message: string): never => {
  throw new DvpError(reason, message);
};

/** 顶层 sourceSha256 对齐校验：非空数组、与 sources 同长、每项小写 64hex；
 *  任一不满足（缺失/错型/长度不等/空项/大写）→ undefined；不认对象项兜底。 */
function alignedSourceSha256(raw: unknown, sourcesCount: number): string[] | undefined {
  if (!Array.isArray(raw) || sourcesCount === 0 || raw.length !== sourcesCount) return undefined;
  const shas: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !SHA256_PATTERN.test(item)) return undefined;
    shas.push(item);
  }
  return shas;
}

interface CoreProjection {
  status: TemporalPageStatus;
  temporalSupport: 'SUPPORTED' | 'UNSUPPORTED' | null;
  actionsSheetPresent: boolean | null;
  sourceSha256: string[];
  sourcesComplete: boolean;
  receipt: TemporalReceipt | null;
  stats: TemporalReceiptStats | null;
  notice: string;
}

const unavailableCore = (): CoreProjection => ({
  status: 'COVERAGE_INPUT_EXPECTATION_UNAVAILABLE',
  temporalSupport: null,
  actionsSheetPresent: null,
  sourceSha256: [],
  sourcesComplete: false,
  receipt: null,
  stats: null,
  notice: PAGE_NOTICE,
});

/** 期望 → 状态/源 SHA/动作表状态/白名单投影（§9 小函数；无 IO、不造零、矛盾即拒）。 */
function projectCore(expectation: AlsInputExpectation | null): CoreProjection {
  const record = asRecord(expectation);
  if (!record) return unavailableCore();
  const rawSources = Array.isArray(record.sources) ? (record.sources as readonly unknown[]) : [];
  if (rawSources.length === 0) return unavailableCore();
  const temporalSupport =
    record.temporalSupport === 'SUPPORTED' ? 'SUPPORTED' : record.temporalSupport === 'UNSUPPORTED' ? 'UNSUPPORTED' : null;
  const actionsSheetPresent = record.actionsSheetPresent === true ? true : record.actionsSheetPresent === false ? false : null;
  const alignedSha = alignedSourceSha256(record.sourceSha256, rawSources.length);
  let receipt: TemporalReceipt | null = null;
  let stats: TemporalReceiptStats | null = null;
  if (temporalSupport === 'SUPPORTED') {
    // 矛盾 fail-closed：声明支持但窗口证据不是数组，拒绝投影（不静默按空算）。
    if (record.dateWindows !== undefined && !Array.isArray(record.dateWindows)) {
      reject(TEMPORAL_PAGE_REASONS.CONTRADICTION, 'temporalSupport=SUPPORTED 但 dateWindows 非数组：输入自相矛盾，结构化拒绝');
    }
    receipt = temporalReceipt((record.dateWindows as AlsDateWindow[] | undefined) ?? []);
    stats = receipt.stats;
  }
  return {
    status: temporalSupport === 'SUPPORTED' ? 'SUPPORTED' : 'UNSUPPORTED',
    temporalSupport,
    actionsSheetPresent,
    sourceSha256: alignedSha ?? [],
    sourcesComplete: alignedSha !== undefined,
    receipt,
    stats,
    notice: PAGE_NOTICE,
  };
}

/** 摘要计算：顶层源 SHA 齐 → sha256(固定序规范 JSON)；缺必要 SHA → null（不可冒充已核）。 */
function computeTemporalDigest(core: CoreProjection): { digest: string | null; reason: TemporalDigestReason | null } {
  if (core.status === 'COVERAGE_INPUT_EXPECTATION_UNAVAILABLE') return { digest: null, reason: null };
  if (!core.sourcesComplete) return { digest: null, reason: DIGEST_REASON_MISSING_SHA };
  const canonical = {
    kind: DIGEST_CANONICAL_KIND,
    v: DIGEST_CANONICAL_VERSION,
    sources: core.sourceSha256,
    temporalSupport: core.temporalSupport,
    actionsSheetPresent: core.actionsSheetPresent,
    receipt: core.receipt,
  };
  return { digest: createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex'), reason: null };
}

/** 显式携带的摘要校验：错型/无法对账/变源分别结构化拒绝，不回显用户值。 */
function verifyExpectedDigest(expected: unknown, temporalDigest: string | null): void {
  if (typeof expected !== 'string' || !SHA256_PATTERN.test(expected)) {
    reject(TEMPORAL_PAGE_REASONS.DIGEST_TYPE, 'temporalDigest 必须为 64 位小写十六进制：显式非法摘要结构化拒绝');
  }
  if (temporalDigest === null) {
    reject(TEMPORAL_PAGE_REASONS.DIGEST_UNVERIFIABLE, '当前源缺必要 sha256（或无源），同源摘要无法对账；不冒充已核，结构化拒绝');
  }
  if (expected !== temporalDigest) {
    reject(TEMPORAL_PAGE_REASONS.DIGEST_MISMATCH, 'temporalDigest 与当前源投影不一致：源已变化，变源必须拒');
  }
}

function normalizeOffset(offset: unknown, total: number): number {
  // 直接 throw（不经 reject 助手）：确保控制流收窄 offset: number。
  if (typeof offset !== 'number' || !Number.isInteger(offset)) {
    throw new DvpError(TEMPORAL_PAGE_REASONS.OFFSET_TYPE, 'offset 必须为非负整数：错型结构化拒绝');
  }
  if (offset < 0 || offset > total) {
    throw new DvpError(TEMPORAL_PAGE_REASONS.OFFSET_RANGE, 'offset 越界（合法域 0..条目总数）：越界结构化拒绝');
  }
  return offset;
}

/** 同源摘要（无 entries）：状态/源 SHA/支持态/动作表状态/全量 stats/固定 notice。 */
export function temporalSummary(expectation: AlsInputExpectation | null, expectedTemporalDigest?: unknown): TemporalSummary {
  const core = projectCore(expectation);
  const { digest, reason } = computeTemporalDigest(core);
  if (expectedTemporalDigest !== undefined) verifyExpectedDigest(expectedTemporalDigest, digest);
  return {
    status: core.status,
    temporalSupport: core.temporalSupport,
    actionsSheetPresent: core.actionsSheetPresent,
    sourceSha256: core.sourceSha256,
    temporalDigest: digest,
    temporalDigestReason: reason,
    stats: core.stats,
    notice: core.notice,
  };
}

/** 同源回执分页：首偏移 0；续页必须带有效同源摘要；≤10 条/页、整页 JSON UTF8 ≤8KiB、按序无漏。 */
export function temporalPage(
  expectation: AlsInputExpectation | null,
  offset: unknown = 0,
  expectedTemporalDigest?: unknown,
): TemporalPage {
  const core = projectCore(expectation);
  const { digest, reason } = computeTemporalDigest(core);
  const entries = core.receipt === null ? [] : core.receipt.entries;
  const pageOffset = normalizeOffset(offset, entries.length);
  if (pageOffset > 0 && expectedTemporalDigest === undefined) {
    reject(TEMPORAL_PAGE_REASONS.DIGEST_REQUIRED, '续页（offset>0）必须携带有效同源 temporalDigest：漏页/无绑定拒绝');
  }
  if (expectedTemporalDigest !== undefined) verifyExpectedDigest(expectedTemporalDigest, digest);
  const build = (returned: number): TemporalPage => ({
    status: core.status,
    temporalSupport: core.temporalSupport,
    actionsSheetPresent: core.actionsSheetPresent,
    sourceSha256: core.sourceSha256,
    temporalDigest: digest,
    temporalDigestReason: reason,
    stats: core.stats,
    notice: core.notice,
    entries: entries.slice(pageOffset, pageOffset + returned),
    offset: pageOffset,
    returned,
    nextOffset: pageOffset + returned < entries.length ? pageOffset + returned : null,
  });
  let returned = Math.max(0, Math.min(ALS_TEMPORAL_PAGE_SIZE_MAX, entries.length - pageOffset));
  let page = build(returned);
  while (Buffer.byteLength(JSON.stringify(page), 'utf8') > ALS_TEMPORAL_PAGE_JSON_UTF8_LIMIT) {
    if (returned <= 1) {
      reject(TEMPORAL_PAGE_REASONS.ENTRY_TOO_LARGE, '单条回执投影超过整页 JSON UTF8 8KiB 上限：显式拒绝，不裁剪、不静默截断');
    }
    returned -= 1;
    page = build(returned);
  }
  return page;
}

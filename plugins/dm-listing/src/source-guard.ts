/** EL-15 dm-listing 来源 case 入口守卫（生产接线）。
 *
 *  来源 case 必须可追溯（来源事件、个案编号、来源版本、项目范围 + 服务端摘要）；
 *  对照独立母本逐项核对：分母按去重键独立重算、去重键、汇总层次、明细行数、字段/访视冻结映射；
 *  错版、摘要篡改、口径冲突、分母不一致一律拒绝并给出原因码。
 *
 *  REV-DSH r3-C：来源摘要必须绑定服务端实读数据（dataDigest 参与摘要计算），
 *  模型自报 trace + 自算摘要不构成凭据（禁止同一输入自证）；绑定缺失/错版/摘要不绑一律拒绝。
 *
 *  开关 `PLUGIN_SOURCE_CASE_GATE` 默认关（与平台 scenarios/plugin-source-cases.ts 同名同义）；
 *  关闭时守卫工具 fail-closed 返回 PLUGIN_SOURCE_CASE_GATE_OFF，旧 Listing 路径不受影响。
 *  本模块为纯函数：不写盘、不联网、不执行 R，只做输入校验与独立复核。
 */
import { createHash } from 'node:crypto';

export const PLUGIN_SOURCE_CASE_GATE_FLAG = 'PLUGIN_SOURCE_CASE_GATE';

/** 开关判定：未设、空串、'0'、'false'、'off'、'no' 一律关闭。 */
export function pluginSourceCaseGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[PLUGIN_SOURCE_CASE_GATE_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

export interface ListingSourceTrace {
  sourceEventId: string;
  caseId: string;
  sourceVersion: string;
  projectScope: string;
}

export interface ListingSourceCase extends ListingSourceTrace {
  /** 服务端记录的规范摘要；任何来源字段被改动都会失配。 */
  sourceDigest: string;
}

/** 服务端实读绑定：由插件生产接线在实读原始数据后记录，模型不可自报。 */
export interface ListingTrustedBinding {
  /** 服务端实读数据的版本标识（实读输出 sha256）。 */
  sourceVersion: string;
  /** 服务端实读数据摘要，参与来源摘要计算；模型不持有原文即无法伪造。 */
  dataDigest: string;
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return '';
}

/** 来源 case 规范摘要（sha256，稳定键序）。 */
export function listingSourceCaseDigestOf(trace: ListingSourceTrace): string {
  return createHash('sha256').update(canonical({
    sourceEventId: trace.sourceEventId,
    caseId: trace.caseId,
    sourceVersion: trace.sourceVersion,
    projectScope: trace.projectScope,
  })).digest('hex');
}

/** 绑定摘要：trace + 服务端 dataDigest/boundSourceVersion 一并入摘要（CR03 反自证）。 */
export function listingBoundDigestOf(trace: ListingSourceTrace, trusted: ListingTrustedBinding): string {
  return createHash('sha256').update(canonical({
    sourceEventId: trace.sourceEventId,
    caseId: trace.caseId,
    sourceVersion: trace.sourceVersion,
    projectScope: trace.projectScope,
    boundSourceVersion: trusted.sourceVersion,
    dataDigest: trusted.dataDigest,
  })).digest('hex');
}

/** 构造带摘要的来源 case（调用方装配用；有服务端绑定时必须用绑定摘要）。 */
export function buildListingSourceCase(trace: ListingSourceTrace, trusted?: ListingTrustedBinding): ListingSourceCase {
  return { ...trace, sourceDigest: trusted ? listingBoundDigestOf(trace, trusted) : listingSourceCaseDigestOf(trace) };
}

/** CR03 反自证校验：来源 case 必须绑定服务端实读数据；缺失/错版/摘要不绑返回原因码，通过返回 null。 */
export function listingTrustedBindingViolation(
  sourceCase: ListingSourceCase | null | undefined,
  trusted: ListingTrustedBinding | null | undefined,
): string | null {
  if (!trusted || typeof trusted.sourceVersion !== 'string' || trusted.sourceVersion === ''
    || typeof trusted.dataDigest !== 'string' || trusted.dataDigest === '') return 'SOURCE_BINDING_MISSING';
  if (!traceFieldsPresent(sourceCase)) return 'SOURCE_CASE_MISSING';
  if (sourceCase.sourceVersion !== trusted.sourceVersion) return 'SOURCE_VERSION_UNBOUND';
  if (sourceCase.sourceDigest !== listingBoundDigestOf(sourceCase, trusted)) return 'SOURCE_CASE_UNBOUND';
  return null;
}

/** REV-DSH r6-C6 CR01：run 身份只取 worker reader 经 ctx.clinicalKnowledge.runId 注入的真实 run
 *  （宿主 pipeline.js:109 每次调用 rootCallId=callId、不是 run；禁止 callId 回退与模型自报）。
 *  空串/非字符串一律视为缺源（fail-closed）。 */
export function listingRunIdOf(knowledge: unknown): string | null {
  const runId = (knowledge as { runId?: unknown } | null | undefined)?.runId;
  return typeof runId === 'string' && runId.trim() !== '' ? runId.trim() : null;
}

/** 会话作用域：exec.agent.session 对象（宿主合同）；缺失返回 null（fail-closed）。 */
export function listingSessionOf(exec: unknown): object | null {
  const session = (exec as { agent?: { session?: unknown } } | null | undefined)?.agent?.session;
  return session !== null && typeof session === 'object' ? (session as object) : null;
}

/** 实读绑定（含实读 sheet 标识与记录时的真实 run）；同一 run 读多个 sheet 时按版本各自成键，互不串用。 */
export interface ListingRunBinding extends ListingTrustedBinding {
  sheetKey: string;
  runId: string;
}

/** CR01/CR03 run+sheet 隔离校验（r7-C7：同摘要多 sheet 分桶，互不覆盖）：
 *  runBindings 结构 = 版本(摘要) → sheetKey → 绑定；check 只认同 session 同 run 内实读的绑定。
 *  本 run 无实读 → SOURCE_BINDING_MISSING（跨 run/漏实读拒）；缺 sheet 声明 → SOURCE_SHEET_MISSING；
 *  版本不在本 run 实读集合 → SOURCE_VERSION_UNBOUND；同版本下该 sheet 未实读 → SOURCE_SHEET_MISMATCH；
 *  摘要不绑 → SOURCE_CASE_UNBOUND。runId 缺失 → SOURCE_RUN_MISSING。 */
export function listingRunBindingViolation(
  sourceCase: ListingSourceCase | null | undefined,
  runBindings: ReadonlyMap<string, ReadonlyMap<string, ListingRunBinding>> | null | undefined,
  sheetKey: string | null | undefined,
  runId: string | null | undefined,
): string | null {
  if (typeof runId !== 'string' || runId.trim() === '') return 'SOURCE_RUN_MISSING';
  if (!runBindings || runBindings.size === 0) return 'SOURCE_BINDING_MISSING';
  if (!traceFieldsPresent(sourceCase)) return 'SOURCE_CASE_MISSING';
  if (typeof sheetKey !== 'string' || sheetKey.trim() === '') return 'SOURCE_SHEET_MISSING';
  const bucket = runBindings.get(sourceCase.sourceVersion);
  if (!bucket || bucket.size === 0) return 'SOURCE_VERSION_UNBOUND';
  const matched = bucket.get(sheetKey);
  if (!matched) return 'SOURCE_SHEET_MISMATCH';
  if (matched.runId !== runId) return 'SOURCE_VERSION_UNBOUND';
  return listingTrustedBindingViolation(sourceCase, matched);
}

export interface ListingGuardCore extends ListingSourceTrace {
  denominator: number;
  dedupeKey: string;
  aggregationLevel: string;
  detailRows: readonly Record<string, unknown>[];
  fieldVisitMapping: Readonly<Record<string, string>>;
  specVersion: string;
}

export interface ListingGuardReference {
  sourceVersion: string;
  denominator: number;
  dedupeKey: string;
  aggregationLevel: string;
  detailRowCount: number;
  fieldVisitMapping: Readonly<Record<string, string>>;
  specVersion: string;
}

export interface ListingGuardResult {
  ok: boolean;
  reasonCodes: readonly string[];
  differences: readonly string[];
  independent: { denominator: number; detailRows: number; dedupeKey: string } | null;
}

const traceFieldsPresent = (value: unknown): value is ListingSourceTrace => {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return ['sourceEventId', 'caseId', 'sourceVersion', 'projectScope']
    .every((key) => typeof record[key] === 'string' && String(record[key]).trim() !== '');
};

const digestOk = (sourceCase: ListingSourceCase, trusted?: ListingTrustedBinding): boolean =>
  typeof sourceCase?.sourceDigest === 'string'
  && (sourceCase.sourceDigest === listingSourceCaseDigestOf(sourceCase)
    || (trusted !== undefined && sourceCase.sourceDigest === listingBoundDigestOf(sourceCase, trusted)));

/** 生产入口必经校验：来源 case 缺失或摘要失配时返回原因码；通过返回 null。 */
export function listingSourceCaseIntakeViolation(sourceCase: ListingSourceCase | null | undefined): string | null {
  if (!traceFieldsPresent(sourceCase)) return 'SOURCE_CASE_MISSING';
  if (!digestOk(sourceCase)) return 'SOURCE_CASE_TAMPERED';
  return null;
}

const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 去重键值按原始类型归一：1 与 '1' 类型不同，不得混并；非原始值返回 null（歧义）。 */
function dedupeKeyValueOf(value: unknown): { type: string; text: string } | null {
  if (typeof value === 'string') return { type: 'string', text: value };
  if (typeof value === 'number') return Number.isFinite(value) ? { type: 'number', text: String(value) } : null;
  if (typeof value === 'boolean') return { type: 'boolean', text: String(value) };
  if (typeof value === 'bigint') return { type: 'bigint', text: value.toString() };
  return null;
}

/** 按去重键从明细行独立重算分母；缺键/缺字段/键值含分隔符/键列混型返回原因。 */
export function independentDenominator(
  detailRows: readonly Record<string, unknown>[],
  dedupeKey: string,
): { denominator: number | null; reason: string | null } {
  // 非字符串/空白键受控拒绝（DEDUPE_KEY_INVALID），不得在 split 时抛 TypeError。
  if (typeof dedupeKey !== 'string' || dedupeKey.trim() === '') {
    return { denominator: null, reason: 'DEDUPE_KEY_INVALID' };
  }
  const fields = dedupeKey.split('+').map((part) => part.trim()).filter((part) => part !== '');
  if (fields.length === 0 || fields.join('+') !== dedupeKey.replace(/\s+/g, '')) {
    return { denominator: null, reason: 'DEDUPE_KEY_INVALID' };
  }
  const keys = new Set<string>();
  const fieldTypes = new Map<string, string>();
  for (const row of detailRows) {
    if (!row || typeof row !== 'object') return { denominator: null, reason: 'DETAIL_ROW_INVALID' };
    const parts: string[] = [];
    for (const field of fields) {
      if (!(field in row) || row[field] === null || row[field] === undefined) {
        return { denominator: null, reason: `DEDUPE_FIELD_MISSING:${field}` };
      }
      const keyed = dedupeKeyValueOf(row[field]);
      // CR02：键值含单元分隔符或非原始类型会使复合键歧义，显式拒绝（fail-closed）。
      if (keyed === null || keyed.text.includes('\u001f')) {
        return { denominator: null, reason: `DEDUPE_KEY_AMBIGUOUS:${field}` };
      }
      // 同一键列类型混杂（如 1 与 '1'）报告歧义，禁止 String 强转混并，也不强造人数。
      const seenType = fieldTypes.get(field);
      if (seenType === undefined) fieldTypes.set(field, keyed.type);
      else if (seenType !== keyed.type) return { denominator: null, reason: `DEDUPE_KEY_AMBIGUOUS:${field}` };
      parts.push(keyed.text);
    }
    // CR02：复合键用含分隔符的无歧义序列化（与平台 scenarios/plugin-source-cases.ts 一致），
    // 禁止无分隔拼接（('ab','c') 与 ('a','bc') 曾碰撞为同一键）。
    keys.add(parts.join('\u001f'));
  }
  return { denominator: keys.size, reason: null };
}

/** 来源入口校验 + 独立母本对照；缺口、错版、篡改、口径冲突都返回原因码。 */
export function validateListingSourceGuard(input: {
  sourceCase: ListingSourceCase;
  core: ListingGuardCore;
  reference: ListingGuardReference;
  /** 服务端实读绑定：由生产接线传入后，绑定摘要（bound digest）同样视为已验证摘要。 */
  trusted?: ListingTrustedBinding;
}): ListingGuardResult {
  const sourceCase = input?.sourceCase;
  const core = input?.core;
  const reference = input?.reference;
  const reasonCodes: string[] = [];
  const differences: string[] = [];
  if (!traceFieldsPresent(sourceCase)) reasonCodes.push('SOURCE_CASE_MISSING');
  else if (!digestOk(sourceCase, input?.trusted)) reasonCodes.push('SOURCE_CASE_TAMPERED');
  if (!traceFieldsPresent(core)) reasonCodes.push('CORE_SOURCE_MISSING');
  else {
    if (traceFieldsPresent(sourceCase)) {
      if (core.sourceEventId !== sourceCase.sourceEventId || core.caseId !== sourceCase.caseId) reasonCodes.push('SOURCE_CASE_MISMATCH');
      if (core.sourceVersion !== sourceCase.sourceVersion) reasonCodes.push('SOURCE_VERSION_MISMATCH');
      if (core.projectScope !== sourceCase.projectScope) reasonCodes.push('SOURCE_PROJECT_MISMATCH');
    }
  }
  if (!reference || typeof reference !== 'object') {
    reasonCodes.push('REFERENCE_MISSING');
    return { ok: false, reasonCodes: [...new Set(reasonCodes)], differences, independent: null };
  }
  if (traceFieldsPresent(sourceCase) && reference.sourceVersion !== sourceCase.sourceVersion) {
    reasonCodes.push('SOURCE_VERSION_MISMATCH');
    differences.push(`来源版本不一致：来源 ${sourceCase.sourceVersion}，母本 ${reference.sourceVersion}`);
  }
  // EL15L3：口径版本双端必填非空白 string 且原值严格相等，缺/错型/空白/不等同拒。
  const coreSpec = core?.specVersion;
  const referenceSpec = reference.specVersion;
  const coreSpecValid = typeof coreSpec === 'string' && coreSpec.trim() !== '';
  const referenceSpecValid = typeof referenceSpec === 'string' && referenceSpec.trim() !== '';
  if (!coreSpecValid || !referenceSpecValid || coreSpec !== referenceSpec) {
    reasonCodes.push('SPEC_CONFLICT');
    differences.push(`口径冲突：用例 ${String(coreSpec)}，母本 ${String(referenceSpec)}`);
  }
  const rawDetailRows: unknown = core?.detailRows;
  const detailRowsInvalid = rawDetailRows !== undefined && !Array.isArray(rawDetailRows);
  const detailRows = Array.isArray(rawDetailRows) ? rawDetailRows : [];
  // EL15L3：仅 undefined 按旧约定回退空明细；显式非数组受控拒，不跳过后续复核。
  if (detailRowsInvalid) {
    reasonCodes.push('DETAIL_ROW_INVALID');
    differences.push('明细行非数组');
  }
  if (traceFieldsPresent(core)) {
    // 缺/坏分母不得跳过去重键、汇总层次、明细行数、映射与独立复核任一项。
    if (reference.dedupeKey !== core.dedupeKey) {
      reasonCodes.push('DEDUPE_KEY_MISMATCH');
      differences.push(`去重键不一致：用例 ${core.dedupeKey}，母本 ${reference.dedupeKey}`);
    }
    if (reference.aggregationLevel !== core.aggregationLevel) {
      reasonCodes.push('AGGREGATION_LEVEL_MISMATCH');
      differences.push(`汇总层次不一致：用例 ${core.aggregationLevel}，母本 ${reference.aggregationLevel}`);
    }
    if (detailRows.length !== reference.detailRowCount) {
      reasonCodes.push('DETAIL_ROW_COUNT_MISMATCH');
      differences.push(`明细行数不一致：用例 ${detailRows.length}，母本 ${reference.detailRowCount}`);
    }
    if (canonical(core.fieldVisitMapping ?? {}) !== canonical(reference.fieldVisitMapping ?? {})) {
      reasonCodes.push('FIELD_VISIT_MAPPING_MISMATCH');
      differences.push('字段/访视冻结映射与独立母本不一致');
    }
    // 分母两端须为非负安全整数；缺失/非数/越界一律同拒（DENOMINATOR_MISMATCH），非数字不得跳过对照。
    const coreDenominatorValid = isNonNegativeSafeInteger(core.denominator);
    const referenceDenominatorValid = isNonNegativeSafeInteger(reference.denominator);
    if (!coreDenominatorValid || !referenceDenominatorValid) {
      reasonCodes.push('DENOMINATOR_MISMATCH');
      differences.push('分母缺失或非法：须为非负安全整数');
    } else if (core.denominator !== reference.denominator) {
      reasonCodes.push('DENOMINATOR_MISMATCH');
      differences.push(`分母与母本不一致：用例 ${core.denominator}，母本 ${reference.denominator}`);
    }
    const independent = independentDenominator(detailRows, core.dedupeKey);
    if (independent.reason !== null) {
      reasonCodes.push(independent.reason);
    } else if (independent.denominator !== null && referenceDenominatorValid
      && independent.denominator !== reference.denominator) {
      reasonCodes.push('DENOMINATOR_MISMATCH');
      differences.push(`分母独立复核不一致：独立计算 ${independent.denominator}，母本 ${reference.denominator}`);
    }
  }
  const uniqueCodes = [...new Set(reasonCodes)];
  const dedupeKey = traceFieldsPresent(core) && typeof core.dedupeKey === 'string' ? core.dedupeKey : '';
  return {
    ok: uniqueCodes.length === 0,
    reasonCodes: uniqueCodes,
    differences,
    independent: dedupeKey !== ''
      ? { denominator: independentDenominator(detailRows, dedupeKey).denominator ?? -1, detailRows: detailRows.length, dedupeKey }
      : null,
  };
}

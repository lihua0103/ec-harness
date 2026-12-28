/** EL-02 统一终态分类与退出码：COMPLETE / FAILED / TIMEOUT / PARTIAL / MISSING_DIGEST / STALE_ARTIFACT。
 *  只有 COMPLETE + 权威回执 + 摘要匹配才允许正式评分/学习；其余终态只进入诊断留存。 */
import { codedError } from '../dvp-learning-round/errors.mjs';

export const TERMINAL_STATES = ['COMPLETE', 'FAILED', 'TIMEOUT', 'PARTIAL', 'MISSING_DIGEST', 'STALE_ARTIFACT'];
export const TERMINAL_EXIT_CODES = {
  COMPLETE: 0,
  FAILED: 2,
  TIMEOUT: 3,
  PARTIAL: 4,
  MISSING_DIGEST: 5,
  STALE_ARTIFACT: 6,
};

const STEP_DONE_STATES = new Set(['DONE', 'COMPLETED', 'SUCCEEDED', 'SKIPPED']);

export function terminalExitCode(state) {
  return Object.prototype.hasOwnProperty.call(TERMINAL_EXIT_CODES, state) ? TERMINAL_EXIT_CODES[state] : 1;
}

function stepsIncomplete(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return false;
  return steps.some((step) => !STEP_DONE_STATES.has(String(step?.state ?? '').toUpperCase()));
}

/** R1-QC AC4 §9：正式 QC 封存终稿判定输入校验——结构化对象全字段齐备才算受权，
 *  不接受裸布尔或残缺对象；任一条件缺失/为假即不构成受权（mismatch 维持 STALE_ARTIFACT）。 */
function qcSealAuthorityComplete(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return typeof value.leadRunId === 'string' && value.leadRunId.trim() !== ''
    && value.producerMatch === true
    && value.roundEchoMatch === true
    && typeof value.consumerRunId === 'string' && value.consumerRunId.trim() !== ''
    && value.verdictAuthorized === true
    && value.registeredMatch === true
    && value.diskDigestMatch === true
    && typeof value.parentReceiptId === 'string' && value.parentReceiptId.trim() !== '';
}

/** 终态分类（纯函数）。
 *  优先级：超时→TIMEOUT；查询失败受控失败→PARTIAL（AC3，非成功不评分）；队形失败→FAILED；无生成件→FAILED；
 *  sha 校验 skipped/缺回执→MISSING_DIGEST；sha 不一致/旧件→STALE_ARTIFACT；步骤未全部完成→PARTIAL；全部满足→COMPLETE。
 *  AC4：sha 不一致但受权 QC 封存终稿判定输入（qcSealAuthoritative）§9 全条件核验通过时，按封存终稿继续判定，不降级 STALE_ARTIFACT。 */
export function classifyTerminalState({
  timedOut = false,
  formationFailed = false,
  formationQueryFailed = false,
  generatedProduced = null,
  steps = null,
  shaVerdict = null,
  receipt = null,
  qcSealAuthoritative = null,
  partial = false,
} = {}) {
  const reasons = [];
  if (timedOut) reasons.push('FORMATION_TIMEOUT');
  if (formationQueryFailed) reasons.push('FORMATION_QUERY_FAILED');
  if (formationFailed) reasons.push('FORMATION_FAILED');
  if (generatedProduced === false) reasons.push('GENERATED_NOT_FOUND');
  if (partial === true) reasons.push('PARTIAL_MARKED');
  let state;
  if (timedOut) {
    state = 'TIMEOUT';
  } else if (formationQueryFailed) {
    // AC3：查询连续失败受控失败按 PARTIAL 非成功口径，不进入正式评分/学习。
    state = 'PARTIAL';
  } else if (formationFailed) {
    state = 'FAILED';
  } else if (generatedProduced === false) {
    state = 'FAILED';
  } else if (partial === true) {
    state = 'PARTIAL';
  } else {
    const status = shaVerdict?.status ?? null;
    // AC4：受权 QC 封存终稿（§9 全条件核验通过）时，sha 不一致不降级 STALE_ARTIFACT，
    // 改按封存终稿继续其余守卫（步骤/回执/资格）；lead 差异仍留审计 reason，不新增终态。
    const qcAuthorized = qcSealAuthorityComplete(qcSealAuthoritative);
    const leadMismatchAuthorized = status === 'mismatch' && qcAuthorized;
    if (leadMismatchAuthorized) {
      reasons.push(shaVerdict?.reason ?? 'GENERATED_SHA_MISMATCH', 'QC_SEALED_FINAL_AUTHORITY');
    }
    const effectiveStatus = leadMismatchAuthorized ? 'match' : status;
    if (status === 'mismatch' && !leadMismatchAuthorized) {
      state = 'STALE_ARTIFACT';
      reasons.push(shaVerdict?.reason ?? 'GENERATED_SHA_MISMATCH');
    } else if (effectiveStatus !== 'match') {
      state = 'MISSING_DIGEST';
      reasons.push(shaVerdict?.reason ?? 'LEAD_SHA_FIELD_MISSING');
    } else if (stepsIncomplete(steps)) {
      state = 'PARTIAL';
      reasons.push('STEPS_INCOMPLETE');
    } else if (receipt === null || receipt === undefined) {
      // EL-02 硬规则：缺权威回执一律不得判 COMPLETE（缺证不是成功）。
      state = 'MISSING_DIGEST';
      reasons.push('FINAL_RECEIPT_MISSING');
    } else if (receipt.schemaVersion !== 'final-receipt/v1') {
      state = 'MISSING_DIGEST';
      reasons.push('FINAL_RECEIPT_SCHEMA_INVALID');
    } else if (receipt.state !== 'ACTIVE' || receipt.terminalState !== 'COMPLETE'
      || receipt.receiptType !== 'final' || receipt.eligibility?.state !== 'ELIGIBLE') {
      state = 'STALE_ARTIFACT';
      if (receipt.state !== 'ACTIVE') reasons.push('FINAL_RECEIPT_NOT_ACTIVE');
      else if (receipt.terminalState !== 'COMPLETE') reasons.push('RECEIPT_TERMINAL_NOT_COMPLETE');
      else if (receipt.receiptType !== 'final') reasons.push('RECEIPT_NOT_FORMAL_FINAL');
      else reasons.push('ELIGIBILITY_NOT_ELIGIBLE');
    } else {
      state = 'COMPLETE';
    }
  }
  return {
    state,
    reasons,
    exitCode: terminalExitCode(state),
    formalScorable: state === 'COMPLETE',
    diagnosticOnly: state !== 'COMPLETE',
  };
}

/** 正式评分/学习准入断言：非 COMPLETE 立即抛 FORMAL_STATE_NOT_COMPLETE（硬规则，不设绕过开关）。 */
export function assertFormalTerminal(stateOrInput) {
  let result;
  if (typeof stateOrInput === 'string') {
    result = {
      state: stateOrInput,
      reasons: stateOrInput === 'COMPLETE' ? [] : [`TERMINAL_${stateOrInput}`],
      exitCode: terminalExitCode(stateOrInput),
      formalScorable: stateOrInput === 'COMPLETE',
      diagnosticOnly: stateOrInput !== 'COMPLETE',
    };
  } else if (stateOrInput && typeof stateOrInput === 'object' && typeof stateOrInput.state === 'string' && Array.isArray(stateOrInput.reasons)) {
    result = stateOrInput;
  } else {
    result = classifyTerminalState(stateOrInput);
  }
  if (result.state !== 'COMPLETE') {
    throw codedError('FORMAL_STATE_NOT_COMPLETE', `终态 ${result.state}（${result.reasons.join(',') || '非 COMPLETE'}）仅可诊断，不得进入正式评分或学习`);
  }
  return result;
}

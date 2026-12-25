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

/** 终态分类（纯函数）。
 *  优先级：超时→TIMEOUT；队形失败→FAILED；无生成件→FAILED；sha 校验 skipped/缺回执→MISSING_DIGEST；
 *  sha 不一致/旧件→STALE_ARTIFACT；步骤未全部完成→PARTIAL；全部满足→COMPLETE。 */
export function classifyTerminalState({
  timedOut = false,
  formationFailed = false,
  generatedProduced = null,
  steps = null,
  shaVerdict = null,
  receipt = null,
  partial = false,
} = {}) {
  const reasons = [];
  if (timedOut) reasons.push('FORMATION_TIMEOUT');
  if (formationFailed) reasons.push('FORMATION_FAILED');
  if (generatedProduced === false) reasons.push('GENERATED_NOT_FOUND');
  if (partial === true) reasons.push('PARTIAL_MARKED');
  let state;
  if (timedOut) {
    state = 'TIMEOUT';
  } else if (formationFailed) {
    state = 'FAILED';
  } else if (generatedProduced === false) {
    state = 'FAILED';
  } else if (partial === true) {
    state = 'PARTIAL';
  } else {
    const status = shaVerdict?.status ?? null;
    if (status === 'mismatch') {
      state = 'STALE_ARTIFACT';
      reasons.push(shaVerdict?.reason ?? 'GENERATED_SHA_MISMATCH');
    } else if (status !== 'match') {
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

/** EL-02 学习/正式评分入口同口径守卫：仅「COMPLETE + 权威回执 + 实际摘要一致 + runId 有效」
 *  才允许进入正式分数或学习；无回执、sha skipped、runId 缺失或 'scoring' 占位、TIMEOUT/PARTIAL/
 *  缺摘要/旧件一律拒绝并返回明确错误码，只可进入诊断。硬规则，不设绕过开关。 */
import { codedError } from './errors.mjs';

export const FORMAL_TERMINAL_STATES = ['COMPLETE', 'FAILED', 'TIMEOUT', 'PARTIAL', 'MISSING_DIGEST', 'STALE_ARTIFACT'];

function isSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

/** 终态是否允许进入正式评分/学习；返回判定对象，不抛错。 */
export function evaluateFormalInput({
  terminalState,
  receipt,
  expectedDigest,
  actualDigest,
  runId,
  receiptDigest,
} = {}) {
  const reasons = [];
  const state = typeof terminalState === 'string' ? terminalState : terminalState?.state ?? null;
  if (!state) reasons.push('FORMAL_STATE_MISSING');
  else if (state !== 'COMPLETE') reasons.push(`FORMAL_STATE_NOT_COMPLETE:${state}`);
  if (!runId || runId === 'scoring') reasons.push('RUN_ID_INVALID');
  if (!receipt || typeof receipt !== 'object') reasons.push('FINAL_RECEIPT_MISSING');
  else {
    if (receipt.schemaVersion !== 'final-receipt/v1') reasons.push('FINAL_RECEIPT_SCHEMA_INVALID');
    if (receipt.state !== 'ACTIVE') reasons.push('FINAL_RECEIPT_NOT_ACTIVE');
    if (receipt.terminalState !== 'COMPLETE') reasons.push('RECEIPT_TERMINAL_NOT_COMPLETE');
    if (receipt.receiptType !== 'final') reasons.push('RECEIPT_TYPE_NOT_FINAL');
    // 缺 eligibility 或状态非 ELIGIBLE 一律拒绝（缺证不是成功）。
    if (receipt.eligibility?.state !== 'ELIGIBLE') reasons.push('ELIGIBILITY_NOT_ELIGIBLE');
    const receiptSha = typeof receipt.artifact?.sha256 === 'string' ? receipt.artifact.sha256.toLowerCase() : null;
    if (!isSha256(receiptSha)) reasons.push('RECEIPT_ARTIFACT_DIGEST_MISSING');
    else if (isSha256(actualDigest) && receiptSha !== actualDigest.toLowerCase()) reasons.push('ARTIFACT_DIGEST_MISMATCH');
  }
  if (!isSha256(expectedDigest)) reasons.push('EXPECTED_DIGEST_MISSING');
  if (!isSha256(actualDigest)) reasons.push('ACTUAL_DIGEST_MISSING');
  if (isSha256(expectedDigest) && isSha256(actualDigest) && expectedDigest.toLowerCase() !== actualDigest.toLowerCase()) {
    reasons.push('ARTIFACT_DIGEST_MISMATCH');
  }
  if (receiptDigest && typeof receiptDigest === 'string' && receipt?.receiptId && receiptDigest !== receipt.receiptId) {
    reasons.push('RECEIPT_ID_MISMATCH');
  }
  return { ok: reasons.length === 0, state, reasons };
}

/** 硬守卫：不满足即抛明确错误码（非零退出由调用方按错误码映射）。 */
export function assertFormalInput(input = {}) {
  const verdict = evaluateFormalInput(input);
  if (verdict.ok) {
    return {
      ok: true,
      state: 'COMPLETE',
      digest: String(input.actualDigest).toLowerCase(),
      receiptId: input.receipt?.receiptId ?? null,
      revision: input.receipt?.revision ?? null,
    };
  }
  const reasons = verdict.reasons;
  let code = 'FINAL_RECEIPT_INVALID';
  if (reasons.some((reason) => reason.startsWith('FORMAL_STATE_NOT_COMPLETE'))) code = 'FORMAL_STATE_NOT_COMPLETE';
  else if (reasons.some((reason) => reason === 'ARTIFACT_DIGEST_MISMATCH')) code = 'ARTIFACT_DIGEST_MISMATCH';
  else if (reasons.some((reason) => reason.endsWith('_MISSING') || reason === 'RUN_ID_INVALID')) {
    code = reasons.includes('FINAL_RECEIPT_MISSING') ? 'FINAL_RECEIPT_INVALID' : 'MISSING_DIGEST';
    if (reasons.includes('FINAL_RECEIPT_MISSING') || reasons.includes('RUN_ID_INVALID')) code = 'FINAL_RECEIPT_INVALID';
  } else if (reasons.some((reason) => reason === 'FINAL_RECEIPT_NOT_ACTIVE' || reason === 'FINAL_RECEIPT_SCHEMA_INVALID'
    || reason === 'RECEIPT_TYPE_NOT_FINAL' || reason === 'RECEIPT_TERMINAL_NOT_COMPLETE' || reason === 'ELIGIBILITY_NOT_ELIGIBLE'
    || reason === 'RECEIPT_ARTIFACT_DIGEST_MISSING' || reason === 'RECEIPT_ID_MISMATCH')) {
    code = 'FINAL_RECEIPT_INVALID';
  }
  throw codedError(code, `正式入口守卫拒绝：${reasons.join(',')}`);
}

/** 退出码映射：COMPLETE=0；其余终态各自非零，便于 CLI 明确失败而非静默成功。 */
export const FORMAL_EXIT_CODES = {
  COMPLETE: 0,
  FAILED: 2,
  TIMEOUT: 3,
  PARTIAL: 4,
  MISSING_DIGEST: 5,
  STALE_ARTIFACT: 6,
};

export function formalExitCodeOf(state) {
  return Object.prototype.hasOwnProperty.call(FORMAL_EXIT_CODES, state) ? FORMAL_EXIT_CODES[state] : 1;
}

/** 队形终态轮询：GET /works/:id/formation，全部步骤进入终态即返回；超时如实返回 timedOut。 */

export const TERMINAL_STEP_STATES = new Set(['DONE', 'FAILED', 'CANCELLED', 'SKIPPED', 'DEGRADED']);
const DEFAULT_SLEEP = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function isFormationTerminal(view) {
  const steps = Array.isArray(view?.steps) ? view.steps : [];
  return steps.length > 0 && steps.every((step) => TERMINAL_STEP_STATES.has(step?.state));
}

export function findFailedSteps(view) {
  const steps = Array.isArray(view?.steps) ? view.steps : [];
  return steps.filter((step) => step?.state === 'FAILED');
}

export function hasFormationFailure(view) {
  return findFailedSteps(view).length > 0;
}

const REDACT_RULES = [
  [/Bearer\s+\S+/gi, 'Bearer [REDACTED]'],
  [/(token|secret|password|authorization)\s*[=:]\s*\S+/gi, '$1=[REDACTED]'],
];

function sanitizeReason(value, maxLength = 160) {
  const raw = typeof value === 'string'
    ? value
    : (value === null || value === undefined ? '' : JSON.stringify(value));
  let text = raw.replace(/\s+/g, ' ').trim();
  for (const [pattern, replacement] of REDACT_RULES) text = text.replace(pattern, replacement);
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/** 汇总失败步骤的 stepId/roleId/lastReason（脱敏截断）。 */
export function summarizeFormationFailure(failedSteps, { maxLength = 300 } = {}) {
  const steps = Array.isArray(failedSteps) ? failedSteps : [];
  const parts = steps.map((step) => {
    const stepId = step?.stepId ?? 'unknown';
    const roleId = step?.roleId ?? '-';
    const reason = sanitizeReason(step?.lastReason) || '无 lastReason';
    return `${stepId}/${roleId}: ${reason}`;
  });
  const text = `队形步骤 FAILED：${parts.join('；')}`;
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/** 轮询队形直到全部步骤终态或超过 timeoutMs；未到截止连续 5 次查询失败按受控失败返回
 *  （timedOut:false、queryFailed:true、view:null、lastError 固定 FORMATION_QUERY_FAILED，不回显底层错误）；
 *  第 5 错已到截止则按真超时返回；4 错后查询成功即清零计数。 */
export async function waitFormationTerminal({
  client,
  workId,
  expectedFormationId,
  timeoutMs,
  pollIntervalMs = 20_000,
  now = Date.now,
  sleep = DEFAULT_SLEEP,
  onPoll,
}) {
  const deadline = now() + timeoutMs;
  let view = null;
  let lastError = null;
  let failures = 0;
  while (true) {
    try {
      const response = await client.getFormation(workId);
      if (response.status < 300 && response.json) {
        view = response.json;
        lastError = null;
        failures = 0;
        if (expectedFormationId !== undefined) {
          // F1→F2：受理 id 逐轮锁定（非仅终态）。成功响应缺 id 或换 id 立即受控失败，不留旧 view；
          // 5 次计数只针对查询错误，成功轮不受其影响，id 缺失不伪造。
          const actualId = typeof view.formationId === 'string' && view.formationId.trim().length > 0
            ? view.formationId
            : null;
          if (actualId === null || actualId !== expectedFormationId) {
            const faultCode = actualId === null ? 'FORMATION_ID_MISSING' : 'FORMATION_ID_CHANGED';
            return { timedOut: false, view: null, failedSteps: [], formationIdFault: faultCode, lastError: faultCode };
          }
        }
        if (typeof onPoll === 'function') onPoll(view);
        const failedSteps = findFailedSteps(view);
        if (failedSteps.length > 0) {
          return { timedOut: false, failed: true, view, lastError: null, failedSteps };
        }
        if (isFormationTerminal(view)) return { timedOut: false, view, lastError: null };
      } else {
        lastError = `GET formation HTTP ${response.status}`;
        failures += 1;
      }
    } catch (error) {
      lastError = error?.message ?? String(error);
      failures += 1;
    }
    if (failures >= 5) {
      // AC3（主控裁决）：未到截止连续 5 次查询失败＝受控失败，不是超时也不是模型失败；
      // 不留旧 view/steps（防旧 view 触发消费/评分/激活），lastError 固定码不泄明文。
      if (now() < deadline) {
        return { timedOut: false, queryFailed: true, view: null, failedSteps: [], lastError: 'FORMATION_QUERY_FAILED' };
      }
      return { timedOut: true, view, lastError };
    }
    if (now() >= deadline) return { timedOut: true, view, lastError };
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - now())));
  }
}

/** 从队形视图找独立评审步骤（roleId clinical.qc / stepId review）及最近一次 Run。 */
export function findReviewStepRun(view) {
  const steps = Array.isArray(view?.steps) ? view.steps : [];
  const step = steps.find((item) => item?.stepId === 'review') ?? steps.find((item) => item?.roleId === 'clinical.qc');
  if (!step) return null;
  const runId = step.runId ?? step.activeRunId ?? null;
  return { stepId: step.stepId, roleId: step.roleId, state: step.state ?? null, runId };
}

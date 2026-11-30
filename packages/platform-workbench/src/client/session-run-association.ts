/**
 * Work ↔ native Session ↔ Run association for the run view (D16, lane W — synthetic slice).
 *
 * The upstream Host is authoritative: a run's `result.sessionId` is the ONLY identity that may be
 * shown as that run's native conversation. This module holds the pure decision logic so the honesty
 * rules can be unit-tested without React:
 *
 *  - a run that recorded no native session id is `unavailable` — the center stays on the Work chat,
 *    it never fabricates a blank transcript or rebinds an unrelated session;
 *  - a retain/read failure is classified into a STABLE code (unknown / cross-home vs released vs
 *    other) instead of surfacing a raw, unstable API string as the operator-facing reason.
 *
 * Real-host behaviour is NOT_RUN here (S4 / D22 verify it against a live host). These are the
 * synthetic-slice contracts only; see docs/DEV-D04-NATIVE-SEAM-MATRIX.md §1 "跨 home 会话载入".
 */

/** Stable reason codes for why a run's native engine session cannot be shown. */
export type RunSessionUnavailableCode =
  | 'RUN_SESSION_MISSING'
  | 'RUN_SESSION_UNKNOWN'
  | 'RUN_SESSION_RELEASED'
  | 'RUN_SESSION_UNAVAILABLE'

export type RunSessionUnavailableReasonKey =
  | 'runSession.missing'
  | 'runSession.unknown'
  | 'runSession.released'
  | 'runSession.unavailable'

export interface RunSessionBound {
  readonly status: 'bound'
  readonly sessionId: string
}

export interface RunSessionUnavailable {
  readonly status: 'unavailable'
  readonly code: RunSessionUnavailableCode
  readonly reasonKey: RunSessionUnavailableReasonKey
  readonly reason: string
}

export type RunSessionAssociation = RunSessionBound | RunSessionUnavailable

/** One stable operator-facing heading key, reused by the UI and locked by the guard tests. */
export const RUN_SESSION_UNAVAILABLE_TITLE_KEY = 'runSession.unavailableTitle' as const
/** @deprecated use RUN_SESSION_UNAVAILABLE_TITLE_KEY */
export const RUN_SESSION_UNAVAILABLE_TITLE = RUN_SESSION_UNAVAILABLE_TITLE_KEY

/**
 * Decide the association from the run detail alone. The server is authoritative: no id, no Chat.
 * A run whose `result` is null, or whose session id is missing/empty, is honestly unavailable — it
 * must never be rendered as a real conversation.
 */
export function associationFromRunDetail(
  detail: { result: { sessionId?: string | null } | null } | null | undefined,
): RunSessionAssociation {
  const sessionId = detail?.result?.sessionId
  if (typeof sessionId === 'string' && sessionId.length > 0) {
    return { status: 'bound', sessionId }
  }
  return {
    status: 'unavailable',
    code: 'RUN_SESSION_MISSING',
    reasonKey: 'runSession.missing',
    reason: '这次运行没有记录原生会话（可能不是原生运行，或结果未携带会话 id）。',
  }
}

/**
 * Classify a retain/read failure into a stable code + a human reason. The raw message is kept only
 * for the generic fallback; the known shapes get a fixed, architecture-facing explanation so the
 * same cause always reads the same way (D04 gap: "依赖 API 返回文本而非稳定错误码").
 */
export function classifyRunSessionFailure(message: string): RunSessionUnavailable {
  const text = (message ?? '').trim()
  const lower = text.toLowerCase()
  if (lower.includes('unknown session') || lower.includes('session/conflict') || lower.includes('not found')) {
    return {
      status: 'unavailable',
      code: 'RUN_SESSION_UNKNOWN',
      reasonKey: 'runSession.unknown',
      reason: '当前宿主不识别该运行会话（它可能属于另一个 home，或已被删除）。',
    }
  }
  if (lower.includes('releas')) {
    return {
      status: 'unavailable',
      code: 'RUN_SESSION_RELEASED',
      reasonKey: 'runSession.released',
      reason: '该运行会话的引用已释放，无法在当前视图挂载。',
    }
  }
  return {
    status: 'unavailable',
    code: 'RUN_SESSION_UNAVAILABLE',
    reasonKey: 'runSession.unavailable',
    reason: text.length > 0 ? text : '运行会话暂时不可载入。',
  }
}
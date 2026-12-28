/**
 * Work ↔ native Session ↔ Run association for the run view (D16, lane W — synthetic slice).
 *
 * The upstream Host is authoritative: a run's `anchor` (new contract) or legacy `result.sessionId`
 * is the ONLY identity that may be shown as that run's conversation. This module holds the pure
 * decision logic so the honesty rules can be unit-tested without React:
 *
 *  - a run with an `anchor` is `projected`: its conversation is projected from the run record and
 *    may execute in a different execution domain — never an "unavailable" error, never a
 *    cross-home retain. Only when the anchored session belongs to the CURRENT host home is it
 *    retainable;
 *  - a legacy run with a recorded native session id (no anchor) is `bound` to that exact session;
 *  - a run that recorded neither is `unavailable` — the UI falls back to the read-only run record
 *    projection and never fabricates a blank transcript or rebinds an unrelated session;
 *  - a retain/read failure is classified into a STABLE code (unknown / cross-home vs released vs
 *    other) instead of surfacing a raw, unstable API string as the operator-facing reason.
 *
 * Real-host behaviour is NOT_RUN here (S4 / D22 verify it against a live host). These are the
 * synthetic-slice contracts only; see docs/DEV-D04-NATIVE-SEAM-MATRIX.md §1 "跨 home 会话载入".
 */
import { describeCode, type RunAnchor } from '../api.js'
import { redactLocalPaths } from './run-conversation.js'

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

/** A run anchored to a conversation: shown as the run conversation projection. */
export interface RunSessionProjected {
  readonly status: 'projected'
  readonly sessionId: string
  readonly source: 'page' | 'chat'
  readonly anchor: RunAnchor
  /** True only when `anchor.sessionId` belongs to the current host home (may be retained). */
  readonly retainable: boolean
  readonly reasonKey: 'runSession.projected'
  readonly reason: string
}

export interface RunSessionUnavailable {
  readonly status: 'unavailable'
  readonly code: RunSessionUnavailableCode
  readonly reasonKey: RunSessionUnavailableReasonKey
  readonly reason: string
  /** CR-02：原始报文（已路径脱敏）；只进默认关闭的技术详情，不上首屏。 */
  readonly technical?: string
}

export type RunSessionAssociation = RunSessionBound | RunSessionProjected | RunSessionUnavailable

/** What this host home can claim as its own sessions (never another home's). */
export interface RunHostHome {
  /** The Work's own bound session on this host. */
  readonly workSessionId?: string | null
  /** Session ids known to this host's session catalog. */
  readonly knownSessionIds?: readonly string[]
  /** Optional predicate covering both sources above. */
  readonly isHostHome?: (sessionId: string) => boolean
}

export interface RunAssociationDetail {
  readonly result?: { readonly sessionId?: string | null } | null
  readonly anchor?: RunAnchor | null
  readonly sessionId?: string | null
}

/** One stable operator-facing heading key, reused by the UI and locked by the guard tests. */
export const RUN_SESSION_UNAVAILABLE_TITLE_KEY = 'runSession.unavailableTitle' as const
/** @deprecated use RUN_SESSION_UNAVAILABLE_TITLE_KEY */
export const RUN_SESSION_UNAVAILABLE_TITLE = RUN_SESSION_UNAVAILABLE_TITLE_KEY

/** Whether an anchor's session belongs to the CURRENT host home (so it may be retained). */
export function anchorBelongsToHostHome(
  anchor: RunAnchor | null | undefined,
  home: RunHostHome | null | undefined,
): boolean {
  const sessionId = anchor?.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) return false
  if (!home) return false
  if (typeof home.isHostHome === 'function' && home.isHostHome(sessionId)) return true
  if (typeof home.workSessionId === 'string' && home.workSessionId.length > 0 && sessionId === home.workSessionId) return true
  return Array.isArray(home.knownSessionIds) && home.knownSessionIds.includes(sessionId)
}

/**
 * Decide the association from the run detail alone. The server is authoritative: an anchored run
 * is a run conversation projection (cross-domain execution is noted, never an unavailable error);
 * a legacy run's `result.sessionId` is bound to that exact session; no id, no Chat.
 */
export function associationFromRunDetail(
  detail: RunAssociationDetail | null | undefined,
  options?: { hostHome?: RunHostHome | null },
): RunSessionAssociation {
  // 2026-12-27（UI 数据流修复）：运行页面与会话 chat 必须读同一份真实对话。
  // 本次运行实际产生的原生会话（result.sessionId）是唯一权威数据源：存在即绑定到它
  // （host home 统一后可由工作台直接 retain 原生会话）；锚定会话只是发起时的工作绑定，
  // 仅在运行尚未产出自己会话（例如失败前）时回落到运行投影。
  const nativeSessionId = detail?.result?.sessionId
  if (typeof nativeSessionId === 'string' && nativeSessionId.length > 0) {
    return { status: 'bound', sessionId: nativeSessionId }
  }
  const anchor = detail?.anchor
  if (anchor && typeof anchor.sessionId === 'string' && anchor.sessionId.length > 0) {
    const source: 'page' | 'chat' = anchor.source === 'chat' ? 'chat' : 'page'
    return {
      status: 'projected',
      sessionId: anchor.sessionId,
      source,
      anchor,
      retainable: anchorBelongsToHostHome(anchor, options?.hostHome),
      reasonKey: 'runSession.projected',
      reason: '该运行尚未记录独立原生会话；对话以运行投影展示，不跨 home 挂载宿主会话。',
    }
  }
  const sessionId = detail?.sessionId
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
    // CR-02：兜底不再把原始 `CODE: detail` 铺上首屏——人话 + 原文（脱敏）进折叠技术详情。
    reason: text.length > 0 ? describeCode(text) : '运行会话暂时不可载入。',
    technical: text.length > 0 ? redactLocalPaths(text) : undefined,
  }
}

/** 会话目录冷启动/重启后的竞态错误判定（2026-12-22 修复）：宿主 retain 在目录未收录时抛
 *  这些形态；展示层 errorText 已人话化，重试判断必须用 errorDetail 原文。 */
export function isSessionRetainRace(detail: string): boolean {
  return /unknown session|session\/conflict|not found|no such session|missing session/i.test(String(detail ?? ''))
}

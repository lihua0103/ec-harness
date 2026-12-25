/**
 * Employee-host anti-bypass decisions (D22, lane W — synthetic slice).
 *
 * The employee Web host is a browser that the upstream Host treats as `owner` (D04 matrix §1:
 * `connection/README.md:49`), so the ONLY place an employee-grade refusal is real is the enterprise
 * control plane. This module turns those control-plane answers into UI states that stay honest
 * instead of degrading into a fabricated success:
 *
 *  - a 401/403/404 read is TERMINAL: the surface states the refusal (with the server's own code),
 *    renders no rows it did not receive and offers no silent retry;
 *  - a rejected answer keeps the employee's draft, is never auto-resent, and a forbidden/closed
 *    answer is not offered for another attempt;
 *  - a refresh/deep-link restore to a Work whose session is gone (revoked, unbound, archived away)
 *    reports "unavailable" instead of auto-creating a replacement conversation;
 *  - a deep link naming an application the project's approved catalogue no longer offers says so
 *    instead of silently retargeting the create form to a different application;
 *  - a downloaded artifact is re-hashed and refused when it does not match the sealed digest.
 *
 * Pure decisions only (no React, DOM or transport) so the synthetic slice is unit-testable. Real
 * host behaviour remains NOT_RUN (S4 / D22 verifies it against a live host).
 */
import { PlatformApiError, errorText, errorDetail } from '../api.js'

/** A read/write the server refused, a resource it no longer exposes, or a transient failure. */
export type HostAccessState =
  /** 401/403: the server refused this identity. Terminal — never retried silently, never filled in. */
  | { kind: 'denied'; code: string; status: number; message: string; detail: string; retry: false }
  /** 404: unknown or no longer visible to this identity. Terminal for the same reasons. */
  | { kind: 'missing'; code: string; status: number; message: string; detail: string; retry: false }
  /** Transport/other failure: the page may offer an explicit manual retry; it never retries itself. */
  | { kind: 'failed'; code: string; status: number | null; message: string; detail: string; retry: true }

/**
 * Classify a failed control-plane call. A known 401/403/404 is terminal and carries the server's
 * stable code; anything else is a transient failure a person may retry by hand.
 */
export function accessStateFrom(reason: unknown): HostAccessState {
  if (reason instanceof PlatformApiError) {
    const code = reason.code
    const status = reason.status
    if (status === 401 || status === 403) {
      return {
        kind: 'denied',
        code,
        status,
        // QA-01：拒绝句式保留，但不再内嵌原始 code/detail——人话由 errorText 给出。
        message: `该请求被服务端拒绝：${errorText(reason)}未显示任何未获准的数据。`,
        detail: errorDetail(reason),
        retry: false,
      }
    }
    if (status === 404) {
      return {
        kind: 'missing',
        code,
        status,
        message: `该资源对当前身份不可见或已不存在：${errorText(reason)}`,
        detail: errorDetail(reason),
        retry: false,
      }
    }
    return { kind: 'failed', code, status, message: errorText(reason), detail: errorDetail(reason), retry: true }
  }
  return {
    kind: 'failed',
    code: 'WORKBENCH_UNAVAILABLE',
    status: null,
    message: errorText(reason),
    detail: errorDetail(reason),
    retry: true,
  }
}

/** Only an authoritative refusal/missing target invalidates a saved coordinate. */
export function restoreFailureTerminal(reason: unknown): boolean {
  // QA-01：unknown session 是对原始报文的分类，走 errorDetail（errorText 已人话化，不再携带原文）。
  return !accessStateFrom(reason).retry || errorDetail(reason).includes('unknown session')
}

/** What a failed SILENT restore does to the saved coordinate and to the visible view. */
export type RestoreFailureAction = {
  /** The refusal is authoritative: the saved coordinate is invalid and is dropped. */
  clear: boolean
  /** A transient failure: the target coordinate survives so a refresh retries the same target. */
  keep: boolean
  /** The existing copy the page shows (an i18n key, never an authored string). */
  copy: 'restore.unavailable' | 'restore.transient'
}

/**
 * Decide what a failed silent restore does. A terminal refusal (401/403/404, unknown session)
 * clears the coordinate and returns to the entry; a transport/5xx failure keeps the target
 * coordinate for a retry. Either way the page shows the entry — a failed restore never leaves the
 * PREVIOUS view on screen under a new URL, and never creates a conversation.
 */
export function restoreFailureAction(reason: unknown): RestoreFailureAction {
  const terminal = restoreFailureTerminal(reason)
  return terminal
    ? { clear: true, keep: false, copy: 'restore.unavailable' }
    : { clear: false, keep: true, copy: 'restore.transient' }
}

/** Whether a state should offer a retry control at all (terminal refusals do not). */
export function accessRetryable(state: HostAccessState): boolean {
  return state.kind === 'failed' && state.retry
}

export type AnswerFailureKind = 'forbidden' | 'closed' | 'missing' | 'failed'

export interface AnswerFailure {
  kind: AnswerFailureKind
  code: string
  message: string
  /** The employee's selections/custom text stay in the form — never cleared on failure. */
  keepDraft: true
  /** No automatic resend, ever; the page only reports what the server said. */
  autoResend: false
  /** Whether the same answer may be submitted again by an explicit user action. */
  retry: boolean
}

/**
 * Decide how a rejected answer is shown. `keepDraft`/`autoResend` are constants on purpose: the
 * decision type itself makes "clear and resend" unrepresentable.
 */
export function answerFailureFrom(reason: unknown): AnswerFailure {
  if (reason instanceof PlatformApiError) {
    if (reason.status === 401 || reason.status === 403) {
      return {
        kind: 'forbidden',
        code: reason.code,
        message: `答复被服务端拒绝：${errorText(reason)}。你填写的内容已保留，没有发送；如需继续，请由有权限的同事处理。`,
        keepDraft: true,
        autoResend: false,
        retry: false,
      }
    }
    if (reason.status === 409) {
      return {
        kind: 'closed',
        code: reason.code,
        message: `答复未提交：这个问题已被回答或已结束（${errorText(reason)}）。你填写的内容已保留。`,
        keepDraft: true,
        autoResend: false,
        retry: false,
      }
    }
    if (reason.status === 404) {
      return {
        kind: 'missing',
        code: reason.code,
        message: `答复未提交：这个问题已不存在或对当前身份不可见（${errorText(reason)}）。你填写的内容已保留。`,
        keepDraft: true,
        autoResend: false,
        retry: false,
      }
    }
    return {
      kind: 'failed',
      code: reason.code,
      message: `答复未提交：${errorText(reason)}。你填写的内容已保留，可以手动重试。`,
      keepDraft: true,
      autoResend: false,
      retry: true,
    }
  }
  return {
    kind: 'failed',
    code: 'WORKBENCH_UNAVAILABLE',
    message: `答复未提交：${errorText(reason)}。你填写的内容已保留，可以手动重试。`,
    keepDraft: true,
    autoResend: false,
    retry: true,
  }
}

/** The honest notice a refresh/deep-link restore shows when it cannot reopen the saved view. */
export const RESTORE_UNAVAILABLE_NOTICE =
  '上次打开的会话已不可用（可能已撤权、已归档或会话已不存在）；内容未重建，请从工作列表重新打开。'

export type RestoreDecision =
  | { open: 'session' }
  /** Read-only/plain detail page; only reached from an explicit user action (or archived read-only). */
  | { open: 'detail' }
  /** A restore (silent) may not rebuild anything: report unavailable and stop. */
  | { open: 'unavailable'; notice: string }

/**
 * Decide what a Work open may do. An explicit click on an unbound Work still opens its detail page
 * (which explains the binding step), but a silent refresh restore never auto-creates a conversation
 * for a Work whose session is gone — it reports the coordinate as unavailable instead.
 */
export function restoreDecision(input: {
  silent: boolean
  archived: boolean
  hasSession: boolean
}): RestoreDecision {
  // An archived Work is always the read-only detail page (never a live conversation), exactly as
  // before — even when it still has a session id on record.
  if (input.archived) return { open: 'detail' }
  if (input.hasSession) return { open: 'session' }
  if (input.silent) return { open: 'unavailable', notice: RESTORE_UNAVAILABLE_NOTICE }
  return { open: 'detail' }
}

/** The honest message a deep link to an application outside the approved catalogue shows. */
export const APP_LINK_UNAVAILABLE_NOTICE =
  '该应用不在当前项目的获准目录中（可能已停用或撤权），深链未生效；请选择其他可用应用或联系平台管理员。'

/**
 * Resolve a quick-target/deep-link application key against the project's approved catalogue. A
 * missing key is NOT replaced with the first available application — the form says the link did not
 * resolve and leaves the choice empty until the employee picks one.
 */
export function appDeepLinkVerdict(
  catalogKeys: readonly string[],
  initialAppKey: string | undefined,
): { appKey: string; unavailable: string } {
  const wanted = (initialAppKey ?? '').trim()
  if (wanted.length === 0) return { appKey: '', unavailable: '' }
  if (catalogKeys.includes(wanted)) return { appKey: wanted, unavailable: '' }
  return { appKey: '', unavailable: APP_LINK_UNAVAILABLE_NOTICE }
}

const HEX64 = /^[0-9a-f]{64}$/i

export type ArtifactVerification =
  | { ok: true; digest: string }
  | { ok: false; code: 'ARTIFACT_DIGEST_MISSING'; detail: string }
  | { ok: false; code: 'ARTIFACT_DIGEST_MISMATCH'; detail: string }

function artifactBytes(input: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (input instanceof Uint8Array) return input
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  return new Uint8Array(input)
}

/** SHA-256 of the exact downloaded bytes, lower-case hex. A pooled view is copied first so the
 *  digest never covers a backing store the artifact does not own. */
export async function sha256Hex(input: ArrayBuffer | ArrayBufferView): Promise<string> {
  const bytes = artifactBytes(input)
  const stable = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : bytes.slice()
  const digest = await globalThis.crypto.subtle.digest('SHA-256', stable as unknown as BufferSource)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Re-verify a downloaded artifact against the digest the control plane sealed for it. A missing or
 * malformed expected digest refuses the download too — "unverified" is never shown as success.
 */
export async function verifyArtifactBytes(
  bytes: ArrayBuffer | ArrayBufferView,
  expectedDigest: string | null | undefined,
): Promise<ArtifactVerification> {
  const expected = (expectedDigest ?? '').trim().toLowerCase()
  if (!HEX64.test(expected)) {
    return {
      ok: false,
      code: 'ARTIFACT_DIGEST_MISSING',
      detail: '已封存摘要缺失或格式不正确，拒绝保存未校验的下载内容',
    }
  }
  const actual = await sha256Hex(bytes)
  if (actual !== expected) {
    return {
      ok: false,
      code: 'ARTIFACT_DIGEST_MISMATCH',
      detail: `下载内容摘要 ${actual.slice(0, 12)}… 与已封存摘要 ${expected.slice(0, 12)}… 不一致，已拒绝保存`,
    }
  }
  return { ok: true, digest: actual }
}
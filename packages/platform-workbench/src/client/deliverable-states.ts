/**
 * Employee-readable deliverable states (D28, lane W — synthetic slice).
 *
 * Technical success, sealed artifacts, business review, withdrawal and unavailability are five
 * DIFFERENT server facts. The employee must be able to tell them apart at a glance, and the page
 * must never let one degrade into another: a successful run is not an approved review, a withdrawn
 * package is not a failed run, an inaccessible entry is not an empty result, and a state that was
 * never recorded is shown as unknown instead of being guessed.
 *
 * The four conclusion states this ticket distinguishes are `technical-success`, `business-review`,
 * `withdrawn` and `unavailable`. Three further, deliberately honest non-claims exist because the
 * server has not concluded anything yet: `pending` (still running / candidate), `not-produced`
 * (the run failed or was cancelled) and `unknown` (nothing recorded, or the read was interrupted).
 *
 * Pure decisions only (no React, DOM or transport) so the states are unit-testable. The input facts
 * are exactly what the control plane returns (`RunSummary.snapshot.state`, `ReviewItem.state`,
 * `DeliveryPackageItem.state`) plus the D22 access classification, which this module consumes and
 * never re-implements. Real host behaviour remains NOT_RUN (S4 / D22 verifies it against a live host).
 */
import type { DeliveryPackageItem } from '../api.js'
import type { HostAccessState } from './host-hardening.js'

export type DeliverableKind =
  /** 结论态：技术成功（运行成功，不等于业务复核或交付）。 */
  | 'technical-success'
  /** 结论态：业务复核（待复核 / 已通过 / 未通过 / 已被替代）。 */
  | 'business-review'
  /** 结论态：已撤回 / 已被替代——明确操作留下的历史事实。 */
  | 'withdrawn'
  /** 结论态：不可用——D22 终端拒绝（撤权、对当前身份不可见、已停用）。 */
  | 'unavailable'
  /** 非结论：候选（运行尚未结算）。 */
  | 'pending'
  /** 非结论：运行未成功，未产出可交付成果。 */
  | 'not-produced'
  /** 非结论：服务端没有记录（或读取中断），这里不猜。 */
  | 'unknown'

export type DeliverableIcon = 'check' | 'review' | 'withdrawn' | 'blocked' | 'hourglass' | 'cross' | 'unknown'
export type DeliverableTone = 'ok' | 'warn' | 'error' | 'muted'

/** One employee-facing state: a short label, a distinct icon and what it must NOT be read as. */
export interface DeliverableState {
  kind: DeliverableKind
  label: string
  icon: DeliverableIcon
  tone: DeliverableTone
  /** One sentence stating what this state does not mean. Rendered as the badge's title/aria text. */
  hint: string
}

/** The exact facts the mapping may read. Absent means "not recorded / not read", never "no". */
export interface DeliverableFacts {
  /** The durable run state (`RunSummary.snapshot.state`). */
  runState?: unknown
  /**
   * The review standing for this exact run/package version. `undefined` = not read yet,
   * `null` = read and no review was recorded; those two are NOT the same statement.
   */
  review?: 'REQUESTED' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED' | null
  /** The delivery package state, when the entry is a package. */
  delivery?: DeliveryPackageItem['state']
  /** The D22 classification of a refused/interrupted read, when there is one. */
  access?: HostAccessState | null
}

/** Each kind keeps its own glyph so colour alone never carries the meaning. */
export const DELIVERABLE_GLYPHS: Record<DeliverableIcon, string> = {
  check: '✓',
  review: '◎',
  withdrawn: '↩',
  blocked: '⊘',
  hourglass: '…',
  cross: '✕',
  unknown: '?',
}

const IN_FLIGHT_RUN_STATES = new Set([
  'QUEUED', 'STARTING', 'RUNNING', 'WAITING_FOR_USER', 'FINALIZING', 'CANCELLING',
])
const NOT_PRODUCED_RUN_STATES = new Set(['FAILED', 'CANCELLED'])
const CONCLUDED_RUN_STATES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'])

/** Whether a run has reached a conclusion — only then does a deliverable badge add a fact. */
export function runDeliverableEligible(state: unknown): boolean {
  return typeof state === 'string' && CONCLUDED_RUN_STATES.has(state)
}

const businessReview = (label: string, tone: DeliverableTone, hint: string): DeliverableState =>
  ({ kind: 'business-review', label, icon: 'review', tone, hint })

const withdrawn = (label: string, hint: string): DeliverableState =>
  ({ kind: 'withdrawn', label, icon: 'withdrawn', tone: 'muted', hint })

const technicalSuccess = (label: string, hint: string): DeliverableState =>
  ({ kind: 'technical-success', label, icon: 'check', tone: 'ok', hint })

const pending = (label: string, hint: string): DeliverableState =>
  ({ kind: 'pending', label, icon: 'hourglass', tone: 'warn', hint })

const notProduced = (label: string, tone: DeliverableTone, hint: string): DeliverableState =>
  ({ kind: 'not-produced', label, icon: 'cross', tone, hint })

const unknown = (label: string, hint: string): DeliverableState =>
  ({ kind: 'unknown', label, icon: 'unknown', tone: 'muted', hint })

/**
 * Map recorded server facts to the employee-facing state. Precedence follows what governs the
 * entry right now: an access refusal makes it unavailable; a withdrawal/supersession is a recorded
 * act that overrides any earlier standing; a review existence outranks run success (success is the
 * weaker fact); only then does the run state itself decide.
 */
export function deliverableState(facts: DeliverableFacts = {}): DeliverableState {
  const access = facts.access
  if (access && (access.kind === 'denied' || access.kind === 'missing')) {
    return {
      kind: 'unavailable',
      label: '不可用',
      icon: 'blocked',
      tone: 'error',
      hint: '该成果对当前身份不可见或已撤权（服务端拒绝）；未显示任何未获准的数据，也不自动重试。',
    }
  }
  // A transient failure interrupted the read; that is not the same as "nothing recorded".
  if (access && access.kind === 'failed') {
    return unknown('状态未读取', '读取中断，尚未获得服务端状态；可手动重试，不推断为成功或不可用。')
  }
  if (facts.delivery === 'WITHDRAWN') {
    return withdrawn('已撤回', '撤回保留历史记录，但该交付包不再有效；已封存内容不会被改写。')
  }
  if (facts.delivery === 'SUPERSEDED') {
    return withdrawn('已被替代', '旧交付包被明确替代；它的审核快照不会迁移到新包。')
  }
  const review = facts.review
  if (review === 'REQUESTED') {
    return businessReview('待业务复核', 'warn', '运行已技术成功，业务复核尚未给出结论；成功不等于复核通过。')
  }
  if (review === 'APPROVED') {
    return businessReview('业务复核已通过', 'ok', '复核通过绑定的是这次运行的成果清单；它不改变运行状态，也不等于交付或接收。')
  }
  if (review === 'REJECTED') {
    return businessReview('业务复核未通过', 'error', '复核未通过不等于已撤回：该成果不能当作已复核结果使用。')
  }
  if (review === 'SUPERSEDED') {
    return businessReview('业务复核已被替代', 'muted', '这是一条历史复核记录，已被更新的复核替代。')
  }
  if (facts.delivery === 'SEALED') {
    return pending('封存候选 · 待交付', '封存不等于交付，也不等于业务复核通过。')
  }
  if (facts.delivery === 'DELIVERED' || facts.delivery === 'RECEIVED') {
    // A delivered package with no review recorded: technical success is the only true claim.
    return technicalSuccess('技术成功 · 未复核', '交付/接收是独立事实；封存时该运行没有业务复核记录，技术成功不等于复核通过。')
  }
  const state = typeof facts.runState === 'string' && facts.runState ? facts.runState : ''
  if (state === 'SUCCEEDED') {
    return review === null
      ? technicalSuccess('技术成功 · 未发起业务复核', '技术成功不等于业务复核通过，也不代表成果已交付。')
      : technicalSuccess('技术成功 · 复核状态未读取', '技术成功不等于业务复核；复核状态尚未读取，这里不作推断。')
  }
  if (NOT_PRODUCED_RUN_STATES.has(state)) {
    return state === 'FAILED'
      ? notProduced('技术失败 · 未产出成果', 'error', '运行未成功；没有可交付的技术成果，也不会显示为成功。')
      : notProduced('已取消 · 未产出成果', 'muted', '运行已取消；已产生的内容按原生结算保留，但没有可交付成果。')
  }
  if (IN_FLIGHT_RUN_STATES.has(state)) {
    return pending('候选 · 尚未结算', '运行尚未结束；成功、成果与业务复核都还没有结论。')
  }
  if (state === 'UNKNOWN') {
    return unknown('结果未知 · 未结算', '执行结局未被记录为确定结果；不猜测为成功。')
  }
  return unknown('状态未记录', '服务端没有可展示的状态记录；此处不猜测为成功或通过。')
}

/** Convenience mapping for one delivery package (lifecycle badge + review snapshot at seal). */
export function deliveryPackageDeliverable(pkg: Pick<DeliveryPackageItem, 'state' | 'manifest'>): DeliverableState {
  return deliverableState({
    delivery: pkg.state,
    review: pkg.manifest.review ? pkg.manifest.review.state : null,
  })
}

/** One verified download record: the artifact revision, the sealed digest, the recomputed digest
 *  and the moment the browser checked them. Shown beside the artifact list after a save. */
export interface DownloadEvidence {
  name: string
  /** The run revision the artifact was sealed under; `null` when the server recorded none. */
  revision: number | null
  sealedDigest: string
  verifiedDigest: string
  /** ISO instant of the browser's digest check. */
  verifiedAt: string
  /** True only when the downloaded bytes hashed to the sealed digest. */
  matched: boolean
}

export function downloadEvidence(input: {
  name: string
  revision?: unknown
  sealedDigest: string
  verifiedDigest: string
  verifiedAt: string
}): DownloadEvidence {
  const sealed = (input.sealedDigest ?? '').trim().toLowerCase()
  const verified = (input.verifiedDigest ?? '').trim().toLowerCase()
  return {
    name: input.name,
    revision: Number.isSafeInteger(input.revision) ? (input.revision as number) : null,
    sealedDigest: sealed,
    verifiedDigest: verified,
    verifiedAt: input.verifiedAt,
    matched: sealed.length > 0 && sealed === verified,
  }
}

/** Render the evidence as one employee-readable record line; `timeText` is formatted by the page. */
export function downloadEvidenceLine(evidence: DownloadEvidence, timeText: string): string {
  const short = (digest: string): string => (digest.length > 12 ? `${digest.slice(0, 12)}…` : digest || '未记录')
  const revision = evidence.revision === null ? '工件修订未记录' : `工件修订 ${evidence.revision}`
  const verdict = evidence.matched ? '摘要核对通过' : '摘要核对不符'
  return `${verdict} · ${revision} · 已封存摘要 ${short(evidence.sealedDigest)} · 核对摘要 ${short(evidence.verifiedDigest)} · 核对于 ${timeText}`
}
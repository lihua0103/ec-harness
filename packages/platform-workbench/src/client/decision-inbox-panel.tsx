/** WP-13「决定包收件箱」：我的 A1 待办 → 看证据 → 裁决 / 撤回 / 改派。
 *
 *  待办列表与详情都只读控制面（`decisionTodo` / `decision`）；能否裁决只走视图模型
 *  `decideBlocker`（未决、未过期、已查看证据、包内有反方证据——AUT-04「默认动作是查看证据；
 *  缺反方证据的包不能提交」），组件不另立判定。操作成功后重读列表与详情；失败按控制面 code
 *  显示文案，未知码原样显示，绝不把失败画成成功。
 */
import { useCallback, useEffect, useState } from 'react'
import type { DecisionPackageView, WorkbenchApi } from '../api.js'
import {
  decideBlocker,
  escalationSummary,
  evidenceRefs,
  isOpen,
  statusLabelKey,
  type DecisionEvidenceLine,
} from '../view-models/decision-inbox.js'
import { formatDateTime, t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 已知控制面拒绝码 → 文案键；未收录的码原样显示原始 code。 */
const CODE_KEYS: Record<string, CopyKey> = {
  DECISION_PACKAGE_CLOSED: 'panel.decision.code.DECISION_PACKAGE_CLOSED',
  DECISION_PACKAGE_EXPIRED: 'panel.decision.code.DECISION_PACKAGE_EXPIRED',
  DECISION_ACTOR_NOT_ROUTED: 'panel.decision.code.DECISION_ACTOR_NOT_ROUTED',
  PLATFORM_AUTHORIZATION_DENIED: 'panel.decision.code.PLATFORM_AUTHORIZATION_DENIED',
  PLATFORM_REQUEST_TIMEOUT: 'panel.decision.code.PLATFORM_REQUEST_TIMEOUT',
}

/** 证据来源的文案键：正方、反方与两侧都出现。 */
const SIDE_KEYS: Record<DecisionEvidenceLine['side'], CopyKey> = {
  for: 'panel.decision.side.for',
  against: 'panel.decision.side.against',
  both: 'panel.decision.side.both',
}

/** 失败文案：控制面 code（message 首段）走文案键，其余原样显示，不吞掉真实原因。 */
const failureText = (raw: string, locale: Locale): string => {
  const key = CODE_KEYS[raw.split(':')[0]?.trim() ?? '']
  return key ? t(key, locale) : raw
}

const errorOf = (reason: unknown): string => (reason instanceof Error ? reason.message : String(reason))

const at = (value: string | null | undefined, locale: Locale): string =>
  value ? formatDateTime(value, { locale, timeZone: '' }) : t('time.unknown', locale)

/** 左列一行待办：主题、岗位、到期时间与是否已升级；状态徽标原样取控制面状态。 */
function DecisionRow({ view, active, onSelect }: { view: DecisionPackageView; active: boolean; onSelect(): void }) {
  const { locale } = usePreferences()
  return (
    <button
      type="button"
      className="ec-wb-row-button"
      aria-current={active ? 'true' : undefined}
      data-testid="decision-row"
      onClick={onSelect}
    >
      <span className="ec-wb-row-main">
        <strong>{view.subject}</strong>
        <small className="ec-wb-muted">
          {t('panel.decision.rowLine', locale)
            .replace('{post}', view.package.routing.postId)
            .replace('{until}', at(view.validUntil, locale))}
        </small>
      </span>
      <span className="ec-wb-row-actions">
        <span className="ec-wb-badge">{t(statusLabelKey(view), locale)}</span>
        {view.status === 'ESCALATED' ? <span className="ec-wb-badge">{t('panel.decision.escalatedFlag', locale)}</span> : null}
      </span>
    </button>
  )
}

/** 一条证据引用：ref 可定位、label 为人读说明，来源标注正 / 反方。 */
function EvidenceLines({ lines }: { lines: readonly DecisionEvidenceLine[] }) {
  const { locale } = usePreferences()
  if (lines.length === 0) return <p className="ec-wb-muted">{t('panel.decision.evidenceNone', locale)}</p>
  return (
    <>
      {lines.map((line) => (
        <div key={line.ref} className="ec-wb-row" data-testid="decision-evidence">
          <span className="ec-wb-row-main">
            <small className="ec-wb-muted">
              {t('panel.decision.evidenceLine', locale)
                .replace('{ref}', line.ref)
                .replace('{label}', line.label === '' ? '—' : line.label)}
            </small>
          </span>
          <span className="ec-wb-row-actions">
            <span className="ec-wb-badge">{t(SIDE_KEYS[line.side], locale)}</span>
          </span>
        </div>
      ))}
    </>
  )
}

/** 只读事实区：事项、证据、方案、推荐、反方证据、被否方案、有效期、等待策略、路由与已有裁决。 */
function PackageFacts({ view }: { view: DecisionPackageView }) {
  const { locale } = usePreferences()
  const pkg = view.package
  const routing = escalationSummary(view)
  const decision = pkg.decision ?? null
  return (
    <div className="ec-wb-stack" data-testid="decision-detail">
      <dl className="ec-wb-facts">
        <dt>{t('panel.decision.subject', locale)}</dt><dd>{view.subject}</dd>
        <dt>{t('panel.decision.status', locale)}</dt><dd>{t(statusLabelKey(view), locale)}</dd>
        <dt>{t('panel.decision.recommendation', locale)}</dt><dd>{pkg.recommendation}</dd>
        <dt>{t('panel.decision.validUntil', locale)}</dt><dd>{at(view.validUntil, locale)}</dd>
        <dt>{t('panel.decision.waitPolicy', locale)}</dt><dd>{pkg.waitPolicy}</dd>
      </dl>
      <div>
        <p className="ec-wb-field-label">{t('panel.decision.evidence', locale)}</p>
        <EvidenceLines lines={evidenceRefs(view)} />
      </div>
      <div>
        <p className="ec-wb-field-label">{t('panel.decision.options', locale)}</p>
        {pkg.options.length === 0
          ? <p className="ec-wb-muted">{t('panel.decision.optionNone', locale)}</p>
          : pkg.options.map((option) => (
            <div key={option.id} className="ec-wb-row">
              <span className="ec-wb-row-main">
                <small className="ec-wb-muted">
                  {t('panel.decision.optionLine', locale)
                    .replace('{id}', option.id)
                    .replace('{description}', option.description ?? '—')}
                </small>
              </span>
            </div>
          ))}
      </div>
      <div>
        <p className="ec-wb-field-label">{t('panel.decision.rejected', locale)}</p>
        {pkg.rejectedOptions.length === 0
          ? <p className="ec-wb-muted">{t('panel.decision.rejectedNone', locale)}</p>
          : pkg.rejectedOptions.map((option) => (
            <div key={option} className="ec-wb-row">
              <span className="ec-wb-row-main"><small className="ec-wb-muted">{option}</small></span>
            </div>
          ))}
      </div>
      <div>
        <p className="ec-wb-field-label">{t('panel.decision.routing', locale)}</p>
        <small className="ec-wb-muted" data-testid="decision-routing">
          {t('panel.decision.routingLine', locale)
            .replace('{postId}', routing.postId)
            .replace('{level}', String(routing.level))
            .replace('{assignees}', routing.assignees.length === 0 ? '—' : routing.assignees.join(', '))}
        </small>
        {routing.escalatedAt.length === 0
          ? <p className="ec-wb-muted">{t('panel.decision.noEscalation', locale)}</p>
          : routing.escalatedAt.map((stamp) => (
            <div key={stamp} className="ec-wb-row">
              <span className="ec-wb-row-main">
                <small className="ec-wb-muted">{t('panel.decision.escalatedAt', locale).replace('{at}', at(stamp, locale))}</small>
              </span>
            </div>
          ))}
        {routing.manualDispatch
          ? (
            <p className="ec-wb-muted">
              {t('panel.decision.manualDispatch', locale)
                .replace('{actor}', routing.manualDispatch.actor)
                .replace('{at}', at(routing.manualDispatch.at, locale))
                .replace('{reason}', routing.manualDispatch.reason)}
            </p>
          )
          : null}
      </div>
      <div>
        <p className="ec-wb-field-label">{t('panel.decision.decision', locale)}</p>
        {decision === null
          ? <p className="ec-wb-muted">{t('panel.decision.decisionNone', locale)}</p>
          : (
            <small className="ec-wb-muted" data-testid="decision-record">
              {t('panel.decision.decisionLine', locale)
                .replace('{outcome}', decision.outcome)
                .replace('{actor}', decision.actor)
                .replace('{at}', at(decision.at, locale))
                .replace('{note}', decision.note === '' ? '—' : decision.note)}
            </small>
          )}
      </div>
    </div>
  )
}

/** 操作区：先勾选已查看证据与反方证据，才能选批准 / 驳回并填写说明；撤回与改派各自成表单。 */
function DecisionActions({ api, view, onChanged }: { api: WorkbenchApi; view: DecisionPackageView; onChanged(): void }) {
  const { locale } = usePreferences()
  const [evidenceSeen, setEvidenceSeen] = useState(false)
  const [note, setNote] = useState('')
  const [withdrawReason, setWithdrawReason] = useState('')
  const [assignee, setAssignee] = useState('')
  const [reassignReason, setReassignReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const blocker = decideBlocker(view, { evidenceSeen, now: Date.now() })
  const open = isOpen(view)
  const decided = blocker !== null || note.trim() === ''
  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await action()
      setNote('')
      setWithdrawReason('')
      setAssignee('')
      setReassignReason('')
      setEvidenceSeen(false)
      onChanged()
    } catch (reason) {
      setError(errorOf(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ec-wb-stack" data-testid="decision-actions">
      <label className="ec-wb-checkline">
        <input type="checkbox" checked={evidenceSeen} disabled={!open || busy}
          onChange={(event) => setEvidenceSeen(event.target.checked)} />
        <span>{t('panel.decision.evidenceSeen', locale)}</span>
      </label>
      {blocker !== null ? <p className="ec-wb-muted" data-testid="decision-blocked">{t(blocker, locale)}</p> : null}
      <label className="ec-wb-field">
        <span className="ec-wb-field-label">{t('panel.decision.note', locale)}</span>
        <textarea className="ec-wb-textarea" rows={3} value={note} maxLength={2000}
          placeholder={t('panel.decision.notePlaceholder', locale)} disabled={!open || busy}
          onChange={(event) => setNote(event.target.value)} />
      </label>
      <div className="ec-wb-form-actions">
        <button type="button" className="ec-wb-button ec-wb-primary" disabled={decided || busy}
          onClick={() => void run(() => api.decideDecision(view.packageId, { outcome: 'approve', note: note.trim() }))}>
          {busy ? t('panel.decision.submitting', locale) : t('panel.decision.approve', locale)}
        </button>
        <button type="button" className="ec-wb-button" disabled={decided || busy}
          onClick={() => void run(() => api.decideDecision(view.packageId, { outcome: 'reject', note: note.trim() }))}>
          {t('panel.decision.reject', locale)}
        </button>
      </div>
      <div className="ec-wb-subform">
        <label className="ec-wb-field">
          <span className="ec-wb-field-label">{t('panel.decision.withdrawReason', locale)}</span>
          <input className="ec-wb-input" value={withdrawReason} maxLength={500} disabled={!open || busy}
            onChange={(event) => setWithdrawReason(event.target.value)} />
        </label>
        <div className="ec-wb-form-actions">
          <button type="button" className="ec-wb-button" disabled={!open || busy}
            onClick={() => void run(() => api.withdrawDecision(view.packageId, { reason: withdrawReason.trim() || undefined }))}>
            {t('panel.decision.withdraw', locale)}
          </button>
        </div>
      </div>
      <div className="ec-wb-subform">
        <label className="ec-wb-field">
          <span className="ec-wb-field-label">{t('panel.decision.assignee', locale)}</span>
          <input className="ec-wb-input" value={assignee} maxLength={200} disabled={!open || busy}
            onChange={(event) => setAssignee(event.target.value)} />
        </label>
        <label className="ec-wb-field">
          <span className="ec-wb-field-label">{t('panel.decision.reassignReason', locale)}</span>
          <input className="ec-wb-input" value={reassignReason} maxLength={500} disabled={!open || busy}
            onChange={(event) => setReassignReason(event.target.value)} />
        </label>
        <div className="ec-wb-form-actions">
          <button type="button" className="ec-wb-button" disabled={!open || busy || assignee.trim() === ''}
            onClick={() => void run(() => api.reassignDecision(view.packageId, {
              assignee: assignee.trim(),
              ...(reassignReason.trim() ? { reason: reassignReason.trim() } : {}),
            }))}>
            {t('panel.decision.reassign', locale)}
          </button>
        </div>
      </div>
      {error
        ? (
          <p className="ec-wb-error-text" role="alert">
            {t('panel.decision.actionError', locale).replace('{message}', failureText(error, locale))}
          </p>
        )
        : null}
    </div>
  )
}

/** 决定包收件箱页：左列待办、右列详情与操作；token 变化时重读。 */
export function DecisionInboxPage({ api, token = 0 }: { api: WorkbenchApi; token?: number }) {
  const { locale } = usePreferences()
  const [items, setItems] = useState<DecisionPackageView[] | null>(null)
  const [total, setTotal] = useState(0)
  const [selectedId, setSelectedId] = useState('')
  const [detail, setDetail] = useState<DecisionPackageView | null>(null)
  const [error, setError] = useState('')
  const [detailError, setDetailError] = useState('')
  const [revision, setRevision] = useState(0)

  const load = useCallback(async () => {
    setError('')
    try {
      const page = await api.decisionTodo({ limit: 50, offset: 0 })
      setItems(page.items)
      setTotal(page.total)
      setSelectedId((previous) => (page.items.some((item) => item.packageId === previous)
        ? previous
        : page.items[0]?.packageId ?? ''))
    } catch (reason) {
      setItems([])
      setError(errorOf(reason))
    }
  }, [api])
  useEffect(() => { void load() }, [load, token, revision])

  const [detailAttempt, setDetailAttempt] = useState(0)
  // 详情按选中包号守卫（W-14）：切换先清空旧详情，慢的过期响应在 effect 清理后不得写入。
  const loadDetail = useCallback(async (packageId: string, live: { current: boolean }) => {
    setDetailError('')
    if (packageId === '') { setDetail(null); return }
    try {
      const view = await api.decision(packageId)
      if (!live.current) return
      setDetail(view)
    } catch (reason) {
      if (!live.current) return
      setDetail(null)
      setDetailError(errorOf(reason))
    }
  }, [api])
  useEffect(() => {
    const live = { current: true }
    setDetail(null)
    void loadDetail(selectedId, live)
    return () => { live.current = false }
  }, [loadDetail, selectedId, revision, detailAttempt])

  const refresh = () => setRevision((value) => value + 1)
  return (
    <div className="ec-wb-page" data-testid="decision-inbox-page">
      <header className="ec-wb-page-head">
        <div>
          <h1>{t('page.decisions.title', locale)}</h1>
          <p className="ec-wb-muted">{t('page.decisions.subtitle', locale)}</p>
        </div>
        <span className="ec-wb-badge">{t('page.decisions.total', locale).replace('{total}', String(total))}</span>
      </header>
      {error
        ? (
          <p className="ec-wb-error-text" role="alert">
            {t('page.decisions.error', locale).replace('{message}', failureText(error, locale))}
            {' '}
            <button type="button" className="ec-wb-button" data-testid="decision-list-retry"
              onClick={() => void load()}>{t('action.retry', locale)}</button>
          </p>
        )
        : null}
      <div className="ec-wb-grid">
        <section className="ec-wb-card" aria-labelledby="ec-wb-decision-list" data-testid="decision-inbox-list">
          <div className="ec-wb-card-head"><h2 id="ec-wb-decision-list">{t('page.decisions.list', locale)}</h2></div>
          {items === null
            ? <p className="ec-wb-muted">…</p>
            : items.length === 0
              ? <p className="ec-wb-empty">{t('page.decisions.empty', locale)}</p>
              : (
                <div className="ec-wb-rows">
                  {items.map((item) => (
                    <DecisionRow key={item.packageId} view={item} active={item.packageId === selectedId}
                      onSelect={() => setSelectedId(item.packageId)} />
                  ))}
                </div>
              )}
        </section>
        <section className="ec-wb-card" aria-labelledby="ec-wb-decision-detail" data-testid="decision-inbox-detail">
          <div className="ec-wb-card-head">
            <h2 id="ec-wb-decision-detail">{t('panel.decision.title', locale)}</h2>
          </div>
          {detailError !== ''
            ? (
              <p className="ec-wb-error-text" role="alert">
                {t('page.decisions.detailError', locale).replace('{message}', failureText(detailError, locale))}
                {' '}
                <button type="button" className="ec-wb-button" data-testid="decision-detail-retry"
                  onClick={() => setDetailAttempt((value) => value + 1)}>{t('action.retry', locale)}</button>
              </p>
            )
            : detail === null
              ? <p className="ec-wb-muted">{items !== null && items.length === 0 ? t('page.decisions.empty', locale) : '…'}</p>
              : (
                <>
                  <PackageFacts view={detail} />
                  <DecisionActions key={detail.packageId} api={api} view={detail} onChanged={refresh} />
                </>
              )}
        </section>
      </div>
    </div>
  )
}

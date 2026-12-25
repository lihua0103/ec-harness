/** WP-13「全局停止」：状态卡、触发表单与解除表单，挂在工作台顶部区域，全局可见。
 *
 *  状态只读控制面 `globalStop`；触发要求原因必填并勾选确认，解除要求填写确认人并勾选再次确认
 *  （AUT-09「解除须再次确认」）。两个表单都不在组件里推断状态：成功后重读状态卡，失败按控制面
 *  code 显示文案，未知码原样显示。
 */
import { useCallback, useEffect, useState } from 'react'
import type { GlobalStopView, WorkbenchApi } from '../api.js'
import { formatDateTime, t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 已知控制面拒绝码 → 文案键；未收录的码原样显示原始 code。 */
const CODE_KEYS: Record<string, CopyKey> = {
  GLOBAL_STOP_ALREADY_ACTIVE: 'panel.globalStop.code.GLOBAL_STOP_ALREADY_ACTIVE',
  GLOBAL_STOP_RELEASE_UNCONFIRMED: 'panel.globalStop.code.GLOBAL_STOP_RELEASE_UNCONFIRMED',
  GLOBAL_STOP_NOT_ACTIVE: 'panel.globalStop.code.GLOBAL_STOP_NOT_ACTIVE',
  PLATFORM_AUTHORIZATION_DENIED: 'panel.globalStop.code.PLATFORM_AUTHORIZATION_DENIED',
}

const failureText = (raw: string, locale: Locale): string => {
  const key = CODE_KEYS[raw.split(':')[0]?.trim() ?? '']
  return key ? t(key, locale) : raw
}

const errorOf = (reason: unknown): string => (reason instanceof Error ? reason.message : String(reason))

const at = (value: string | undefined, locale: Locale): string =>
  value ? formatDateTime(value, { locale, timeZone: '' }) : t('time.unknown', locale)

/** 状态卡：是否激活、代次、触发人与时刻、解除人与时刻。 */
function StopFacts({ view }: { view: GlobalStopView }) {
  const { locale } = usePreferences()
  return (
    <dl className="ec-wb-facts" data-testid="global-stop-facts">
      <dt>{t('panel.globalStop.active', locale)}</dt>
      <dd>{view.active ? t('panel.globalStop.activeYes', locale) : t('panel.globalStop.activeNo', locale)}</dd>
      <dt>{t('panel.globalStop.epoch', locale)}</dt><dd>{view.epoch}</dd>
      <dt>{t('panel.globalStop.triggeredBy', locale)}</dt>
      <dd>{view.triggeredBy ?? t('panel.globalStop.none', locale)}</dd>
      <dt>{t('panel.globalStop.triggeredAt', locale)}</dt>
      <dd>{view.triggeredAt ? at(view.triggeredAt, locale) : t('panel.globalStop.none', locale)}</dd>
      <dt>{t('panel.globalStop.releasedBy', locale)}</dt>
      <dd>{view.releasedBy ?? t('panel.globalStop.none', locale)}</dd>
      <dt>{t('panel.globalStop.releasedAt', locale)}</dt>
      <dd>{view.releasedAt ? at(view.releasedAt, locale) : t('panel.globalStop.none', locale)}</dd>
    </dl>
  )
}

/** 触发表单：原因必填 + 勾选确认；未勾选或原因为空时按钮不可用。 */
function TriggerForm({ api, busy, onBusy, onDone }: {
  api: WorkbenchApi
  busy: boolean
  onBusy(value: boolean): void
  onDone(): void
}) {
  const { locale } = usePreferences()
  const [reason, setReason] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState('')
  const ready = confirmed && reason.trim() !== ''
  return (
    <div className="ec-wb-stack" data-testid="global-stop-trigger-form">
      <p className="ec-wb-field-label">{t('panel.globalStop.trigger', locale)}</p>
      <label className="ec-wb-field">
        <span className="ec-wb-field-label">{t('panel.globalStop.reason', locale)}</span>
        <input className="ec-wb-input" value={reason} maxLength={500} disabled={busy}
          onChange={(event) => setReason(event.target.value)} />
      </label>
      <label className="ec-wb-checkline">
        <input type="checkbox" checked={confirmed} disabled={busy}
          onChange={(event) => setConfirmed(event.target.checked)} />
        <span>{t('panel.globalStop.triggerConfirm', locale)}</span>
      </label>
      <div className="ec-wb-form-actions">
        <button type="button" className="ec-wb-button ec-wb-primary" disabled={!ready || busy}
          onClick={() => {
            onBusy(true)
            setError('')
            void api.triggerGlobalStop({ reason: reason.trim() })
              .then(() => { setReason(''); setConfirmed(false); onDone() })
              .catch((reason2: unknown) => setError(errorOf(reason2)))
              .finally(() => onBusy(false))
          }}>
          {busy ? t('panel.globalStop.submitting', locale) : t('panel.globalStop.triggerAction', locale)}
        </button>
      </div>
      {error
        ? (
          <p className="ec-wb-error-text" role="alert">
            {t('panel.globalStop.error', locale).replace('{message}', failureText(error, locale))}
          </p>
        )
        : null}
    </div>
  )
}

/** 解除表单：确认人必填 + 原因可选 + 勾选再次确认（AUT-09）。 */
function ReleaseForm({ api, busy, onBusy, onDone }: {
  api: WorkbenchApi
  busy: boolean
  onBusy(value: boolean): void
  onDone(): void
}) {
  const { locale } = usePreferences()
  const [confirmationBy, setConfirmationBy] = useState('')
  const [reason, setReason] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState('')
  const ready = confirmed && confirmationBy.trim() !== ''
  return (
    <div className="ec-wb-stack" data-testid="global-stop-release-form">
      <p className="ec-wb-field-label">{t('panel.globalStop.release', locale)}</p>
      <label className="ec-wb-field">
        <span className="ec-wb-field-label">{t('panel.globalStop.confirmationBy', locale)}</span>
        <input className="ec-wb-input" value={confirmationBy} maxLength={200} disabled={busy}
          onChange={(event) => setConfirmationBy(event.target.value)} />
      </label>
      <label className="ec-wb-field">
        <span className="ec-wb-field-label">{t('panel.globalStop.releaseReason', locale)}</span>
        <input className="ec-wb-input" value={reason} maxLength={500} disabled={busy}
          onChange={(event) => setReason(event.target.value)} />
      </label>
      <label className="ec-wb-checkline">
        <input type="checkbox" checked={confirmed} disabled={busy}
          onChange={(event) => setConfirmed(event.target.checked)} />
        <span>{t('panel.globalStop.releaseConfirm', locale)}</span>
      </label>
      <div className="ec-wb-form-actions">
        <button type="button" className="ec-wb-button" disabled={!ready || busy}
          onClick={() => {
            onBusy(true)
            setError('')
            void api.releaseGlobalStop({
              confirmationBy: confirmationBy.trim(),
              ...(reason.trim() ? { reason: reason.trim() } : {}),
            })
              .then(() => { setConfirmationBy(''); setReason(''); setConfirmed(false); onDone() })
              .catch((reason2: unknown) => setError(errorOf(reason2)))
              .finally(() => onBusy(false))
          }}>
          {busy ? t('panel.globalStop.submitting', locale) : t('panel.globalStop.releaseAction', locale)}
        </button>
      </div>
      {error
        ? (
          <p className="ec-wb-error-text" role="alert">
            {t('panel.globalStop.error', locale).replace('{message}', failureText(error, locale))}
          </p>
        )
        : null}
    </div>
  )
}

/** 全局停止紧凑横幅：挂在每页 shell 顶部，仅激活时占一行；完整面板在「平台设置」页。
 *
 *  只读一次状态：激活显示横幅，未激活或读取失败渲染 null（失败静默——横幅缺席好过误报）。
 *  token 变化（切页/切会话）重读；卸载后丢弃结果，避免 stale setState。
 */
export function GlobalStopBanner({ api, onOpenSettings, token = 0 }: {
  api: WorkbenchApi
  onOpenSettings(): void
  token?: number | string
}) {
  const { locale } = usePreferences()
  const [active, setActive] = useState(false)
  useEffect(() => {
    let cancelled = false
    void api.globalStop()
      .then((view) => { if (!cancelled) setActive(view.active) })
      .catch(() => { /* 读取失败：不显示横幅 */ })
    return () => { cancelled = true }
  }, [api, token])
  if (!active) return null
  return (
    <div className="ec-wb-global-stop-banner" role="status" data-testid="global-stop-banner">
      <strong>{t('panel.globalStop.title', locale)}</strong>
      <span>{t('panel.globalStop.banner', locale)}</span>
      <button type="button" className="ec-wb-button" onClick={onOpenSettings}>{t('settings.title', locale)}</button>
    </div>
  )
}

/** 全局停止面板：读取状态，激活时显示醒目横幅与解除表单，未激活时显示触发表单。 */
export function GlobalStopPanel({ api, token = 0 }: { api: WorkbenchApi; token?: number }) {
  const { locale } = usePreferences()
  const [view, setView] = useState<GlobalStopView | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)

  const load = useCallback(async () => {
    setError('')
    try {
      setView(await api.globalStop())
    } catch (reason) {
      setError(errorOf(reason))
    }
  }, [api])
  useEffect(() => { void load() }, [load, token, revision])

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-global-stop" data-testid="global-stop-panel">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-global-stop">{t('panel.globalStop.title', locale)}</h2>
        {view === null && !error ? <span className="ec-wb-badge">…</span> : null}
        {view?.active ? <span className="ec-wb-badge">{t('panel.globalStop.activeYes', locale)}</span> : null}
      </div>
      {error
        ? (
          <p className="ec-wb-error-text" role="alert">
            {t('panel.globalStop.error', locale).replace('{message}', failureText(error, locale))}
          </p>
        )
        : view === null
          ? <p className="ec-wb-muted">…</p>
          : (
            <>
              {view.active
                ? <p className="ec-wb-error" role="status">{t('panel.globalStop.banner', locale)}</p>
                : null}
              <StopFacts view={view} />
              {view.active
                ? <ReleaseForm api={api} busy={busy} onBusy={setBusy} onDone={() => setRevision((value) => value + 1)} />
                : <TriggerForm api={api} busy={busy} onBusy={setBusy} onDone={() => setRevision((value) => value + 1)} />}
            </>
          )}
    </section>
  )
}

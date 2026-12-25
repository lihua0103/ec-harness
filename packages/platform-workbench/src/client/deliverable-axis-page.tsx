/** 四轴事实页：按交付包查看知识状态、受众发布、QC/UAT 与临床批准四类事实。
 *
 *  四轴各自保存、互不推导：本页按轴分区块展示，缺轴如实写「未登记」，完备性逐轴显示，
 *  不合成单一结论色、不给出任何通过/可发布之类的总体判断。页面只读，没有写入入口；
 *  鉴权由控制面判定，这里只按错误码显示拒绝态。
 */
import { useCallback, useEffect, useState } from 'react'
import type {
  DeliveryFactAxis,
  DeliveryFactsView,
  DeliveryPackageFactsView,
  WorkbenchApi,
} from '../api.js'
import { formatDateTime, t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 轴的固定键序：展示与遍历都按这个顺序，不从返回对象的键序推断。 */
const AXES: readonly DeliveryFactAxis[] = ['knowledgeState', 'audienceRelease', 'qcUat', 'clinicalApproval']

/** 已知控制面拒绝码 → 文案键；未收录的码原样显示原始 code。 */
const CODE_KEYS: Record<string, CopyKey> = {
  PLATFORM_AUTHORIZATION_DENIED: 'page.facts.code.PLATFORM_AUTHORIZATION_DENIED',
}

const failureText = (raw: string, locale: Locale): string => {
  const key = CODE_KEYS[raw.split(':')[0]?.trim() ?? '']
  return key ? t(key, locale) : raw
}

const errorOf = (reason: unknown): string => (reason instanceof Error ? reason.message : String(reason))

/** 一轴的取值文本：知识状态/QC/临床批准走枚举文案，未收录的取值原样显示，不编造。 */
const stateText = (axis: DeliveryFactAxis, state: string, locale: Locale): string => {
  if (axis === 'audienceRelease') return state
  const key = `panel.facts.state.${axis}.${state}` as CopyKey
  const text = t(key, locale)
  return text === key ? state : text
}

/** 受众发布轴的取值：released 与可选修订号分开写，缺修订号就只写发布事实。 */
function AudienceReleaseValue({ fact, locale }: { fact: { released: boolean; revision?: number }; locale: Locale }) {
  const released = fact.released ? t('panel.facts.releasedYes', locale) : t('panel.facts.releasedNo', locale)
  return (
    <>
      <span>{`${t('panel.facts.released', locale)}：${released}`}</span>
      {fact.revision === undefined ? null : (
        <span>{` · ${t('panel.facts.revision', locale)}：${fact.revision}`}</span>
      )}
    </>
  )
}

/** 一轴的取值行：缺轴写「未登记」，绝不借用其他轴或总体结论。 */
function AxisValue({ axis, facts, locale }: { axis: DeliveryFactAxis; facts: DeliveryFactsView; locale: Locale }) {
  if (axis === 'audienceRelease') {
    const fact = facts.audienceRelease
    return fact === undefined
      ? <p className="ec-wb-muted" data-testid={`facts-value-${axis}`}>{t('panel.facts.missing', locale)}</p>
      : (
        <p data-testid={`facts-value-${axis}`}>
          <AudienceReleaseValue fact={fact} locale={locale} />
        </p>
      )
  }
  const state = axis === 'knowledgeState' ? facts.knowledgeState : axis === 'qcUat' ? facts.qcUat : facts.clinicalApproval
  return state === undefined
    ? <p className="ec-wb-muted" data-testid={`facts-value-${axis}`}>{t('panel.facts.missing', locale)}</p>
    : <p data-testid={`facts-value-${axis}`}>{stateText(axis, state, locale)}</p>
}

/** 一轴的区块：完备性一行 + 取值一行 + 该轴的登记记录；记录为空如实写空。 */
function AxisSection({ axis, data, locale }: { axis: DeliveryFactAxis; data: DeliveryPackageFactsView; locale: Locale }) {
  const complete = data.completeness[axis] === true
  const records = data.records.filter((record) => record.axis === axis)
  return (
    <section className="ec-wb-card" aria-labelledby={`ec-wb-facts-${axis}`} data-testid={`facts-axis-${axis}`}>
      <div className="ec-wb-card-head">
        <h2 id={`ec-wb-facts-${axis}`}>{t(`panel.facts.axis.${axis}` as CopyKey, locale)}</h2>
        <span className="ec-wb-badge" data-testid={`facts-completeness-${axis}`}>
          {t('panel.facts.completeness', locale)}：
          {complete ? t('panel.facts.completenessYes', locale) : t('panel.facts.completenessNo', locale)}
        </span>
      </div>
      <AxisValue axis={axis} facts={data.facts} locale={locale} />
      <h3>{t('panel.facts.records', locale)}</h3>
      {records.length === 0
        ? <p className="ec-wb-empty">{t('panel.facts.recordsEmpty', locale)}</p>
        : (
          <table className="ec-wb-finding-table" data-testid={`facts-records-${axis}`}>
            <thead>
              <tr>
                <th scope="col">{t('panel.facts.col.state', locale)}</th>
                <th scope="col">{t('panel.facts.col.detail', locale)}</th>
                <th scope="col">{t('panel.facts.col.recordedBy', locale)}</th>
                <th scope="col">{t('panel.facts.col.recordedAt', locale)}</th>
              </tr>
            </thead>
            <tbody>
              {records.map((record) => (
                <tr key={`${record.axis}|${record.recordedAt}|${record.recordedBy}`}>
                  <td>{stateText(axis, record.state, locale)}</td>
                  <td>{record.detail ?? ''}</td>
                  <td>{record.recordedBy}</td>
                  <td>{formatDateTime(record.recordedAt, { locale, timeZone: '' })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </section>
  )
}

/** 四轴事实页：按 packageId 查询；失败保留失败态并映射已知拒绝码，不白屏也不编造事实。
 *  `packageId` 可给出初始包号（深链或测试直接指定），输入框改动后仍以查询按钮为准。 */
export function DeliverableAxisPage({ api, token = 0, packageId: initialPackageId = '' }: { api: WorkbenchApi; token?: number; packageId?: string }) {
  const { locale } = usePreferences()
  const [draft, setDraft] = useState(initialPackageId)
  const [packageId, setPackageId] = useState(initialPackageId)
  const [data, setData] = useState<DeliveryPackageFactsView | null>(null)
  const [error, setError] = useState('')

  // 查询按生效守卫（W-12）：换包先清空旧事实，慢的过期响应在 effect 清理后不得写入。
  const load = useCallback(async (live: { current: boolean }) => {
    if (!packageId) return
    setError('')
    try {
      const facts = await api.deliveryPackageFacts(packageId)
      if (!live.current) return
      setData(facts)
    } catch (reason) {
      if (!live.current) return
      setData(null)
      setError(errorOf(reason))
    }
  }, [api, packageId])
  useEffect(() => {
    const live = { current: true }
    setData(null)
    setError('')
    void load(live)
    return () => { live.current = false }
  }, [load, token])

  return (
    <div className="ec-wb-page" data-testid="facts-page">
      <header className="ec-wb-page-head">
        <div>
          <h1>{t('page.facts.title', locale)}</h1>
          <p className="ec-wb-muted">{t('page.facts.subtitle', locale)}</p>
        </div>
      </header>
      <div className="ec-wb-form-actions">
        <input className="ec-wb-input" value={draft} maxLength={200}
          aria-label={t('page.facts.packageId', locale)}
          placeholder={t('page.facts.packagePlaceholder', locale)}
          onChange={(event) => setDraft(event.target.value)} />
        <button type="button" className="ec-wb-button"
          onClick={() => setPackageId(draft.trim())}>{t('page.facts.load', locale)}</button>
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('page.facts.error', locale).replace('{message}', failureText(error, locale))}</p>
        : !packageId
          ? <p className="ec-wb-muted">{t('page.facts.packageRequired', locale)}</p>
          : data === null
            ? <p className="ec-wb-muted">{t('page.facts.loading', locale)}</p>
            : AXES.map((axis) => <AxisSection key={axis} axis={axis} data={data} locale={locale} />)}
    </div>
  )
}

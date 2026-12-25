/** 抽检页：按状态/来源筛选只读抽检样本，点一行展开该样本的影响范围。
 *
 *  抽检是控制面对已作决定的事后复核：本页只呈现样本事实与它影响到的运行、交付包，不给出
 *  「通过/正常」之类的结论色，也没有裁决、改判或处置入口——裁决走控制面权限，工作台这轮
 *  不做写操作。未取到数据写「未获取」，读取失败保留失败态并按错误码映射拒绝文案。
 */
import { useCallback, useEffect, useState } from 'react'
import type {
  SpotCheckAffectedView,
  SpotCheckSourceKind,
  SpotCheckState,
  SpotCheckView,
  WorkbenchApi,
} from '../api.js'
import { formatDateTime, t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 筛选下拉的固定取值：空串表示不限；顺序固定，不从返回数据推断。 */
const STATES: ReadonlyArray<SpotCheckState> = ['PENDING', 'CORRECT', 'MISJUDGED']
const SOURCE_KINDS: ReadonlyArray<SpotCheckSourceKind> = ['DECISION_AUDIT', 'DECISION_PACKAGE', 'AUTO_DISPOSITION']

/** 已知控制面拒绝码 → 文案键；未收录的码原样显示原始 code。 */
const CODE_KEYS: Record<string, CopyKey> = {
  PLATFORM_AUTHORIZATION_DENIED: 'page.spotChecks.code.PLATFORM_AUTHORIZATION_DENIED',
}

const failureText = (raw: string, locale: Locale): string => {
  const key = CODE_KEYS[raw.split(':')[0]?.trim() ?? '']
  return key ? t(key, locale) : raw
}

const errorOf = (reason: unknown): string => (reason instanceof Error ? reason.message : String(reason))

const PAGE_LIMIT = 50

/** 枚举取值走文案键，未收录的取值原样显示，不编造。 */
const enumText = (prefix: string, value: string, locale: Locale): string => {
  const key = `${prefix}.${value}` as CopyKey
  const text = t(key, locale)
  return text === key ? value : text
}

/** 影响范围：运行与交付包各一表；空表如实写空，state 原样展示。 */
function AffectedBlock({ data, locale }: { data: SpotCheckAffectedView; locale: Locale }) {
  return (
    <div data-testid="spot-check-affected">
      <h4>{t('panel.spotChecks.affectedRuns', locale)}</h4>
      {data.runs.length === 0
        ? <p className="ec-wb-empty">{t('panel.spotChecks.affectedRunsEmpty', locale)}</p>
        : (
          <table className="ec-wb-finding-table" data-testid="spot-check-affected-runs">
            <thead>
              <tr>
                <th scope="col">{t('panel.spotChecks.col.runId', locale)}</th>
                <th scope="col">{t('panel.spotChecks.col.workId', locale)}</th>
                <th scope="col">{t('panel.spotChecks.col.state', locale)}</th>
              </tr>
            </thead>
            <tbody>
              {data.runs.map((run) => (
                <tr key={run.runId}>
                  <td>{run.runId}</td>
                  <td>{run.workId ?? t('panel.spotChecks.noWork', locale)}</td>
                  <td>{run.state}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      <h4>{t('panel.spotChecks.affectedPackages', locale)}</h4>
      {data.packages.length === 0
        ? <p className="ec-wb-empty">{t('panel.spotChecks.affectedPackagesEmpty', locale)}</p>
        : (
          <table className="ec-wb-finding-table" data-testid="spot-check-affected-packages">
            <thead>
              <tr>
                <th scope="col">{t('panel.spotChecks.col.packageId', locale)}</th>
                <th scope="col">{t('panel.spotChecks.col.workId', locale)}</th>
                <th scope="col">{t('panel.spotChecks.col.state', locale)}</th>
              </tr>
            </thead>
            <tbody>
              {data.packages.map((item) => (
                <tr key={item.packageId}>
                  <td>{item.packageId}</td>
                  <td>{item.workId ?? t('panel.spotChecks.noWork', locale)}</td>
                  <td>{item.state}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </div>
  )
}

/** 抽检页：筛选 → 列表 → 展开影响范围；token 变化时重读。整页只读。 */
export function SpotCheckPage({ api, token = 0 }: { api: WorkbenchApi; token?: number }) {
  const { locale } = usePreferences()
  const [state, setState] = useState('')
  const [sourceKind, setSourceKind] = useState('')
  const [offset, setOffset] = useState(0)
  const [items, setItems] = useState<SpotCheckView[] | null>(null)
  const [total, setTotal] = useState(0)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState('')
  const [affected, setAffected] = useState<SpotCheckAffectedView | null>(null)
  const [affectedError, setAffectedError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      const page = await api.spotChecks({ state, sourceKind, limit: PAGE_LIMIT, offset })
      setItems(page.items)
      setTotal(page.total)
    } catch (reason) {
      setItems([])
      setError(errorOf(reason))
    }
  }, [api, state, sourceKind, offset])
  useEffect(() => { void load() }, [load, token])

  /** 点同一行再点一次收起：展开状态与影响范围数据同时清空，避免残留上一行的事实。 */
  const toggle = (sampleId: string): void => {
    if (expanded === sampleId) {
      setExpanded('')
      setAffected(null)
      setAffectedError('')
      return
    }
    setExpanded(sampleId)
    setAffected(null)
  }

  // 影响范围随展开行读取并按其守卫（W-14）：切换行后慢的旧响应在 effect 清理后不得写入。
  useEffect(() => {
    if (expanded === '') { setAffected(null); setAffectedError(''); return }
    const live = { current: true }
    setAffectedError('')
    void (async () => {
      try {
        const view = await api.spotCheckAffected(expanded)
        if (!live.current) return
        setAffected(view)
      } catch (reason) {
        if (!live.current) return
        setAffected(null)
        setAffectedError(errorOf(reason))
      }
    })()
    return () => { live.current = false }
  }, [api, expanded])

  const hasPrevious = offset > 0
  const hasNext = offset + PAGE_LIMIT < total
  return (
    <div className="ec-wb-page" data-testid="spot-check-page">
      <header className="ec-wb-page-head">
        <div>
          <h1>{t('page.spotChecks.title', locale)}</h1>
          <p className="ec-wb-muted">{t('page.spotChecks.subtitle', locale)}</p>
        </div>
      </header>
      <section className="ec-wb-card" aria-labelledby="ec-wb-spot-checks-list" data-testid="spot-check-list-card">
        <div className="ec-wb-card-head">
          <h2 id="ec-wb-spot-checks-list">{t('page.spotChecks.list', locale)}</h2>
          <span className="ec-wb-badge">{t('page.spotChecks.total', locale).replace('{total}', String(total))}</span>
        </div>
        <div className="ec-wb-form-actions">
          <select className="ec-wb-select" aria-label={t('panel.spotChecks.stateFilter', locale)}
            value={state}
            onChange={(event) => { setOffset(0); setState(event.target.value) }}>
            <option value="">{t('panel.spotChecks.stateAny', locale)}</option>
            {STATES.map((value) => (
              <option key={value} value={value}>{enumText('panel.spotChecks.status', value, locale)}</option>
            ))}
          </select>
          <select className="ec-wb-select" aria-label={t('panel.spotChecks.sourceFilter', locale)}
            value={sourceKind}
            onChange={(event) => { setOffset(0); setSourceKind(event.target.value) }}>
            <option value="">{t('panel.spotChecks.sourceAny', locale)}</option>
            {SOURCE_KINDS.map((value) => (
              <option key={value} value={value}>{enumText('panel.spotChecks.source', value, locale)}</option>
            ))}
          </select>
        </div>
        {error
          ? (
            <p className="ec-wb-error-text" role="alert">
              {t('page.spotChecks.error', locale).replace('{message}', failureText(error, locale))}
            </p>
          )
          : items === null
            ? <p className="ec-wb-muted">{t('page.spotChecks.loading', locale)}</p>
            : items.length === 0
              ? <p className="ec-wb-empty">{t('page.spotChecks.empty', locale)}</p>
              : (
                <table className="ec-wb-finding-table" data-testid="spot-check-table">
                  <thead>
                    <tr>
                      <th scope="col">{t('panel.spotChecks.col.sampleId', locale)}</th>
                      <th scope="col">{t('panel.spotChecks.col.source', locale)}</th>
                      <th scope="col">{t('panel.spotChecks.col.subject', locale)}</th>
                      <th scope="col">{t('panel.spotChecks.col.level', locale)}</th>
                      <th scope="col">{t('panel.spotChecks.col.reason', locale)}</th>
                      <th scope="col">{t('panel.spotChecks.col.status', locale)}</th>
                      <th scope="col">{t('panel.spotChecks.col.sampledAt', locale)}</th>
                      <th scope="col">{t('panel.spotChecks.col.affected', locale)}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => (
                      <tr key={item.sampleId}>
                        <td>{item.sampleId}</td>
                        <td>{enumText('panel.spotChecks.source', item.sourceKind, locale)}</td>
                        <td>{item.subject}</td>
                        <td>{item.level}</td>
                        <td>{enumText('panel.spotChecks.reason', item.reason, locale)}</td>
                        <td>{enumText('panel.spotChecks.status', item.status, locale)}</td>
                        <td>{formatDateTime(item.sampledAt, { locale, timeZone: '' })}</td>
                        <td>
                          <button type="button" className="ec-wb-button" aria-expanded={expanded === item.sampleId}
                            onClick={() => toggle(item.sampleId)}>
                            {expanded === item.sampleId
                              ? t('panel.spotChecks.affectedHide', locale)
                              : t('panel.spotChecks.affectedShow', locale)}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
        {expanded && affectedError
          ? (
            <p className="ec-wb-error-text" role="alert" data-testid="spot-check-affected-error">
              {t('panel.spotChecks.affectedError', locale).replace('{message}', failureText(affectedError, locale))}
            </p>
          )
          : expanded
            ? affected === null
              ? <p className="ec-wb-muted">{t('panel.spotChecks.affectedLoading', locale)}</p>
              : <AffectedBlock data={affected} locale={locale} />
            : null}
        <div className="ec-wb-form-actions">
          <button type="button" className="ec-wb-button" disabled={!hasPrevious}
            onClick={() => setOffset(Math.max(0, offset - PAGE_LIMIT))}>{t('page.spotChecks.previous', locale)}</button>
          <button type="button" className="ec-wb-button" disabled={!hasNext}
            onClick={() => setOffset(offset + PAGE_LIMIT)}>{t('page.spotChecks.next', locale)}</button>
        </div>
      </section>
    </div>
  )
}

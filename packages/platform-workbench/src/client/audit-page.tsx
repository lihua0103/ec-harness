/** WP-13「审计检索与完整性」独立页：顶部链完整性状态，下面按动作类型筛选的审计列表。
 *
 *  完整性只呈现控制面事实（`auditIntegrity`）：continuous 为真显示「链完整」，否则显示首个断点
 *  序号；读取失败保留失败态，绝不把没有报告画成完整。列表按动作类型检索（AUT-10「四类事件可按
 *  类型检索」），分页显式给出总数，服务端不再返回下一页时按钮不可用。
 */
import { useCallback, useEffect, useState } from 'react'
import type {
  AuditEntryView,
  AuditIntegrityView,
  AutonomyAuditEntryView,
  AutonomyCompletenessView,
  WorkbenchApi,
} from '../api.js'
import { formatDateTime, t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 已知控制面拒绝码 → 文案键；未收录的码原样显示原始 code。 */
const CODE_KEYS: Record<string, CopyKey> = {
  PLATFORM_AUTHORIZATION_DENIED: 'panel.audit.code.PLATFORM_AUTHORIZATION_DENIED',
  PLATFORM_REQUEST_TIMEOUT: 'panel.audit.code.PLATFORM_REQUEST_TIMEOUT',
}

const failureText = (raw: string, locale: Locale): string => {
  const key = CODE_KEYS[raw.split(':')[0]?.trim() ?? '']
  return key ? t(key, locale) : raw
}

const errorOf = (reason: unknown): string => (reason instanceof Error ? reason.message : String(reason))

/** OPS-02 新增两列的列名：i18n 表不在本页改动范围内，按页内现有 locale 直接给中英双语文案。 */
const ops02ColumnLabel = (column: 'basis' | 'level', locale: Locale): string => {
  const zh = locale === 'zh-CN'
  if (column === 'basis') return zh ? '依据' : 'Basis'
  return zh ? '档位' : 'Level'
}

const PAGE_LIMIT = 50

/** 细节字段的展示：对象压成一行 JSON，字符串原样；空值留空不编造。 */
const detailsText = (details: unknown): string => {
  if (details === null || details === undefined) return ''
  if (typeof details === 'string') return details
  try {
    return JSON.stringify(details)
  } catch {
    return String(details)
  }
}

/** 完整性状态：连续显示「链完整」与条目数、链头摘要；不连续显示首个断点序号。 */
function IntegrityLine({ view }: { view: AuditIntegrityView }) {
  const { locale } = usePreferences()
  return (
    <p className="ec-wb-muted" data-testid="audit-integrity">
      {view.continuous
        ? t('panel.audit.continuous', locale)
          .replace('{entries}', String(view.entries))
          .replace('{head}', view.headDigest)
        : t('panel.audit.broken', locale)
          .replace('{sequence}', String(view.firstBrokenSequence ?? '—'))
          .replace('{entries}', String(view.entries))}
    </p>
  )
}

/** 审计检索页：完整性状态 + 动作筛选 + 列表 + 分页；token 变化时重读。 */
export function AuditPage({ api, token = 0 }: { api: WorkbenchApi; token?: number }) {
  const { locale } = usePreferences()
  const [draft, setDraft] = useState('')
  const [action, setAction] = useState('')
  const [offset, setOffset] = useState(0)
  const [items, setItems] = useState<AuditEntryView[] | null>(null)
  const [total, setTotal] = useState(0)
  const [integrity, setIntegrity] = useState<AuditIntegrityView | null>(null)
  const [error, setError] = useState('')
  const [integrityError, setIntegrityError] = useState('')
  const [completeness, setCompleteness] = useState<AutonomyCompletenessView | null>(null)
  const [completenessError, setCompletenessError] = useState('')
  const [autonomyDraft, setAutonomyDraft] = useState('')
  const [autonomyType, setAutonomyType] = useState('')
  const [autonomyOffset, setAutonomyOffset] = useState(0)
  const [autonomyItems, setAutonomyItems] = useState<AutonomyAuditEntryView[] | null>(null)
  const [autonomyTotal, setAutonomyTotal] = useState(0)
  const [autonomyError, setAutonomyError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      const page = await api.auditEntries({ action, limit: PAGE_LIMIT, offset })
      setItems(page.items)
      setTotal(page.total)
    } catch (reason) {
      setItems([])
      setError(errorOf(reason))
    }
  }, [api, action, offset])
  useEffect(() => { void load() }, [load, token])

  const loadIntegrity = useCallback(async () => {
    setIntegrityError('')
    try {
      setIntegrity(await api.auditIntegrity())
    } catch (reason) {
      setIntegrity(null)
      setIntegrityError(errorOf(reason))
    }
  }, [api])
  useEffect(() => { void loadIntegrity() }, [loadIntegrity, token])

  const loadCompleteness = useCallback(async () => {
    setCompletenessError('')
    try {
      setCompleteness(await api.auditCompleteness())
    } catch (reason) {
      setCompleteness(null)
      setCompletenessError(errorOf(reason))
    }
  }, [api])
  useEffect(() => { void loadCompleteness() }, [loadCompleteness, token])

  const loadAutonomy = useCallback(async () => {
    setAutonomyError('')
    try {
      const page = await api.auditAutonomy({ type: autonomyType, limit: PAGE_LIMIT, offset: autonomyOffset })
      setAutonomyItems(page.items)
      setAutonomyTotal(page.total)
    } catch (reason) {
      setAutonomyItems([])
      setAutonomyError(errorOf(reason))
    }
  }, [api, autonomyType, autonomyOffset])
  useEffect(() => { void loadAutonomy() }, [loadAutonomy, token])

  const hasPrevious = offset > 0
  const hasNext = offset + PAGE_LIMIT < total
  const autonomyHasPrevious = autonomyOffset > 0
  const autonomyHasNext = autonomyOffset + PAGE_LIMIT < autonomyTotal
  return (
    <div className="ec-wb-page" data-testid="audit-page">
      <header className="ec-wb-page-head">
        <div>
          <h1>{t('page.audit.title', locale)}</h1>
          <p className="ec-wb-muted">{t('page.audit.subtitle', locale)}</p>
        </div>
      </header>
      <section className="ec-wb-card" aria-labelledby="ec-wb-audit-integrity" data-testid="audit-integrity-card">
        <div className="ec-wb-card-head"><h2 id="ec-wb-audit-integrity">{t('panel.audit.integrity', locale)}</h2></div>
        {integrityError
          ? (
            <p className="ec-wb-error-text" role="alert">
              {t('panel.audit.integrityError', locale).replace('{message}', failureText(integrityError, locale))}
              {' '}
              <button type="button" className="ec-wb-button" data-testid="audit-integrity-retry"
                onClick={() => void loadIntegrity()}>{t('action.retry', locale)}</button>
            </p>
          )
          : integrity === null
            ? <p className="ec-wb-muted">…</p>
            : <IntegrityLine view={integrity} />}
      </section>
      <section className="ec-wb-card" aria-labelledby="ec-wb-audit-list" data-testid="audit-list-card">
        <div className="ec-wb-card-head">
          <h2 id="ec-wb-audit-list">{t('panel.audit.list', locale)}</h2>
          <span className="ec-wb-badge">{t('page.audit.total', locale).replace('{total}', String(total))}</span>
        </div>
        <div className="ec-wb-form-actions">
          <input className="ec-wb-input" value={draft} maxLength={200}
            aria-label={t('panel.audit.actionFilter', locale)}
            placeholder={t('panel.audit.actionPlaceholder', locale)}
            onChange={(event) => setDraft(event.target.value)} />
          <button type="button" className="ec-wb-button" onClick={() => { setOffset(0); setAction(draft.trim()) }}>
            {t('panel.audit.search', locale)}
          </button>
        </div>
        {error
          ? (
            <p className="ec-wb-error-text" role="alert">
              {t('panel.audit.error', locale).replace('{message}', failureText(error, locale))}
              {' '}
              <button type="button" className="ec-wb-button" data-testid="audit-list-retry"
                onClick={() => void load()}>{t('action.retry', locale)}</button>
            </p>
          )
          : items === null
            ? <p className="ec-wb-muted">…</p>
            : items.length === 0
              ? <p className="ec-wb-empty">{t('panel.audit.empty', locale)}</p>
              : (
                <div className="ec-wb-table-scroll" data-testid="audit-table-scroll">
                  <table className="ec-wb-finding-table ec-wb-audit-table" data-testid="audit-table">
                    <colgroup>
                      <col style={{ width: 64 }} />
                      <col style={{ width: 184 }} />
                      <col style={{ width: 128 }} />
                      <col style={{ width: 160 }} />
                      <col style={{ width: 168 }} />
                      <col style={{ width: 400 }} />
                    </colgroup>
                    <thead>
                      <tr>
                        <th scope="col">{t('panel.audit.col.sequence', locale)}</th>
                        <th scope="col">{t('panel.audit.col.createdAt', locale)}</th>
                        <th scope="col">{t('panel.audit.col.actor', locale)}</th>
                        <th scope="col">{t('panel.audit.col.action', locale)}</th>
                        <th scope="col">{t('panel.audit.col.target', locale)}</th>
                        <th scope="col">{t('panel.audit.col.details', locale)}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((entry) => {
                        const createdAt = formatDateTime(entry.createdAt, { locale, timeZone: '' })
                        const details = detailsText(entry.details)
                        return (
                          <tr key={`${entry.sequence}:${entry.action}`}>
                            <td className="ec-wb-audit-clip" title={String(entry.sequence)}>{entry.sequence}</td>
                            <td className="ec-wb-audit-clip" title={createdAt}>{createdAt}</td>
                            <td className="ec-wb-audit-clip" title={entry.actor}>{entry.actor}</td>
                            <td className="ec-wb-audit-clip" title={entry.action}>{entry.action}</td>
                            <td className="ec-wb-audit-clip" title={entry.target}>{entry.target}</td>
                            <td className="ec-wb-audit-details-cell">
                              {details
                                ? <div className="ec-wb-audit-details" title={details}>{details}</div>
                                : null}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
        <nav className="ec-wb-pager" aria-label={t('panel.audit.pager', locale)}>
          <button type="button" className="ec-wb-button" disabled={!hasPrevious}
            onClick={() => setOffset(Math.max(0, offset - PAGE_LIMIT))}>{t('pager.previous', locale)}</button>
          <span>{t('panel.audit.pageLine', locale)
            .replace('{offset}', String(items === null || items.length === 0 ? 0 : offset + 1))
            .replace('{count}', String(items?.length ?? 0))
            .replace('{total}', String(total))}</span>
          <button type="button" className="ec-wb-button" disabled={!hasNext}
            onClick={() => setOffset(offset + PAGE_LIMIT)}>{t('pager.next', locale)}</button>
        </nav>
      </section>
      <section className="ec-wb-card" aria-labelledby="ec-wb-audit-autonomy-completeness"
        data-testid="audit-autonomy-completeness-card">
        <div className="ec-wb-card-head">
          <h2 id="ec-wb-audit-autonomy-completeness">{t('panel.audit.completeness.title', locale)}</h2>
        </div>
        {completenessError
          ? (
            <p className="ec-wb-error-text" role="alert">
              {t('panel.audit.completeness.error', locale).replace('{message}', failureText(completenessError, locale))}
              {' '}
              <button type="button" className="ec-wb-button" data-testid="audit-completeness-retry"
                onClick={() => void loadCompleteness()}>{t('action.retry', locale)}</button>
            </p>
          )
          : completeness === null
            ? <p className="ec-wb-muted">…</p>
            : (
              <p className="ec-wb-muted" data-testid="audit-completeness-line">
                {t('panel.audit.completeness.line', locale)
                  .replace('{complete}', String(completeness.complete))
                  .replace('{total}', String(completeness.total))}
                {' · '}
                {t('panel.audit.completeness.ratio', locale)
                  .replace('{ratio}', completeness.ratio === null ? '—' : `${(completeness.ratio * 100).toFixed(1)}%`)}
              </p>
            )}
      </section>
      <section className="ec-wb-card" aria-labelledby="ec-wb-audit-autonomy-list" data-testid="audit-autonomy-list-card">
        <div className="ec-wb-card-head">
          <h2 id="ec-wb-audit-autonomy-list">{t('panel.audit.autonomy.title', locale)}</h2>
          <span className="ec-wb-badge">
            {t('panel.audit.autonomy.total', locale).replace('{total}', String(autonomyTotal))}
          </span>
        </div>
        <div className="ec-wb-form-actions">
          <input className="ec-wb-input" value={autonomyDraft} maxLength={200}
            aria-label={t('panel.audit.autonomy.typeFilter', locale)}
            placeholder={t('panel.audit.autonomy.typePlaceholder', locale)}
            onChange={(event) => setAutonomyDraft(event.target.value)} />
          <button type="button" className="ec-wb-button"
            onClick={() => { setAutonomyOffset(0); setAutonomyType(autonomyDraft.trim()) }}>
            {t('panel.audit.autonomy.search', locale)}
          </button>
        </div>
        {autonomyError
          ? (
            <p className="ec-wb-error-text" role="alert">
              {t('panel.audit.autonomy.error', locale).replace('{message}', failureText(autonomyError, locale))}
              {' '}
              <button type="button" className="ec-wb-button" data-testid="audit-autonomy-retry"
                onClick={() => void loadAutonomy()}>{t('action.retry', locale)}</button>
            </p>
          )
          : autonomyItems === null
            ? <p className="ec-wb-muted">…</p>
            : autonomyItems.length === 0
              ? <p className="ec-wb-empty">{t('panel.audit.autonomy.empty', locale)}</p>
              : (
                <div className="ec-wb-table-scroll" data-testid="audit-autonomy-table-scroll">
                  <table className="ec-wb-finding-table ec-wb-audit-table ec-wb-audit-autonomy" data-testid="audit-autonomy-table">
                    <colgroup>
                      <col style={{ width: 64 }} />
                      <col style={{ width: 184 }} />
                      <col style={{ width: 128 }} />
                      <col style={{ width: 160 }} />
                      <col style={{ width: 140 }} />
                      <col style={{ width: 72 }} />
                      <col style={{ width: 104 }} />
                      <col style={{ width: 120 }} />
                      <col style={{ width: 172 }} />
                    </colgroup>
                    <thead>
                      <tr>
                        <th scope="col">{t('panel.audit.autonomy.col.sequence', locale)}</th>
                        <th scope="col">{t('panel.audit.autonomy.col.at', locale)}</th>
                        <th scope="col">{t('panel.audit.autonomy.col.actor', locale)}</th>
                        <th scope="col">{t('panel.audit.autonomy.col.action', locale)}</th>
                        <th scope="col">{ops02ColumnLabel('basis', locale)}</th>
                        <th scope="col">{ops02ColumnLabel('level', locale)}</th>
                        <th scope="col">{t('panel.audit.autonomy.col.autonomyLevel', locale)}</th>
                        <th scope="col">{t('panel.audit.autonomy.col.outcome', locale)}</th>
                        <th scope="col">{t('panel.audit.autonomy.col.eventType', locale)}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {autonomyItems.map((entry) => {
                        const at = formatDateTime(entry.at, { locale, timeZone: '' })
                        const actor = entry.actor ?? ''
                        const action = entry.action ?? ''
                        const basis = entry.basis ?? '—'
                        const level = entry.level ?? '—'
                        const autonomyLevel = entry.autonomyLevel ?? ''
                        const outcome = entry.outcome ?? ''
                        return (
                          <tr key={`${entry.sequence}:${entry.eventId}`}>
                            <td className="ec-wb-audit-clip" title={String(entry.sequence)}>{entry.sequence}</td>
                            <td className="ec-wb-audit-clip" title={at}>{at}</td>
                            <td className="ec-wb-audit-clip" title={actor}>{actor}</td>
                            <td className="ec-wb-audit-clip" title={action}>{action}</td>
                            <td className="ec-wb-audit-clip" title={basis}>{basis}</td>
                            <td className="ec-wb-audit-clip" title={level}>{level}</td>
                            <td className="ec-wb-audit-clip" title={autonomyLevel}>{autonomyLevel}</td>
                            <td className="ec-wb-audit-clip" title={outcome}>{outcome}</td>
                            <td className="ec-wb-audit-clip" title={entry.eventType}>{entry.eventType}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
        <nav className="ec-wb-pager" aria-label={t('panel.audit.autonomy.pager', locale)}>
          <button type="button" className="ec-wb-button" disabled={!autonomyHasPrevious}
            onClick={() => setAutonomyOffset(Math.max(0, autonomyOffset - PAGE_LIMIT))}>{t('pager.previous', locale)}</button>
          <span>{t('panel.audit.autonomy.pageLine', locale)
            .replace('{offset}', String(autonomyItems === null || autonomyItems.length === 0 ? 0 : autonomyOffset + 1))
            .replace('{count}', String(autonomyItems?.length ?? 0))
            .replace('{total}', String(autonomyTotal))}</span>
          <button type="button" className="ec-wb-button" disabled={!autonomyHasNext}
            onClick={() => setAutonomyOffset(autonomyOffset + PAGE_LIMIT)}>{t('pager.next', locale)}</button>
        </nav>
      </section>
    </div>
  )
}

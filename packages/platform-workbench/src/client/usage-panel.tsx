/** WB-07「用量与成本」与「运行诊断」两个区块：只读呈现控制面报告的事实。
 *
 *  用量按 Work 读取：控制面没有报告（status 为 UNKNOWN 或 totals 为 null）时，数值行一律显示
 *  「未知」，绝不把没有报告画成 0；按角色、按模型只给报告份数，不折算金额。诊断读取状态、
 *  角色、项目三个维度的计数与最近失败；读取失败保留失败态，不显示 0。
 */
import { useCallback, useEffect, useState } from 'react'
import type { RunDiagnosisView, UsageTotalsView, WorkbenchApi } from '../api.js'
import { diagnosisRows, usageRows, type DiagnosisRows, type UsageRows } from '../view-models/usage-view.js'
import { formatDateTime, t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 一条计数行：键与份数；键为空时不编造名称。 */
const countLine = (row: { key: string; count: number }, locale: Locale, template: CopyKey): string =>
  t(template, locale).replace('{key}', row.key).replace('{count}', String(row.count))

/** 一个计数列表段：标题、空态与逐行文本。 */
function CountList({ title, empty, lines, testId }: {
  title: string
  empty: string
  lines: readonly string[]
  testId: string
}) {
  return (
    <div data-testid={testId}>
      <p className="ec-wb-field-label">{title}</p>
      {lines.length === 0
        ? <p className="ec-wb-muted">{empty}</p>
        : lines.map((line, index) => (
          <div key={`${index}:${line}`} className="ec-wb-row">
            <span className="ec-wb-row-main"><small className="ec-wb-muted">{line}</small></span>
          </div>
        ))}
    </div>
  )
}

/** 用量与成本卡片：按 workId 读取用量，token 变化时重读；失败只显示失败原因。 */
export function WorkUsagePanel({ api, workId, token }: { api: WorkbenchApi; workId: string; token: number }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<{ workId: string; view: UsageTotalsView } | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      const view = await api.workUsage(workId)
      setLoaded({ workId, view })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [api, workId])
  useEffect(() => { void load() }, [load, token])

  const view = loaded !== null && loaded.workId === workId ? loaded.view : null
  const rows: UsageRows | null = view === null ? null : usageRows(view)
  const unknown = t('panel.usage.unknown', locale)
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-usage" data-testid="work-usage-panel">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-usage">{t('panel.usage.title', locale)}</h2>
        {rows !== null
          ? <span className="ec-wb-badge">{t(rows.statusKey, locale)}</span>
          : view === null && !error ? <span className="ec-wb-badge">…</span> : null}
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.usage.error', locale).replace('{message}', error)}</p>
        : rows === null
          ? <p className="ec-wb-muted">…</p>
          : (
            <>
              <p className="ec-wb-muted" data-testid="usage-status">
                {t('panel.usage.statusLine', locale).replace('{status}', t(rows.statusKey, locale))}
                {' · '}
                {t('panel.usage.reportCount', locale).replace('{count}', String(rows.reportCount))}
              </p>
              <dl className="ec-wb-facts" data-testid="usage-totals">
                {rows.rows.map((row) => (
                  <div key={row.labelKey} className="ec-wb-usage-line">
                    <dt>{t(row.labelKey, locale)}</dt>
                    <dd>{row.value === null ? unknown : String(row.value)}</dd>
                  </div>
                ))}
              </dl>
              <CountList
                testId="usage-by-role"
                title={t('panel.usage.byRole', locale)}
                empty={t('panel.usage.noByRole', locale)}
                lines={rows.byRole.map((row) => countLine(row, locale, 'panel.usage.roleLine'))}
              />
              <CountList
                testId="usage-by-model"
                title={t('panel.usage.byModel', locale)}
                empty={t('panel.usage.noByModel', locale)}
                lines={rows.byModel.map((row) => countLine(
                  { key: row.version === null ? row.key : `${row.key} ${row.version}`, count: row.count },
                  locale,
                  'panel.usage.modelLine',
                ))}
              />
            </>
          )}
    </section>
  )
}

/** 运行诊断区块：状态、角色、项目三个维度的计数与最近失败；token 变化时重读。
 *  挂载处没有刷新计数，token 缺省为 0（只读一次）。 */
export function RunDiagnosisPanel({ api, token = 0 }: { api: WorkbenchApi; token?: number }) {
  const { locale } = usePreferences()
  const [view, setView] = useState<RunDiagnosisView | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      setView(await api.runDiagnosis())
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [api])
  useEffect(() => { void load() }, [load, token])

  const groups: DiagnosisRows[] = view === null ? [] : diagnosisRows(view)
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-diagnosis" data-testid="run-diagnosis-panel">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-diagnosis">{t('panel.diagnosis.title', locale)}</h2>
        {view === null && !error ? <span className="ec-wb-badge">…</span> : null}
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.diagnosis.error', locale).replace('{message}', error)}</p>
        : view === null
          ? <p className="ec-wb-muted">…</p>
          : (
            <>
              <p className="ec-wb-muted">
                {t('panel.diagnosis.generatedAt', locale).replace('{at}', formatDateTime(view.generatedAt, { locale, timeZone: '' }))}
              </p>
              {groups.map((group) => (
                <CountList
                  key={group.labelKey}
                  testId={`diagnosis-${group.labelKey}`}
                  title={t(group.labelKey, locale)}
                  empty={t('panel.diagnosis.empty', locale)}
                  lines={group.rows.map((row) => countLine(row, locale, 'panel.diagnosis.countLine'))}
                />
              ))}
              <CountList
                testId="diagnosis-recent-failures"
                title={t('panel.diagnosis.recentFailures', locale)}
                empty={t('panel.diagnosis.noFailures', locale)}
                lines={view.recentFailures.map((failure) => t('panel.diagnosis.failureLine', locale)
                  .replace('{runId}', failure.runId)
                  .replace('{at}', formatDateTime(failure.at, { locale, timeZone: '' }))
                  .replace('{code}', failure.code))}
              />
            </>
          )}
    </section>
  )
}

/** WB-03「覆盖矩阵」全局页：只读呈现 插件 × 场景族 × 页集合 × EDC 族 的覆盖事实。
 *
 *  数据来自 `WorkbenchApi.coverageMatrix`（E5）。整形交给 `buildCoverageMatrix`：四维笛卡尔
 *  积每格一条，空白格与格状态（counted / not-estimable）都由视图模型判定，页面不自己算
 *  覆盖状态；零分母格如实显示「不可估计」。读取失败保留失败态，不白屏。
 */
import { useCallback, useEffect, useState } from 'react'
import type { WorkbenchApi } from '../api.js'
import type { CoverageMatrixCell, CoverageMatrixInput } from '../view-models/coverage-matrix.js'
import { buildCoverageMatrix } from '../view-models/coverage-matrix.js'
import { translateViewModelString } from '../view-models/view-model-strings.js'
import { t, usePreferences, type Locale } from './i18n.js'

/** 视图模型自己的文案键按当前语言取词（与 plan-activity-panel 同一套映射）。 */
const vmText = (key: string, locale: Locale): string =>
  translateViewModelString(locale === 'en-US' ? 'en' : 'zh', key).text

/** 一格的状态文本：not-estimable 用视图模型文案；counted 格基数自明，留空。 */
const statusText = (cell: CoverageMatrixCell, locale: Locale): string =>
  cell.status === 'not-estimable' ? vmText('coverage.matrix.notEstimable', locale) : ''

/** 一格的验证器清单：空清单如实留空，不编造验证器。 */
const validatorsText = (cell: CoverageMatrixCell): string => cell.validators.join('; ')

/** 覆盖矩阵表：九列事实表，每格一行；键用四维坐标串（视图模型已去重，不重复）。 */
function CoverageTable({ cells, locale }: { cells: readonly CoverageMatrixCell[]; locale: Locale }) {
  return (
    <table className="ec-wb-finding-table" data-testid="coverage-matrix-table">
      <thead>
        <tr>
          <th scope="col">{t('page.coverage.col.plugin', locale)}</th>
          <th scope="col">{t('page.coverage.col.scenarioFamily', locale)}</th>
          <th scope="col">{t('page.coverage.col.pageSet', locale)}</th>
          <th scope="col">{t('page.coverage.col.edcFamily', locale)}</th>
          <th scope="col">{t('page.coverage.col.active', locale)}</th>
          <th scope="col">{t('page.coverage.col.candidate', locale)}</th>
          <th scope="col">{t('page.coverage.col.validators', locale)}</th>
          <th scope="col">{t('page.coverage.col.denominator', locale)}</th>
          <th scope="col">{t('page.coverage.col.status', locale)}</th>
        </tr>
      </thead>
      <tbody>
        {cells.map((cell) => (
          <tr key={`${cell.pluginId}|${cell.scenarioFamily}|${cell.pageSet}|${cell.edcFamily}`}>
            <td>{cell.pluginId}</td>
            <td>{cell.scenarioFamily}</td>
            <td>{cell.pageSet}</td>
            <td>{cell.edcFamily}</td>
            <td>{cell.active}</td>
            <td>{cell.candidate}</td>
            <td>{validatorsText(cell)}</td>
            <td>{cell.denominator}</td>
            <td>{statusText(cell, locale)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** 覆盖矩阵页：读取 E5，token 变化时重读；先清错误再取数，失败只显示失败原因。 */
export function CoverageMatrixPage({ api, token }: { api: WorkbenchApi; token?: number }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<CoverageMatrixInput | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      setLoaded(await api.coverageMatrix())
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [api])
  useEffect(() => { void load() }, [load, token])

  const cells = loaded === null ? null : buildCoverageMatrix(loaded)
  return (
    <div className="ec-wb-page" data-testid="coverage-matrix-page">
      <header className="ec-wb-page-head">
        <div>
          <h1>{t('page.coverage.title', locale)}</h1>
          <p className="ec-wb-muted">{t('page.coverage.subtitle', locale)}</p>
        </div>
      </header>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('page.coverage.error', locale).replace('{message}', error)}</p>
        : cells === null
          ? <p className="ec-wb-muted">…</p>
          : cells.length === 0
            ? <p className="ec-wb-empty">{t('page.coverage.empty', locale)}</p>
            : <CoverageTable cells={cells} locale={locale} />}
    </div>
  )
}

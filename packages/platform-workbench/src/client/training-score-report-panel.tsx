/** U-06 评分报告页（WB-05）：三列对照（基线/回归/盲测）× 分层 precision/recall + 三类误报，
 *  70% 阶段门与 90% 泛化门判定及差距明细（需求书 FR-012 / U-06）。
 *
 *  聚合口径全在服务端（`scoreReportOf`：多臂同键取中位数，缺数置 null）；本组件只做展示：
 *  缺数据显示「无数据」、每列显示基线 hash 与评分器版本、门未过逐项列出未达标指标。
 *  判定结论走 `training-states.ts` 的 scoreVerdictLabel：阈值未签署（DEV-D07 TH 占位）时恒显
 *  「候选/参考」，不在 UI 预填达标。文案全部走 i18n 词表（键前缀 panel.training.scoreReport）。 */
import { useCallback, useEffect, useState } from 'react'
import {
  errorText,
  type TrainingFalsePositiveKind,
  type TrainingProjectView,
  type TrainingRoundView,
  type TrainingScoreColumn,
  type TrainingScoreLayer,
  type TrainingScoreReportView,
  type WorkbenchApi,
} from '../api.js'
import { scoreVerdictLabel } from './training-states.js'
import { t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 三列对照的展示顺序与文案键（值与服务端 SCORE_COLUMNS 一致）。 */
const COLUMN_LABELS: readonly { value: TrainingScoreColumn; key: CopyKey }[] = [
  { value: 'baseline', key: 'panel.training.column.baseline' },
  { value: 'regression', key: 'panel.training.column.regression' },
  { value: 'blind', key: 'panel.training.column.blind' },
]

/** 分层主指标三层（FR-012：EC / MR / Dynamic）。 */
const LAYER_LABELS: Record<TrainingScoreLayer, string> = { EC: 'EC', MR: 'MR', Dynamic: 'Dynamic' }

/** 三类误报（FR-012：关键遗漏 / 虚构 / 重复）的文案键。 */
const FALSE_POSITIVE_LABEL_KEYS: Record<TrainingFalsePositiveKind, CopyKey> = {
  omission: 'panel.training.falsePositive.omission',
  fabrication: 'panel.training.falsePositive.fabrication',
  duplication: 'panel.training.falsePositive.duplication',
}

/** 百分比展示：缺数据显式写「无数据」，不画成 0%。 */
const percentOf = (value: number | null, locale: Locale): string =>
  (value === null ? t('panel.training.scoreReport.noData', locale) : `${(value * 100).toFixed(1)}%`)

/** 误报计数展示：中位数保留一位小数。 */
const countOf = (value: number | null, locale: Locale): string =>
  (value === null ? t('panel.training.scoreReport.noData', locale) : value.toFixed(1))

const thresholdText = (value: number): string => `${Math.round(value * 100)}%`

/** 门判定徽标：通过/未通过 + 未达标指标清单。 */
function GateBadge({ locale, label, gate }: { locale: Locale; label: string; gate: TrainingScoreReportView['gate'] }) {
  return (
    <div className="ec-wb-row" data-testid="training-score-gate">
      <span className="ec-wb-row-main">
        <strong>{label}</strong>
        <small className="ec-wb-muted">
          {t('panel.training.scoreReport.gateThreshold', locale)
            .replace('{precision}', thresholdText(gate.precisionThreshold))
            .replace('{recall}', thresholdText(gate.recallThreshold))}
        </small>
        {gate.failures.length > 0
          ? (
            <small className="ec-wb-muted" data-testid="training-score-gate-failures">
              {t('panel.training.scoreReport.gateFailures', locale).replace('{failures}', gate.failures.join('、'))}
            </small>
          )
          : null}
      </span>
      <span className="ec-wb-row-actions">
        <span className="ec-wb-badge" data-tone={gate.passed ? 'ok' : 'warn'} data-testid="training-score-gate-state">
          {gate.passed
            ? t('panel.training.scoreReport.gatePassed', locale)
            : t('panel.training.scoreReport.gateFailed', locale)}
        </span>
      </span>
    </div>
  )
}

/** U-06 评分报告区：选轮次，看三列表格与门判定。 */
export function TrainingScoreReportSection({ api, project }: {
  api: WorkbenchApi
  project: TrainingProjectView | null
}) {
  const { locale } = usePreferences()
  const [rounds, setRounds] = useState<TrainingRoundView[] | null>(null)
  const [roundId, setRoundId] = useState('')
  const [report, setReport] = useState<TrainingScoreReportView | null>(null)
  const [error, setError] = useState('')

  // 项目变化即重读轮次；评分报告优先看 R5（终局对账轮），没有就选第一条。
  const loadRounds = useCallback(async () => {
    setError('')
    if (project === null) { setRounds([]); setRoundId(''); return }
    try {
      const page = await api.listTrainingRounds(project.projectId)
      setRounds(page.items)
      setRoundId((previous) => (
        page.items.some((round) => round.roundId === previous)
          ? previous
          : (page.items.find((round) => round.kind === 'R5')?.roundId ?? page.items[0]?.roundId ?? '')
      ))
    } catch (reason) {
      setError(errorText(reason))
      setRounds([])
    }
  }, [api, project])

  useEffect(() => { void loadRounds() }, [loadRounds])

  // 选中轮次变化即重读报告；换轮先清空，避免把上一轮的数字画成本轮的。
  const loadReport = useCallback(async () => {
    if (roundId === '') { setReport(null); return }
    try {
      setReport(await api.getTrainingScoreReport(roundId))
    } catch (reason) {
      setError(errorText(reason))
      setReport(null)
    }
  }, [api, roundId])

  useEffect(() => { void loadReport() }, [loadReport])

  const selected = rounds?.find((round) => round.roundId === roundId) ?? null
  // 判定纪律：阈值未签署（DEV-D07 TH 占位）时恒「候选/参考」；判无效轮不计达标列。
  const verdict = report === null
    ? null
    : scoreVerdictLabel({
      gatePassed: report.gate.passed,
      thresholdSigned: false,
      boundaryEnforced: selected?.excludedFromCurve !== true,
    })

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-training-score-report" data-testid="training-score-report">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-training-score-report">{t('panel.training.scoreReport.title', locale)}</h2>
      </div>
      {project === null
        ? <p className="ec-wb-muted">{t('panel.training.scoreReport.selectProject', locale)}</p>
        : (
          <>
            <div className="ec-wb-row">
              <span className="ec-wb-row-main">
                <small className="ec-wb-muted">{t('panel.training.scoreReport.round', locale)}</small>
                <select className="ec-wb-select" value={roundId}
                  aria-label={t('panel.training.scoreReport.round', locale)}
                  data-testid="training-score-report-round"
                  onChange={(event) => setRoundId(event.target.value)}>
                  {(rounds ?? []).map((round) => (
                    <option key={round.roundId} value={round.roundId}>{`${round.kind} · ${round.state}`}</option>
                  ))}
                </select>
              </span>
              <span className="ec-wb-row-actions">
                {selected?.excludedFromCurve
                  ? <span className="ec-wb-badge" data-tone="warn" data-testid="training-score-report-invalid">{t('panel.training.scoreReport.invalidRound', locale)}</span>
                  : null}
              </span>
            </div>
            {error
              ? <p className="ec-wb-error-text" role="alert">{error}</p>
              : null}
            {roundId === ''
              ? <p className="ec-wb-muted" data-testid="training-score-report-no-round">{t('panel.training.scoreReport.noRound', locale)}</p>
              : report === null
                ? <p className="ec-wb-muted">…</p>
                : (
                  <>
                    <table className="ec-wb-finding-table" data-testid="training-score-report-table">
                      <thead>
                        <tr>
                          <th scope="col">{t('panel.training.scoreReport.metric', locale)}</th>
                          {COLUMN_LABELS.map((column) => <th key={column.value} scope="col">{t(column.key, locale)}</th>)}
                        </tr>
                      </thead>
                      <tbody>
                        {report.layers.map((layer) => (
                          <tr key={`${layer}-precision`}>
                            <th scope="row">{t('panel.training.scoreReport.precisionRow', locale).replace('{layer}', LAYER_LABELS[layer])}</th>
                            {COLUMN_LABELS.map((column) => (
                              <td key={column.value} data-testid={`training-score-${column.value}-precision-${layer}`}>
                                {percentOf(report.columns[column.value].layers[layer].precision, locale)}
                              </td>
                            ))}
                          </tr>
                        ))}
                        {report.layers.map((layer) => (
                          <tr key={`${layer}-recall`}>
                            <th scope="row">{t('panel.training.scoreReport.recallRow', locale).replace('{layer}', LAYER_LABELS[layer])}</th>
                            {COLUMN_LABELS.map((column) => (
                              <td key={column.value} data-testid={`training-score-${column.value}-recall-${layer}`}>
                                {percentOf(report.columns[column.value].layers[layer].recall, locale)}
                              </td>
                            ))}
                          </tr>
                        ))}
                        {report.falsePositives.map((kind) => (
                          <tr key={`fp-${kind}`}>
                            <th scope="row">
                              {t('panel.training.scoreReport.falsePositiveRow', locale)
                                .replace('{kind}', t(FALSE_POSITIVE_LABEL_KEYS[kind], locale))}
                            </th>
                            {COLUMN_LABELS.map((column) => (
                              <td key={column.value} data-testid={`training-score-${column.value}-fp-${kind}`}>
                                {countOf(report.columns[column.value].falsePositives[kind], locale)}
                              </td>
                            ))}
                          </tr>
                        ))}
                        <tr>
                          <th scope="row">{t('panel.training.scoreReport.baselineVersion', locale)}</th>
                          {COLUMN_LABELS.map((column) => (
                            <td key={column.value}>{`v${report.columns[column.value].baselineVersion}`}</td>
                          ))}
                        </tr>
                        <tr>
                          <th scope="row">{t('panel.training.scoreReport.baselineHash', locale)}</th>
                          {COLUMN_LABELS.map((column) => (
                            <td key={column.value} data-testid={`training-score-${column.value}-baseline-hash`}>
                              {report.columns[column.value].baselineHashes.length === 0
                                ? '—'
                                : report.columns[column.value].baselineHashes.join(', ')}
                            </td>
                          ))}
                        </tr>
                        <tr>
                          <th scope="row">{t('panel.training.scoreReport.scorerVersion', locale)}</th>
                          {COLUMN_LABELS.map((column) => (
                            <td key={column.value} data-testid={`training-score-${column.value}-scorer`}>
                              {report.columns[column.value].scorerVersions.length === 0
                                ? '—'
                                : report.columns[column.value].scorerVersions.join(', ')}
                            </td>
                          ))}
                        </tr>
                      </tbody>
                    </table>
                    <GateBadge locale={locale} label={t('panel.training.scoreReport.gateStage', locale)} gate={report.gate} />
                    <GateBadge locale={locale} label={t('panel.training.scoreReport.gateGeneralization', locale)} gate={report.generalizationGate} />
                    {verdict === null
                      ? null
                      : (
                        <p className="ec-wb-muted" data-testid="training-score-report-verdict">
                          {t('panel.training.scoreReport.verdict', locale)
                            .replace('{label}', verdict.label)
                            .replace('{hint}', verdict.hint)}
                        </p>
                      )}
                    {report.missing.length > 0
                      ? (
                        <p className="ec-wb-muted" data-testid="training-score-report-missing">
                          {t('panel.training.scoreReport.missing', locale)
                            .replace('{count}', String(report.missing.length))
                            .replace('{items}', report.missing.join('、'))}
                        </p>
                      )
                      : null}
                  </>
                )}
          </>
        )}
    </section>
  )
}

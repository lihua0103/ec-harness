/** WP-14「队形与步骤」面板：只读呈现一次运行所用队形的步骤与处置记录。
 *
 *  数据来自 `WorkbenchApi.workFormation`（E1）。渲染步骤号、岗位、种类、状态、尝试次数，
 *  以及降级与 UNKNOWN 裁定记录；读取失败保留失败态，不把未知画成空队形。
 */
import { useCallback, useEffect, useState } from 'react'
import type { FormationStepKind, FormationStepState, FormationStepView, FormationView, WorkbenchApi } from '../api.js'
import { translateRoleLabel, translateScenarioLabel } from '../view-models/view-model-strings.js'
import { t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 步骤种类 → 文案键；固定枚举各有一份中英文案，未知取值不会出现。 */
const KIND_KEYS: Record<FormationStepKind, CopyKey> = {
  lead: 'panel.formation.kind.lead',
  contribution: 'panel.formation.kind.contribution',
  integration: 'panel.formation.kind.integration',
  review: 'panel.formation.kind.review',
}

/** 步骤状态 → 文案键；状态是控制面事实，界面不合并、不改写。 */
const STATE_KEYS: Record<FormationStepState, CopyKey> = {
  PENDING: 'panel.formation.state.PENDING',
  RUNNING: 'panel.formation.state.RUNNING',
  UNKNOWN: 'panel.formation.state.UNKNOWN',
  DONE: 'panel.formation.state.DONE',
  FAILED: 'panel.formation.state.FAILED',
  CANCELLED: 'panel.formation.state.CANCELLED',
  SKIPPED: 'panel.formation.state.SKIPPED',
  DEGRADED: 'panel.formation.state.DEGRADED',
}

/** 角色/场景文案：按 id 取双语名；词表缺条目时回退 id 本身（fallback 已标注）。 */
const roleText = (roleId: string, locale: Locale): string =>
  translateRoleLabel(locale === 'en-US' ? 'en' : 'zh', roleId).text
const scenarioText = (scenarioId: string, locale: Locale): string =>
  translateScenarioLabel(locale === 'en-US' ? 'en' : 'zh', scenarioId).text

/** 一条步骤行：步骤号 · 岗位 · 种类 · 状态 · 尝试次数（全由数据与文案键拼成）。 */
const stepLine = (step: FormationStepView, locale: Locale): string =>
  t('panel.formation.stepLine', locale)
    .replace('{stepId}', step.stepId)
    .replace('{roleId}', roleText(step.roleId, locale))
    .replace('{kind}', t(KIND_KEYS[step.kind], locale))
    .replace('{state}', t(STATE_KEYS[step.state], locale))
    .replace('{attempts}', String(step.attempts))

/** 一条降级记录：补位关系与缺岗标注是否已记录。 */
const degradationLine = (
  record: FormationView['degradations'][number],
  locale: Locale,
): string => t('panel.formation.degradationLine', locale)
  .replace('{stepId}', record.stepId)
  .replace('{fromRoleId}', roleText(record.fromRoleId, locale))
  .replace('{degradedTo}', roleText(record.degradedTo, locale))
  .replace('{vacancy}', t(record.vacancyNoted ? 'panel.formation.vacancyNoted' : 'panel.formation.vacancyUnnoted', locale))

/** 一条裁定记录：UNKNOWN 步骤按证据收口的结论与证据定位。 */
const resolutionLine = (
  record: FormationView['resolutions'][number],
  locale: Locale,
): string => t('panel.formation.resolutionLine', locale)
  .replace('{stepId}', record.stepId)
  .replace('{disposition}', t(record.disposition === 'FAILED' ? 'panel.formation.disposition.FAILED' : 'panel.formation.disposition.DONE', locale))
  .replace('{evidenceRef}', record.evidenceRef)

/** 队形面板：按 workId 读取 E1，token 变化时重读；先清错误再取数，失败只显示失败原因。 */
export function FormationPanel({ api, workId, token }: { api: WorkbenchApi; workId: string; token: number }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<{ workId: string; view: FormationView } | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      const view = await api.workFormation(workId)
      setLoaded({ workId, view })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [api, workId])
  useEffect(() => { void load() }, [load, token])

  const view = loaded !== null && loaded.workId === workId ? loaded.view : null
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-formation" data-testid="formation-panel">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-formation">{t('panel.formation.title', locale)}</h2>
        {view?.cancelRequested
          ? <span className="ec-wb-badge" data-tone="warn">{t('panel.formation.cancelRequested', locale)}</span>
          : view === null && !error ? <span className="ec-wb-badge">…</span> : null}
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.formation.error', locale).replace('{message}', error)}</p>
        : view === null
          ? <p className="ec-wb-muted">…</p>
          : (
            <>
              <p className="ec-wb-muted">
                {t('panel.formation.plan', locale).replace('{planId}', view.planId).replace('{revision}', String(view.planVersion))}
              </p>
              <p className="ec-wb-muted">
                {t('panel.formation.scenario', locale).replace('{scenarioId}', scenarioText(view.scenarioId, locale)).replace('{count}', String(view.maxConcurrency))}
              </p>
              <div>
                <p className="ec-wb-field-label">{t('panel.formation.steps', locale)}</p>
                {view.steps.length === 0
                  ? <p className="ec-wb-muted">{t('panel.formation.empty', locale)}</p>
                  : view.steps.map((step) => (
                    <div key={step.stepId} className="ec-wb-row">
                      <span className="ec-wb-row-main"><small className="ec-wb-muted">{stepLine(step, locale)}</small></span>
                    </div>
                  ))}
              </div>
              <div>
                <p className="ec-wb-field-label">{t('panel.formation.degradations', locale)}</p>
                {view.degradations.length === 0
                  ? <p className="ec-wb-muted">{t('panel.formation.noDegradations', locale)}</p>
                  : view.degradations.map((record, index) => (
                    <div key={`${record.stepId}:${index}`} className="ec-wb-row">
                      <span className="ec-wb-row-main"><small className="ec-wb-muted">{degradationLine(record, locale)}</small></span>
                    </div>
                  ))}
              </div>
              <div>
                <p className="ec-wb-field-label">{t('panel.formation.resolutions', locale)}</p>
                {view.resolutions.length === 0
                  ? <p className="ec-wb-muted">{t('panel.formation.noResolutions', locale)}</p>
                  : view.resolutions.map((record, index) => (
                    <div key={`${record.stepId}:${index}`} className="ec-wb-row">
                      <span className="ec-wb-row-main"><small className="ec-wb-muted">{resolutionLine(record, locale)}</small></span>
                    </div>
                  ))}
              </div>
            </>
          )}
    </section>
  )
}

/** WB-08「执行环境」面板：只读呈现一次运行的执行目录事实。
 *
 *  数据来自 `WorkbenchApi.runDetail` 的 `workspace` 与 `environment` 字段（控制面
 *  `GET /api/runs/:id` 带出）。客户端传入的路径只是待校验的引用，仅展示、不作授权依据；
 *  控制面给不出的字段由视图模型如实标「未知」。读取失败保留失败态，不白屏。
 */
import { useEffect, useState } from 'react'
import type { RunDetail, WorkbenchApi } from '../api.js'
import type { ExecutionEnvironmentInput, ExecutionEnvironmentField } from '../view-models/execution-environment.js'
import { executionEnvironmentView } from '../view-models/execution-environment.js'
import { translateViewModelString } from '../view-models/view-model-strings.js'
import { t, usePreferences, type Locale } from './i18n.js'

/** 控制面目录事实 → 视图模型入参：只搬展示字段，缺项不编造（run 级 environment 优先，
 *  旧记录没有该块时退回 workspace 目录字段）。 */
const toEnvironmentInput = (
  workspace: NonNullable<RunDetail['workspace']>,
  environment?: NonNullable<RunDetail['environment']>,
): ExecutionEnvironmentInput => ({
  workDirectory: environment?.workDirectory ?? workspace.directory,
  executionDirectory: workspace.executionDirectory,
  location: environment?.location ?? undefined,
  outputPath: environment?.outputPath ?? workspace.outputDirectory,
  node: environment?.node,
  ...(environment?.materialReferences?.length ? { materialReferences: environment.materialReferences } : {}),
})

/** 视图模型自己的文案键按当前语言取词（与 plan-activity-panel 同一套映射）。 */
const vmText = (key: string, locale: Locale): string =>
  translateViewModelString(locale === 'en-US' ? 'en' : 'zh', key).text

/** 一条字段行：字段名与取值；未记录的字段如实显示「未知」。 */
const fieldLine = (field: ExecutionEnvironmentField, locale: Locale): string =>
  t('panel.execution-environment.fieldLine', locale)
    .replace('{field}', vmText(field.key, locale))
    .replace('{value}', field.value ?? vmText('common.unknown', locale))

/** 执行环境面板：按 runId 读取运行详情里的 workspace；失败只显示失败原因。 */
export function ExecutionEnvironmentPanel({ api, runId }: { api: WorkbenchApi; runId: string }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<{ runId: string; workspace?: RunDetail['workspace']; environment?: RunDetail['environment'] } | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setError('')
    setLoaded(null)
    void (async () => {
      try {
        const record = await api.runDetail(runId)
        if (live) setLoaded({ runId, workspace: record.workspace, environment: record.environment })
      } catch (reason) {
        if (live) setError(reason instanceof Error ? reason.message : String(reason))
      }
    })()
    return () => { live = false }
  }, [api, runId])

  const workspace = loaded !== null && loaded.runId === runId ? loaded.workspace : undefined
  const environment = loaded !== null && loaded.runId === runId ? loaded.environment : undefined
  const view = workspace === undefined ? null : executionEnvironmentView(toEnvironmentInput(workspace, environment))
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-execution-environment" data-testid="execution-environment-panel">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-execution-environment">{t('panel.execution-environment.title', locale)}</h2>
        {view === null && !error ? <span className="ec-wb-badge">…</span> : null}
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.execution-environment.error', locale).replace('{message}', error)}</p>
        : view === null
          ? <p className="ec-wb-muted">{t('panel.execution-environment.unavailable', locale)}</p>
          : (
            <div data-testid="execution-environment-fields">
              {view.map((field) => (
                <div key={field.key} className="ec-wb-row">
                  <span className="ec-wb-row-main"><small className="ec-wb-muted">{fieldLine(field, locale)}</small></span>
                </div>
              ))}
            </div>
          )}
    </section>
  )
}

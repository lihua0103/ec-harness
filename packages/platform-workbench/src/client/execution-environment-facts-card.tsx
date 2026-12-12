/** WB-08「执行环境」只读区块（设置页）：执行目录、执行节点与隔离方式。
 *
 *  数据来自控制面 `GET /api/execution-environment`；该路由尚未提供时 api 层按 404 返回 null，
 *  本区块明确显示「未提供」，不把缺失伪装成「未记录」。路径仅作展示引用，不作授权依据。
 */
import { useEffect, useState } from 'react'
import type { ExecutionEnvironmentFacts, WorkbenchApi } from '../api.js'
import type { ExecutionEnvironmentFactsKey, ExecutionEnvironmentFactsField } from '../view-models/execution-environment-facts.js'
import { executionEnvironmentFactsView } from '../view-models/execution-environment-facts.js'
import { translateViewModelString } from '../view-models/view-model-strings.js'
import { t, usePreferences, type Locale } from './i18n.js'

/** 字段标题：执行目录与执行节点复用视图模型双语键，隔离方式用界面文案键。 */
const fieldTitle = (key: ExecutionEnvironmentFactsKey, locale: Locale): string => {
  if (key === 'env.isolation') return t('panel.execution-environment.isolation', locale)
  return translateViewModelString(locale === 'en-US' ? 'en' : 'zh', key).text
}

/** 一条字段行：字段名与取值；未记录的字段如实显示「未知」。 */
const fieldLine = (field: ExecutionEnvironmentFactsField, locale: Locale): string =>
  t('panel.execution-environment.fieldLine', locale)
    .replace('{field}', fieldTitle(field.key, locale))
    .replace('{value}', field.value ?? translateViewModelString(locale === 'en-US' ? 'en' : 'zh', 'common.unknown').text)

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'loaded'; facts: ExecutionEnvironmentFacts | null }

/** 执行环境区块：路由未提供（null）时显示「未提供」；读取失败保留失败态。 */
export function ExecutionEnvironmentFactsCard({ api }: { api: WorkbenchApi }) {
  const { locale } = usePreferences()
  const [state, setState] = useState<LoadState>({ kind: 'loading' })

  useEffect(() => {
    let live = true
    setState({ kind: 'loading' })
    void (async () => {
      try {
        const facts = await api.executionEnvironment()
        if (live) setState({ kind: 'loaded', facts })
      } catch (reason) {
        if (live) setState({ kind: 'error', message: reason instanceof Error ? reason.message : String(reason) })
      }
    })()
    return () => { live = false }
  }, [api])

  const view = state.kind === 'loaded' ? executionEnvironmentFactsView(state.facts) : null
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-execution-environment-facts" data-testid="execution-environment-facts">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-execution-environment-facts">{t('panel.execution-environment.title', locale)}</h2>
        {state.kind === 'loading' ? <span className="ec-wb-badge">…</span> : null}
      </div>
      {state.kind === 'error'
        ? <p className="ec-wb-error-text" role="alert">{t('panel.execution-environment.error', locale).replace('{message}', state.message)}</p>
        : view === null
          ? <p className="ec-wb-muted">…</p>
          : !view.provided
            ? <p className="ec-wb-muted">{t('panel.execution-environment.unprovided', locale)}</p>
            : (
              <div data-testid="execution-environment-facts-list">
                {view.fields.map((field) => (
                  <div key={field.key} className="ec-wb-row">
                    <span className="ec-wb-row-main"><small className="ec-wb-muted">{fieldLine(field, locale)}</small></span>
                  </div>
                ))}
              </div>
            )}
    </section>
  )
}

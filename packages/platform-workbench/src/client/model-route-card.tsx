/** MDL-01「模型路由」卡片：只读呈现一次运行的模型路由事实与推导状态。
 *
 *  数据来自 `WorkbenchApi.runModelRoute`（E9）。状态推导交给 `modelRouteState`
 *  （succeeded > probed > configured > declared，全缺为 unknown）；四个事实各占一行，
 *  控制面未提供的事实如实标「未提供」，不猜测、不伪造可用性。读取失败保留失败态，不白屏。
 */
import { useEffect, useState } from 'react'
import type { WorkbenchApi } from '../api.js'
import type { ModelRouteFacts, ModelRouteState } from '../view-models/model-route.js'
import { modelRouteState } from '../view-models/model-route.js'
import { translateViewModelString } from '../view-models/view-model-strings.js'
import { t, usePreferences, type Locale } from './i18n.js'

/** 四个路由事实与各自的视图模型文案键：顺序即 ModelRouteFacts 的声明顺序。 */
const FACT_KEYS: ReadonlyArray<{ fact: 'declared' | 'configured' | 'probed' | 'succeeded'; copy: string }> = [
  { fact: 'declared', copy: 'model.route.declared' },
  { fact: 'configured', copy: 'model.route.configured' },
  { fact: 'probed', copy: 'model.route.probed' },
  { fact: 'succeeded', copy: 'model.route.succeeded' },
]

/** 视图模型自己的文案键按当前语言取词（与 plan-activity-panel 同一套映射）。 */
const vmText = (key: string, locale: Locale): string =>
  translateViewModelString(locale === 'en-US' ? 'en' : 'zh', key).text

/** 一条事实的取值文案：true/false/未提供各有一份，不把缺席画成否。 */
const factValue = (fact: boolean | undefined, locale: Locale): string => {
  if (fact === true) return t('panel.model-route.factTrue', locale)
  if (fact === false) return t('panel.model-route.factFalse', locale)
  return t('panel.model-route.factAbsent', locale)
}

/** 模型路由卡片：按 runId 读取 E9；先清错误再取数，失败只显示失败原因。 */
export function ModelRouteCard({ api, runId }: { api: WorkbenchApi; runId: string }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<{ runId: string; facts: ModelRouteFacts } | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setError('')
    setLoaded(null)
    void (async () => {
      try {
        const facts = await api.runModelRoute(runId)
        if (live) setLoaded({ runId, facts })
      } catch (reason) {
        if (live) setError(reason instanceof Error ? reason.message : String(reason))
      }
    })()
    return () => { live = false }
  }, [api, runId])

  const facts = loaded !== null && loaded.runId === runId ? loaded.facts : null
  const state: ModelRouteState | null = facts === null ? null : modelRouteState(facts)
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-model-route" data-testid="model-route-card">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-model-route">{t('panel.model-route.title', locale)}</h2>
        {facts === null && !error ? <span className="ec-wb-badge">…</span> : null}
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.model-route.error', locale).replace('{message}', error)}</p>
        : facts === null || state === null
          ? <p className="ec-wb-muted">…</p>
          : (
            <>
              <p className="ec-wb-muted" data-testid="model-route-state">
                {t('panel.model-route.state', locale).replace('{state}', vmText(`model.route.${state}`, locale))}
              </p>
              <div data-testid="model-route-facts">
                <p className="ec-wb-field-label">{t('panel.model-route.facts', locale)}</p>
                {FACT_KEYS.map(({ fact, copy }) => (
                  <div key={fact} className="ec-wb-row">
                    <span className="ec-wb-row-main">
                      <small className="ec-wb-muted">
                        {t('panel.model-route.factLine', locale)
                          .replace('{fact}', vmText(copy, locale))
                          .replace('{value}', factValue(facts[fact], locale))}
                      </small>
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
    </section>
  )
}

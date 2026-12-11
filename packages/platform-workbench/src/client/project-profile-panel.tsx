/** PRJ-01「项目档案」面板：只读呈现一个项目的档案字段（值、置信度、证据定位）。
 *
 *  数据来自 `WorkbenchApi.projectProfile`（E6）。整形交给 `buildProjectProfilePanel`：
 *  低置信或缺置信记录的字段由视图模型标「待确认」（PRJ-03：只进草稿，不驱动判定），
 *  缺值字段如实显示「未知」，页面不自己算状态。读取失败保留失败态，不白屏。
 */
import { useCallback, useEffect, useState } from 'react'
import type { WorkbenchApi } from '../api.js'
import type { ProfileFieldView, ProjectProfileInput, ProjectProfilePanelView } from '../view-models/project-profile-panel.js'
import { buildProjectProfilePanel } from '../view-models/project-profile-panel.js'
import { translateViewModelString } from '../view-models/view-model-strings.js'
import { t, usePreferences, type Locale } from './i18n.js'

/** 视图模型自己的文案键按当前语言取词（与 plan-activity-panel 同一套映射）。 */
const vmText = (key: string, locale: Locale): string =>
  translateViewModelString(locale === 'en-US' ? 'en' : 'zh', key).text

/** 一条档案字段行：字段名与取值；取值缺失时如实显示「未知」。 */
const fieldLine = (field: ProfileFieldView, locale: Locale): string =>
  t('panel.project-profile.fieldLine', locale)
    .replace('{field}', vmText(field.key, locale))
    .replace('{value}', field.value ?? vmText('common.unknown', locale))

/** 一条字段的状态行：状态 · 置信度 · 证据定位；缺置信或证据的段落如实省略。 */
const fieldMeta = (field: ProfileFieldView, locale: Locale): string => {
  const parts: string[] = [vmText(field.statusCopyKey, locale)]
  if (field.confidence !== null) {
    parts.push(t('panel.project-profile.confidence', locale).replace('{confidence}', field.confidence.toFixed(2)))
  }
  if (field.evidenceLocation !== null) {
    parts.push(t('panel.project-profile.evidence', locale).replace('{location}', field.evidenceLocation))
  }
  return parts.join(' · ')
}

/** 项目档案面板：按 projectId 读取 E6，token 变化时重读；失败只显示失败原因。 */
export function ProjectProfilePanel({ api, projectId, token }: { api: WorkbenchApi; projectId: string; token?: number }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<{ projectId: string; input: ProjectProfileInput } | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      const input = await api.projectProfile(projectId)
      setLoaded({ projectId, input })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [api, projectId])
  useEffect(() => { void load() }, [load, token])

  const input = loaded !== null && loaded.projectId === projectId ? loaded.input : null
  const view: ProjectProfilePanelView | null = input === null ? null : buildProjectProfilePanel(input)
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-project-profile" data-testid="project-profile-panel">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-project-profile">{t('panel.project-profile.title', locale)}</h2>
        {view === null && !error ? <span className="ec-wb-badge">…</span> : null}
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.project-profile.error', locale).replace('{message}', error)}</p>
        : view === null
          ? <p className="ec-wb-muted">…</p>
          : view.fields.length === 0
            ? <p className="ec-wb-muted">{t('panel.project-profile.empty', locale)}</p>
            : (
              <>
                {view.projectId !== null
                  ? <p className="ec-wb-muted">{t('panel.project-profile.projectLine', locale).replace('{projectId}', view.projectId)}</p>
                  : null}
                <div data-testid="project-profile-fields">
                  {view.fields.map((field, index) => (
                    <div key={`${field.kind}:${index}`} className="ec-wb-row">
                      <span className="ec-wb-row-main">
                        <small className="ec-wb-muted">{fieldLine(field, locale)}</small>
                        <small className="ec-wb-muted">{fieldMeta(field, locale)}</small>
                      </span>
                    </div>
                  ))}
                </div>
              </>
            )}
    </section>
  )
}

/** KNW-17「知识引用」卡片：只读呈现一次运行的知识引用列表，每条四要素。
 *
 *  数据来自 `WorkbenchApi.runKnowledgeCitations`（E8，`{ items }` 多条）。四要素整形交给
 *  `knowledgeCitationView`，缺失要素如实显示「未知」；要素不齐在标题旁标注「引用不完整」，
 *  不补齐、不编造。列表为空显示空态文案；读取失败保留失败态，不白屏。
 */
import { useEffect, useState } from 'react'
import type { WorkbenchApi } from '../api.js'
import type { KnowledgeCitationElement, KnowledgeCitationInput } from '../view-models/knowledge-citation.js'
import { isCitationComplete, knowledgeCitationListView, knowledgeCitationView } from '../view-models/knowledge-citation.js'
import { translateViewModelString } from '../view-models/view-model-strings.js'
import { t, usePreferences, type Locale } from './i18n.js'

/** 视图模型自己的文案键按当前语言取词（与 plan-activity-panel 同一套映射）。 */
const vmText = (key: string, locale: Locale): string =>
  translateViewModelString(locale === 'en-US' ? 'en' : 'zh', key).text

/** 一条要素行：要素名与取值；value 缺失时如实显示「未知」。 */
const elementLine = (element: KnowledgeCitationElement, locale: Locale): string =>
  t('panel.citations.elementLine', locale)
    .replace('{element}', vmText(element.key, locale))
    .replace('{value}', element.value ?? vmText('common.unknown', locale))

/** 列表里的一块引用：四要素各一行；列表项的稳定 key 用 source，缺 source 用序号。 */
export const citationItemKey = (citation: KnowledgeCitationInput, index: number): string =>
  citation.source ?? String(index)

/** 一块引用的呈现：来源、适用性、反例、验证范围各占一行。 */
function CitationBlock({ citation, index, locale }: {
  citation: KnowledgeCitationInput
  index: number
  locale: Locale
}) {
  const view = knowledgeCitationView(citation)
  return (
    <div data-testid="knowledge-citation-item" data-index={index}>
      {view.map((element) => (
        <div key={element.key} className="ec-wb-row">
          <span className="ec-wb-row-main"><small className="ec-wb-muted">{elementLine(element, locale)}</small></span>
        </div>
      ))}
    </div>
  )
}

/** 知识引用卡片：按 runId 读取 E8；先清错误再取数，失败只显示失败原因。 */
export function KnowledgeCitationsCard({ api, runId }: { api: WorkbenchApi; runId: string }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<{ runId: string; items: KnowledgeCitationInput[] } | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setError('')
    setLoaded(null)
    void (async () => {
      try {
        const { items } = await api.runKnowledgeCitations(runId)
        if (live) setLoaded({ runId, items })
      } catch (reason) {
        if (live) setError(reason instanceof Error ? reason.message : String(reason))
      }
    })()
    return () => { live = false }
  }, [api, runId])

  const items = loaded !== null && loaded.runId === runId ? loaded.items : null
  const list = items === null ? null : knowledgeCitationListView(items)
  const complete = list !== null && !list.empty && list.views.every((view) => isCitationComplete(view))
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-knowledge-citations" data-testid="knowledge-citations-card">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-knowledge-citations">{t('panel.citations.title', locale)}</h2>
        {list !== null && !complete && !list.empty
          ? <span className="ec-wb-badge" data-tone="warn">{t('panel.citations.incomplete', locale)}</span>
          : list === null && !error ? <span className="ec-wb-badge">…</span> : null}
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.citations.error', locale).replace('{message}', error)}</p>
        : items === null
          ? <p className="ec-wb-muted">…</p>
          : items.length === 0
            ? <p className="ec-wb-muted">{t('panel.citations.empty', locale)}</p>
            : (
              <div data-testid="knowledge-citations-elements">
                {items.map((citation, index) => (
                  <CitationBlock
                    key={citationItemKey(citation, index)}
                    citation={citation}
                    index={index}
                    locale={locale}
                  />
                ))}
              </div>
            )}
    </section>
  )
}

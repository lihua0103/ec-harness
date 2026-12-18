/** KNW-17「知识引用」卡片：只读呈现一次运行的知识引用列表，每条四要素。
 *
 *  数据来自 `WorkbenchApi.knowledgeCitations`（KNW-17，`{ items }` 多条，缺失要素为 null）。
 *  四要素整形交给 `knowledgeCitationView`，缺失要素如实显示「未知」；要素不齐在标题旁标注
 *  「引用不完整」，不补齐、不编造。列表为空显示空态文案；读取失败保留失败态，不白屏。
 */
import { useEffect, useState } from 'react'
import type { KnowledgeCitationDisplayItem, WorkbenchApi } from '../api.js'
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

/** 展示项 → 视图模型输入：null 字段去掉，交给 knowledgeCitationView 如实标「未知」。 */
const citationInputOf = (item: KnowledgeCitationDisplayItem): KnowledgeCitationInput => ({
  ...(item.validationReceiptId ? { validationReceiptId: item.validationReceiptId } : {}),
  ...(item.lastValidationAttempt ? { lastValidationAttempt: item.lastValidationAttempt } : {}),
  ...(item.source !== null ? { source: item.source } : {}),
  ...(item.applicability !== null ? { applicability: item.applicability } : {}),
  ...(item.counterExamples !== null ? { counterExamples: item.counterExamples } : {}),
  ...(item.validationScope !== null ? { validationScope: item.validationScope } : {}),
})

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
      {citation.validationReceiptId && <small className="ec-wb-muted">
        {locale === 'en-US' ? 'Passing receipt' : '通过回执'} {citation.validationReceiptId}
      </small>}
      {citation.lastValidationAttempt && <div className="ec-wb-row">
        <small>{locale === 'en-US' ? 'Latest check' : '最近一次验证'} {citation.lastValidationAttempt.id} · {citation.lastValidationAttempt.scope} · {
          citation.lastValidationAttempt.passed
            ? (locale === 'en-US' ? 'Passed' : '通过') : (locale === 'en-US' ? 'Failed' : '未通过')
        }</small>
      </div>}
    </div>
  )
}

/** 知识引用卡片：按 runId 读取 KNW-17 展示端点；先清错误再取数，失败只显示失败原因。 */
export function KnowledgeCitationsCard({ api, runId }: { api: WorkbenchApi; runId: string }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<{ runId: string; items: KnowledgeCitationDisplayItem[] } | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setError('')
    setLoaded(null)
    void (async () => {
      try {
        const { items } = await api.knowledgeCitations(runId)
        if (live) setLoaded({ runId, items })
      } catch (reason) {
        if (live) setError(reason instanceof Error ? reason.message : String(reason))
      }
    })()
    return () => { live = false }
  }, [api, runId])

  const items = loaded !== null && loaded.runId === runId ? loaded.items : null
  const citations = items === null ? null : items.map(citationInputOf)
  const list = citations === null ? null : knowledgeCitationListView(citations)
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
        : citations === null
          ? <p className="ec-wb-muted">…</p>
          : citations.length === 0
            ? <p className="ec-wb-muted">{t('panel.citations.empty', locale)}</p>
            : (
              <div data-testid="knowledge-citations-elements">
                {citations.map((citation, index) => (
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

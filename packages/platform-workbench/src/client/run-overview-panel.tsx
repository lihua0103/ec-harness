/** WB-01「运行总览」聚合面板：中心对话上方六段只读总览（P0 chat-first，默认收起）。
 *
 *  默认只显示一行「任务摘要」（从 work.goal 提取人话：剥【项目】（projectId=…）前缀、取
 *  【任务】段、截断约 120 字，见 goalTaskSummary）+「运行概览」展开按钮；展开后才渲染六段
 *  （目标/计划/决策理由/工具证据/缺口/停止原因），内部滚动（max-height 上限保留）。
 *  折叠态绝不渲染 projectId、绝对路径或内部约束原文。任一段没有记录时如实显示「未记录」，
 *  不跨段推断、不补摘要；读取失败保留失败态，不遮挡中心的原生会话流。
 *  根节点 tabIndex={0} + aria-label：键盘用户可以聚焦后在总览内滚动（CR-02）。
 */
import { useEffect, useState } from 'react'
import type { WorkbenchApi } from '../api.js'
import type { RunOverviewInput, RunOverviewSection, RunOverviewSectionKey } from '../view-models/run-overview.js'
import { buildRunOverviewView, goalTaskSummary } from '../view-models/run-overview.js'
import { translateViewModelString } from '../view-models/view-model-strings.js'
import { t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 六段标题的界面文案键（中文为源文，英文在 i18n.ts 同表补齐）。 */
const SECTION_TITLE: Record<RunOverviewSectionKey, CopyKey> = {
  goal: 'panel.runOverview.goal',
  plan: 'panel.runOverview.plan',
  decision: 'panel.runOverview.decision',
  evidence: 'panel.runOverview.evidence',
  gaps: 'panel.runOverview.gaps',
  stop: 'panel.runOverview.stop',
}

/** 工具证据来源：视图模型自己的键交给 translateViewModelString，缺来源时如实说明。 */
const originText = (origin: string | undefined, locale: Locale): string => {
  if (origin === 'model-suggestion' || origin === 'executed-tool-result') {
    return translateViewModelString(locale === 'en-US' ? 'en' : 'zh', `plan.activity.origin.${origin}`).text
  }
  return origin && origin.trim() !== '' ? origin : t('panel.runOverview.originUnknown', locale)
}

/** 一条计划行：修订号与触发证据；证据缺省时显式「未记录」。 */
const planLine = (text: string, detail: string | undefined, locale: Locale): string =>
  t('panel.runOverview.planLine', locale)
    .replace('{revision}', text)
    .replace('{evidence}', detail ?? t('panel.runOverview.none', locale))

/** 一条证据行：名称与来源。 */
const evidenceLine = (text: string, detail: string | undefined, locale: Locale): string =>
  t('panel.runOverview.evidenceLine', locale)
    .replace('{name}', text)
    .replace('{origin}', originText(detail, locale))

/** 一段总览：标题加逐条内容；无条目时显示「未记录」，不渲染空段。 */
function OverviewSection({ section, locale }: { section: RunOverviewSection; locale: Locale }) {
  return (
    <div data-testid={`run-overview-${section.key}`}>
      <p className="ec-wb-field-label">{t(SECTION_TITLE[section.key], locale)}</p>
      {section.recorded
        ? section.items.map((item, index) => (
          <div key={`${section.key}:${index}:${item.text}`} className="ec-wb-row">
            <span className="ec-wb-row-main">
              <small className="ec-wb-muted">
                {section.key === 'plan'
                  ? planLine(item.text, item.detail, locale)
                  : section.key === 'evidence'
                    ? evidenceLine(item.text, item.detail, locale)
                    : item.text}
              </small>
            </span>
          </div>
        ))
        : <p className="ec-wb-muted">{t('panel.runOverview.none', locale)}</p>}
    </div>
  )
}

/** 运行总览面板：按 workId 读取工作与计划活动端点；失败只显示失败原因。默认收起。 */
export function RunOverviewPanel({ api, workId, token }: { api: WorkbenchApi; workId: string; token: number }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<{ workId: string; input: RunOverviewInput } | null>(null)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    let live = true
    setError('')
    setLoaded(null)
    void (async () => {
      try {
        const [work, activity] = await Promise.all([api.getWork(workId), api.workPlanActivity(workId)])
        if (!live) return
        setLoaded({
          workId,
          input: {
            goal: work.goal,
            planVersions: activity.planVersions,
            decisionSummary: activity.decisionSummary,
            evidence: activity.evidence,
            knowledgeGaps: activity.knowledgeGaps,
            changeOrStopReason: activity.changeOrStopReason,
          },
        })
      } catch (reason) {
        if (live) setError(reason instanceof Error ? reason.message : String(reason))
      }
    })()
    return () => { live = false }
  }, [api, workId, token])

  const input = loaded !== null && loaded.workId === workId ? loaded.input : null
  const view = input === null ? null : buildRunOverviewView(input)
  const summary = input !== null ? goalTaskSummary(input.goal) : ''
  return (
    <section
      className="ec-wb-card ec-wb-run-overview"
      aria-label={t('panel.runOverview.title', locale)}
      data-testid="run-overview-panel"
      tabIndex={0}
    >
      <div className="ec-wb-card-head">
        <h3>{t('panel.runOverview.title', locale)}</h3>
        {view !== null && view.missingSections > 0 && expanded
          ? <span className="ec-wb-badge" data-tone="muted">{view.recordedSections}/{view.sections.length}</span>
          : view === null && !error ? <span className="ec-wb-badge">…</span> : null}
        <button type="button" className="ec-wb-button" aria-expanded={expanded}
          data-testid="run-overview-toggle"
          onClick={() => setExpanded((value) => !value)}>
          {expanded ? t('panel.runOverview.collapse', locale) : t('panel.runOverview.expand', locale)}
        </button>
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.runOverview.error', locale).replace('{message}', error)}</p>
        : !expanded
          ? (
            <p className="ec-wb-muted ec-wb-run-overview-summary" data-testid="run-overview-summary">
              {/* CR-05：【任务】段为空时给中性占位，绝不回退整段任务书（不露【约束】原文）。 */}
              {summary !== '' ? summary : t('goal.taskMissing', locale)}
            </p>
          )
          : view === null
            ? <p className="ec-wb-muted">…</p>
            : view.sections.map((section) => <OverviewSection key={section.key} section={section} locale={locale} />)}
    </section>
  )
}

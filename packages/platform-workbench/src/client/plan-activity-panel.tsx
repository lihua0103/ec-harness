/** WP-14「计划活动」面板：只读呈现一次任务的目标、证据与未决输入。
 *
 *  数据来自 `WorkbenchApi.workPlanActivity`（E2）。服务端已按查看者角色与项目权限裁剪，
 *  客户端不再二次裁剪：viewer 只带角色标识、不带可见集合，交给 `buildPlanActivityView`
 *  做纯展示整形。渲染各角色目标与岗位、计划版序列及触发证据、决策理由摘要、工具与证据
 *  （模型建议与已执行工具结果两类来源分开列出）、未决输入（知识缺口）、已观察结果、
 *  改策或停止原因、工件与复核结论（含定向自修的新版指向）；读取失败保留失败态。
 */
import { useCallback, useEffect, useState } from 'react'
import { PlatformApiError, type WorkbenchApi } from '../api.js'
import type { PlanActivityInput, PlanActivityView, PlanActivityViewer } from '../view-models/plan-activity.js'
import { buildPlanActivityView } from '../view-models/plan-activity.js'
import { translateRoleLabel, translateViewModelString } from '../view-models/view-model-strings.js'
import { t, usePreferences, type Locale } from './i18n.js'

/** 服务端已裁剪的报文只做展示整形：viewer 不含 visibleRoles/visibleProjectIds，不二次裁剪。 */
const VIEWER: PlanActivityViewer = { role: 'operator' }

/** 来源文案：视图模型自己的键交给 translateViewModelString，按当前语言取词。 */
const originText = (key: PlanActivityView['evidence'][number]['key'], locale: Locale): string =>
  translateViewModelString(locale === 'en-US' ? 'en' : 'zh', key).text

/** 角色文案：按 id 取双语岗位名；词表缺条目时回退 id 本身（fallback 已标注）。 */
const roleText = (roleId: string, locale: Locale): string =>
  translateRoleLabel(locale === 'en-US' ? 'en' : 'zh', roleId).text

/** 一条证据：名称与来源（两类来源不合并，模型建议不等于已执行的工具结果）。 */
const evidenceLine = (item: PlanActivityView['evidence'][number], locale: Locale): string =>
  t('panel.plan.evidenceLine', locale)
    .replace('{name}', item.name)
    .replace('{origin}', originText(item.key, locale))

/** 目标行：岗位、目标与可选项目归属。 */
const goalLine = (goal: PlanActivityView['roleGoals'][number], locale: Locale): string =>
  t('panel.plan.goalLine', locale)
    .replace('{roleId}', roleText(goal.roleId, locale))
    .replace('{goal}', goal.goal)
    .replace('{project}', goal.projectId === undefined
      ? ''
      : t('panel.plan.projectSuffix', locale).replace('{projectId}', goal.projectId))

/** 计划版行：修订号与触发证据；未记录触发证据时如实说明，不补内容。 */
const versionLine = (version: PlanActivityView['planVersions'][number], locale: Locale): string =>
  (version.triggerEvidence === undefined
    ? t('panel.plan.versionNoEvidence', locale).replace('{revision}', String(version.revision))
    : t('panel.plan.versionLine', locale)
      .replace('{revision}', String(version.revision))
      .replace('{evidence}', version.triggerEvidence))

/** 工件行：工件 id、修订号、复核结论与定向自修的新版指向。 */
const artifactLine = (artifact: PlanActivityView['artifacts'][number], locale: Locale): string =>
  t('panel.plan.artifactLine', locale)
    .replace('{artifactId}', artifact.artifactId)
    .replace('{revision}', String(artifact.revision))
    .replace('{conclusion}', artifact.reviewConclusion === undefined
      ? t('panel.plan.artifactNoConclusion', locale)
      : artifact.reviewConclusion)
    .replace('{superseded}', artifact.supersededBy === undefined
      ? ''
      : t('panel.plan.artifactSuperseded', locale).replace('{artifactId}', artifact.supersededBy))

/** 一个带标题的只读列表段：标题、空态与逐行文本；行键用行内序号加内容，重复文案不串行。 */
function PlanList({ title, empty, lines, testId }: {
  title: string
  empty: string
  lines: readonly string[]
  testId: string
}) {
  return (
    <div data-testid={testId}>
      <p className="ec-wb-field-label">{title}</p>
      {lines.length === 0
        ? <p className="ec-wb-muted">{empty}</p>
        : lines.map((line, index) => (
          <div key={`${index}:${line}`} className="ec-wb-row">
            <span className="ec-wb-row-main"><small className="ec-wb-muted">{line}</small></span>
          </div>
        ))}
    </div>
  )
}

/** 计划活动面板：按 workId 读取 E2，token 变化时重读；先清错误再取数，失败只显示失败原因。 */
export function PlanActivityPanel({ api, workId, token }: { api: WorkbenchApi; workId: string; token: number }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<{ workId: string; input: PlanActivityInput } | null>(null)
  const [error, setError] = useState('')
  const [missing, setMissing] = useState(false)

  const load = useCallback(async () => {
    setError('')
    setMissing(false)
    try {
      const input = await api.workPlanActivity(workId)
      setLoaded({ workId, input })
    } catch (reason) {
      // 尚未发起运行时控制面返回 ORCHESTRATION_PLAN_NOT_FOUND：这是空态不是故障，按静默空态显示。
      if (reason instanceof PlatformApiError && reason.code === 'ORCHESTRATION_PLAN_NOT_FOUND') {
        setError('')
        setMissing(true)
        return
      }
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [api, workId])
  useEffect(() => { void load() }, [load, token])

  const input = loaded !== null && loaded.workId === workId ? loaded.input : null
  const view = input === null ? null : buildPlanActivityView(input, VIEWER)
  const executed = view?.evidence.filter((item) => item.origin === 'executed-tool-result') ?? []
  const suggested = view?.evidence.filter((item) => item.origin === 'model-suggestion') ?? []
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-plan-activity" data-testid="plan-activity-panel">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-plan-activity">{t('panel.plan.title', locale)}</h2>
        {view !== null && view.removedKeys.length > 0
          ? <span className="ec-wb-badge" data-tone="muted">{t('panel.plan.trimmed', locale).replace('{count}', String(view.removedKeys.length))}</span>
          : view === null && !error && !missing ? <span className="ec-wb-badge">…</span> : null}
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.plan.error', locale).replace('{message}', error)}</p>
        : view === null
          ? <p className="ec-wb-muted" role="status">{missing ? t('panel.plan.notFound', locale) : '…'}</p>
          : (
            <>
              <PlanList
                testId="plan-activity-goals"
                title={t('panel.plan.goals', locale)}
                empty={t('panel.plan.noGoals', locale)}
                lines={view.roleGoals.map((goal) => goalLine(goal, locale))}
              />
              <PlanList
                testId="plan-activity-versions"
                title={t('panel.plan.versions', locale)}
                empty={t('panel.plan.noVersions', locale)}
                lines={view.planVersions.map((version) => versionLine(version, locale))}
              />
              <div data-testid="plan-activity-decision">
                <p className="ec-wb-field-label">{t('panel.plan.decisionSummary', locale)}</p>
                <p className="ec-wb-muted">{view.decisionSummary ?? t('panel.plan.decisionNone', locale)}</p>
              </div>
              <div data-testid="plan-activity-owned">
                <p className="ec-wb-field-label">{t('panel.plan.owned', locale)}</p>
                <p className="ec-wb-muted">{t('panel.plan.ownedHint', locale)}</p>
              </div>
              <PlanList
                testId="plan-activity-basis"
                title={t('panel.plan.basis', locale)}
                empty={t('panel.plan.noBasis', locale)}
                lines={executed.map((item) => evidenceLine(item, locale))}
              />
              <PlanList
                testId="plan-activity-suggested"
                title={t('panel.plan.suggested', locale)}
                empty={t('panel.plan.noSuggested', locale)}
                lines={suggested.map((item) => evidenceLine(item, locale))}
              />
              <PlanList
                testId="plan-activity-gaps"
                title={t('panel.plan.gaps', locale)}
                empty={t('panel.plan.noGaps', locale)}
                lines={view.knowledgeGaps}
              />
              <PlanList
                testId="plan-activity-observed"
                title={t('panel.plan.observed', locale)}
                empty={t('panel.plan.noObserved', locale)}
                lines={view.observedResults}
              />
              <div data-testid="plan-activity-change">
                <p className="ec-wb-field-label">{t('panel.plan.changeOrStop', locale)}</p>
                <p className="ec-wb-muted">{view.changeOrStopReason ?? t('panel.plan.changeOrStopNone', locale)}</p>
              </div>
              <PlanList
                testId="plan-activity-artifacts"
                title={t('panel.plan.artifacts', locale)}
                empty={t('panel.plan.noArtifacts', locale)}
                lines={view.artifacts.map((artifact) => artifactLine(artifact, locale))}
              />
            </>
          )}
    </section>
  )
}

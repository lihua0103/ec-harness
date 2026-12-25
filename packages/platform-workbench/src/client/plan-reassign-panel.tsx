/** WP-14「计划改派」面板：读取计划快照，收集未启动步骤的岗位改派，预览后提交。
 *
 *  数据只走 `WorkbenchApi.workPlan` / `reassignWorkPlan`（E3/E4）；能否改派、预览摘要
 *  与新修订号只走视图模型 `computeReassign`，组件不做视图模型以外的校验。预览通过后
 *  才出现确认按钮；提交中禁用按钮，成功后清空已收集改派并重读快照。
 */
import { useCallback, useEffect, useState } from 'react'
import { PlatformApiError, type WorkbenchApi } from '../api.js'
import {
  computeReassign,
  type ComputeReassignInput,
  type PlanStepExecutionState,
  type PlanStepRecord,
  type ReassignAuditEntry,
  type ReassignChange,
  type ReassignErrorCode,
  type ReassignOutcome,
} from '../view-models/plan-reassign.js'
import { t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 服务端计划输入去掉 changes 后的形状：计划快照、步骤状态账与读取时的修订基准。 */
type PlanSnapshot = Omit<ComputeReassignInput, 'changes'>

/** 步骤执行状态 → 文案键；状态是控制面事实，界面不改写。 */
const STATE_KEYS: Record<PlanStepExecutionState, CopyKey> = {
  'not-started': 'panel.reassign.state.not-started',
  'queued': 'panel.reassign.state.queued',
  'running': 'panel.reassign.state.running',
}

/** 拒改错误码 → 文案键；三个码各一条文案，码本身不在界面上另作解释。 */
const FAIL_KEYS: Record<ReassignErrorCode, CopyKey> = {
  PLAN_REVISION_CONFLICT: 'panel.reassign.fail.PLAN_REVISION_CONFLICT',
  STEP_NOT_FOUND: 'panel.reassign.fail.STEP_NOT_FOUND',
  STEP_ALREADY_STARTED: 'panel.reassign.fail.STEP_ALREADY_STARTED',
}

/** 步骤行文案：步骤号 · 当前岗位 · 执行状态（缺状态记录按未启动显示，与视图模型同规则）。 */
const stepLine = (step: PlanStepRecord, stepStates: PlanSnapshot['stepStates'], locale: Locale): string =>
  t('panel.reassign.stepLine', locale)
    .replace('{stepId}', step.stepId)
    .replace('{roleId}', step.roleId)
    .replace('{state}', t(STATE_KEYS[stepStates[step.stepId] ?? 'not-started'], locale))

/** 只有未启动的步骤可改派；缺状态记录按未启动处理，与 computeReassign 同规则不另立判定。 */
const reassignable = (stepStates: PlanSnapshot['stepStates'], stepId: string): boolean =>
  (stepStates[stepId] ?? 'not-started') === 'not-started'

/** 一条已收集改派的文案：步骤 · 原岗位 → 新岗位；原岗位取计划快照里的当前绑定。 */
const changeLine = (plan: PlanSnapshot['plan'], change: ReassignChange, locale: Locale): string =>
  t('panel.reassign.changeLine', locale)
    .replace('{stepId}', change.stepId)
    .replace('{fromRoleId}', plan.steps.find((step) => step.stepId === change.stepId)?.roleId ?? '—')
    .replace('{toRoleId}', change.toRoleId)

/** 预览摘要行：与审计记录一一对应，逐项展示改派前后的岗位。 */
const summaryLine = (entry: ReassignAuditEntry, locale: Locale): string =>
  t('panel.reassign.summaryLine', locale)
    .replace('{stepId}', entry.stepId)
    .replace('{fromRoleId}', entry.fromRoleId)
    .replace('{toRoleId}', entry.toRoleId)

/** 组装改派请求：修订基准固定用读取快照时的 expectedPlanRevision，不在组件里另行推断。 */
const reassignRequest = (plan: PlanSnapshot, changes: readonly ReassignChange[]) =>
  ({ changes, expectedPlanRevision: plan.expectedPlanRevision })

/** 计划改派面板：按 workId 读取 E3，token 变化时重读；改派收集与提交都在面板内完成。 */
export function PlanReassignPanel({ api, workId, token }: { api: WorkbenchApi; workId: string; token: number }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<{ workId: string; plan: PlanSnapshot } | null>(null)
  const [error, setError] = useState('')
  const [missing, setMissing] = useState(false)
  const [changes, setChanges] = useState<readonly ReassignChange[]>([])
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({})
  const [preview, setPreview] = useState<ReassignOutcome | null>(null)
  const [submitError, setSubmitError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setError('')
    setMissing(false)
    try {
      const plan = await api.workPlan(workId)
      setLoaded({ workId, plan })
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

  const plan = loaded !== null && loaded.workId === workId ? loaded.plan : null

  /** 加入一条改派：空目标不收，同一步骤覆盖旧目标；收集变化后旧预览一律作废。 */
  const addChange = (stepId: string) => {
    const toRoleId = (drafts[stepId] ?? '').trim()
    if (toRoleId === '') return
    setChanges((prev) => [...prev.filter((change) => change.stepId !== stepId), { stepId, toRoleId }])
    setDrafts((prev) => ({ ...prev, [stepId]: '' }))
    setPreview(null)
  }

  /** 移除一条已收集改派；预览随之作废。 */
  const removeChange = (stepId: string) => {
    setChanges((prev) => prev.filter((change) => change.stepId !== stepId))
    setPreview(null)
  }

  /** 预览：把已收集改派交给 computeReassign；成功与拒改都只是展示，不动数据。 */
  const runPreview = () => {
    setSubmitError('')
    if (plan === null) return
    setPreview(computeReassign({ ...plan, changes }))
  }

  /** 确认改派：成功后清空收集并重读快照；服务端拒改按预览失败文案展示，请求失败显示错误。 */
  const confirmReassign = async () => {
    if (plan === null) return
    setBusy(true)
    setSubmitError('')
    try {
      const outcome = await api.reassignWorkPlan(workId, reassignRequest(plan, changes))
      if (outcome.ok) {
        setChanges([])
        setDrafts({})
        setPreview(null)
        await load()
      } else {
        setPreview(outcome)
      }
    } catch (reason) {
      setSubmitError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-plan-reassign" data-testid="plan-reassign-panel">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-plan-reassign">{t('panel.reassign.title', locale)}</h2>
        {plan === null && !error && !missing ? <span className="ec-wb-badge">…</span> : null}
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.reassign.error', locale).replace('{message}', error)}</p>
        : plan === null
          ? <p className="ec-wb-muted" role="status">{missing ? t('panel.plan.notFound', locale) : '…'}</p>
          : (
            <>
              <p className="ec-wb-muted">
                {t('panel.reassign.planLine', locale)
                  .replace('{planId}', plan.plan.planId)
                  .replace('{revision}', String(plan.plan.revision))}
              </p>
              <div>
                <p className="ec-wb-field-label">{t('panel.reassign.steps', locale)}</p>
                {plan.plan.steps.length === 0
                  ? <p className="ec-wb-muted">{t('panel.reassign.empty', locale)}</p>
                  : plan.plan.steps.map((step) => (
                    <div key={step.stepId} className="ec-wb-row">
                      <span className="ec-wb-row-main">
                        <small className="ec-wb-muted">{stepLine(step, plan.stepStates, locale)}</small>
                      </span>
                      {reassignable(plan.stepStates, step.stepId)
                        ? (
                          <span className="ec-wb-row-actions">
                            <input className="ec-wb-input" value={drafts[step.stepId] ?? ''} maxLength={200}
                              aria-label={t('panel.reassign.roleInputLabel', locale).replace('{stepId}', step.stepId)}
                              onChange={(event) => setDrafts((prev) => ({ ...prev, [step.stepId]: event.target.value }))} />
                            <button type="button" className="ec-wb-button" disabled={busy}
                              onClick={() => addChange(step.stepId)}>{t('panel.reassign.addChange', locale)}</button>
                          </span>
                        )
                        : null}
                    </div>
                  ))}
              </div>
              <div>
                <p className="ec-wb-field-label">{t('panel.reassign.collected', locale)}</p>
                {changes.length === 0
                  ? <p className="ec-wb-muted">{t('panel.reassign.noChanges', locale)}</p>
                  : changes.map((change) => (
                    <div key={change.stepId} className="ec-wb-row">
                      <span className="ec-wb-row-main">
                        <small className="ec-wb-muted">{changeLine(plan.plan, change, locale)}</small>
                      </span>
                      <span className="ec-wb-row-actions">
                        <button type="button" className="ec-wb-button" disabled={busy}
                          onClick={() => removeChange(change.stepId)}>{t('panel.reassign.remove', locale)}</button>
                      </span>
                    </div>
                  ))}
              </div>
              <div className="ec-wb-form-actions">
                <button type="button" className="ec-wb-button" disabled={busy} onClick={runPreview}>
                  {t('panel.reassign.preview', locale)}
                </button>
              </div>
              {preview !== null
                ? preview.ok
                  ? (
                    <>
                      <p className="ec-wb-field-label">
                        {t('panel.reassign.previewSummary', locale).replace('{count}', String(preview.auditSummary.changes.length))}
                      </p>
                      {preview.auditSummary.changes.map((entry) => (
                        <div key={entry.stepId} className="ec-wb-row">
                          <span className="ec-wb-row-main"><small className="ec-wb-muted">{summaryLine(entry, locale)}</small></span>
                        </div>
                      ))}
                      <p className="ec-wb-muted">
                        {t('panel.reassign.newRevision', locale).replace('{revision}', String(preview.newPlanRevision))}
                      </p>
                      <div className="ec-wb-form-actions">
                        <button type="button" className="ec-wb-button ec-wb-primary" disabled={busy}
                          onClick={() => void confirmReassign()}>
                          {busy ? t('panel.reassign.submitting', locale) : t('panel.reassign.confirm', locale)}
                        </button>
                      </div>
                    </>
                  )
                  : <p className="ec-wb-error-text" role="alert">{t(FAIL_KEYS[preview.code], locale)}</p>
                : null}
              {submitError
                ? <p className="ec-wb-error-text" role="alert">{t('panel.reassign.submitError', locale).replace('{message}', submitError)}</p>
                : null}
            </>
          )}
    </section>
  )
}

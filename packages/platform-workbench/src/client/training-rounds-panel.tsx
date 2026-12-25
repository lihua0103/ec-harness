/** U-03 轮次控制台与 U-04 逐臂面板：状态机推进、前置闸缺失清单、停止 / 验收 / 过程审计 /
 *  分类覆盖、双臂计划与绑定评分、增量查看。
 *
 *  能否推进只走 `training-states.ts` 的 `roundAdvanceDecision` / `closeRoundDecision`，组件不另立
 *  判定；服务端 `missingGates` 原样列出（以服务端为准，本地判定只用于禁用按钮）。写操作带读取
 *  时的 revision，`TRAINING_REVISION_STALE` 走「已被他人修改，已刷新」并重读。
 *  臂状态迁移需要臂的 expectedRevision，而 HTTP 合同里的臂视图不回报该值，本面板不提供该项。
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  errorText,
  type TrainingArmBinding,
  type TrainingArmView,
  type TrainingProjectView,
  type TrainingRoundKind,
  type TrainingRoundState,
  type TrainingRoundView,
  type TrainingScoreColumn,
  type WorkbenchApi,
} from '../api.js'
import { closeRoundDecision, roundAdvanceDecision, type RoundDependencyFacts } from './training-states.js'
import { TrainingWriteLines, useTrainingWrite } from './training-write.js'
import { t, type CopyKey, type Locale } from './i18n.js'

const ROUND_KINDS: readonly TrainingRoundKind[] = ['R0', 'R1', 'R2', 'R3', 'R4', 'R5']

/** 评分列三档（U-06）：缺省按回归列计。 */
const SCORE_COLUMNS: readonly TrainingScoreColumn[] = ['baseline', 'regression', 'blind']

/** 评分列的展示文案键：选项值仍是台账枚举，只有标签走 i18n。 */
const COLUMN_LABEL_KEYS: Record<TrainingScoreColumn, CopyKey> = {
  baseline: 'panel.training.column.baseline',
  regression: 'panel.training.column.regression',
  blind: 'panel.training.column.blind',
}

/** 各轮次可推进到的下一状态：与台账状态机一致，终态不再给目标。 */
const ROUND_NEXT: Record<TrainingRoundState, TrainingRoundState[]> = {
  PENDING: ['READY', 'ABORTED'],
  READY: ['RUNNING', 'ABORTED'],
  RUNNING: ['REVIEW', 'ABORTED'],
  REVIEW: ['ACCEPTED', 'INVALID'],
  ACCEPTED: [],
  INVALID: [],
  ABORTED: [],
}

/** 轮次清单里各轮事实 → 前置闸判定输入（取同项目内其它轮次的终态与验收要点）。
 *  验收键与台账一致：R1 结构验收是 `structure`，R4 发布验收是 `published`。 */
export function roundFactsOf(rounds: readonly TrainingRoundView[]): RoundDependencyFacts {
  const byKind = new Map(rounds.map((round) => [round.kind, round]))
  const r0 = byKind.get('R0')
  const r1 = byKind.get('R1')
  const r2 = byKind.get('R2')
  const r3 = byKind.get('R3')
  const r4 = byKind.get('R4')
  const facts: RoundDependencyFacts = {
    R1StructureAcceptance: r1?.acceptance['structure'],
    R2ProcessAuditDone: r2?.processAuditDone === true,
    R3ClassificationCoverage: r3?.classificationCoverage,
    R4PublishedAcceptance: r4?.acceptance['published'],
  }
  if (r0 !== undefined) facts.R0 = r0.state
  return facts
}

/** 一条轮次行：编号、状态、缺失闸、停止事件与作废标记；选中即切到该轮的详情操作区。 */
function RoundRow({ round, active, locale, onSelect }: {
  round: TrainingRoundView
  active: boolean
  locale: Locale
  onSelect(): void
}) {
  return (
    <button type="button" className="ec-wb-row-button" aria-current={active ? 'true' : undefined}
      data-testid="training-round-row" onClick={onSelect}>
      <span className="ec-wb-row-main">
        <strong>{round.kind}</strong>
        <small className="ec-wb-muted">
          {t('panel.training.roundLine', locale)
            .replace('{state}', round.state)
            .replace('{version}', String(round.baselineVersion))
            .replace('{arms}', String(round.arms.length))}
        </small>
        <small className="ec-wb-muted" data-testid="training-round-gates">
          {round.missingGates.length === 0
            ? t('panel.training.gatesClear', locale)
            : t('panel.training.missingGates', locale).replace('{gates}', round.missingGates.join(', '))}
        </small>
        {Object.values(round.gateReasons ?? {}).length === 0
          ? null
          : (
            <small className="ec-wb-muted" data-testid="training-round-gate-reasons">
              {t('panel.training.gateReasonsLine', locale)
                .replace('{reasons}', Object.values(round.gateReasons ?? {}).join(' · '))}
            </small>
          )}
      </span>
      <span className="ec-wb-row-actions">
        <span className="ec-wb-badge">{round.state}</span>
        {round.state === 'INVALID'
          ? <span className="ec-wb-badge" data-testid="training-round-invalid">{t('panel.training.roundInvalid', locale)}</span>
          : null}
      </span>
    </button>
  )
}

/** 一行操作：左侧标题与输入，右侧按钮；四类写操作共用同一形态。 */
function ActionRow({ label, children, actions }: {
  label: string
  children?: ReactNode
  actions: ReactNode
}) {
  return (
    <div className="ec-wb-row">
      <span className="ec-wb-row-main">
        <small className="ec-wb-muted">{label}</small>
        {children}
      </span>
      <span className="ec-wb-row-actions">{actions}</span>
    </div>
  )
}

/** 轮次操作区的四行：推进、停止、验收、覆盖率；纯展示，动作由调用方收口。 */
function RoundTransitionRow({ locale, busy, state, target, onTarget, onSubmit }: {
  locale: Locale
  busy: boolean
  state: TrainingRoundState
  target: TrainingRoundState | ''
  onTarget(next: TrainingRoundState | ''): void
  onSubmit(): void
}) {
  return (
    <ActionRow label={t('panel.training.transition', locale)}
      actions={(
        <button type="button" className="ec-wb-button" disabled={busy || target === ''}
          data-testid="training-transition" onClick={onSubmit}>
          {t('panel.training.transitionAction', locale)}
        </button>
      )}>
      <select className="ec-wb-select" value={target} disabled={busy || ROUND_NEXT[state].length === 0}
        aria-label={t('panel.training.transition', locale)}
        data-testid="training-transition-target"
        onChange={(event) => onTarget(event.target.value as TrainingRoundState | '')}>
        <option value="">—</option>
        {ROUND_NEXT[state].map((item) => <option key={item} value={item}>{item}</option>)}
      </select>
    </ActionRow>
  )
}

/** 停止一行：事件文本与记录按钮。 */
function RoundStopRow({ locale, busy, value, onChange, onSubmit }: {
  locale: Locale
  busy: boolean
  value: string
  onChange(next: string): void
  onSubmit(): void
}) {
  return (
    <ActionRow label={t('panel.training.stop', locale)}
      actions={(
        <button type="button" className="ec-wb-button" disabled={busy || value.trim() === ''}
          data-testid="training-stop" onClick={onSubmit}>
          {t('panel.training.stopAction', locale)}
        </button>
      )}>
      <input className="ec-wb-input" value={value} disabled={busy}
        aria-label={t('panel.training.stopEvent', locale)} placeholder={t('panel.training.stopEvent', locale)}
        data-testid="training-stop-event" onChange={(event) => onChange(event.target.value)} />
    </ActionRow>
  )
}

/** 验收一行：验收项编号与结论两个输入。 */
function RoundAcceptanceRow({ locale, busy, keyValue, verdict, onKey, onVerdict, onSubmit }: {
  locale: Locale
  busy: boolean
  keyValue: string
  verdict: string
  onKey(next: string): void
  onVerdict(next: string): void
  onSubmit(): void
}) {
  return (
    <ActionRow label={t('panel.training.acceptance', locale)}
      actions={(
        <button type="button" className="ec-wb-button"
          disabled={busy || keyValue.trim() === '' || verdict.trim() === ''}
          data-testid="training-acceptance" onClick={onSubmit}>
          {t('panel.training.acceptanceAction', locale)}
        </button>
      )}>
      <input className="ec-wb-input" value={keyValue} disabled={busy}
        aria-label={t('panel.training.acceptanceKey', locale)} placeholder={t('panel.training.acceptanceKey', locale)}
        data-testid="training-acceptance-key" onChange={(event) => onKey(event.target.value)} />
      <input className="ec-wb-input" value={verdict} disabled={busy}
        aria-label={t('panel.training.acceptanceVerdict', locale)} placeholder={t('panel.training.acceptanceVerdict', locale)}
        data-testid="training-acceptance-verdict" onChange={(event) => onVerdict(event.target.value)} />
    </ActionRow>
  )
}

/** 覆盖率一行：0..1 输入与当前记录值。 */
function RoundCoverageRow({ locale, busy, value, current, onChange, onSubmit }: {
  locale: Locale
  busy: boolean
  value: string
  current: number | undefined
  onChange(next: string): void
  onSubmit(): void
}) {
  return (
    <ActionRow label={t('panel.training.coverage', locale)}
      actions={(
        <button type="button" className="ec-wb-button" disabled={busy || value.trim() === ''}
          data-testid="training-coverage-set" onClick={onSubmit}>
          {t('panel.training.coverageSet', locale)}
        </button>
      )}>
      <input className="ec-wb-input" value={value} disabled={busy}
        aria-label={t('panel.training.coverage', locale)} placeholder={t('panel.training.coverageHint', locale)}
        data-testid="training-coverage" onChange={(event) => onChange(event.target.value)} />
      <small className="ec-wb-muted" data-testid="training-coverage-state">
        {t('panel.training.coverageLine', locale).replace('{value}', current === undefined ? '—' : String(current))}
      </small>
    </ActionRow>
  )
}

/** 轮次操作区：推进、停止、验收、过程审计、分类覆盖；每项都带当前轮次的 revision。 */
/** 轮次写操作的处理器集合：每个处理器都带当前轮次的 revision，成功后触发重读。 */
function useRoundWrites({ api, round, locale, onChanged }: {
  api: WorkbenchApi
  round: TrainingRoundView
  locale: Locale
  onChanged(): Promise<void>
}) {
  const write = useTrainingWrite({ locale, onStale: onChanged })
  const busy = write.busy !== ''
  const revision = round.revision
  const run = (kind: string, task: () => Promise<unknown>, done: string) => {
    void write.run(kind, task, () => { void onChanged() }, done)
  }
  return {
    write,
    busy,
    transition: (to: TrainingRoundState | '') => {
      if (to === '' || busy) return
      run('transition', () => api.transitionTrainingRound(round.roundId, { to, expectedRevision: revision }),
        t('panel.training.transitioned', locale))
    },
    stop: (value: string) => {
      const event = value.trim()
      if (event === '' || busy) return
      run('stop', () => api.stopTrainingRound(round.roundId, { event, expectedRevision: revision }),
        t('panel.training.stopped', locale))
    },
    acceptance: (keyValue: string, verdictValue: string) => {
      const key = keyValue.trim()
      const verdict = verdictValue.trim()
      if (key === '' || verdict === '' || busy) return
      run('acceptance', () => api.setTrainingRoundAcceptance(round.roundId, { key, verdict, expectedRevision: revision }),
        t('panel.training.acceptanceSaved', locale))
    },
    audit: (done: boolean) => {
      if (busy) return
      run('audit', () => api.markTrainingRoundProcessAudit(round.roundId, { done, expectedRevision: revision }),
        t('panel.training.processAuditSaved', locale))
    },
    coverage: (value: string) => {
      const number = Number(value)
      if (value.trim() === '' || !Number.isFinite(number) || busy) return
      run('coverage', () => api.setTrainingRoundClassificationCoverage(round.roundId, { coverage: number, expectedRevision: revision }),
        t('panel.training.coverageSaved', locale))
    },
  }
}

/** 轮次操作区：推进、停止、验收、过程审计、分类覆盖；每项都带当前轮次的 revision。 */
function RoundActions({ api, round, locale, onChanged }: {
  api: WorkbenchApi
  round: TrainingRoundView
  locale: Locale
  onChanged(): Promise<void>
}) {
  const writes = useRoundWrites({ api, round, locale, onChanged })
  const [target, setTarget] = useState<TrainingRoundState | ''>('')
  const [stopEvent, setStopEvent] = useState('')
  const [acceptanceKey, setAcceptanceKey] = useState('')
  const [acceptanceVerdict, setAcceptanceVerdict] = useState('')
  const [coverage, setCoverage] = useState('')

  // 换轮次就丢掉上一轮的草稿与提示，避免把 A 轮的输入带到 B 轮。
  useEffect(() => {
    setTarget('')
    setStopEvent('')
    setAcceptanceKey('')
    setAcceptanceVerdict('')
    setCoverage('')
    writes.write.setNotice('')
    writes.write.setError('')
  }, [round.roundId])

  return (
    <div data-testid="training-round-actions">
      <RoundTransitionRow locale={locale} busy={writes.busy} state={round.state} target={target}
        onTarget={setTarget} onSubmit={() => writes.transition(target)} />
      <RoundStopRow locale={locale} busy={writes.busy} value={stopEvent} onChange={setStopEvent}
        onSubmit={() => writes.stop(stopEvent)} />
      <RoundAcceptanceRow locale={locale} busy={writes.busy} keyValue={acceptanceKey} verdict={acceptanceVerdict}
        onKey={setAcceptanceKey} onVerdict={setAcceptanceVerdict}
        onSubmit={() => writes.acceptance(acceptanceKey, acceptanceVerdict)} />
      <RoundAuditRow locale={locale} round={round} busy={writes.busy} onMark={writes.audit} />
      <RoundCoverageRow locale={locale} busy={writes.busy} value={coverage} current={round.classificationCoverage}
        onChange={setCoverage} onSubmit={() => writes.coverage(coverage)} />
      <TrainingWriteLines notice={writes.write.notice} error={writes.write.error} locale={locale} />
    </div>
  )
}

/** 过程审计一行：已完成 / 未完成与两个方向的标记按钮。 */
function RoundAuditRow({ locale, round, busy, onMark }: {
  locale: Locale
  round: TrainingRoundView
  busy: boolean
  onMark(done: boolean): void
}) {
  return (
    <div className="ec-wb-row">
      <span className="ec-wb-row-main">
        <small className="ec-wb-muted">{t('panel.training.processAudit', locale)}</small>
        <small className="ec-wb-muted" data-testid="training-audit-state">
          {round.processAuditDone === true
            ? t('panel.training.processAuditDone', locale)
            : t('panel.training.processAuditPending', locale)}
        </small>
      </span>
      <span className="ec-wb-row-actions">
        <button type="button" className="ec-wb-button" disabled={busy || round.processAuditDone === true}
          data-testid="training-audit-done" onClick={() => onMark(true)}>
          {t('panel.training.processAuditMark', locale)}
        </button>
        <button type="button" className="ec-wb-button" disabled={busy || round.processAuditDone !== true}
          data-testid="training-audit-undo" onClick={() => onMark(false)}>
          {t('panel.training.processAuditUndo', locale)}
        </button>
      </span>
    </div>
  )
}

/** 臂的绑定草稿：五项冻结指纹必填，快照摘要只在 ON 臂给出；column 缺省回归列。 */
interface BindDraft {
  runId: string
  inputManifestDigest: string
  taskBookHash: string
  modelSelectionId: string
  modelRuntimeBundleDigest: string
  scorerVersion: string
  snapshotDigest: string
  /** U-06 评分列（baseline/regression/blind），缺省按回归列计。 */
  column?: string
}

const EMPTY_BIND: BindDraft = {
  runId: '',
  inputManifestDigest: '',
  taskBookHash: '',
  modelSelectionId: '',
  modelRuntimeBundleDigest: '',
  scorerVersion: '',
  snapshotDigest: '',
  column: 'regression',
}

/** 绑定体：五项必填非空才可提交；快照只在给了内容时带上（OFF 臂带快照由台账拒绝）。 */
export function armBindingOf(draft: BindDraft): TrainingArmBinding | null {
  const fields = [
    draft.runId,
    draft.inputManifestDigest,
    draft.taskBookHash,
    draft.modelSelectionId,
    draft.modelRuntimeBundleDigest,
    draft.scorerVersion,
  ]
  if (fields.some((value) => value.trim() === '')) return null
  const binding: TrainingArmBinding = {
    runId: draft.runId.trim(),
    inputManifestDigest: draft.inputManifestDigest.trim(),
    taskBookHash: draft.taskBookHash.trim(),
    modelSelectionId: draft.modelSelectionId.trim(),
    modelRuntimeBundleDigest: draft.modelRuntimeBundleDigest.trim(),
    scorerVersion: draft.scorerVersion.trim(),
    column: (draft.column ?? 'regression') as TrainingScoreColumn,
  }
  if (draft.snapshotDigest.trim() !== '') binding.snapshotDigest = draft.snapshotDigest.trim()
  return binding
}

/** 评分体：逐行「指标名 = 值」，值为空即 null（未跑不伪装 0）；空指标名丢弃。 */
export function armScoreOf(rows: readonly { metric: string; value: string }[]): Record<string, number | null> {
  const score: Record<string, number | null> = {}
  for (const row of rows) {
    const metric = row.metric.trim()
    if (metric === '') continue
    const raw = row.value.trim()
    if (raw === '') { score[metric] = null; continue }
    const value = Number(raw)
    score[metric] = Number.isFinite(value) ? value : null
  }
  return score
}

/** 一条臂：模式、状态、Run 与评分；OFF 臂的禁用标注原样显示。 */
function ArmRow({ arm, locale }: { arm: TrainingArmView; locale: Locale }) {
  return (
    <div className="ec-wb-row" data-testid="training-arm-row">
      <span className="ec-wb-row-main">
        <strong>{arm.knowledgeMode}</strong>
        <small className="ec-wb-muted">
          {t('panel.training.armLine', locale)
            .replace('{state}', arm.state)
            .replace('{runId}', arm.runId ?? '—')}
        </small>
        {arm.score
          ? (
            <small className="ec-wb-muted">
              {Object.entries(arm.score)
                .map(([metric, value]) => `${metric}=${value === null ? '—' : String(value)}`)
                .join(' · ')}
            </small>
          )
          : null}
      </span>
      <span className="ec-wb-row-actions"><span className="ec-wb-badge">{arm.state}</span></span>
    </div>
  )
}

/** 绑定草稿的七行输入：字段名固定，键名取自文案表。 */
function BindingFields({ locale, busy, draft, onChange }: {
  locale: Locale
  busy: boolean
  draft: BindDraft
  onChange(field: keyof BindDraft, value: string): void
}) {
  return (
    <>
      {([
        ['runId', 'panel.training.bindRunId'],
        ['inputManifestDigest', 'panel.training.bindManifest'],
        ['taskBookHash', 'panel.training.bindTaskBook'],
        ['modelSelectionId', 'panel.training.bindModelSelection'],
        ['modelRuntimeBundleDigest', 'panel.training.bindRuntimeBundle'],
        ['scorerVersion', 'panel.training.bindScorer'],
        ['snapshotDigest', 'panel.training.bindSnapshot'],
      ] as const).map(([field, key]) => (
        <input key={field} className="ec-wb-input" value={draft[field]} disabled={busy}
          aria-label={t(key, locale)} placeholder={t(key, locale)}
          data-testid={`training-bind-${field}`}
          onChange={(event) => onChange(field, event.target.value)} />
      ))}
      <select className="ec-wb-select" value={draft.column ?? 'regression'} disabled={busy}
        aria-label={t('panel.training.scoreColumn', locale)} data-testid="training-bind-column"
        onChange={(event) => onChange('column', event.target.value)}>
        {SCORE_COLUMNS.map((column) => <option key={column} value={column}>{t(COLUMN_LABEL_KEYS[column], locale)}</option>)}
      </select>
    </>
  )
}

/** 评分行：逐行「指标名 = 值」，可增可删。 */
function ScoreRows({ locale, busy, rows, onChange }: {
  locale: Locale
  busy: boolean
  rows: readonly { metric: string; value: string }[]
  onChange(next: { metric: string; value: string }[]): void
}) {
  return (
    <>
      {rows.map((row, index) => (
        <div key={index} className="ec-wb-row" data-testid="training-score-row">
          <span className="ec-wb-row-main">
            <input className="ec-wb-input" value={row.metric} disabled={busy}
              aria-label={t('panel.training.metricName', locale)} placeholder={t('panel.training.metricName', locale)}
              onChange={(event) => onChange(rows.map((item, i) => (i === index ? { ...item, metric: event.target.value } : item)))} />
            <input className="ec-wb-input" value={row.value} disabled={busy}
              aria-label={t('panel.training.metricValue', locale)} placeholder={t('panel.training.metricValue', locale)}
              onChange={(event) => onChange(rows.map((item, i) => (i === index ? { ...item, value: event.target.value } : item)))} />
          </span>
          <span className="ec-wb-row-actions">
            <button type="button" className="ec-wb-button" disabled={busy}
              data-testid="training-score-remove"
              onClick={() => onChange(rows.filter((_item, i) => i !== index))}>
              {t('panel.training.removeMetric', locale)}
            </button>
          </span>
        </div>
      ))}
    </>
  )
}

/** 增量一行：指标名输入、读取按钮与结果 / 失败两态。 */
function DeltaRow({ api, round, locale }: { api: WorkbenchApi; round: TrainingRoundView; locale: Locale }) {
  const [metric, setMetric] = useState('')
  const [delta, setDelta] = useState<{ off: number | null; on: number | null; delta: number | null } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const read = () => {
    const wanted = metric.trim()
    if (wanted === '' || busy) return
    setError('')
    setDelta(null)
    setBusy(true)
    void api.trainingArmDelta(round.roundId, wanted)
      .then(setDelta)
      .catch((reason: unknown) => setError(errorText(reason)))
      .finally(() => setBusy(false))
  }
  return (
    <>
      <p className="ec-wb-field-label">{t('panel.training.delta', locale)}</p>
      <div className="ec-wb-row">
        <span className="ec-wb-row-main">
          <input className="ec-wb-input" value={metric} disabled={busy}
            aria-label={t('panel.training.deltaMetric', locale)} placeholder={t('panel.training.deltaMetric', locale)}
            data-testid="training-delta-metric" onChange={(event) => setMetric(event.target.value)} />
        </span>
        <span className="ec-wb-row-actions">
          <button type="button" className="ec-wb-button" disabled={busy || metric.trim() === ''}
            data-testid="training-delta" onClick={read}>
            {t('panel.training.deltaAction', locale)}
          </button>
        </span>
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.training.deltaError', locale).replace('{message}', error)}</p>
        : null}
      {delta === null
        ? null
        : (
          <p className="ec-wb-muted" data-testid="training-delta-value">
            {t('panel.training.deltaLine', locale)
              .replace('{off}', delta.off === null ? '—' : String(delta.off))
              .replace('{on}', delta.on === null ? '—' : String(delta.on))
              .replace('{delta}', delta.delta === null ? '—' : String(delta.delta))}
          </p>
        )}
    </>
  )
}

/** 臂下拉：选项是「模式 · 状态」，选中值由调用方持有。 */
function ArmSelect({ locale, busy, arms, value, testId, onChange }: {
  locale: Locale
  busy: boolean
  arms: readonly TrainingArmView[]
  value: string
  testId: string
  onChange(next: string): void
}) {
  return (
    <select className="ec-wb-select" value={value} disabled={busy}
      aria-label={t('panel.training.armSelect', locale)}
      data-testid={testId} onChange={(event) => onChange(event.target.value)}>
      <option value="">—</option>
      {arms.map((arm) => <option key={arm.armId} value={arm.armId}>{`${arm.knowledgeMode} · ${arm.state}`}</option>)}
    </select>
  )
}

/** 计划一行：知识模式下拉与计划按钮。 */
function ArmPlanRow({ locale, busy, mode, onMode, onPlan }: {
  locale: Locale
  busy: boolean
  mode: 'OFF' | 'ON'
  onMode(next: 'OFF' | 'ON'): void
  onPlan(): void
}) {
  return (
    <div className="ec-wb-row">
      <span className="ec-wb-row-main">
        <small className="ec-wb-muted">{t('panel.training.planArm', locale)}</small>
        <select className="ec-wb-select" value={mode} disabled={busy}
          aria-label={t('panel.training.knowledgeMode', locale)}
          data-testid="training-arm-mode" onChange={(event) => onMode(event.target.value as 'OFF' | 'ON')}>
          <option value="OFF">OFF</option>
          <option value="ON">ON</option>
        </select>
      </span>
      <span className="ec-wb-row-actions">
        <button type="button" className="ec-wb-button" disabled={busy} data-testid="training-arm-plan" onClick={onPlan}>
          {t('panel.training.planArmAction', locale)}
        </button>
      </span>
    </div>
  )
}

/** 绑定区：臂下拉、七项指纹与绑定按钮；五项必填未齐时按钮禁用并列出原因。 */
function ArmBindBlock({ locale, busy, arms, armId, draft, onArmId, onDraft, onBind }: {
  locale: Locale
  busy: boolean
  arms: readonly TrainingArmView[]
  armId: string
  draft: BindDraft
  onArmId(next: string): void
  onDraft(field: keyof BindDraft, value: string): void
  onBind(binding: TrainingArmBinding): void
}) {
  const binding = armBindingOf(draft)
  return (
    <>
      <p className="ec-wb-field-label">{t('panel.training.armBinding', locale)}</p>
      <ArmSelect locale={locale} busy={busy} arms={arms} value={armId} testId="training-bind-arm" onChange={onArmId} />
      <BindingFields locale={locale} busy={busy} draft={draft} onChange={onDraft} />
      {binding === null
        ? <p className="ec-wb-muted" data-testid="training-bind-missing">{t('panel.training.armBindingMissing', locale)}</p>
        : null}
      <div className="ec-wb-form-actions">
        <button type="button" className="ec-wb-button" disabled={busy || binding === null || armId === ''}
          data-testid="training-bind" onClick={() => { if (binding !== null && armId !== '') onBind(binding) }}>
          {t('panel.training.armBind', locale)}
        </button>
      </div>
    </>
  )
}

/** 评分区：臂下拉、评分列、指标行与提交按钮。 */
function ArmScoreBlock({ locale, busy, arms, armId, column, rows, onArmId, onColumn, onRows, onSubmit }: {
  locale: Locale
  busy: boolean
  arms: readonly TrainingArmView[]
  armId: string
  column: TrainingScoreColumn
  rows: { metric: string; value: string }[]
  onArmId(next: string): void
  onColumn(next: TrainingScoreColumn): void
  onRows(next: { metric: string; value: string }[]): void
  onSubmit(): void
}) {
  return (
    <>
      <p className="ec-wb-field-label">{t('panel.training.armScore', locale)}</p>
      <ArmSelect locale={locale} busy={busy} arms={arms} value={armId} testId="training-score-arm" onChange={onArmId} />
      <select className="ec-wb-select" value={column} disabled={busy}
        aria-label={t('panel.training.scoreColumn', locale)} data-testid="training-score-column"
        onChange={(event) => onColumn(event.target.value as TrainingScoreColumn)}>
        {SCORE_COLUMNS.map((item) => <option key={item} value={item}>{t(COLUMN_LABEL_KEYS[item], locale)}</option>)}
      </select>
      <ScoreRows locale={locale} busy={busy} rows={rows} onChange={onRows} />
      <div className="ec-wb-form-actions">
        <button type="button" className="ec-wb-button" disabled={busy}
          data-testid="training-score-add"
          onClick={() => onRows([...rows, { metric: '', value: '' }])}>
          {t('panel.training.addMetric', locale)}
        </button>
        <button type="button" className="ec-wb-button" disabled={busy || armId === ''}
          data-testid="training-score" onClick={onSubmit}>
          {t('panel.training.armScoreAction', locale)}
        </button>
      </div>
    </>
  )
}

/** 逐臂面板：计划（OFF/ON）、绑定、评分与增量；臂状态迁移因缺臂修订号不提供。 */
function ArmPanel({ api, round, locale, onChanged }: {
  api: WorkbenchApi
  round: TrainingRoundView
  locale: Locale
  onChanged(): Promise<void>
}) {
  const write = useTrainingWrite({ locale, onStale: onChanged })
  const [mode, setMode] = useState<'OFF' | 'ON'>('OFF')
  const [bindDraft, setBindDraft] = useState<BindDraft>({ ...EMPTY_BIND })
  const [bindArmId, setBindArmId] = useState('')
  const [scoreRows, setScoreRows] = useState<{ metric: string; value: string }[]>([{ metric: '', value: '' }])
  const [scoreArmId, setScoreArmId] = useState('')
  const [scoreColumn, setScoreColumn] = useState<TrainingScoreColumn>('regression')
  const busy = write.busy !== ''

  /** 三类写操作共用一个收口：成功后重读，过期修订号由 write.run 处理。 */
  const submit = (kind: string, task: () => Promise<unknown>, done: string) => {
    void write.run(kind, task, () => { void onChanged() }, done)
  }

  const score = () => {
    if (scoreArmId === '' || busy) return
    const body = armScoreOf(scoreRows)
    if (Object.keys(body).length === 0) { write.setError(t('panel.training.metricRequired', locale)); return }
    submit('score', () => api.scoreTrainingArm(scoreArmId, body, { column: scoreColumn }), t('panel.training.armScored', locale))
  }

  return (
    <div data-testid="training-arms">
      <p className="ec-wb-field-label">{t('panel.training.arms', locale)}</p>
      {round.arms.length === 0
        ? <p className="ec-wb-muted" data-testid="training-arm-empty">{t('panel.training.armEmpty', locale)}</p>
        : round.arms.map((arm) => <ArmRow key={arm.armId} arm={arm} locale={locale} />)}
      <ArmPlanRow locale={locale} busy={busy} mode={mode} onMode={setMode}
        onPlan={() => {
          if (busy) return
          submit('plan', () => api.planTrainingArm(round.roundId, { knowledgeMode: mode }),
            t('panel.training.armPlanned', locale))
        }} />
      <ArmBindBlock locale={locale} busy={busy} arms={round.arms} armId={bindArmId} draft={bindDraft}
        onArmId={setBindArmId}
        onDraft={(field, value) => setBindDraft((previous) => ({ ...previous, [field]: value }))}
        onBind={(binding) => {
          if (busy) return
          submit('bind', () => api.bindTrainingArm(bindArmId, binding), t('panel.training.armBound', locale))
        }} />
      <ArmScoreBlock locale={locale} busy={busy} arms={round.arms} armId={scoreArmId} column={scoreColumn}
        rows={scoreRows} onArmId={setScoreArmId} onColumn={setScoreColumn} onRows={setScoreRows} onSubmit={score} />
      <DeltaRow api={api} round={round} locale={locale} />
      <TrainingWriteLines notice={write.notice} error={write.error} locale={locale} />
    </div>
  )
}

/** 建轮一行：轮次编号下拉与创建按钮。 */
function CreateRoundRow({ locale, kind, onKind, onCreate }: {
  locale: Locale
  kind: TrainingRoundKind
  onKind(next: TrainingRoundKind): void
  onCreate(): void
}) {
  return (
    <div className="ec-wb-row">
      <span className="ec-wb-row-main">
        <small className="ec-wb-muted">{t('panel.training.roundKind', locale)}</small>
        <select className="ec-wb-select" value={kind} aria-label={t('panel.training.roundKind', locale)}
          data-testid="training-round-kind" onChange={(event) => onKind(event.target.value as TrainingRoundKind)}>
          {ROUND_KINDS.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
      </span>
      <span className="ec-wb-row-actions">
        <button type="button" className="ec-wb-button" data-testid="training-round-create" onClick={onCreate}>
          {t('panel.training.createRound', locale)}
        </button>
      </span>
    </div>
  )
}

/** 轮次清单：读取失败、未就绪、空清单与逐行四种态。 */
function RoundList({ locale, rounds, error, selectedId, onSelect }: {
  locale: Locale
  rounds: TrainingRoundView[] | null
  error: string
  selectedId: string
  onSelect(roundId: string): void
}) {
  if (error) {
    return <p className="ec-wb-error-text" role="alert">{t('panel.training.roundError', locale).replace('{message}', error)}</p>
  }
  if (rounds === null) return <p className="ec-wb-muted">…</p>
  if (rounds.length === 0) {
    return <p className="ec-wb-empty" data-testid="training-round-empty">{t('panel.training.roundEmpty', locale)}</p>
  }
  return (
    <div data-testid="training-round-list">
      {rounds.map((round) => (
        <RoundRow key={round.roundId} round={round} active={round.roundId === selectedId}
          locale={locale} onSelect={() => onSelect(round.roundId)} />
      ))}
    </div>
  )
}

/** 选中轮的闸与关轮进度两行只读事实；缺失闸以服务端清单为准，本地判定只用于禁用按钮。 */
function RoundGateLines({ locale, advance, close }: {
  locale: Locale
  advance: { enabled: boolean; missingGates: string[] }
  close: { enabled: boolean; progress: number }
}) {
  return (
    <>
      <p className="ec-wb-muted" data-testid="training-round-advance">
        {advance.enabled
          ? t('panel.training.gatesClear', locale)
          : t('panel.training.missingGates', locale).replace('{gates}', advance.missingGates.join(', '))}
      </p>
      <p className="ec-wb-muted" data-testid="training-round-close">
        {t('panel.training.closeProgress', locale)
          .replace('{value}', String(close.progress))
          .replace('{state}', close.enabled ? t('panel.training.closeEnabled', locale) : t('panel.training.closeDisabled', locale))}
      </p>
    </>
  )
}

/** 轮次控制台：建轮、轮次清单、选中轮的推进与停止、逐臂面板。 */
/** 轮次读取：项目变化即重读；换项目时先清空清单，避免把上一个项目的轮次画成本项目的。 */
function useRoundList(api: WorkbenchApi, projectId: string) {
  const [rounds, setRounds] = useState<TrainingRoundView[] | null>(null)
  const [error, setError] = useState('')
  const load = useCallback(async () => {
    setError('')
    setRounds(null)
    if (projectId === '') return
    try {
      const page = await api.listTrainingRounds(projectId)
      setRounds(page.items)
    } catch (reason) {
      setError(errorText(reason))
    }
  }, [api, projectId])
  useEffect(() => { void load() }, [load])
  return { rounds, error, setError, load }
}

/** 轮次控制台：建轮、轮次清单、选中轮的推进与停止、逐臂面板。 */
export function RoundConsole({ api, project, locale, onProjectChanged }: {
  api: WorkbenchApi
  project: TrainingProjectView | null
  locale: Locale
  onProjectChanged(): Promise<void>
}) {
  const { rounds, error, setError, load } = useRoundList(api, project?.projectId ?? '')
  const [selectedId, setSelectedId] = useState('')
  const [kind, setKind] = useState<TrainingRoundKind>('R0')

  const refresh = async () => { await Promise.all([load(), onProjectChanged()]) }

  const create = () => {
    if (project === null) return
    setError('')
    void api.createTrainingRound({ projectId: project.projectId, kind })
      .then(async (round) => { await load(); setSelectedId(round.roundId) })
      .catch((reason: unknown) => setError(errorText(reason)))
  }

  const selected = rounds?.find((round) => round.roundId === selectedId) ?? null
  const advance = selected === null
    ? { enabled: false, missingGates: [] as string[] }
    : roundAdvanceDecision(selected.kind, roundFactsOf(rounds ?? []), selected.acceptance, project?.state === 'SUSPENDED')
  const close = closeRoundDecision(selected?.classificationCoverage)

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-training-rounds" data-testid="training-rounds">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-training-rounds">{t('panel.training.u03.title', locale)}</h2>
      </div>
      {project === null
        ? <p className="ec-wb-muted">{t('panel.training.selectProject', locale)}</p>
        : (
          <>
            <CreateRoundRow locale={locale} kind={kind} onKind={setKind} onCreate={create} />
            <RoundList locale={locale} rounds={rounds} error={error} selectedId={selectedId} onSelect={setSelectedId} />
            {selected === null
              ? null
              : (
                <>
                  <RoundGateLines locale={locale} advance={advance} close={close} />
                  <RoundActions api={api} round={selected} locale={locale} onChanged={refresh} />
                  {/* key 随轮次重挂载（W-13）：换轮清空绑定草稿与评分行的本地残留。 */}
                  <ArmPanel key={selected.roundId} api={api} round={selected} locale={locale} onChanged={refresh} />
                </>
              )}
          </>
        )}
    </section>
  )
}

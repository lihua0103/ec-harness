/** 训练控制器页（U-01～U-04）：项目登记与基线、项目状态迁移、轮次控制台、逐臂与增量。
 *
 *  数据只走 `WorkbenchApi` 的训练端点（控制面按同一 HTTP 合同实现）；能否提交 / 冻结 / 关轮
 *  只走纯函数 `training-states.ts`，组件不另立判定。写操作都带读取时的修订号（臂的绑定与评分
 *  合同不带修订号，臂状态迁移需要修订号而视图不回报，故本页不提供该项）。服务端回
 *  `TRAINING_REVISION_STALE` 时提示「已被他人修改，已刷新」并重读；其他错误原样显示 code 与
 *  detail，绝不把失败画成成功。
 */
import { useCallback, useEffect, useState } from 'react'
import {
  errorText,
  type TrainingAlsExemptionStatus,
  type TrainingBaselineItem,
  type TrainingProjectState,
  type TrainingProjectView,
  type WorkbenchApi,
} from '../api.js'
import { baselineFreezeReadiness, projectRegistrationReadiness } from './training-states.js'
import { RoundConsole } from './training-rounds-panel.js'
import { TrainingClassificationSection } from './training-classification-panel.js'
import { TrainingScoreReportSection } from './training-score-report-panel.js'
import { TrainingWriteLines, useTrainingWrite } from './training-write.js'
import { t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 九项基线键：与 `training-states.ts` 的 BASELINE_KEYS 同序（C-1..C-9）。 */
const BASELINE_KEYS = ['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'] as const

/** 已冻结的项目状态：与 `training.ts` 放行 recompute 的状态同集，登记态（REGISTERED）不在其中。 */
const FROZEN_STATES: readonly TrainingProjectState[] = ['BASELINE_FROZEN', 'ACTIVE', 'SUSPENDED']

/** 一行输入工件草稿：逻辑名、sha256、类型与脱敏残留状态；sha256 由 readiness 逐条校验。 */
interface InputDraftRow {
  logicalName: string
  sha256: string
  type: string
  desensStatus: string
}

const EMPTY_INPUT: InputDraftRow = { logicalName: '', sha256: '', type: '', desensStatus: '' }

/** 脱敏残留状态三档（U-01）：CLEAN 无残留 / PENDING 待查 / RESIDUAL 有残留。 */
const DESENS_STATUSES = ['CLEAN', 'PENDING', 'RESIDUAL'] as const

/** ALS 豁免口径三档（U-01 / H-12）：PENDING 未定夺（R1 禁跑）/ EXEMPT 已豁免 / REQUIRED 必须执行。 */
const ALS_STATUSES = ['PENDING', 'EXEMPT', 'REQUIRED'] as const

/** 脱敏残留状态与 ALS 口径的展示文案键：选项值仍是台账枚举，只有标签走 i18n。 */
const DESENS_LABEL_KEYS: Record<string, CopyKey> = {
  CLEAN: 'panel.training.desens.CLEAN',
  PENDING: 'panel.training.desens.PENDING',
  RESIDUAL: 'panel.training.desens.RESIDUAL',
}

const ALS_LABEL_KEYS: Record<string, CopyKey> = {
  PENDING: 'panel.training.als.PENDING',
  EXEMPT: 'panel.training.als.EXEMPT',
  REQUIRED: 'panel.training.als.REQUIRED',
}

/** 输入工件编辑区：逐行编辑，可增可删；删到零行时 readiness 报 inputs 缺失。 */
function InputRows({ rows, disabled, locale, onChange }: {
  rows: readonly InputDraftRow[]
  disabled: boolean
  locale: Locale
  onChange(next: InputDraftRow[]): void
}) {
  const patch = (index: number, key: keyof InputDraftRow, value: string) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, [key]: value } : row)))
  return (
    <div data-testid="training-inputs">
      <p className="ec-wb-field-label">{t('panel.training.inputs', locale)}</p>
      {rows.map((row, index) => (
        <div key={index} className="ec-wb-row" data-testid="training-input-row">
          <span className="ec-wb-row-main">
            <input className="ec-wb-input" value={row.logicalName} disabled={disabled}
              aria-label={t('panel.training.inputLogicalName', locale)}
              placeholder={t('panel.training.inputLogicalName', locale)}
              onChange={(event) => patch(index, 'logicalName', event.target.value)} />
            <input className="ec-wb-input" value={row.sha256} disabled={disabled}
              aria-label={t('panel.training.inputSha256', locale)}
              placeholder={t('panel.training.inputSha256', locale)}
              onChange={(event) => patch(index, 'sha256', event.target.value)} />
            <input className="ec-wb-input" value={row.type} disabled={disabled}
              aria-label={t('panel.training.inputType', locale)}
              placeholder={t('panel.training.inputType', locale)}
              onChange={(event) => patch(index, 'type', event.target.value)} />
            <select className="ec-wb-select" value={row.desensStatus} disabled={disabled}
              aria-label={t('panel.training.desensStatus', locale)} data-testid="training-input-desens"
              onChange={(event) => patch(index, 'desensStatus', event.target.value)}>
              <option value="">—</option>
              {DESENS_STATUSES.map((status) => <option key={status} value={status}>{t(DESENS_LABEL_KEYS[status], locale)}</option>)}
            </select>
          </span>
          <span className="ec-wb-row-actions">
            <button type="button" className="ec-wb-button" disabled={disabled}
              data-testid="training-input-remove"
              onClick={() => onChange(rows.filter((_row, i) => i !== index))}>
              {t('panel.training.removeInput', locale)}
            </button>
          </span>
        </div>
      ))}
      <div className="ec-wb-form-actions">
        <button type="button" className="ec-wb-button" disabled={disabled}
          data-testid="training-input-add" onClick={() => onChange([...rows, { ...EMPTY_INPUT }])}>
          {t('panel.training.addInput', locale)}
        </button>
      </div>
    </div>
  )
}

/** 登记表单字段：三个文本输入、输入工件区与 ALS 豁免口径，纯展示 + 回调。 */
function ProjectFields({ locale, busy, codeName, controlledDir, masterDigest, inputs, alsStatus, alsReason, onCodeName, onControlledDir, onMasterDigest, onInputs, onAlsStatus, onAlsReason }: {
  locale: Locale
  busy: boolean
  codeName: string
  controlledDir: string
  masterDigest: string
  inputs: readonly InputDraftRow[]
  alsStatus: string
  alsReason: string
  onCodeName(value: string): void
  onControlledDir(value: string): void
  onMasterDigest(value: string): void
  onInputs(next: InputDraftRow[]): void
  onAlsStatus(value: string): void
  onAlsReason(value: string): void
}) {
  return (
    <>
      <p className="ec-wb-field-label">{t('panel.training.codeName', locale)}</p>
      <input className="ec-wb-input" value={codeName} disabled={busy}
        aria-label={t('panel.training.codeName', locale)} placeholder={t('panel.training.codeName', locale)}
        data-testid="training-code-name" onChange={(event) => onCodeName(event.target.value)} />
      <p className="ec-wb-field-label">{t('panel.training.controlledDir', locale)}</p>
      <input className="ec-wb-input" value={controlledDir} disabled={busy}
        aria-label={t('panel.training.controlledDir', locale)} placeholder={t('panel.training.controlledDir', locale)}
        data-testid="training-controlled-dir" onChange={(event) => onControlledDir(event.target.value)} />
      <InputRows rows={inputs} disabled={busy} locale={locale} onChange={onInputs} />
      <p className="ec-wb-field-label">{t('panel.training.masterDigest', locale)}</p>
      <input className="ec-wb-input" value={masterDigest} disabled={busy}
        aria-label={t('panel.training.masterDigest', locale)} placeholder={t('panel.training.masterDigestHint', locale)}
        data-testid="training-master-digest" onChange={(event) => onMasterDigest(event.target.value)} />
      <p className="ec-wb-field-label">{t('panel.training.als.title', locale)}</p>
      <select className="ec-wb-select" value={alsStatus} disabled={busy}
        aria-label={t('panel.training.als.title', locale)} data-testid="training-als-status"
        onChange={(event) => onAlsStatus(event.target.value)}>
        {ALS_STATUSES.map((status) => <option key={status} value={status}>{t(ALS_LABEL_KEYS[status], locale)}</option>)}
      </select>
      <input className="ec-wb-input" value={alsReason} disabled={busy}
        aria-label={t('panel.training.als.reason', locale)} placeholder={t('panel.training.als.reason', locale)}
        data-testid="training-als-reason" onChange={(event) => onAlsReason(event.target.value)} />
    </>
  )
}

/** U-01 项目登记：缺任一必填项不能提交；登记成功后 inputs 冻结并显示各 sha256。 */
export function TrainingProjectSection({ api, locale, onProject, onStale }: {
  api: WorkbenchApi
  locale: Locale
  onProject(project: TrainingProjectView): void
  onStale(): Promise<void>
}) {
  const write = useTrainingWrite({ locale, onStale })
  const [codeName, setCodeName] = useState('')
  const [controlledDir, setControlledDir] = useState('')
  const [masterDigest, setMasterDigest] = useState('')
  const [inputs, setInputs] = useState<InputDraftRow[]>([{ ...EMPTY_INPUT }])
  const [alsStatus, setAlsStatus] = useState<string>('PENDING')
  const [alsReason, setAlsReason] = useState('')
  const readiness = projectRegistrationReadiness({ codeName, controlledDir, inputs })
  const busy = write.busy !== ''

  const submit = () => {
    if (!readiness.canSubmit || busy) return
    const body = {
      codeName: codeName.trim(),
      controlledDir: controlledDir.trim(),
      inputs: inputs.map((row) => ({
        logicalName: row.logicalName.trim(),
        sha256: row.sha256.trim(),
        type: row.type.trim(),
        ...(row.desensStatus.trim() === '' ? {} : { desensStatus: row.desensStatus.trim() }),
      })),
      ...(masterDigest.trim() === '' ? {} : { masterDigest: masterDigest.trim() }),
      alsExemption: {
        status: alsStatus as TrainingAlsExemptionStatus,
        ...(alsReason.trim() === '' ? {} : { reason: alsReason.trim() }),
      },
    }
    void write.run('register', () => api.createTrainingProject(body), onProject, t('panel.training.registered', locale))
  }

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-training-project" data-testid="training-project-section">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-training-project">{t('panel.training.u01.title', locale)}</h2>
      </div>
      <ProjectFields locale={locale} busy={busy} codeName={codeName} controlledDir={controlledDir}
        masterDigest={masterDigest} inputs={inputs} alsStatus={alsStatus} alsReason={alsReason}
        onCodeName={setCodeName} onControlledDir={setControlledDir} onMasterDigest={setMasterDigest}
        onInputs={setInputs} onAlsStatus={setAlsStatus} onAlsReason={setAlsReason} />
      {readiness.canSubmit
        ? null
        : (
          <p className="ec-wb-muted" data-testid="training-project-missing">
            {t('panel.training.missing', locale).replace('{fields}', readiness.missing.join(', '))}
          </p>
        )}
      <div className="ec-wb-form-actions">
        <button type="button" className="ec-wb-button ec-wb-primary" disabled={busy || !readiness.canSubmit}
          data-testid="training-register" onClick={submit}>
          {busy ? t('panel.training.registering', locale) : t('panel.training.register', locale)}
        </button>
      </div>
      <TrainingWriteLines notice={write.notice} error={write.error} locale={locale} />
    </section>
  )
}

/** 基线草稿：九项键齐备（缺项给空串），便于逐项编辑；冻结判定交给 readiness。 */
const baselineDraftOf = (project: TrainingProjectView | null): Record<string, TrainingBaselineItem> => {
  const source = project?.baseline ?? {}
  const draft: Record<string, TrainingBaselineItem> = {}
  for (const key of BASELINE_KEYS) draft[key] = { hash: source[key]?.hash ?? '', value: source[key]?.value ?? '' }
  return draft
}

/** 已冻结判定：看冻结时刻或项目状态，都按「只能重算另起新列」处理。
 *  不能用 baselineVersion > 0：登记时版本就是 1（state=REGISTERED），否则首冻入口永远不可达。 */
export const frozenOf = (project: TrainingProjectView | null): boolean =>
  project !== null && (Boolean(project.baselineFrozenAt) || FROZEN_STATES.includes(project.state))

/** 九项基线行：逐项「值 + hash」两个输入；键名固定为 C-1..C-9。 */
function BaselineRows({ locale, busy, baseline, onChange }: {
  locale: Locale
  busy: boolean
  baseline: Record<string, TrainingBaselineItem>
  onChange(key: string, patch: Partial<TrainingBaselineItem>): void
}) {
  return (
    <div data-testid="training-baseline-rows">
      {BASELINE_KEYS.map((key) => (
        <div key={key} className="ec-wb-row" data-testid="training-baseline-row">
          <span className="ec-wb-row-main">
            <small className="ec-wb-muted">{key}</small>
            <input className="ec-wb-input" value={baseline[key].value} disabled={busy}
              aria-label={`${key} ${t('panel.training.baselineValue', locale)}`}
              placeholder={t('panel.training.baselineValue', locale)}
              onChange={(event) => onChange(key, { value: event.target.value })} />
            <input className="ec-wb-input" value={baseline[key].hash} disabled={busy}
              aria-label={`${key} ${t('panel.training.baselineHash', locale)}`}
              placeholder={t('panel.training.baselineHash', locale)}
              onChange={(event) => onChange(key, { hash: event.target.value })} />
          </span>
        </div>
      ))}
    </div>
  )
}

/** 基线区主体：九项行、缺失清单、唯一入口按钮与冻结时刻。 */
function BaselineBody({ locale, project, baseline, readiness, frozen, busy, onChange, onSubmit }: {
  locale: Locale
  project: TrainingProjectView
  baseline: Record<string, TrainingBaselineItem>
  readiness: { canFreeze: boolean; missing: string[] }
  frozen: boolean
  busy: boolean
  onChange(key: string, patch: Partial<TrainingBaselineItem>): void
  onSubmit(): void
}) {
  // 冻结后唯一入口是「重算另起新列」：九项填齐即可提交，按钮文案切换，不提供原地改值语义。
  const canSubmit = readiness.missing.length === 0
  return (
    <>
      <p className="ec-wb-muted" data-testid="training-baseline-state">
        {frozen ? t('panel.training.onlyRecompute', locale) : t('panel.training.baselineEditable', locale)}
      </p>
      <BaselineRows locale={locale} busy={busy} baseline={baseline} onChange={onChange} />
      {canSubmit
        ? null
        : (
          <p className="ec-wb-muted" data-testid="training-baseline-missing">
            {t('panel.training.baselineMissing', locale).replace('{keys}', readiness.missing.join(', '))}
          </p>
        )}
      <div className="ec-wb-form-actions">
        <button type="button" className="ec-wb-button ec-wb-primary" disabled={busy || !canSubmit}
          data-testid="training-baseline-submit" onClick={onSubmit}>
          {busy
            ? t('panel.training.saving', locale)
            : frozen ? t('panel.training.recompute', locale) : t('panel.training.freeze', locale)}
        </button>
      </div>
      {project.baselineFrozenAt
        ? (
          <p className="ec-wb-muted" data-testid="training-baseline-frozen-at">
            {t('panel.training.frozenAt', locale).replace('{at}', project.baselineFrozenAt)}
          </p>
        )
        : null}
    </>
  )
}

/** U-02 基线：任一基线项缺失不可冻结；冻结后只提供「重算基线另起新列」。 */
export function TrainingBaselineSection({ api, project, locale, onProject, onStale }: {
  project: TrainingProjectView | null
  api: WorkbenchApi
  locale: Locale
  onProject(project: TrainingProjectView): void
  onStale(): Promise<void>
}) {
  const write = useTrainingWrite({ locale, onStale })
  const [baseline, setBaseline] = useState<Record<string, TrainingBaselineItem>>(() => baselineDraftOf(project))
  useEffect(() => { setBaseline(baselineDraftOf(project)) }, [project?.projectId, project?.revision])
  const frozen = frozenOf(project)
  const readiness = baselineFreezeReadiness(baseline, frozen)
  const busy = write.busy !== ''

  const submit = () => {
    if (project === null || busy) return
    const body: Record<string, TrainingBaselineItem> = {}
    for (const key of BASELINE_KEYS) body[key] = { hash: baseline[key].hash.trim(), value: baseline[key].value.trim() }
    const done = frozen ? t('panel.training.recomputed', locale) : t('panel.training.frozen', locale)
    void write.run(
      frozen ? 'recompute' : 'freeze',
      () => (frozen
        ? api.recomputeTrainingBaseline(project.projectId, body)
        : api.freezeTrainingBaseline(project.projectId, body)),
      onProject,
      done,
    )
  }

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-training-baseline" data-testid="training-baseline-section">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-training-baseline">{t('panel.training.u02.title', locale)}</h2>
        {project !== null
          ? <span className="ec-wb-badge" data-testid="training-baseline-version">{`v${project.baselineVersion}`}</span>
          : null}
      </div>
      {project === null
        ? <p className="ec-wb-muted">{t('panel.training.selectProject', locale)}</p>
        : (
          <BaselineBody locale={locale} project={project} baseline={baseline} readiness={readiness}
            frozen={frozen} busy={busy}
            onChange={(key, patch) => setBaseline((previous) => ({ ...previous, [key]: { ...previous[key], ...patch } }))}
            onSubmit={submit} />
        )}
      <TrainingWriteLines notice={write.notice} error={write.error} locale={locale} />
    </section>
  )
}

/** 项目清单一行：代号、状态、母本摘要存在性、ALS 豁免口径与已提交 inputs 的 sha256/脱敏状态。 */
function ProjectRow({ project, active, locale, onSelect }: {
  project: TrainingProjectView
  active: boolean
  locale: Locale
  onSelect(): void
}) {
  const exemption = project.alsExemption
  return (
    <button type="button" className="ec-wb-row-button" aria-current={active ? 'true' : undefined}
      data-testid="training-project-row" onClick={onSelect}>
      <span className="ec-wb-row-main">
        <strong>{project.codeName}</strong>
        <small className="ec-wb-muted">
          {t('panel.training.projectLine', locale)
            .replace('{state}', project.state)
            .replace('{version}', String(project.baselineVersion))}
        </small>
        <small className="ec-wb-muted">
          {project.masterDigestPresent
            ? t('panel.training.masterDigestPresent', locale)
            : t('panel.training.masterDigestAbsent', locale)}
        </small>
        <small className="ec-wb-muted" data-testid="training-project-als">
          {`ALS ${exemption?.status ?? 'PENDING'}${exemption?.reason ? ` · ${exemption.reason}` : ''}`}
        </small>
        {project.inputs.map((input) => (
          <small key={`${input.logicalName}-${input.sha256}`} className="ec-wb-muted" data-testid="training-project-input">
            {t('panel.training.projectInputLine', locale)
              .replace('{name}', input.logicalName)
              .replace('{sha256}', input.sha256)
              .replace('{desens}', input.desensStatus ?? '—')}
          </small>
        ))}
      </span>
      <span className="ec-wb-row-actions"><span className="ec-wb-badge">{project.state}</span></span>
    </button>
  )
}

/** 项目卡 ALS 改档：三档选择 + 可选理由，保存后把服务端回读的项目交回页面刷新。 */
function ProjectAlsEditor({ api, project, locale, onProject, onStale }: {
  api: WorkbenchApi
  project: TrainingProjectView
  locale: Locale
  onProject(project: TrainingProjectView): void
  onStale(): Promise<void>
}) {
  const write = useTrainingWrite({ locale, onStale })
  const [status, setStatus] = useState<string>(project.alsExemption?.status ?? 'PENDING')
  const [reason, setReason] = useState(project.alsExemption?.reason ?? '')
  useEffect(() => {
    setStatus(project.alsExemption?.status ?? 'PENDING')
    setReason(project.alsExemption?.reason ?? '')
  }, [project.projectId, project.revision, project.alsExemption?.status, project.alsExemption?.reason])
  const busy = write.busy !== ''

  const save = () => {
    if (busy) return
    const body = {
      status: status as TrainingAlsExemptionStatus,
      ...(reason.trim() === '' ? {} : { reason: reason.trim() }),
    }
    void write.run(
      'alsExemption',
      () => api.setTrainingProjectAlsExemption(project.projectId, body),
      onProject,
      t('panel.training.als.saved', locale),
    )
  }

  return (
    <div className="ec-wb-row" data-testid="training-project-als-editor">
      <span className="ec-wb-row-main">
        <select className="ec-wb-select" value={status} disabled={busy}
          aria-label={t('panel.training.als.title', locale)} data-testid="training-project-als-status"
          onChange={(event) => setStatus(event.target.value)}>
          {ALS_STATUSES.map((option) => <option key={option} value={option}>{t(ALS_LABEL_KEYS[option], locale)}</option>)}
        </select>
        <input className="ec-wb-input" value={reason} disabled={busy}
          aria-label={t('panel.training.als.reason', locale)} placeholder={t('panel.training.als.reason', locale)}
          data-testid="training-project-als-reason" onChange={(event) => setReason(event.target.value)} />
        <button type="button" className="ec-wb-button" disabled={busy}
          data-testid="training-project-als-save" onClick={save}>
          {busy ? t('panel.training.saving', locale) : t('panel.training.als.save', locale)}
        </button>
      </span>
      <TrainingWriteLines notice={write.notice} error={write.error} locale={locale} />
    </div>
  )
}

/** 项目清单卡片：读取失败、未就绪、空清单与逐行四种态，另带刷新按钮。 */
function ProjectListCard({ api, locale, projects, error, selectedId, onSelect, onReload, onProject, onStale }: {
  api: WorkbenchApi
  locale: Locale
  projects: TrainingProjectView[] | null
  error: string
  selectedId: string
  onSelect(projectId: string): void
  onReload(): void
  onProject(project: TrainingProjectView): void
  onStale(): Promise<void>
}) {
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-training-projects" data-testid="training-projects">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-training-projects">{t('panel.training.projects', locale)}</h2>
        <button type="button" className="ec-wb-button" data-testid="training-refresh" onClick={onReload}>
          {t('panel.training.refresh', locale)}
        </button>
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('page.training.error', locale).replace('{message}', error)}</p>
        : projects === null
          ? <p className="ec-wb-muted">…</p>
          : projects.length === 0
            ? <p className="ec-wb-empty">{t('panel.training.projectEmpty', locale)}</p>
            : projects.map((project) => (
              <div key={project.projectId} className="ec-wb-project-card" data-testid="training-project-card">
                <ProjectRow project={project} active={project.projectId === selectedId}
                  locale={locale} onSelect={() => onSelect(project.projectId)} />
                <ProjectAlsEditor api={api} project={project} locale={locale}
                  onProject={onProject} onStale={onStale} />
              </div>
            ))}
    </section>
  )
}

/** 训练控制器页：项目清单 + 四个区块（U-01 登记、U-02 基线、U-03 轮次、U-04 逐臂）。 */
export function TrainingPage({ api, token }: { api: WorkbenchApi; token?: number }) {
  const { locale } = usePreferences()
  const [projects, setProjects] = useState<TrainingProjectView[] | null>(null)
  const [error, setError] = useState('')
  const [selectedId, setSelectedId] = useState('')

  const load = useCallback(async () => {
    setError('')
    try {
      const page = await api.listTrainingProjects()
      setProjects(page.items)
    } catch (reason) {
      setError(errorText(reason))
    }
  }, [api])
  useEffect(() => { void load() }, [load, token])

  const upsert = (updated: TrainingProjectView) => {
    setProjects((previous) => {
      const items = previous ?? []
      return items.some((item) => item.projectId === updated.projectId)
        ? items.map((item) => (item.projectId === updated.projectId ? updated : item))
        : [updated, ...items]
    })
    setSelectedId(updated.projectId)
  }

  const selected = projects?.find((project) => project.projectId === selectedId) ?? null
  return (
    <div className="ec-wb-page" data-testid="training-page">
      <header className="ec-wb-page-head">
        <div>
          <h1>{t('page.training.title', locale)}</h1>
          <p className="ec-wb-muted">{t('page.training.subtitle', locale)}</p>
        </div>
      </header>
      <ProjectListCard api={api} locale={locale} projects={projects} error={error} selectedId={selectedId}
        onSelect={setSelectedId} onReload={() => void load()} onProject={upsert} onStale={load} />
      <TrainingProjectSection api={api} locale={locale} onProject={upsert} onStale={load} />
      <TrainingBaselineSection api={api} project={selected} locale={locale} onProject={upsert} onStale={load} />
      <RoundConsole api={api} project={selected} locale={locale} onProjectChanged={load} />
      <TrainingClassificationSection api={api} project={selected} />
      <TrainingScoreReportSection api={api} project={selected} />
    </div>
  )
}

/** 训练页文案键的集合，供测试核对中英文齐备。 */
export const TRAINING_COPY_KEYS: readonly CopyKey[] = [
  'page.training.title',
  'page.training.subtitle',
  'page.training.error',
  'panel.training.projects',
  'panel.training.projectEmpty',
  'panel.training.projectLine',
  'panel.training.refresh',
  'panel.training.selectProject',
  'panel.training.u01.title',
  'panel.training.codeName',
  'panel.training.controlledDir',
  'panel.training.inputs',
  'panel.training.inputLogicalName',
  'panel.training.inputSha256',
  'panel.training.inputType',
  'panel.training.addInput',
  'panel.training.removeInput',
  'panel.training.masterDigest',
  'panel.training.masterDigestHint',
  'panel.training.masterDigestPresent',
  'panel.training.masterDigestAbsent',
  'panel.training.missing',
  'panel.training.register',
  'panel.training.registering',
  'panel.training.registered',
  'panel.training.u02.title',
  'panel.training.baselineValue',
  'panel.training.baselineHash',
  'panel.training.baselineEditable',
  'panel.training.baselineMissing',
  'panel.training.freeze',
  'panel.training.frozen',
  'panel.training.frozenAt',
  'panel.training.recompute',
  'panel.training.recomputed',
  'panel.training.onlyRecompute',
  'panel.training.saving',
  'panel.training.u03.title',
  'panel.training.rounds',
  'panel.training.roundEmpty',
  'panel.training.roundKind',
  'panel.training.createRound',
  'panel.training.roundLine',
  'panel.training.roundError',
  'panel.training.missingGates',
  'panel.training.gatesClear',
  'panel.training.transition',
  'panel.training.transitionAction',
  'panel.training.transitioned',
  'panel.training.stop',
  'panel.training.stopAction',
  'panel.training.stopEvent',
  'panel.training.stopped',
  'panel.training.acceptance',
  'panel.training.acceptanceAction',
  'panel.training.acceptanceKey',
  'panel.training.acceptanceVerdict',
  'panel.training.acceptanceSaved',
  'panel.training.processAudit',
  'panel.training.processAuditDone',
  'panel.training.processAuditPending',
  'panel.training.processAuditMark',
  'panel.training.processAuditUndo',
  'panel.training.processAuditSaved',
  'panel.training.coverage',
  'panel.training.coverageHint',
  'panel.training.coverageLine',
  'panel.training.coverageSet',
  'panel.training.coverageSaved',
  'panel.training.roundInvalid',
  'panel.training.closeProgress',
  'panel.training.closeEnabled',
  'panel.training.closeDisabled',
  'panel.training.u04.title',
  'panel.training.arms',
  'panel.training.armEmpty',
  'panel.training.armLine',
  'panel.training.armSelect',
  'panel.training.planArm',
  'panel.training.planArmAction',
  'panel.training.knowledgeMode',
  'panel.training.armPlanned',
  'panel.training.armBinding',
  'panel.training.armBindingMissing',
  'panel.training.bindRunId',
  'panel.training.bindManifest',
  'panel.training.bindTaskBook',
  'panel.training.bindModelSelection',
  'panel.training.bindRuntimeBundle',
  'panel.training.bindScorer',
  'panel.training.bindSnapshot',
  'panel.training.armBind',
  'panel.training.armBound',
  'panel.training.armScore',
  'panel.training.armScoreAction',
  'panel.training.armScored',
  'panel.training.metricName',
  'panel.training.metricValue',
  'panel.training.metricRequired',
  'panel.training.addMetric',
  'panel.training.removeMetric',
  'panel.training.delta',
  'panel.training.deltaAction',
  'panel.training.deltaMetric',
  'panel.training.deltaLine',
  'panel.training.deltaError',
  'panel.training.stale',
  'panel.training.writeError',
  'panel.training.desensStatus',
  'panel.training.desens.CLEAN',
  'panel.training.desens.PENDING',
  'panel.training.desens.RESIDUAL',
  'panel.training.als.title',
  'panel.training.als.reason',
  'panel.training.als.save',
  'panel.training.als.saved',
  'panel.training.als.PENDING',
  'panel.training.als.EXEMPT',
  'panel.training.als.REQUIRED',
  'panel.training.projectInputLine',
  'panel.training.scoreColumn',
  'panel.training.column.baseline',
  'panel.training.column.regression',
  'panel.training.column.blind',
  'panel.training.gateReasonsLine',
]

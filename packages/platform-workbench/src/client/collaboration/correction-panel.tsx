/** EL-11-r1 工作台临床纠错入口：预览（锁定目标业务版本与脱敏前后值）→ 确认落纠错（correctionId+回执）。
 *
 *  数据只走 `WorkbenchApi.getWork` / `runArtifacts` / `clinicalCorrectionPreview` /
 *  `clinicalCorrectionConfirm`（控制面 `/api/clinical-corrections/*`，http.ts:2474-2499，
 *  服务端 authorizeAdmin('work.edit') 且开关 CLINICAL_CORRECTION_V1 默认关）。契约要点：
 *  - correctionId 只证明操作发生，不证明改善：确认结果恒显「已记录，未证明改善」，
 *    绝不出现「已改善/已生效/已学习」；
 *  - 预览锁定 targetRevision：确认遇 CORRECTION_CONFLICT 时清空本次预览并要求重新预览，
 *    不重放旧预览；同幂等键重放复用同一确定性键（服务端返回原回执不新增）；
 *  - 多工件无法唯一对应时服务端返回 PENDING_VERIFICATION，界面只显示待核实与候选清单，
 *    不按文件顺序猜测；
 *  - 切工作/切运行状态全部清空（请求序号守卫），A 工作的预览/回执不串到 B；
 *  - 失败 fail-closed：无权限（403）、开关关闭（CLINICAL_CORRECTION_DISABLED）、输入不完整
 *    各自显式成态，不伪造 READY 或成功。状态归并在文件顶部纯函数里，组件只做请求与呈现。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText, PlatformApiError, type ArtifactItem, type WorkbenchApi } from '../../api.js'
import { usePreferences } from '../i18n.js'
import { collabCopy, type CollabLocale } from './collab-copy.js'

/** 受控原因码（封闭词表）：与控制面 correction-preview.ts:26 及知识域
 *  platform-knowledge/src/learning/clinical-correction.ts:4 同口径，前端不自造。 */
export const CORRECTION_REASON_CODES = ['PROTOCOL', 'METADATA', 'MEDICAL_REVIEW', 'QC', 'EXCEPTION'] as const
export type CorrectionReasonCode = (typeof CORRECTION_REASON_CODES)[number]

const SHA256 = /^[a-f0-9]{64}$/i

/** 服务端工件 → 纠错目标候选：artifactId 用登记名、sha256 用封存摘要；
 *  非 sha256 摘要或未登记的条目不进候选（服务端会拒绝，前端不递脏数据）。 */
export interface CorrectionArtifactOption {
  artifactId: string
  sha256: string
}

export function artifactOptions(items: readonly ArtifactItem[]): CorrectionArtifactOption[] {
  return items
    .filter((item) => typeof item?.name === 'string' && item.name.trim() !== '' && SHA256.test(item?.digest ?? ''))
    .map((item) => ({ artifactId: item.name, sha256: item.digest.toLowerCase() }))
}

/** 操作者标注的纠错目标元数据：具体字段、条件和方案版本由人工标注（clinical-correction.ts 头注）。 */
export interface CorrectionDraft {
  planVersion: string
  edcVersion: string
  visitId: string
  formId: string
  fieldName: string
  condition: string
  before: string
  after: string
  reasonCode: CorrectionReasonCode
  evidenceDigest: string
  artifact: CorrectionArtifactOption | null
}

export function emptyCorrectionDraft(): CorrectionDraft {
  return {
    planVersion: '', edcVersion: '', visitId: '', formId: '', fieldName: '',
    condition: '', before: '', after: '', reasonCode: 'PROTOCOL', evidenceDigest: '', artifact: null,
  }
}

const DRAFT_TEXT_FIELDS = [
  'planVersion', 'edcVersion', 'visitId', 'formId', 'fieldName', 'condition', 'before', 'after',
] as const

/** 组装预览请求体：目标修订取读取到的 Work revision；字段缺一不可，
 *  证据摘要必须是 sha256；不完整时返回显式原因，不发半截请求。 */
export function correctionPreviewRequest(
  draft: CorrectionDraft, revision: number | null, runId: string,
): { ok: true; input: Parameters<WorkbenchApi['clinicalCorrectionPreview']>[0] } | { ok: false; reason: string } {
  if (revision === null || !Number.isInteger(revision) || revision < 1) return { ok: false, reason: 'revision' }
  const missing = DRAFT_TEXT_FIELDS.filter((field) => String(draft[field] ?? '').trim() === '')
  if (missing.length > 0) return { ok: false, reason: missing.join(',') }
  if (!CORRECTION_REASON_CODES.includes(draft.reasonCode)) return { ok: false, reason: 'reasonCode' }
  if (!SHA256.test(draft.evidenceDigest.trim())) return { ok: false, reason: 'evidenceDigest' }
  if (draft.artifact === null) return { ok: false, reason: 'artifact' }
  return {
    ok: true,
    input: {
      runId,
      target: {
        planVersion: draft.planVersion.trim(),
        edcVersion: draft.edcVersion.trim(),
        visitId: draft.visitId.trim(),
        formId: draft.formId.trim(),
        fieldName: draft.fieldName.trim(),
        condition: draft.condition.trim(),
        artifactId: draft.artifact.artifactId,
        sha256: draft.artifact.sha256,
        revision,
      },
      change: { before: draft.before.trim(), after: draft.after.trim() },
      reasonCode: draft.reasonCode,
      evidenceDigest: draft.evidenceDigest.trim().toLowerCase(),
    },
  }
}

/** 确认幂等键：同一 run+preview 确定性同键——重复确认即服务端幂等重放返回原回执；
 *  换预览（新 previewId）即换键，服务端对同键不同内容按 IDEMPOTENCY_KEY_REUSED 拒绝。 */
export function confirmIdempotencyKey(runId: string, previewId: string): string {
  return `corr-confirm:${runId}:${previewId}`
}

/** 预览响应的呈现态：READY / 待核实两种，其余按未知显式报错，不猜。 */
export type CorrectionPreviewView =
  | { kind: 'READY'; previewId: string; targetRevision: number; artifactSha256: string }
  | { kind: 'PENDING'; candidateCount: number }
  | { kind: 'UNKNOWN' }

export function previewViewOf(result: unknown): CorrectionPreviewView {
  const record = (result ?? {}) as Record<string, unknown>
  if (record.status === 'READY' && typeof record.previewId === 'string' && record.previewId !== '') {
    const revision = record.targetRevision
    const sha = record.artifactSha256
    return {
      kind: 'READY',
      previewId: record.previewId,
      targetRevision: typeof revision === 'number' && Number.isInteger(revision) ? revision : -1,
      artifactSha256: typeof sha === 'string' ? sha : '',
    }
  }
  if (record.status === 'PENDING_VERIFICATION') {
    const count = record.candidateCount
    return { kind: 'PENDING', candidateCount: typeof count === 'number' ? count : 0 }
  }
  return { kind: 'UNKNOWN' }
}

/** 确认结果的呈现事实：只证明操作发生（correctionId/receiptId/duplicate），恒标未证明改善。 */
export interface CorrectionResultView {
  correctionId: string
  receiptId: string
  effectLabel: string
  duplicate: boolean
}

export function resultViewOf(result: unknown, locale: CollabLocale): CorrectionResultView | null {
  const record = (result ?? {}) as Record<string, unknown>
  if (typeof record.correctionId !== 'string' || record.correctionId === '') return null
  return {
    correctionId: record.correctionId,
    receiptId: typeof record.receiptId === 'string' ? record.receiptId : '',
    // 固定口径文案：不采信任何声称「已改善」的字段（correction-preview.ts:33 同口径）。
    effectLabel: collabCopy('correction.effectLabel', locale),
    duplicate: record.duplicate === true,
  }
}

/** 目标工件的行内选择：候选列表 + 下拉（含「待选择」空项），不自动挑第一个。 */
function ArtifactSelect({ locale, options, value, disabled, onChange }: {
  locale: CollabLocale
  options: readonly CorrectionArtifactOption[]
  value: CorrectionArtifactOption | null
  disabled: boolean
  onChange(option: CorrectionArtifactOption | null): void
}) {
  return (
    <div className="ec-wb-row" data-testid="ec-wb-correction-artifact">
      <span className="ec-wb-row-main">
        <small className="ec-wb-muted">{collabCopy('correction.artifact', locale)}</small>
      </span>
      <span className="ec-wb-row-actions">
        <select className="ec-wb-input" disabled={disabled}
          aria-label={collabCopy('correction.artifact', locale)}
          data-testid="ec-wb-correction-artifact-select"
          value={value === null ? '' : `${value.sha256}`}
          onChange={(event) => {
            const picked = options.find((option) => option.sha256 === event.target.value) ?? null
            onChange(picked)
          }}>
          <option value="">—</option>
          {options.map((option) => (
            <option key={option.sha256} value={option.sha256}>
              {option.artifactId} · {option.sha256.slice(0, 12)}…
            </option>
          ))}
        </select>
      </span>
    </div>
  )
}

/** 临床纠错面板：读取 Work 修订与运行工件，预览 → 确认两步都显式授权触发。
 *  onRevoked：预览/确认遇 403（服务端撤权）时回调——挂载方（receipt-panel）据此即时收起
 *  本写入口并重读 collab-view 开关事实；面板本身只留下错误说明，不保留任何可写状态。 */
export function WorkCorrectionPanel({ api, workId, runId, token, onRevoked }: {
  api: WorkbenchApi
  workId: string
  runId: string
  token: number
  onRevoked?: () => void
}) {
  const preferences = usePreferences()
  const locale: CollabLocale = preferences.locale === 'en-US' ? 'en-US' : 'zh-CN'
  const [revision, setRevision] = useState<number | null>(null)
  const [artifacts, setArtifacts] = useState<CorrectionArtifactOption[]>([])
  const [draft, setDraft] = useState<CorrectionDraft>(emptyCorrectionDraft)
  const [preview, setPreview] = useState<CorrectionPreviewView | null>(null)
  const [result, setResult] = useState<CorrectionResultView | null>(null)
  const [busy, setBusy] = useState<'' | 'preview' | 'confirm'>('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  // W-04 同款序号守卫：run/work 切换后慢的旧响应一律丢弃；状态全部清空防串单。
  const seqRef = useRef(0)
  const loadContext = useCallback(async () => {
    const seq = ++seqRef.current
    setError('')
    try {
      const [work, page] = await Promise.all([api.getWork(workId), api.runArtifacts(runId)])
      if (seqRef.current !== seq) return
      const nextRevision = typeof work.revision === 'number' && Number.isInteger(work.revision) && work.revision >= 0
        ? work.revision
        : null
      setRevision(nextRevision)
      setArtifacts(artifactOptions(page.items))
    } catch (reason) {
      if (seqRef.current !== seq) return
      setRevision(null)
      setArtifacts([])
      setError(errorText(reason))
    }
  }, [api, workId, runId])

  useEffect(() => {
    // 换工作/换运行：预览、确认结果、草稿全部丢弃——旧目标版本与旧回执绝不留给新对象。
    seqRef.current += 1
    setRevision(null)
    setArtifacts([])
    setDraft(emptyCorrectionDraft())
    setPreview(null)
    setResult(null)
    setBusy('')
    setNotice('')
    setError('')
    void loadContext()
  }, [loadContext, token])

  const runPreview = () => {
    const request = correctionPreviewRequest(draft, revision, runId)
    if (!request.ok) {
      setNotice('')
      setError(`${collabCopy('correction.invalidInput', locale).replace('{reason}', request.reason)}`)
      return
    }
    setBusy('preview')
    setError('')
    setNotice('')
    api.clinicalCorrectionPreview(request.input)
      .then((value) => {
        setPreview(previewViewOf(value))
        setResult(null)
      })
      .catch((reason) => {
        if (reason instanceof PlatformApiError && reason.status === 403) {
          // 403 撤权：即时上抛给挂载方收起写入口，本面板只显示错误。
          onRevoked?.()
        }
        setError(errorText(reason))
      })
      .finally(() => setBusy(''))
  }

  const runConfirm = () => {
    if (preview?.kind !== 'READY') {
      setError(collabCopy('correction.previewRequired', locale))
      return
    }
    setBusy('confirm')
    setError('')
    setNotice('')
    api.clinicalCorrectionConfirm({
      runId,
      previewId: preview.previewId,
      idempotencyKey: confirmIdempotencyKey(runId, preview.previewId),
    })
      .then((value) => {
        const view = resultViewOf(value, locale)
        setResult(view)
        setPreview(null)
        if (view?.duplicate) setNotice(collabCopy('correction.replayed', locale))
      })
      .catch((reason) => {
        const code = (reason as { code?: string }).code
        if (code === 'CORRECTION_CONFLICT') {
          // 目标版本已变化：清预览要求重新预览，不重放旧预览（AC03）。
          setPreview(null)
          setError(collabCopy('correction.conflict', locale))
          return
        }
        if (reason instanceof PlatformApiError && reason.status === 403) {
          // 403 撤权：即时上抛给挂载方收起写入口，本面板只显示错误。
          onRevoked?.()
        }
        setError(errorText(reason))
      })
      .finally(() => setBusy(''))
  }

  const previewFieldsReady = DRAFT_TEXT_FIELDS.every((field) => String(draft[field] ?? '').trim() !== '')
    && SHA256.test(draft.evidenceDigest.trim())
    && draft.artifact !== null
    && revision !== null

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-correction" data-testid="ec-wb-correction-panel">
      <div className="ec-wb-card-head">
        <h3 id="ec-wb-correction">{collabCopy('correction.title', locale)}</h3>
      </div>
      {error !== '' ? <p className="ec-wb-error-text" role="alert" data-testid="ec-wb-correction-error">{error}</p> : null}
      <ArtifactSelect locale={locale} options={artifacts} value={draft.artifact} disabled={busy !== ''}
        onChange={(artifact) => setDraft((previous) => ({ ...previous, artifact }))} />
      {(['planVersion', 'edcVersion', 'visitId', 'formId', 'fieldName'] as const).map((field) => (
        <div className="ec-wb-row" key={field} data-testid={`ec-wb-correction-field-${field}`}>
          <span className="ec-wb-row-main">
            <small className="ec-wb-muted">{collabCopy(`correction.field.${field}`, locale)}</small>
          </span>
          <span className="ec-wb-row-actions">
            <input className="ec-wb-input" value={draft[field]} disabled={busy !== ''}
              aria-label={collabCopy(`correction.field.${field}`, locale)}
              data-testid={`ec-wb-correction-input-${field}`}
              onChange={(event) => setDraft((previous) => ({ ...previous, [field]: event.target.value }))} />
          </span>
        </div>
      ))}
      <div className="ec-wb-row" data-testid="ec-wb-correction-field-condition">
        <span className="ec-wb-row-main">
          <small className="ec-wb-muted">{collabCopy('correction.field.condition', locale)}</small>
        </span>
        <span className="ec-wb-row-actions">
          <input className="ec-wb-input" value={draft.condition} disabled={busy !== ''}
            aria-label={collabCopy('correction.field.condition', locale)}
            data-testid="ec-wb-correction-input-condition"
            onChange={(event) => setDraft((previous) => ({ ...previous, condition: event.target.value }))} />
        </span>
      </div>
      <div className="ec-wb-row" data-testid="ec-wb-correction-field-before">
        <span className="ec-wb-row-main">
          <small className="ec-wb-muted">{collabCopy('correction.field.before', locale)}</small>
        </span>
        <span className="ec-wb-row-actions">
          <input className="ec-wb-input" value={draft.before} disabled={busy !== ''}
            aria-label={collabCopy('correction.field.before', locale)}
            data-testid="ec-wb-correction-input-before"
            onChange={(event) => setDraft((previous) => ({ ...previous, before: event.target.value }))} />
        </span>
      </div>
      <div className="ec-wb-row" data-testid="ec-wb-correction-field-after">
        <span className="ec-wb-row-main">
          <small className="ec-wb-muted">{collabCopy('correction.field.after', locale)}</small>
        </span>
        <span className="ec-wb-row-actions">
          <input className="ec-wb-input" value={draft.after} disabled={busy !== ''}
            aria-label={collabCopy('correction.field.after', locale)}
            data-testid="ec-wb-correction-input-after"
            onChange={(event) => setDraft((previous) => ({ ...previous, after: event.target.value }))} />
        </span>
      </div>
      <div className="ec-wb-row" data-testid="ec-wb-correction-field-reasonCode">
        <span className="ec-wb-row-main">
          <small className="ec-wb-muted">{collabCopy('correction.field.reasonCode', locale)}</small>
        </span>
        <span className="ec-wb-row-actions">
          <select className="ec-wb-input" value={draft.reasonCode} disabled={busy !== ''}
            aria-label={collabCopy('correction.field.reasonCode', locale)}
            data-testid="ec-wb-correction-input-reasonCode"
            onChange={(event) => setDraft((previous) => ({
              ...previous,
              reasonCode: (CORRECTION_REASON_CODES as readonly string[]).includes(event.target.value)
                ? event.target.value as CorrectionReasonCode
                : previous.reasonCode,
            }))}>
            {CORRECTION_CODES.map((code) => (
              <option key={code} value={code}>{collabCopy(`correction.reason.${code}`, locale)}</option>
            ))}
          </select>
        </span>
      </div>
      <div className="ec-wb-row" data-testid="ec-wb-correction-field-evidenceDigest">
        <span className="ec-wb-row-main">
          <small className="ec-wb-muted">{collabCopy('correction.field.evidenceDigest', locale)}</small>
        </span>
        <span className="ec-wb-row-actions">
          <input className="ec-wb-input" value={draft.evidenceDigest} disabled={busy !== ''}
            aria-label={collabCopy('correction.field.evidenceDigest', locale)}
            data-testid="ec-wb-correction-input-evidenceDigest"
            onChange={(event) => setDraft((previous) => ({ ...previous, evidenceDigest: event.target.value }))} />
        </span>
      </div>
      <div className="ec-wb-form-actions">
        <button type="button" className="ec-wb-button" disabled={busy !== '' || !previewFieldsReady}
          data-testid="ec-wb-correction-preview" onClick={runPreview}>
          {busy === 'preview' ? collabCopy('correction.previewing', locale) : collabCopy('correction.preview', locale)}
        </button>
        <button type="button" className="ec-wb-button ec-wb-primary" disabled={busy !== '' || preview?.kind !== 'READY'}
          data-testid="ec-wb-correction-confirm" onClick={runConfirm}>
          {busy === 'confirm' ? collabCopy('correction.confirming', locale) : collabCopy('correction.confirm', locale)}
        </button>
      </div>
      {revision === null
        ? <p className="ec-wb-muted" data-testid="ec-wb-correction-revision-unknown">{collabCopy('correction.revisionUnknown', locale)}</p>
        : null}
      {preview?.kind === 'READY'
        ? (
          <p className="ec-wb-muted" data-testid="ec-wb-correction-preview-ready">
            {collabCopy('correction.lockedRevision', locale)
              .replace('{revision}', String(preview.targetRevision))
              .replace('{digest}', preview.artifactSha256 === '' ? '—' : `${preview.artifactSha256.slice(0, 12)}…`)}
            {' '}{collabCopy('correction.redacted', locale)}
          </p>
        )
        : null}
      {preview?.kind === 'PENDING'
        ? <p className="ec-wb-muted" role="status" data-testid="ec-wb-correction-pending">{collabCopy('correction.pending', locale)}</p>
        : null}
      {result !== null
        ? (
          <div data-testid="ec-wb-correction-result">
            <p className="ec-wb-muted" data-testid="ec-wb-correction-result-correction-id">
              {collabCopy('correction.recorded', locale)
                .replace('{correctionId}', result.correctionId)
                .replace('{receiptId}', result.receiptId === '' ? '—' : result.receiptId)}
            </p>
            <p className="ec-wb-muted" data-testid="ec-wb-correction-effect-label">{result.effectLabel}</p>
          </div>
        )
        : null}
      {notice !== '' ? <p className="ec-wb-muted" role="status" data-testid="ec-wb-correction-notice">{notice}</p> : null}
    </section>
  )
}

const CORRECTION_CODES: readonly CorrectionReasonCode[] = CORRECTION_REASON_CODES


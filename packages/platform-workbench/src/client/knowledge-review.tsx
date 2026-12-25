/** H03-04 审核面（W 泳道）：知识候选 / 回执 / 运行证据的只读评审组件。
 *
 *  语义合同（与 §3 状态表、K-04 缺陷修复一致）：
 *  - 三态严格区分：CANDIDATE（仅评审面可见，恒标未验证）、VALIDATED（技术验证通过但不自动
 *    ACTIVE）、ACTIVE（受众指针下可消费）。验证通过本身不产生 ACTIVE。
 *  - 只读展示候选 / 回执 / 运行证据（runId、candidateId、revision、validation outcome）；
 *    **不提供模型可自批的激活按钮**。操作者验收动作只发命令（走后端标准事务，前端不新增绕过）。
 *  - 候选存在性计数只在评审 / 零命中诊断面出现；普通业务 Run 视图零候选命中、零计数泄露。
 *
 *  本组件不读库、不推断：数据来自 `WorkbenchApi.knowledgeReviewCandidates()`（评审域只读），
 *  操作者命令来自 `WorkbenchApi.acceptKnowledgeCandidate()`（后端标准事务入口）。
 */
import { useEffect, useState } from 'react'
import {
  PlatformApiError,
  type KnowledgeReviewAcceptedEvent,
  type KnowledgeReviewHoldReasonCode,
  type KnowledgeReviewReceipt,
  type WorkbenchApi,
} from '../api.js'
import {
  reviewCandidateRows,
  reviewRowView,
  zeroHitDiagnosis,
  type KnowledgeReviewRow,
} from './knowledge-states.js'
import { KnowledgeLensReadControl } from './knowledge-lens-result.js'
import { isClinicalReview, reviewIdentity } from './clinical-review-state.js'
import { t, usePreferences } from './i18n.js'
import { CONTROLLED_ERROR_CODE_PATTERN, KnowledgeInventoryPanel, structuredApiErrorCode } from './knowledge-inventory.js'

/** U-05 审核面新增只读字段（服务端候选视图的可选扩展；旧行缺省不渲染）。 */
type ReviewRowExtras = {
  sourceCaseId?: string
  syntheticCases?: Array<{ input: string; expected: string }>
  hygiene?: Partial<Record<'LOCAL_PATH' | 'UNC_PATH' | 'EMAIL' | 'PHONE' | 'ID_NUMBER' | 'PROJECT_CODE', number>>
  release?: { releaseId: string; pointerVersion: number; state: 'CURRENT' | 'WITHDRAWN'; withdrawnReason?: string }
}

/** Phase 0 激活审计：服务端随候选行带回的验收事件与已应用回执（只读、历史保留）。
 *  旧行缺省 = 没有该记录，展示层如实标「暂无」，不推断、不补造。 */
type ReviewAuditExtras = {
  receipts?: KnowledgeReviewReceipt[]
  acceptedEvents?: KnowledgeReviewAcceptedEvent[]
}

/** 服务端已记录的操作者验收事件（只取记录字段，缺省不猜）。 */
export function reviewAuditAcceptedEvents(row: KnowledgeReviewRow): KnowledgeReviewAcceptedEvent[] {
  const events = (row as KnowledgeReviewRow & ReviewAuditExtras).acceptedEvents
  return Array.isArray(events) ? events : []
}

/** 服务端已应用的验证回执（只取记录字段，缺省不猜）。 */
export function reviewAuditReceipts(row: KnowledgeReviewRow): KnowledgeReviewReceipt[] {
  const receipts = (row as KnowledgeReviewRow & ReviewAuditExtras).receipts
  return Array.isArray(receipts) ? receipts : []
}

/** 状态处置失败的显式呈现文本：错误码在前（fail-closed，不静默、不吞错）。 */
export function stateDispositionErrorText(reason: unknown): string {
  if (reason instanceof PlatformApiError) return reason.code ? `${reason.code}: ${reason.message}` : reason.message
  return reason instanceof Error ? reason.message : String(reason)
}

/** KG5 r3/r4 受控错误呈现文本（纯函数）：错误码必须是封闭形状受控码（大写/数字/下划线、
 *  长度 1–64）才原样回显；无码或形状不符一律用受控兜底码。不回显任何原始 message/正文
 *  （§5：错误展示不回显查询词或正文），不静默、不返回空。 */
export function controlledDispositionErrorText(reason: unknown): string {
  const structured = structuredApiErrorCode(reason)
  return structured !== null && CONTROLLED_ERROR_CODE_PATTERN.test(structured.code)
    ? structured.code
    : 'PLATFORM_OPERATION_FAILED'
}

/** KG5 r1 暂隔/恢复行扩展（服务端可选字段；缺省 = 没有暂隔记录，不可操作，不猜）。 */
type ReviewHoldExtras = {
  knowledgeId?: string
  holdVersion?: number
  held?: boolean
}

/** 行的暂隔事实提取（纯函数）：仅当服务端返回明确 holdVersion:number + held:boolean 才可操作；
 *  knowledgeId 优先用服务端随行带回的字段，缺省回退候选标识（候选即知识条目标识）。 */
export function reviewHoldFacts(row: KnowledgeReviewRow): {
  knowledgeId: string
  holdVersion: number
  held: boolean
} | null {
  const extras = row as KnowledgeReviewRow & ReviewHoldExtras
  // CR-03：版本必须精确为安全非负整数——非整数、负数、超出安全整数范围的版本号都不可操作。
  if (typeof extras.holdVersion !== 'number' || !Number.isSafeInteger(extras.holdVersion) || extras.holdVersion < 0) return null
  if (typeof extras.held !== 'boolean') return null
  return {
    knowledgeId: typeof extras.knowledgeId === 'string' && extras.knowledgeId !== '' ? extras.knowledgeId : row.candidateId,
    holdVersion: extras.holdVersion,
    held: extras.held,
  }
}

/** 暂隔理由枚举（可选取的暂隔理由；恢复固定 RELEASE_HOLD，不在选择列表）。 */
export const HOLD_REASON_CODES = ['TEST_ARTIFACT', 'EMPTY_PAYLOAD', 'VERIFIED_DUPLICATE', 'DISPROVED'] as const
export type ReviewHoldReasonCode = (typeof HOLD_REASON_CODES)[number]

const HOLD_REASON_LABEL = {
  TEST_ARTIFACT: 'panel.knowledgeReview.hold.reason.TEST_ARTIFACT',
  EMPTY_PAYLOAD: 'panel.knowledgeReview.hold.reason.EMPTY_PAYLOAD',
  VERIFIED_DUPLICATE: 'panel.knowledgeReview.hold.reason.VERIFIED_DUPLICATE',
  DISPROVED: 'panel.knowledgeReview.hold.reason.DISPROVED',
} as const

/** 恢复固定理由：RELEASE_HOLD（恢复暂隔态的唯一合法理由）。 */
const RESUME_REASON_CODE: KnowledgeReviewHoldReasonCode = 'RELEASE_HOLD'

/** KG5 r1 证据编号格式（与后端一致）：^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$——仅内部证据编号
 *  （合法示例 QA-1234），禁路径、网址、电邮与正文；无需上传任何业务资料。 */
export const KNOWLEDGE_HOLD_EVIDENCE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/

/** 证据编号格式校验（纯函数）：与服务端同一条正则，前端防呆不代替服务端校验。 */
export function isValidEvidenceRef(value: string): boolean {
  return KNOWLEDGE_HOLD_EVIDENCE_REF_PATTERN.test(value)
}

/** KG5 r3：暂隔/恢复的版本冲突明确错误码（权威服务 409 合同，platform-knowledge/src/http.ts
 *  CONFLICT_CODES：KNOWLEDGE_HOLD_VERSION_STALE / KNOWLEDGE_REVISION_STALE 均映射 409）。
 *  只认明确码，不再用子串猜测——两个真实码都含 STALE、不含 CONFLICT，旧判定恒漏。 */
export const KNOWLEDGE_HOLD_CONFLICT_CODES = ['KNOWLEDGE_HOLD_VERSION_STALE', 'KNOWLEDGE_REVISION_STALE'] as const

/** CAS/修订冲突判定（纯函数，CR-01 r3）：只认权威服务明确的版本陈旧码 + 409 合同；结构化识别
 *  不依赖 instanceof（跨 bundle 成立）；其它 409 码（如 KNOWLEDGE_TRANSITION_INVALID）、
 *  403/503/400 与无码错误都不误触发冲突重置路径。 */
export function isHoldConflictError(reason: unknown): boolean {
  const structured = structuredApiErrorCode(reason)
  if (structured === null || structured.status !== 409) return false
  return (KNOWLEDGE_HOLD_CONFLICT_CODES as readonly string[]).includes(structured.code)
}

/** KG5 r3 面板内联双语映射（与 READONLY_BADGE 同一模式）：临床暂隔/解除的治理边界声明——
 *  暂隔/解除只是可逆隔离操作，不等于业务裁定、不等于验收通过或放行。 */
const HOLD_BOUNDARY_NOTE = {
  'zh-CN': '临床暂隔/解除只是可逆隔离操作：不等于业务裁定，也不等于验收通过或放行；可消费与否仍由既有评审与发布链路决定。',
  'en-US': 'Clinical hold/resume is a reversible isolation action only: it is neither a business adjudication nor an acceptance or release; consumption still follows the existing review and release chain.',
} as const

/** KG5 r3 冲突提示（内联双语）：真实 409 版本陈旧后，刷新并保留提示、禁自动重发、不沿用旧版本。 */
const HOLD_CONFLICT_HINT = {
  'zh-CN': '版本冲突（409）：该候选已被他人更新，清单已自动刷新到最新版本；请基于最新版本重新确认——系统不会自动重发，也不会沿用旧版本提交。',
  'en-US': 'Version conflict (409): this candidate was updated by someone else and the list has been refreshed to the latest version; re-confirm based on the latest version — the system never auto-resends and never reuses the stale version.',
} as const

/** 一行候选的状态处置（撤回/替代/冲突）：按钮带二次确认，只发命令到后端标准事务；
 *  原因必填（权威服务强制非空 reason），失败显式报错（role=alert），成功后通知面板刷新。
 *  临床候选的处置走具名复核通道（与验收同闸），本控件不渲染、不新增绕过。 */
export function KnowledgeReviewStateControl({
  api,
  row,
  onStateChange,
}: {
  api: WorkbenchApi
  row: KnowledgeReviewRow
  onStateChange?: () => void
}) {
  const { locale } = usePreferences()
  const [pending, setPending] = useState<'REVOKED' | 'SUPERSEDED' | 'CONFLICT' | null>(null)
  const [reason, setReason] = useState('')
  const [working, setWorking] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const reset = () => {
    setPending(null)
    setReason('')
    setWorking(false)
  }
  const submit = async (state: 'REVOKED' | 'SUPERSEDED' | 'CONFLICT') => {
    setWorking(true)
    setErrorText(null)
    setDone(false)
    try {
      await api.setKnowledgeReviewCandidateState(row.candidateId, row.revision, state, reason.trim())
      reset()
      setDone(true)
      onStateChange?.()
    } catch (reason_) {
      setWorking(false)
      setErrorText(controlledDispositionErrorText(reason_))
    }
  }
  return (
    <div className="ec-wb-review-facts" data-testid="knowledge-review-state">
      <small>{t('panel.knowledgeReview.state.title', locale)}</small>
      {pending === null ? (
        <>
          <button type="button" className="ec-wb-btn" data-testid="knowledge-review-state-revoke" disabled={working}
            onClick={() => { setDone(false); setErrorText(null); setPending('REVOKED') }}>
            {t('panel.knowledgeReview.state.revoke', locale)}
          </button>
          <button type="button" className="ec-wb-btn" data-testid="knowledge-review-state-supersede" disabled={working}
            onClick={() => { setDone(false); setErrorText(null); setPending('SUPERSEDED') }}>
            {t('panel.knowledgeReview.state.supersede', locale)}
          </button>
          <button type="button" className="ec-wb-btn" data-testid="knowledge-review-state-conflict" disabled={working}
            onClick={() => { setDone(false); setErrorText(null); setPending('CONFLICT') }}>
            {t('panel.knowledgeReview.state.conflict', locale)}
          </button>
        </>
      ) : (
        <span className="ec-wb-review-facts" data-testid="knowledge-review-state-confirm">
          <small>{t('panel.knowledgeReview.state.confirmHint', locale)}</small>
          <label>
            <small>{t('panel.knowledgeReview.state.reason', locale)}</small>
            <input
              type="text"
              data-testid="knowledge-review-state-reason"
              value={reason}
              disabled={working}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <button type="button" className="ec-wb-btn" data-testid="knowledge-review-state-confirm" disabled={working || !reason.trim()}
            onClick={() => void submit(pending)}>
            {working ? t('panel.knowledgeReview.state.working', locale) : t('panel.knowledgeReview.state.confirm', locale)}
          </button>
          <button type="button" className="ec-wb-btn" data-testid="knowledge-review-state-cancel" disabled={working}
            onClick={reset}>
            {t('panel.knowledgeReview.state.cancel', locale)}
          </button>
        </span>
      )}
      {errorText ? <small className="ec-wb-error-text" role="alert" data-testid="knowledge-review-state-error">{t('panel.knowledgeReview.state.failed', locale)}{errorText}</small> : null}
      {done ? <small className="ec-wb-muted" data-testid="knowledge-review-state-done">{t('panel.knowledgeReview.state.done', locale)}</small> : null}
    </div>
  )
}

/** KG5 r1 一行候选的暂隔/恢复控件（可逆隔离态）：显式按钮 + 二次确认，只发命令到后端标准
 *  事务（版本化暂隔记录 + 审计事件都在服务端；前端不自动改任何状态）。
 *  - 仅持有 holdVersion:number + held:boolean 的行渲染（reviewHoldFacts 判定），其余行不猜。
 *  - 暂隔理由限证据枚举（TEST_ARTIFACT / EMPTY_PAYLOAD / VERIFIED_DUPLICATE / DISPROVED）；
 *    恢复固定 RELEASE_HOLD。
 *  - 证据编号仅限不含正文的系统引用，必填（缺证据不提交）。
 *  - 防重复：暂隔态只渲染恢复、未暂隔只渲染暂隔；服务端 changed=false 幂等回执如实显示。
 *  - KG5 r3：失败只呈现受控错误码（不回显未脱敏原始正文）；真实 409 版本陈旧码进入冲突路径——
 *    保留提示、重置确认态、经面板既有 reload 拉取最新 holdVersion，禁自动重提、不沿用旧版本。
 *  - KG5 r4：确认绑定打开时的版本与 held——新确认流程、取消、成功、冲突及行/版本/held 切换
 *    一律作废旧输入与理由：不得用旧确认配新版本，无新证据不能确认，禁自动重发。
 */
export function KnowledgeReviewHoldControl({
  api,
  row,
  onStateChange,
}: {
  api: WorkbenchApi
  row: KnowledgeReviewRow
  onStateChange?: () => void
}) {
  const { locale } = usePreferences()
  const facts = reviewHoldFacts(row)
  const [pending, setPending] = useState<'HOLD' | 'RELEASE' | null>(null)
  // KG5 r4：打开中的确认绑定它打开时的版本与 held——行/版本/held 切换即作废旧确认与旧输入。
  const [pendingFor, setPendingFor] = useState<{ holdVersion: number; held: boolean } | null>(null)
  const [reasonCode, setReasonCode] = useState<KnowledgeReviewHoldReasonCode>('TEST_ARTIFACT')
  const [evidenceRef, setEvidenceRef] = useState('')
  const [working, setWorking] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [doneText, setDoneText] = useState<string | null>(null)
  const [conflict, setConflict] = useState(false)
  if (!facts) return null
  // KG5 r4：确认打开中行/版本/held 已切换（后台刷新 / 冲突重载）——渲染期同步作废旧确认：
  // 关闭确认表单、清空证据输入，不得用旧确认配新版本（React 渲染期重置模式，非 effect 自动提交）。
  if (pending !== null && pendingFor !== null
      && (pendingFor.holdVersion !== facts.holdVersion || pendingFor.held !== facts.held)) {
    setPending(null)
    setPendingFor(null)
    setEvidenceRef('')
    setConflict(false)
  }
  const reset = () => {
    setPending(null)
    setPendingFor(null)
    setEvidenceRef('')
    setWorking(false)
    setConflict(false)
  }
  const submit = async () => {
    if (!pending || !isValidEvidenceRef(evidenceRef.trim())) return
    setWorking(true)
    setErrorText(null)
    setDoneText(null)
    try {
      const result = await api.setKnowledgeReviewCandidateHold({
        knowledgeId: facts.knowledgeId,
        revision: row.revision,
        expectedVersion: facts.holdVersion,
        held: pending === 'HOLD',
        reasonCode: pending === 'HOLD' ? reasonCode : RESUME_REASON_CODE,
        evidenceRef: evidenceRef.trim(),
      })
      reset()
      setDoneText(result.changed
        ? t('panel.knowledgeReview.hold.done', locale)
        : t('panel.knowledgeReview.hold.unchanged', locale))
      onStateChange?.()
    } catch (reason_) {
      setWorking(false)
      // 受控呈现：仅封闭形状受控错误码回显，不回显未脱敏原始正文（§5）。
      setErrorText(controlledDispositionErrorText(reason_))
      if (isHoldConflictError(reason_)) {
        // CR-01 r3/r4：真实 409 版本陈旧码才进入冲突路径：保留错误码提示，作废旧确认与旧证据
        // （禁自动重提、不沿用旧版本/旧证据），并经 onStateChange 走面板既有 reload 拉取最新
        // holdVersion；下次提交必须基于刷新后的行与新输入的证据重新确认。
        setConflict(true)
        setPending(null)
        setPendingFor(null)
        setEvidenceRef('')
        onStateChange?.()
      }
    }
  }
  return (
    <div className="ec-wb-review-facts" data-testid="knowledge-review-hold">
      <small>{t('panel.knowledgeReview.hold.title', locale)}</small>
      <small className="ec-wb-muted">{t('panel.knowledgeReview.hold.note', locale)}</small>
      <small className="ec-wb-muted" data-testid="knowledge-review-hold-boundary">{HOLD_BOUNDARY_NOTE[locale]}</small>
      {pending === null ? (
        facts.held ? (
          <button type="button" className="ec-wb-btn" data-testid="knowledge-review-hold-resume" disabled={working}
            onClick={() => { setDoneText(null); setErrorText(null); setConflict(false); setEvidenceRef(''); setReasonCode(RESUME_REASON_CODE); setPendingFor({ holdVersion: facts.holdVersion, held: facts.held }); setPending('RELEASE') }}>
            {t('panel.knowledgeReview.hold.resume', locale)}
          </button>
        ) : (
          <button type="button" className="ec-wb-btn" data-testid="knowledge-review-hold-hold" disabled={working}
            onClick={() => { setDoneText(null); setErrorText(null); setConflict(false); setEvidenceRef(''); setReasonCode('TEST_ARTIFACT'); setPendingFor({ holdVersion: facts.holdVersion, held: facts.held }); setPending('HOLD') }}>
            {t('panel.knowledgeReview.hold.hold', locale)}
          </button>
        )
      ) : (
        <span className="ec-wb-review-facts" data-testid="knowledge-review-hold-confirm">
          <small>{t('panel.knowledgeReview.hold.confirmHint', locale)}</small>
          {pending === 'HOLD' ? (
            <label>
              <small>{t('panel.knowledgeReview.hold.reason', locale)}</small>
              <select
                data-testid="knowledge-review-hold-reasoncode"
                value={reasonCode}
                disabled={working}
                onChange={(event) => setReasonCode(event.target.value as ReviewHoldReasonCode)}
              >
                {HOLD_REASON_CODES.map((code) => (
                  <option key={code} value={code}>{t(HOLD_REASON_LABEL[code], locale)}</option>
                ))}
              </select>
            </label>
          ) : (
            <small>{t('panel.knowledgeReview.hold.reasonFixed', locale)}</small>
          )}
          <label>
            <small>{t('panel.knowledgeReview.hold.evidenceRef', locale)}</small>
            <input
              type="text"
              data-testid="knowledge-review-hold-evidence"
              value={evidenceRef}
              disabled={working}
              onChange={(event) => setEvidenceRef(event.target.value)}
            />
          </label>
          <small className="ec-wb-muted">{t('panel.knowledgeReview.hold.evidenceHint', locale)}</small>
          {evidenceRef.trim() !== '' && !isValidEvidenceRef(evidenceRef.trim()) ? (
            <small className="ec-wb-error-text" data-testid="knowledge-review-hold-evidence-invalid">
              {t('panel.knowledgeReview.hold.evidenceInvalid', locale)}
            </small>
          ) : null}
          <button type="button" className="ec-wb-btn" data-testid="knowledge-review-hold-submit" disabled={working || !isValidEvidenceRef(evidenceRef.trim())}
            onClick={() => void submit()}>
            {working ? t('panel.knowledgeReview.hold.working', locale) : t('panel.knowledgeReview.hold.confirm', locale)}
          </button>
          <button type="button" className="ec-wb-btn" data-testid="knowledge-review-hold-cancel" disabled={working}
            onClick={reset}>
            {t('panel.knowledgeReview.hold.cancel', locale)}
          </button>
        </span>
      )}
      {errorText && conflict ? (
        <small className="ec-wb-error-text" role="alert" data-testid="knowledge-review-hold-conflict">
          {HOLD_CONFLICT_HINT[locale]}
        </small>
      ) : null}
      {errorText ? <small className="ec-wb-error-text" role="alert" data-testid="knowledge-review-hold-error">{t('panel.knowledgeReview.hold.failed', locale)}{errorText}</small> : null}
      {doneText ? <small className="ec-wb-muted" data-testid="knowledge-review-hold-done">{doneText}</small> : null}
    </div>
  )
}

/** 一行候选的激活审计区（只读）：验收事件（验收人/时间/回执摘要数）与已应用回执条数 +
 *  随行引用/依据留痕（来源 Run、发布指针状态）；服务端未记录时如实标「暂无」，不推断。 */
export function KnowledgeReviewAuditBlock({ row }: { row: KnowledgeReviewRow }) {
  const { locale } = usePreferences()
  const events = reviewAuditAcceptedEvents(row)
  const receipts = reviewAuditReceipts(row)
  return (
    <span className="ec-wb-review-facts" data-testid="knowledge-review-audit">
      <small>{t('panel.knowledgeReview.audit.title', locale)}</small>
      {events.length === 0 && receipts.length === 0 ? (
        <small className="ec-wb-muted">{t('panel.knowledgeReview.audit.none', locale)}</small>
      ) : (
        <>
          {events.map((event, index) => (
            <small key={`${event.at}-${index}`} data-testid="knowledge-review-audit-event">
              {t('panel.knowledgeReview.audit.acceptedEvent', locale)}
              {` ${event.acceptedBy} @ ${event.at} (${event.receiptDigests.length})`}
            </small>
          ))}
          {receipts.length > 0 ? (
            <small data-testid="knowledge-review-audit-receipts">
              {t('panel.knowledgeReview.audit.receipts', locale)}{receipts.length}
            </small>
          ) : null}
        </>
      )}
      <small className="ec-wb-muted" data-testid="knowledge-review-refs">
        {t('panel.knowledgeReview.refs.title', locale)}
        {row.runId
          ? `${t('panel.knowledgeReview.run', locale)} ${row.runId}`
          : t('panel.knowledgeReview.refs.none', locale)}
      </small>
    </span>
  )
}

/** U-05 导出验收回执：控制面返回 CSV 正文，浏览器侧用 Blob 触发下载（不新增写入口）。 */
async function exportReviewReceipts(api: WorkbenchApi, candidateId: string): Promise<void> {
  const csv = await api.exportKnowledgeReviewReceipts(candidateId)
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `review-receipts-${candidateId}.csv`
    anchor.click()
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** 读取失败的呈现态：仅存封闭形状受控错误码（r4），供「企业审核签发器未配置」这一部署缺口
 *  的可读提示判定（KNOWLEDGE_SERVICE_PRESENTATION_DENIED 不是用户权限问题）；message 仅内部
 *  留存，不再渲染（KG5 r3/r4：错误展示只用受控提示/码，不回显未脱敏原始正文）。 */
type ReviewLoadError = { code?: string; message: string }

/** 错误码→呈现态映射（纯函数）：KNOWLEDGE_SERVICE_PRESENTATION_DENIED 表示企业知识审核
 *  签发器未装配的部署配置缺口，不是当前账号权限问题；其余错误按读取失败原样透出。 */
export function isKnowledgePresentationDenied(code: string | undefined): boolean {
  return code === 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED'
}

/** 面板徽标用内联双语映射（与 embedded-views 同一模式）：源内保留 zh 字面量，
 *  供「面板自declare 只读评审面」的源文本测试核对。 */
const READONLY_BADGE = { 'zh-CN': '只读评审面', 'en-US': 'Read-only review' } as const

/** 一行候选的只读展示 + 操作者验收命令（可选）+ 验证镜头读取入口（可选，KNW-10）。
 *  临床候选由具名详情组件在核对修订后提供复核入口。 */
export function KnowledgeReviewRowItem({
  row,
  onAccept,
  api,
  onStateChange,
}: {
  row: KnowledgeReviewRow
  /** 操作者验收命令：只发命令到后端标准事务；缺省 = 只读，不渲染命令按钮。 */
  onAccept?: (row: KnowledgeReviewRow) => void | Promise<void>
  /** 工作台 API：缺省 = 不渲染验证镜头入口（纯只读行）。 */
  api?: WorkbenchApi
  /** 状态处置成功后的刷新回调（面板用既有 reload，不新增第二套拉取）。 */
  onStateChange?: () => void
}) {
  const { locale } = usePreferences()
  const clinical = isClinicalReview(row)
  const view = reviewRowView(row)
  const holdFacts = reviewHoldFacts(row)
  const extras = row as KnowledgeReviewRow & ReviewRowExtras
  const [exportState, setExportState] = useState<'idle' | 'working' | 'error'>('idle')
  const hygieneLine = extras.hygiene
    ? Object.entries(extras.hygiene)
        .map(([category, count]) => `${category}×${count}`)
        .join(locale === 'en-US' ? ', ' : '、') || t('panel.knowledgeReview.hygieneNone', locale)
    : null
  return (
    <div className="ec-wb-row ec-wb-review-row" data-testid="knowledge-review-row" data-lifecycle={row.lifecycle}>
      <span className="ec-wb-row-main">
        <strong>{row.candidateId}</strong>
        <small className="ec-wb-muted">
          {t('panel.knowledgeReview.revision', locale)} {row.revision} · {view.label}
          {row.runId
            ? ` · ${t('panel.knowledgeReview.run', locale)} ${row.runId}`
            : ` · ${t('panel.knowledgeReview.noSourceRun', locale)}`}
        </small>
        <small className="ec-wb-muted">{view.validationText}</small>
        {clinical ? (
          <span className="ec-wb-review-facts" data-testid="clinical-review-facts">
            <small>{t('panel.knowledgeReview.lens.project', locale)} · {row.projectId || '—'}</small>
            <small>{t('panel.knowledgeReview.lens.role', locale)} · {row.clinicalRoleId || '—'}</small>
            <small>{t('panel.knowledgeReview.lens.digest', locale)} · <code>{row.contentDigest || '—'}</code></small>
            <small>{t('panel.knowledgeReview.lens.receipt', locale)} · <code>{row.validation?.receiptDigest || '—'}</code></small>
          </span>
        ) : null}
        {extras.sourceCaseId ? (
          <small className="ec-wb-muted" data-testid="knowledge-review-source-case">{t('panel.knowledgeReview.sourceCase', locale)}{extras.sourceCaseId}</small>
        ) : null}
        {extras.syntheticCases?.length ? (
          <small className="ec-wb-muted" data-testid="knowledge-review-synthetic-cases">
            {t('panel.knowledgeReview.syntheticCases', locale)}{extras.syntheticCases.map((item) => `${item.input} → ${item.expected}`).join(locale === 'en-US' ? '; ' : '；')}
          </small>
        ) : null}
        {hygieneLine ? (
          <small className="ec-wb-muted" data-testid="knowledge-review-hygiene">{t('panel.knowledgeReview.hygiene', locale)}{hygieneLine}</small>
        ) : null}
        {extras.release ? (
          <small className="ec-wb-muted" data-testid="knowledge-review-release">
            {`${t('panel.knowledgeReview.release', locale)}${extras.release.state === 'CURRENT'
              ? `${t('panel.knowledgeReview.release.current', locale)}${extras.release.pointerVersion}）`
              : `${t('panel.knowledgeReview.release.withdrawn', locale)}${extras.release.pointerVersion}${extras.release.withdrawnReason ? `，${extras.release.withdrawnReason}` : ''}）`}`}
          </small>
        ) : null}
        {view.unverified ? <small className="ec-wb-muted">{t('panel.knowledgeReview.unverified', locale)}</small> : null}
        {holdFacts?.held === true ? (
          <small className="ec-wb-muted" data-testid="knowledge-review-hold-state">{t('panel.knowledgeReview.hold.heldBadge', locale)}</small>
        ) : null}
        <small className="ec-wb-muted">{t('panel.knowledgeReview.activationNote', locale)}</small>
        <KnowledgeReviewAuditBlock row={row} />
      </span>
      {!clinical && onAccept && holdFacts?.held !== true ? (
        <button
          type="button"
          className="ec-wb-btn"
          data-testid="knowledge-review-accept"
          onClick={() => onAccept(row)}
        >
          {t('panel.knowledgeReview.accept', locale)}
        </button>
      ) : null}
      {api ? (
        <button
          type="button"
          className="ec-wb-btn"
          data-testid="knowledge-review-export"
          disabled={exportState === 'working'}
          onClick={() => {
            setExportState('working')
            void exportReviewReceipts(api, row.candidateId).then(
              () => setExportState('idle'),
              () => setExportState('error'),
            )
          }}
        >
          {t('panel.knowledgeReview.export', locale)}
        </button>
      ) : null}
      {exportState === 'error' ? <small className="ec-wb-error-text" role="alert">{t('panel.knowledgeReview.exportFailed', locale)}</small> : null}
      {api && (!clinical || row.lifecycle !== 'ACTIVE')
        ? <KnowledgeLensReadControl key={reviewIdentity(row)} api={api} row={row} onAccept={clinical ? onAccept : undefined} />
        : null}
      {api && !clinical && holdFacts?.held !== true ? (
        <KnowledgeReviewStateControl api={api} row={row} onStateChange={onStateChange} />
      ) : null}
      {api && holdFacts ? (
        <KnowledgeReviewHoldControl api={api} row={row} onStateChange={onStateChange} />
      ) : null}
    </div>
  )
}

/** 审核面主体（只读）：候选清单 + 零命中诊断计数（仅本面显示计数）。
 *  `rows` 缺省时自行经 api 拉取；`onAccept` 缺省 = 纯只读，不渲染任何命令按钮。 */
export function KnowledgeReviewPanel({
  api,
  rows: providedRows,
  onAccept,
}: {
  api?: WorkbenchApi
  rows?: readonly KnowledgeReviewRow[]
  onAccept?: (row: KnowledgeReviewRow) => void | Promise<void>
}) {
  const { locale } = usePreferences()
  const [refresh, setRefresh] = useState(0)
  const reload = () => {
    setError(null)
    setRefresh(value => value + 1)
  }
  const [fetched, setFetched] = useState<readonly KnowledgeReviewRow[] | null>(providedRows ?? null)
  const [error, setError] = useState<ReviewLoadError | null>(null)
  useEffect(() => {
    if (providedRows !== undefined || api === undefined) return
    let live = true
    setError(null)
    // KG5 r4：刷新不清空已有行——避免重载期间卸载行控件、丢失冲突提示/错误状态；刷新失败时
    // 在 catch 里清空行（fail-closed：旧版本行不得在重载失败后仍可操作，r3 防重提不变）。
    void (async () => {
      try {
        const page = await api.knowledgeReviewCandidates()
        if (live) setFetched(page.items)
      } catch (reason) {
        if (live) {
          setFetched(null)
          // KG5 r3/r4：结构化取码不依赖 instanceof（跨 bundle 成立）；仅封闭形状受控码回显，
          // 其余按兜底码呈现，不直出原始正文。
          const structured = structuredApiErrorCode(reason)
          const code = structured !== null && CONTROLLED_ERROR_CODE_PATTERN.test(structured.code)
            ? structured.code
            : undefined
          setError(code !== undefined
            ? { code, message: '' }
            : { message: reason instanceof Error ? reason.message : String(reason) })
        }
      }
    })()
    return () => { live = false }
  }, [api, providedRows, refresh])

  const rows = providedRows ?? fetched
  const diagnosis = rows !== null ? zeroHitDiagnosis(rows) : null
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-knowledge-review" data-testid="knowledge-review">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-knowledge-review">{t('panel.knowledgeReview.title', locale)}</h2>
        {api && providedRows === undefined ? (
          <button type="button" className="ec-wb-btn" onClick={reload}>{t('panel.knowledgeReview.lens.refresh', locale)}</button>
        ) : null}
        <span className="ec-wb-badge" data-tone="warn">{READONLY_BADGE[locale]}</span>
      </div>
      <p className="ec-wb-muted">
        {t('panel.knowledgeReview.intro', locale)}
      </p>
      {api ? <KnowledgeInventoryPanel api={api} /> : null}
      {error ? (
        isKnowledgePresentationDenied(error.code) ? (
          <p className="ec-wb-error-text" role="alert">{t('panel.knowledgeReview.deniedPresentation', locale)}</p>
        ) : (
          <p className="ec-wb-error-text" role="alert" data-testid="knowledge-review-load-error">{t('panel.knowledgeReview.loadFailed', locale)}{error.code ?? 'WORKBENCH_UNAVAILABLE'}</p>
        )
      ) : rows === null ? (
        <p className="ec-wb-muted">…</p>
      ) : rows.length === 0 ? (
        <p className="ec-wb-empty">{t('panel.knowledgeReview.empty', locale)}</p>
      ) : (
        <>
          {diagnosis ? <p className="ec-wb-muted" data-testid="knowledge-review-diagnosis">{diagnosis.line}</p> : null}
          {reviewCandidateRows(rows).map((row) => (
            <KnowledgeReviewRowItem
              key={reviewIdentity(row)}
              row={row}
              onAccept={onAccept && (async candidate => {
                try { await onAccept(candidate) }
                finally { if (providedRows === undefined) reload() }
              })}
              onStateChange={providedRows === undefined ? reload : undefined}
              {...(api ? { api } : {})}
            />
          ))}
        </>
      )}
    </section>
  )
}

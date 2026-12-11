/** KNW-10 具名证据验收：验证镜头一次读取的三态展示与行内入口。
 *
 *  三态严格区分（结果与失败码都如实显示，不吞码、不造成功）：
 *  - 成功且 evidence.allowed=true：显示「已留据」与证据字段（读取时间 at、查看者角色
 *    viewerRole、查看者主体 viewerSubject、修订 revision、渠道 channel），并逐项列出
 *    finding 的结构化字段（knowledgeId / revision / locator / description）。
 *  - 成功但 evidence.allowed=false：显示「不可见」与 evidence.code 对应文案；未知码原样显示。
 *  - 请求失败：显示「读取被拒」、错误码对应文案与原始 code。
 *
 *  任何状态都不展示候选正文：finding 与 evidence 是控制面回流的全部分（知识包镜头内核
 *  本就不回流 restrictedDetail 与 ownerSubject），本组件不做任何推断与补写。
 */
import { useState } from 'react'
import { PlatformApiError, type KnowledgeLensReadResult, type WorkbenchApi } from '../api.js'
import type { KnowledgeReviewRow } from './knowledge-states.js'
import { t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 已知镜头 / 控制面拒绝码 → 文案键；每个码一条文案，未收录的码原样显示。 */
const LENS_CODE_KEYS: Record<string, CopyKey> = {
  KNOWLEDGE_VALIDATION_FORBIDDEN: 'panel.knowledgeReview.lens.code.KNOWLEDGE_VALIDATION_FORBIDDEN',
  KNOWLEDGE_LENS_ROLE_DENIED: 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_ROLE_DENIED',
  KNOWLEDGE_LENS_TENANT_MISMATCH: 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_TENANT_MISMATCH',
  KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED: 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED',
  KNOWLEDGE_LENS_VIEWER_UNRESOLVED: 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_VIEWER_UNRESOLVED',
  KNOWLEDGE_LENS_VIEWER_DIRECTORY_EXPIRED: 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_VIEWER_DIRECTORY_EXPIRED',
  KNOWLEDGE_LENS_REQUEST_INVALID: 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_REQUEST_INVALID',
  KNOWLEDGE_SERVICE_UNAVAILABLE: 'panel.knowledgeReview.lens.code.KNOWLEDGE_SERVICE_UNAVAILABLE',
  KNOWLEDGE_WITHDRAWN: 'panel.knowledgeReview.lens.code.KNOWLEDGE_WITHDRAWN',
  KNOWLEDGE_CANDIDATE_CHANNEL_CLOSED: 'panel.knowledgeReview.lens.code.KNOWLEDGE_CANDIDATE_CHANNEL_CLOSED',
  KNOWLEDGE_LENS_NOT_CANDIDATE: 'panel.knowledgeReview.lens.code.KNOWLEDGE_LENS_NOT_CANDIDATE',
}

/** 一行「字段：值」文本：字段名走文案键，值按服务端记录原样回显。 */
const fieldLine = (field: CopyKey, value: string, locale: Locale): string =>
  t('panel.knowledgeReview.lens.fieldLine', locale)
    .replace('{field}', t(field, locale))
    .replace('{value}', value)

/** 拒绝码的可读文案：已知码走文案键，未知码原样显示原始 code。 */
const codeText = (code: string, locale: Locale): string => {
  const key = LENS_CODE_KEYS[code]
  return key ? t(key, locale) : code
}

/** 一次读取结果的三态展示（纯展示，不发请求）：`result` 与 `errorCode` 都缺省时不渲染。 */
export function KnowledgeLensResult({
  result,
  errorCode,
}: {
  result?: KnowledgeLensReadResult
  /** 请求失败时的拒绝码（控制面 code 或传输层消息）；成功读取时缺省。 */
  errorCode?: string
}) {
  const { locale } = usePreferences()
  if (result && result.evidence.allowed) {
    const { evidence, finding } = result
    return (
      <div className="ec-wb-lens-result" data-testid="knowledge-lens-result" data-lens-state="recorded">
        <small className="ec-wb-muted" data-testid="knowledge-lens-recorded">{t('panel.knowledgeReview.lens.recorded', locale)}</small>
        <small className="ec-wb-muted">{fieldLine('panel.knowledgeReview.lens.field.at', evidence.at, locale)}</small>
        <small className="ec-wb-muted">{fieldLine('panel.knowledgeReview.lens.field.viewerRole', evidence.viewerRole, locale)}</small>
        <small className="ec-wb-muted">{fieldLine('panel.knowledgeReview.lens.field.viewerSubject', evidence.viewerSubject, locale)}</small>
        <small className="ec-wb-muted">{fieldLine('panel.knowledgeReview.lens.field.revision', String(evidence.revision), locale)}</small>
        <small className="ec-wb-muted">{fieldLine('panel.knowledgeReview.lens.field.channel', evidence.channel, locale)}</small>
        <small className="ec-wb-muted">{fieldLine('panel.knowledgeReview.lens.field.knowledgeId', finding.knowledgeId, locale)}</small>
        <small className="ec-wb-muted">{fieldLine('panel.knowledgeReview.lens.field.revision', String(finding.revision), locale)}</small>
        <small className="ec-wb-muted">{fieldLine('panel.knowledgeReview.lens.field.locator', finding.locator, locale)}</small>
        <small className="ec-wb-muted">{fieldLine('panel.knowledgeReview.lens.field.description', finding.description, locale)}</small>
      </div>
    )
  }
  if (result) {
    // 镜头判定为不可见：拒绝码记在 evidence.code，未知码按原样显示。
    const code = result.evidence.code ?? ''
    return (
      <div className="ec-wb-lens-result" data-testid="knowledge-lens-result" data-lens-state="not-visible">
        <small className="ec-wb-muted" data-testid="knowledge-lens-not-visible">{t('panel.knowledgeReview.lens.notVisible', locale)}</small>
        {code ? <small className="ec-wb-muted">{codeText(code, locale)}</small> : null}
        {code ? <small className="ec-wb-muted">{code}</small> : null}
      </div>
    )
  }
  if (errorCode) {
    return (
      <div className="ec-wb-lens-result" data-testid="knowledge-lens-result" data-lens-state="denied">
        <small className="ec-wb-muted" data-testid="knowledge-lens-denied">{t('panel.knowledgeReview.lens.denied', locale)}</small>
        <small className="ec-wb-muted">{codeText(errorCode, locale)}</small>
        <small className="ec-wb-muted">{errorCode}</small>
      </div>
    )
  }
  return null
}

/** 行内「验证镜头读取」入口：点击后按候选标识读取（读取中按钮禁用），结果与失败码如实
 *  显示。标识固定用 `row.candidateId`——知识包审核面投影里 candidateId 就是知识记录的
 *  knowledgeId（platform-knowledge review.ts viewOf），不在前端另行推断修订号，读取由
 *  服务端按当前修订解析。 */
export function KnowledgeLensReadControl({ api, row }: { api: WorkbenchApi; row: KnowledgeReviewRow }) {
  const { locale } = usePreferences()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<KnowledgeLensReadResult | null>(null)
  const [errorCode, setErrorCode] = useState('')
  const read = () => {
    if (busy) return
    setBusy(true)
    setResult(null)
    setErrorCode('')
    void (async () => {
      try {
        const lens = await api.knowledgeLensRead(row.candidateId)
        setResult(lens)
      } catch (reason) {
        // 非控制面错误（传输层等）没有 code：按消息原样显示，绝不伪装成成功。
        setErrorCode(reason instanceof PlatformApiError ? reason.code : reason instanceof Error ? reason.message : 'PLATFORM_OPERATION_FAILED')
      } finally {
        setBusy(false)
      }
    })()
  }
  return (
    <span className="ec-wb-lens">
      <button
        type="button"
        className="ec-wb-btn"
        data-testid="knowledge-lens-read"
        disabled={busy}
        onClick={read}
      >
        {busy ? t('panel.knowledgeReview.lens.reading', locale) : t('panel.knowledgeReview.lens.readButton', locale)}
      </button>
      <KnowledgeLensResult result={result ?? undefined} errorCode={errorCode || undefined} />
    </span>
  )
}

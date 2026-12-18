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
import type { WorkbenchApi } from '../api.js'
import {
  reviewCandidateRows,
  reviewRowView,
  zeroHitDiagnosis,
  type KnowledgeReviewRow,
} from './knowledge-states.js'
import { KnowledgeLensReadControl } from './knowledge-lens-result.js'
import { isClinicalReview, reviewIdentity } from './clinical-review-state.js'
import { t, usePreferences } from './i18n.js'

/** U-05 审核面新增只读字段（服务端候选视图的可选扩展；旧行缺省不渲染）。 */
type ReviewRowExtras = {
  sourceCaseId?: string
  syntheticCases?: Array<{ input: string; expected: string }>
  hygiene?: Partial<Record<'LOCAL_PATH' | 'UNC_PATH' | 'EMAIL' | 'PHONE' | 'ID_NUMBER' | 'PROJECT_CODE', number>>
  release?: { releaseId: string; pointerVersion: number; state: 'CURRENT' | 'WITHDRAWN'; withdrawnReason?: string }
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

/** 一行候选的只读展示 + 操作者验收命令（可选）+ 验证镜头读取入口（可选，KNW-10）。
 *  临床候选由具名详情组件在核对修订后提供复核入口。 */
export function KnowledgeReviewRowItem({
  row,
  onAccept,
  api,
}: {
  row: KnowledgeReviewRow
  /** 操作者验收命令：只发命令到后端标准事务；缺省 = 只读，不渲染命令按钮。 */
  onAccept?: (row: KnowledgeReviewRow) => void | Promise<void>
  /** 工作台 API：缺省 = 不渲染验证镜头入口（纯只读行）。 */
  api?: WorkbenchApi
}) {
  const { locale } = usePreferences()
  const clinical = isClinicalReview(row)
  const view = reviewRowView(row)
  const extras = row as KnowledgeReviewRow & ReviewRowExtras
  const [exportState, setExportState] = useState<'idle' | 'working' | 'error'>('idle')
  const hygieneLine = extras.hygiene
    ? Object.entries(extras.hygiene)
        .map(([category, count]) => `${category}×${count}`)
        .join('、') || '无命中'
    : null
  return (
    <div className="ec-wb-row ec-wb-review-row" data-testid="knowledge-review-row" data-lifecycle={row.lifecycle}>
      <span className="ec-wb-row-main">
        <strong>{row.candidateId}</strong>
        <small className="ec-wb-muted">
          修订 {row.revision} · {view.label}
          {row.runId ? ` · 运行 ${row.runId}` : ' · 无来源 Run'}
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
          <small className="ec-wb-muted" data-testid="knowledge-review-source-case">来源个案：{extras.sourceCaseId}</small>
        ) : null}
        {extras.syntheticCases?.length ? (
          <small className="ec-wb-muted" data-testid="knowledge-review-synthetic-cases">
            合成用例：{extras.syntheticCases.map((item) => `${item.input} → ${item.expected}`).join('；')}
          </small>
        ) : null}
        {hygieneLine ? (
          <small className="ec-wb-muted" data-testid="knowledge-review-hygiene">卫生类别计数：{hygieneLine}</small>
        ) : null}
        {extras.release ? (
          <small className="ec-wb-muted" data-testid="knowledge-review-release">
            发布：{extras.release.state === 'CURRENT'
              ? `生效（指针 v${extras.release.pointerVersion}）`
              : `已撤回（指针 v${extras.release.pointerVersion}${extras.release.withdrawnReason ? `，${extras.release.withdrawnReason}` : ''}）`}
          </small>
        ) : null}
        {view.unverified ? <small className="ec-wb-muted">未验证：候选不进快照、对业务 Run 不可见。</small> : null}
        <small className="ec-wb-muted">验证通过不自动激活；是否可消费由受众指针发布决定。</small>
      </span>
      {!clinical && onAccept ? (
        <button
          type="button"
          className="ec-wb-btn"
          data-testid="knowledge-review-accept"
          onClick={() => onAccept(row)}
        >
          提交验收命令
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
          导出回执
        </button>
      ) : null}
      {exportState === 'error' ? <small className="ec-wb-error-text" role="alert">回执导出失败</small> : null}
      {api && (!clinical || row.lifecycle !== 'ACTIVE')
        ? <KnowledgeLensReadControl key={reviewIdentity(row)} api={api} row={row} onAccept={clinical ? onAccept : undefined} />
        : null}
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
    setFetched(null)
    setRefresh(value => value + 1)
  }
  const [fetched, setFetched] = useState<readonly KnowledgeReviewRow[] | null>(providedRows ?? null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (providedRows !== undefined || api === undefined) return
    let live = true
    setError('')
    setFetched(null)
    void (async () => {
      try {
        const page = await api.knowledgeReviewCandidates()
        if (live) setFetched(page.items)
      } catch (reason) {
        if (live) setError(reason instanceof Error ? reason.message : String(reason))
      }
    })()
    return () => { live = false }
  }, [api, providedRows, refresh])

  const rows = providedRows ?? fetched
  const diagnosis = rows !== null ? zeroHitDiagnosis(rows) : null
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-knowledge-review" data-testid="knowledge-review">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-knowledge-review">知识审核</h2>
        {api && providedRows === undefined ? (
          <button type="button" className="ec-wb-btn" onClick={reload}>{t('panel.knowledgeReview.lens.refresh', locale)}</button>
        ) : null}
        <span className="ec-wb-badge" data-tone="warn">只读评审面</span>
      </div>
      <p className="ec-wb-muted">
        候选（CANDIDATE）仅在本评审面可见并恒标未验证；技术验证通过（VALIDATED）不自动激活；
        只有受众指针下发布（ACTIVE）才可被业务消费。本面不提供模型自批的激活入口。
      </p>
      {error ? (
        <p className="ec-wb-error-text" role="alert">无法读取知识候选：{error}</p>
      ) : rows === null ? (
        <p className="ec-wb-muted">…</p>
      ) : rows.length === 0 ? (
        <p className="ec-wb-empty">评审面无候选（候选存在性计数见零命中诊断）。</p>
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
              {...(api ? { api } : {})}
            />
          ))}
        </>
      )}
    </section>
  )
}
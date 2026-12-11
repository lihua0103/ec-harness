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

/** 一行候选的只读展示 + 操作者验收命令（可选）+ 验证镜头读取入口（可选，KNW-10）。
 *  镜头读取只读取该候选的结构化发现与留痕证据，不展示候选正文。 */
export function KnowledgeReviewRowItem({
  row,
  onAccept,
  api,
}: {
  row: KnowledgeReviewRow
  /** 操作者验收命令：只发命令到后端标准事务；缺省 = 只读，不渲染命令按钮。 */
  onAccept?: (row: KnowledgeReviewRow) => void
  /** 工作台 API：缺省 = 不渲染验证镜头入口（纯只读行）。 */
  api?: WorkbenchApi
}) {
  const view = reviewRowView(row)
  return (
    <div className="ec-wb-row" data-testid="knowledge-review-row" data-lifecycle={row.lifecycle}>
      <span className="ec-wb-row-main">
        <strong>{row.candidateId}</strong>
        <small className="ec-wb-muted">
          修订 {row.revision} · {view.label}
          {row.runId ? ` · 运行 ${row.runId}` : ' · 无来源 Run'}
        </small>
        <small className="ec-wb-muted">{view.validationText}</small>
        {view.unverified ? <small className="ec-wb-muted">未验证：候选不进快照、对业务 Run 不可见。</small> : null}
        <small className="ec-wb-muted">验证通过不自动激活；是否可消费由受众指针发布决定。</small>
      </span>
      {onAccept ? (
        <button
          type="button"
          className="ec-wb-btn"
          data-testid="knowledge-review-accept"
          onClick={() => onAccept(row)}
        >
          提交验收命令
        </button>
      ) : null}
      {api ? <KnowledgeLensReadControl api={api} row={row} /> : null}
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
  onAccept?: (row: KnowledgeReviewRow) => void
}) {
  const [fetched, setFetched] = useState<readonly KnowledgeReviewRow[] | null>(providedRows ?? null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (providedRows !== undefined || api === undefined) return
    let live = true
    setError('')
    void (async () => {
      try {
        const page = await api.knowledgeReviewCandidates()
        if (live) setFetched(page.items)
      } catch (reason) {
        if (live) setError(reason instanceof Error ? reason.message : String(reason))
      }
    })()
    return () => { live = false }
  }, [api, providedRows])

  const rows = providedRows ?? fetched
  const diagnosis = rows !== null ? zeroHitDiagnosis(rows) : null
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-knowledge-review" data-testid="knowledge-review">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-knowledge-review">知识审核</h2>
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
              key={`${row.candidateId}@${row.revision}`}
              row={row}
              {...(onAccept ? { onAccept } : {})}
              {...(api ? { api } : {})}
            />
          ))}
        </>
      )}
    </section>
  )
}
/** M1-03 工作台「知识依据」区：Run 绑定的知识快照如实显示。
 *
 *  只读呈现：数据来自 `GET /api/runs/:id` 的 `knowledge` 字段（Run 创建时绑定的快照）。
 *  未绑定就写"未绑定"，不写成 0 条；有绑定时给出摘要、条目数与可重放条目数。
 *  检索证据（BOUND/EMPTY/DEGRADED/UNBOUND 与被排除条目）由 `knowledge-evidence.ts` 提供同一套措辞。
 *  KT-4：卡片内恒显「知识三态口径」三行（已验证 / 候选（未验证） / 个案），决策由 `knowledge-states.ts`
 *  提供——候选（CANDIDATE）不等于已验证，三态文案不合并、不互化。
 */
import { useEffect, useState } from 'react'
import type { RunDetail, RunKnowledgeBinding, WorkbenchApi } from '../api.js'
import { learningUsageLines, snapshotLine } from './knowledge-evidence.js'
import { knowledgeStateLines } from './knowledge-states.js'

export function KnowledgeBasisPanel({ snapshot }: { snapshot?: RunKnowledgeBinding }) {
  const usage = learningUsageLines(snapshot)
  const stateLines = knowledgeStateLines(snapshot)
  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-knowledge-basis" data-testid="knowledge-basis">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-knowledge-basis">知识依据</h2>
        <span className="ec-wb-badge">{snapshot ? '已绑定' : '未绑定'}</span>
      </div>
      <p className="ec-wb-muted">{snapshotLine(snapshot)}</p>
      <p className="ec-wb-muted" data-testid="knowledge-state-breakdown">
        <strong>知识三态口径：</strong>
        {stateLines.map((line) => (
          <span key={line} className="ec-wb-usage-line">{line}</span>
        ))}
      </p>
      <p className="ec-wb-muted" data-testid="knowledge-usage">
        <strong>本次使用说明：</strong>
        {usage.map((line) => (
          <span key={line} className="ec-wb-usage-line">{line}</span>
        ))}
      </p>
    </section>
  )
}

/** Fetches one run's own record to show its bound snapshot; a read failure keeps the error text. */
export function KnowledgeBasisCard({ api, runId }: { api: WorkbenchApi; runId: string }) {
  const [detail, setDetail] = useState<RunDetail | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setDetail(null)
    setError('')
    void (async () => {
      try {
        const record = await api.runDetail(runId)
        if (live) setDetail(record)
      } catch (reason) {
        if (live) setError(reason instanceof Error ? reason.message : String(reason))
      }
    })()
    return () => { live = false }
  }, [api, runId])
  if (error) {
    return (
      <section className="ec-wb-card" aria-labelledby="ec-wb-knowledge-basis">
        <div className="ec-wb-card-head"><h2 id="ec-wb-knowledge-basis">知识依据</h2></div>
        <p className="ec-wb-error-text" role="alert">无法读取该运行的知识绑定：{error}</p>
      </section>
    )
  }
  // 尚未加载时不显示"未绑定"——未知不等于未绑定。
  if (!detail) {
    return (
      <section className="ec-wb-card" aria-labelledby="ec-wb-knowledge-basis">
        <div className="ec-wb-card-head"><h2 id="ec-wb-knowledge-basis">知识依据</h2><span className="ec-wb-badge">…</span></div>
      </section>
    )
  }
  return <KnowledgeBasisPanel snapshot={detail.knowledge} />
}
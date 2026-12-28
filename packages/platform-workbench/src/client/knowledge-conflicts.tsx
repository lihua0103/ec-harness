/** 统一知识库冲突工作台（M5 冲突治理）：列出开放冲突，操作者人工裁决保留方（winner）并说明依据，
 *  淘汰方（loser）由服务端撤回；组件只发命令，不推断结论、不批量自动裁决。 */
import { useEffect, useState } from 'react'
import type { KnowledgeConflictRow, WorkbenchApi } from '../api.js'

const keyOf = (row: KnowledgeConflictRow): string => `${row.knowledgeId}@${row.revision}-${row.otherId}@${row.otherRevision}`

export function KnowledgeConflictsPanel({ api }: { api?: WorkbenchApi }) {
  const [rows, setRows] = useState<readonly KnowledgeConflictRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const [rationale, setRationale] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    if (api === undefined) return
    let live = true
    void (async () => {
      try {
        const page = await api.knowledgeConflicts()
        if (live) { setRows(page.items ?? []); setError(null) }
      } catch (reason) {
        if (live) { setRows([]); setError(reason instanceof Error ? reason.message : String(reason)) }
      }
    })()
    return () => { live = false }
  }, [api, refresh])

  const resolve = async (row: KnowledgeConflictRow, winnerIsFirst: boolean) => {
    if (api === undefined) return
    const id = keyOf(row)
    const reason = (rationale[id] ?? '').trim()
    if (reason.length === 0) { setError('裁决必须填写依据'); return }
    setBusy(id); setError(null); setNotice(null)
    try {
      const winner = winnerIsFirst
        ? { knowledgeId: row.knowledgeId, revision: row.revision }
        : { knowledgeId: row.otherId, revision: row.otherRevision }
      const loser = winnerIsFirst
        ? { knowledgeId: row.otherId, revision: row.otherRevision }
        : { knowledgeId: row.knowledgeId, revision: row.revision }
      const result = await api.resolveKnowledgeConflict(winner, loser, reason)
      setNotice(`冲突已裁决${result.loserRevoked ? '，淘汰方已撤回' : ''}`)
      setRefresh((value) => value + 1)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-knowledge-conflicts" data-testid="knowledge-conflicts">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-knowledge-conflicts">知识冲突</h2>
        <span className="ec-wb-badge">{rows.length}</span>
      </div>
      <p className="ec-wb-muted">统一知识库中结论相反的同条件条目会并列保留为参考，不自动裁决；请人工选择保留方并填写依据，淘汰方将被撤回。</p>
      {error ? <p className="ec-wb-muted" role="alert">{error}</p> : null}
      {notice ? <p className="ec-wb-muted" role="status">{notice}</p> : null}
      {rows.length === 0
        ? <p className="ec-wb-empty">当前没有待裁决的知识冲突。</p>
        : rows.map((row) => {
          const id = keyOf(row)
          return (
            <div className="ec-wb-row" key={id} data-testid="knowledge-conflict-row">
              <span className="ec-wb-row-main">
                <strong>{row.knowledgeId}@{row.revision}</strong>
                <small className="ec-wb-muted"> 与 {row.otherId}@{row.otherRevision} 结论冲突</small>
                <input
                  type="text"
                  placeholder="裁决依据（必填）"
                  value={rationale[id] ?? ''}
                  onChange={(event) => setRationale((prev) => ({ ...prev, [id]: event.target.value }))}
                  aria-label={`冲突 ${id} 裁决依据`}
                />
              </span>
              <span className="ec-wb-row-actions">
                <button type="button" className="ec-wb-button" disabled={busy === id} onClick={() => void resolve(row, true)}>
                  保留 {row.knowledgeId}@{row.revision}
                </button>
                <button type="button" className="ec-wb-button" disabled={busy === id} onClick={() => void resolve(row, false)}>
                  保留 {row.otherId}@{row.otherRevision}
                </button>
              </span>
            </div>
          )
        })}
    </section>
  )
}

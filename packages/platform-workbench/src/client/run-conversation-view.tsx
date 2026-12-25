/** Run conversation projection view: the center's run target (chat-first, P0 2026-12-22).
 *
 *  Reads `GET /api/works/:workId/runs/:runId/conversation`, merged client-side with the live
 *  activity window (`runDetail.activities`), and renders it as a **chat stream** (chatStream in
 *  run-conversation.ts): the raw input JSON is reduced to a short user bubble, activities become
 *  assistant bubbles or collapsed「AI 工作过程」strips, status/step items become human separators,
 *  failure shows one human sentence plus a collapsed technical-details block, artifacts show
 *  name/size only. Internal fields (projectId / stepId / roleId / errorCode / raw JSON) never
 *  render in the stream text — only inside explicitly expanded details.
 *
 *  The composer stays mounted for projected/read-only runs too: sending creates a NEW run
 *  (createRun { source: 'chat' }; CR-04 — no client-side continuesRunId). The「该运行没有对话记录」
 *  empty state now shows only when the projection really has no items. Auto-scroll follows the
 *  newest activity on first load and while the reader is near the bottom (≤120px).
 */
import { useEffect, useRef, useState } from 'react'
import { errorText, type RunConversation } from '../api.js'
import type { WorkbenchApi } from '../api.js'
import {
  chatContinueRunRequest,
  chatStream,
  loadRunConversationWithActivities,
  runConversationSections,
  redactLocalPaths,
  type ChatStreamEntry,
} from './run-conversation.js'
import { errorDetail, friendlyFromDetail } from '../api.js'
import { t, usePreferences, type Locale } from './i18n.js'

/** chat 流的一条：user/assistant 气泡、工具折叠条、分隔、失败、成果。 */
function ChatEntryView({ entry, locale }: { entry: ChatStreamEntry; locale: Locale }) {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  if (entry.kind === 'user') {
    return (
      <div className="ec-wb-chat-row is-user">
        <div className="ec-wb-chat-bubble is-user">{entry.text}</div>
      </div>
    )
  }
  if (entry.kind === 'assistant' || entry.kind === 'result') {
    const reasoning = entry.tone === 'muted'
    const collapsed = Boolean(entry.long) && !expanded
    return (
      <div className="ec-wb-chat-row">
        <div className={`ec-wb-chat-bubble${reasoning ? ' is-reasoning' : entry.kind === 'result' ? ' is-final' : ''}`}>
          <div className={collapsed ? 'ec-wb-chat-bubble-body is-collapsed' : 'ec-wb-chat-bubble-body'}>{entry.text}</div>
          {entry.long
            ? (
              <button type="button" className="ec-wb-text-link" aria-expanded={expanded}
                onClick={() => setExpanded((value) => !value)}>
                {expanded ? t('runConversation.showLess', locale) : t('runConversation.showMore', locale)}
              </button>
            )
            : null}
        </div>
      </div>
    )
  }
  if (entry.kind === 'tool') {
    const label = t('runConversation.toolStrip', locale).replace('{count}', String(entry.count ?? 1))
    return (
      <div className="ec-wb-chat-row">
        <div className="ec-wb-chat-tool-block">
          <button type="button" className="ec-wb-chat-tool" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
            <span>{label}</span>
            <span aria-hidden="true">{open ? '▾' : '▸'}</span>
          </button>
          {open ? <pre className="ec-wb-chat-tool-detail">{entry.detail}</pre> : null}
        </div>
      </div>
    )
  }
  if (entry.kind === 'divider') {
    return (
      <div className="ec-wb-chat-divider-block">
        <p className="ec-wb-chat-divider" data-tone={entry.tone ?? undefined}>{entry.text}</p>
        {entry.detail
          ? (
            // CR-06：状态 reason 等内部原文只在默认关闭的技术详情里。
            <details className="ec-wb-chat-tech">
              <summary>{t('runConversation.technicalDetails', locale)}</summary>
              <pre>{entry.detail}</pre>
            </details>
          )
          : null}
      </div>
    )
  }
  if (entry.kind === 'failure') {
    return (
      <div className="ec-wb-chat-row">
        <div className="ec-wb-chat-bubble is-failure" role="alert">
          <div className="ec-wb-chat-bubble-body">{entry.text}</div>
          <details className="ec-wb-chat-tech">
            <summary>{t('runConversation.technicalDetails', locale)}</summary>
            <pre>{[entry.errorCode ? `errorCode: ${entry.errorCode}` : '', entry.detail].filter(Boolean).join('\n')}</pre>
          </details>
        </div>
      </div>
    )
  }
  // artifact：只露名称与大小；候选（未生效）标注保留，绝不改标为已放行。
  return (
    <div className="ec-wb-chat-row">
      <div className="ec-wb-chat-file">
        <span aria-hidden="true">📄</span>
        <span>{entry.text}</span>
        {entry.candidate ? <span className="ec-wb-badge" data-tone="warn">{t('runConversation.candidate', locale)}</span> : null}
      </div>
    </div>
  )
}

export function RunConversationView({ api, workId, runId, readOnly, projected, modelSelectionId, token, onContinued, onRetry }: {
  api: WorkbenchApi
  workId: string
  runId: string
  /** No associated session: the record renders without a session anchor; follow-ups still allowed. */
  readOnly: boolean
  /** Anchored run shown as a run conversation projection (runs in an execution domain). */
  projected: boolean
  /** Frozen run model or catalog default; empty means no model available (send is refused). */
  modelSelectionId: string
  /** Console refresh token (SSE / poll ticks re-read the durable projection). */
  token: number
  /** A follow-up run was created with source 'chat' — switch to that run's conversation. */
  onContinued(runId: string): void
  /** Prominent retry for failed/unknown runs (header keeps its own entry point too). */
  onRetry?: () => void
}) {
  const { locale } = usePreferences()
  const [conversation, setConversation] = useState<RunConversation | null>(null)
  const [error, setError] = useState('')
  const [reloadToken, setReloadToken] = useState(0)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [sendError, setSendError] = useState('')
  /** The scrollable section itself; the projection renders inside it. */
  const sectionRef = useRef<HTMLElement | null>(null)
  /** Item count of the previous render: first load is detected by "was empty". */
  const itemCountRef = useRef(0)

  useEffect(() => {
    setConversation(null)
    setError('')
    setText('')
    setSendError('')
    setBusy(false)
  }, [runId])

  useEffect(() => {
    let live = true
    setError('')
    void (async () => {
      try {
        // Durable projection plus (until the control plane projects them itself) the live
        // activity window from runDetail; a runDetail failure never breaks the projection.
        const result = await loadRunConversationWithActivities(api, workId, runId)
        if (!live) return
        setConversation(result)
      } catch (reason) {
        if (!live) return
        setConversation(null)
        // CR-01：座位持有原文，渲染时人话 + 折叠技术详情（路径脱敏）。
        setError(errorDetail(reason))
      }
    })()
    return () => { live = false }
  }, [api, workId, runId, token, reloadToken])

  // 新活动到达时把会话流滚到最新一条：首次加载（上一渲染还是空）总是滚到底；之后只有
  // 用户本来贴近底部（距底 ≤120px）才跟随——向上翻阅历史时不强拉（2026-12-22）。
  useEffect(() => {
    const node = sectionRef.current
    const count = runConversationSections(conversation).items.length
    const firstLoad = itemCountRef.current === 0 && count > 0
    itemCountRef.current = count
    if (!node || count === 0) return
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    if (!firstLoad && distance > 120) return
    node.scrollTop = node.scrollHeight
  }, [conversation])

  const send = async () => {
    if (busy) return
    if (!text.trim()) { setSendError(t('runConversation.inputRequired', locale)); return }
    if (!modelSelectionId) { setSendError(t('runConversation.modelRequired', locale)); return }
    setBusy(true)
    setSendError('')
    try {
      const run = await api.createRun(workId, chatContinueRunRequest(text, modelSelectionId))
      setText('')
      onContinued(run.runId)
    } catch (reason) {
      // CR-01：座位持有原文，渲染时人话 + 折叠技术详情（路径脱敏）。
      setSendError(errorDetail(reason))
    } finally {
      setBusy(false)
    }
  }

  const view = runConversationSections(conversation)
  const entries = chatStream(view.items, locale)
  const lastIsFailure = entries[entries.length - 1]?.kind === 'failure'
  return (
    <section
      ref={sectionRef}
      className="ec-wb-card ec-wb-run-conversation"
      aria-label={t('runConversation.title', locale)}
      data-run-conversation={runId}
      style={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto' }}
    >
      <div className="ec-wb-card-head">
        <h3>{t('runConversation.title', locale)} · {runId.slice(0, 8)}</h3>
        {projected ? <span className="ec-wb-badge" data-tone="muted">{t('runConversation.neutralBadge', locale)}</span> : null}
      </div>
      {error
        ? (
          <div>
            <p className="ec-wb-error-text" role="alert">
              {t('runConversation.loadError', locale).replace('{message}', friendlyFromDetail(error))}
              {error
                ? (
                  <details className="ec-wb-chat-tech">
                    <summary>{t('runConversation.technicalDetails', locale)}</summary>
                    <pre>{redactLocalPaths(error, locale)}</pre>
                  </details>
                )
                : null}
            </p>
            <button type="button" className="ec-wb-button" onClick={() => setReloadToken((value) => value + 1)}>
              {t('runConversation.retry', locale)}
            </button>
          </div>
        )
        : conversation === null
          ? <p className="ec-wb-muted" role="status">{t('runConversation.loading', locale)}</p>
          : entries.length === 0
            ? <p className="ec-wb-empty" role="status">{t('runConversation.empty', locale)}</p>
            : (
              <div className="ec-wb-chat-stream" data-testid="run-chat-stream">
                {entries.map((entry) => <ChatEntryView key={entry.seq} entry={entry} locale={locale} />)}
                {lastIsFailure && onRetry
                  ? (
                    <div className="ec-wb-chat-row">
                      <button type="button" className="ec-wb-button ec-wb-primary" onClick={onRetry}>
                        {t('runConversation.retryRun', locale)}
                      </button>
                    </div>
                  )
                  : null}
              </div>
            )}
      {!error
        ? (
          <div className="ec-wb-form-actions">
            <textarea
              className="ec-wb-textarea"
              rows={2}
              aria-label={t('runConversation.inputLabel', locale)}
              value={text}
              maxLength={10_000}
              disabled={busy}
              placeholder={t('runConversation.inputPlaceholder', locale)}
              onChange={(event) => setText(event.target.value)}
            />
            <button type="button" className="ec-wb-button ec-wb-primary" disabled={busy} onClick={() => void send()}>
              {busy ? t('runConversation.sending', locale) : t('runConversation.send', locale)}
            </button>
            <p className="ec-wb-muted">{t('runConversation.continueHint', locale)}</p>
          </div>
        )
        : null}
      {sendError
        ? (
          <p className="ec-wb-error-text" role="alert">
            {t('runConversation.sendError', locale).replace('{message}', friendlyFromDetail(sendError))}
            <details className="ec-wb-chat-tech">
              <summary>{t('runConversation.technicalDetails', locale)}</summary>
              <pre>{redactLocalPaths(sendError, locale)}</pre>
            </details>
          </p>
        )
        : null}
    </section>
  )
}

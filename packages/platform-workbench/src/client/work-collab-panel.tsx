/** 「工作协作」面板：分派负责人、编辑标题与目标、发表评论。
 *
 *  数据只走 `WorkbenchApi.getWork` / `assignWork` / `updateWork` / `workComments` /
 *  `addWorkComment`；每次写操作都带读取时的修订号，服务端回 WORK_REVISION_STALE 时提示
 *  「已被他人修改，已刷新」并重读，绝不把过期修订号的写入画成成功。读取失败保留失败态。
 *  状态归并（修订号、负责人、评论顺序）全在文件顶部的纯函数里，组件只做请求与呈现。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText, PlatformApiError, type WorkbenchApi, type WorkbenchItem, type WorkCommentView, type WorkShareScope } from '../api.js'
import { formatDateTime, t, usePreferences, type Locale, type Preferences } from './i18n.js'

/** 共享范围与转交的新增文案：i18n 表不在本次改动范围，按页内 locale 就地双语。 */
const textOf = (locale: Locale, zh: string, en: string): string => (locale === 'zh-CN' ? zh : en)

/** 共享范围的可选值与默认值：与服务端封闭口径一致，默认 private。 */
const SHARE_SCOPES: readonly WorkShareScope[] = ['private', 'project', 'team']
const DEFAULT_SHARE_SCOPE: WorkShareScope = 'private'

/** 一次写操作的失败：过期修订号单独成态（界面重读并提示），其余错误原样显示原因。 */
export interface CollabWriteFailure {
  stale: boolean
  message: string
}

/** 判断写操作失败是否属于「修订号过期」：控制面码优先，409 只作为同一事实的兜底。 */
export function writeFailure(reason: unknown): CollabWriteFailure {
  const stale = reason instanceof PlatformApiError
    && (reason.code === 'WORK_REVISION_STALE' || reason.status === 409)
  return { stale, message: errorText(reason) }
}

/** 本地修订号：只有读取真的报告了整数修订号才可用，缺失时不假设 0。 */
export function revisionOf(work: WorkbenchItem | null): number | null {
  const revision = work?.revision
  return typeof revision === 'number' && Number.isInteger(revision) && revision >= 0 ? revision : null
}

/** 用写操作的响应合并本地工作对象：响应没报告的字段保留原值，`assignee: null` 是明确清空。 */
export function mergeWork(previous: WorkbenchItem | null, next: WorkbenchItem): WorkbenchItem {
  if (previous === null || previous.workId !== next.workId) return next
  return {
    ...previous,
    ...next,
    goal: next.goal ?? previous.goal,
    assignee: next.assignee === undefined ? previous.assignee : next.assignee,
    revision: next.revision ?? previous.revision,
  }
}

/** 一条评论的呈现事实：已编辑 / 已撤回各自成态，撤回的评论仍保留在历史里。 */
export interface CommentRow {
  commentId: string
  authorId: string
  text: string
  createdAt: string
  edited: boolean
  withdrawn: boolean
}

/** 评论列表 → 呈现行；报文顺序即服务端的发表时间升序，这里不重排。 */
export function commentRows(items: readonly WorkCommentView[]): CommentRow[] {
  return items.map((item) => ({
    commentId: item.commentId,
    authorId: item.authorId,
    text: item.text,
    createdAt: item.createdAt,
    edited: Boolean(item.editedAt),
    withdrawn: Boolean(item.withdrawnAt),
  }))
}

/** 发表成功后并入本地列表：按 commentId 去重，再按发表时间升序，重复的响应不重复显示。 */
export function appendComment(items: readonly WorkCommentView[], comment: WorkCommentView): WorkCommentView[] {
  const merged = [...items.filter((item) => item.commentId !== comment.commentId), comment]
  return merged.sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))
}

/** 标题与目标的行内编辑草稿；空串表示「未记录」，不是 null。 */
export interface WorkEditDraft {
  title: string
  goal: string
}

/** 从工作对象取编辑草稿：缺失的标题与目标都按空串进入输入框。 */
export function workEditDraft(work: WorkbenchItem): WorkEditDraft {
  return { title: work.title, goal: work.goal ?? '' }
}

/** 组装 PATCH 体：只带真的变了的字段；修订号未知、标题为空或没有改动时返回 null。 */
export function editRequest(
  work: WorkbenchItem,
  draft: WorkEditDraft,
): { title?: string; goal?: string | null; expectedRevision: number } | null {
  const revision = revisionOf(work)
  const title = draft.title.trim()
  if (revision === null || title === '') return null
  const goal = draft.goal.trim()
  const originalGoal = (work.goal ?? '').trim()
  const request: { title?: string; goal?: string | null; expectedRevision: number } = { expectedRevision: revision }
  if (title !== work.title) request.title = title
  if (goal !== originalGoal) request.goal = goal === '' ? null : goal
  return request.title === undefined && request.goal === undefined ? null : request
}

/** 组装分派体：输入去空白，空串是明确的「清空负责人」，与「未填写」不混同。 */
export function assignRequest(value: string, revision: number): { assignee: string | null; expectedRevision: number } {
  const assignee = value.trim()
  return { assignee: assignee === '' ? null : assignee, expectedRevision: revision }
}

/** 负责人行：当前负责人或「未分派」，输入框与分派、清空两个动作。 */
function AssigneeRow({ work, locale, busy, disabled, input, onInput, onSubmit }: {
  work: WorkbenchItem
  locale: Locale
  busy: boolean
  disabled: boolean
  input: string
  onInput(value: string): void
  onSubmit(value: string): void
}) {
  const assignee = work.assignee ?? null
  return (
    <div className="ec-wb-row" data-testid="ec-wb-collab-assignee">
      <span className="ec-wb-row-main">
        <small className="ec-wb-muted">
          {t('panel.collab.assignee', locale).replace('{assignee}', assignee ?? t('panel.collab.unassigned', locale))}
        </small>
      </span>
      <span className="ec-wb-row-actions">
        <input className="ec-wb-input" value={input} disabled={disabled || busy}
          aria-label={t('panel.collab.assigneeInputLabel', locale)} placeholder={t('panel.collab.assigneePlaceholder', locale)}
          data-testid="ec-wb-collab-assignee-input"
          onChange={(event) => onInput(event.target.value)} />
        <button type="button" className="ec-wb-button" disabled={disabled || busy}
          data-testid="ec-wb-collab-assign"
          onClick={() => onSubmit(input)}>
          {busy ? t('panel.collab.assigning', locale) : t('panel.collab.assign', locale)}
        </button>
        <button type="button" className="ec-wb-button" disabled={disabled || busy || assignee === null}
          data-testid="ec-wb-collab-clear-assignee"
          onClick={() => onSubmit('')}>
          {t('panel.collab.clearAssignee', locale)}
        </button>
      </span>
    </div>
  )
}

/** 共享范围与转交：范围下拉 + 保存，转交输入 + 按钮；两者都带读取时的修订号。 */
function ShareTransferBlock({ scope, locale, busy, disabled, transferInput, onScope, onShare, onTransferInput, onTransfer }: {
  scope: WorkShareScope | null
  locale: Locale
  busy: '' | 'share' | 'transfer'
  disabled: boolean
  transferInput: string
  onScope(value: WorkShareScope): void
  onShare(): void
  onTransferInput(value: string): void
  onTransfer(): void
}) {
  return (
    <div data-testid="ec-wb-collab-sharing">
      <div className="ec-wb-row" data-testid="ec-wb-collab-share">
        <span className="ec-wb-row-main">
          <small className="ec-wb-muted">
            {textOf(locale, '共享范围', 'Sharing scope')}：{scope ?? DEFAULT_SHARE_SCOPE}
          </small>
        </span>
        <span className="ec-wb-row-actions">
          <select className="ec-wb-input" value={scope ?? DEFAULT_SHARE_SCOPE} disabled={disabled || busy !== ''}
            aria-label={textOf(locale, '共享范围', 'Sharing scope')} data-testid="ec-wb-collab-share-scope"
            onChange={(event) => onScope(event.target.value as WorkShareScope)}>
            {SHARE_SCOPES.map((value) => (
              <option key={value} value={value}>
                {textOf(locale, value === 'private' ? '仅负责人' : value === 'project' ? '项目内' : '团队内',
                  value === 'private' ? 'Owner only' : value === 'project' ? 'Project' : 'Team')}
              </option>
            ))}
          </select>
          <button type="button" className="ec-wb-button" disabled={disabled || busy !== ''}
            data-testid="ec-wb-collab-share-save" onClick={onShare}>
            {busy === 'share' ? textOf(locale, '保存中…', 'Saving…') : textOf(locale, '保存范围', 'Save scope')}
          </button>
        </span>
      </div>
      <div className="ec-wb-row" data-testid="ec-wb-collab-transfer">
        <span className="ec-wb-row-main">
          <small className="ec-wb-muted">{textOf(locale, '转交给', 'Transfer to')}</small>
        </span>
        <span className="ec-wb-row-actions">
          <input className="ec-wb-input" value={transferInput} disabled={disabled || busy !== ''}
            aria-label={textOf(locale, '新负责人标识', 'New owner identifier')}
            data-testid="ec-wb-collab-transfer-input"
            onChange={(event) => onTransferInput(event.target.value)} />
          <button type="button" className="ec-wb-button" disabled={disabled || busy !== ''}
            data-testid="ec-wb-collab-transfer-submit" onClick={onTransfer}>
            {busy === 'transfer' ? textOf(locale, '转交中…', 'Transferring…') : textOf(locale, '转交', 'Transfer')}
          </button>
        </span>
      </div>
    </div>
  )
}

/** 标题与目标的编辑区：未编辑时只显示事实，编辑时两个输入框与保存、取消。 */
function EditBlock({ work, locale, draft, busy, disabled, onDraft, onSave, onCancel, onStart }: {
  work: WorkbenchItem
  locale: Locale
  draft: WorkEditDraft | null
  busy: boolean
  disabled: boolean
  onDraft(patch: Partial<WorkEditDraft>): void
  onSave(): void
  onCancel(): void
  onStart(): void
}) {
  if (draft === null) {
    return (
      <div className="ec-wb-row" data-testid="ec-wb-collab-summary">
        <span className="ec-wb-row-main">
          <small className="ec-wb-muted">{work.title}</small>
          {/* 目标是内部长任务书，可能数千字：限 4 行折叠，完整内容经「编辑标题与目标」可看。 */}
          <small className="ec-wb-muted ec-wb-collab-goal-text">{work.goal ?? t('panel.collab.goalEmpty', locale)}</small>
        </span>
        <span className="ec-wb-row-actions">
          <button type="button" className="ec-wb-button" disabled={disabled}
            data-testid="ec-wb-collab-edit" onClick={onStart}>
            {t('panel.collab.edit', locale)}
          </button>
        </span>
      </div>
    )
  }
  return (
    <div data-testid="ec-wb-collab-edit-form">
      <p className="ec-wb-field-label">{t('panel.collab.titleLabel', locale)}</p>
      <input className="ec-wb-input" value={draft.title} disabled={busy} aria-label={t('panel.collab.titleLabel', locale)}
        data-testid="ec-wb-collab-title" onChange={(event) => onDraft({ title: event.target.value })} />
      <p className="ec-wb-field-label">{t('panel.collab.goalLabel', locale)}</p>
      <textarea className="ec-wb-textarea" value={draft.goal} disabled={busy} rows={2}
        aria-label={t('panel.collab.goalLabel', locale)} data-testid="ec-wb-collab-goal"
        onChange={(event) => onDraft({ goal: event.target.value })} />
      <div className="ec-wb-form-actions">
        <button type="button" className="ec-wb-button ec-wb-primary" disabled={busy}
          data-testid="ec-wb-collab-save" onClick={onSave}>
          {busy ? t('panel.collab.saving', locale) : t('panel.collab.save', locale)}
        </button>
        <button type="button" className="ec-wb-button" disabled={busy}
          data-testid="ec-wb-collab-cancel" onClick={onCancel}>
          {t('panel.collab.cancelEdit', locale)}
        </button>
      </div>
    </div>
  )
}

/** 评论列表：作者、时间、正文；已编辑与已撤回各自标注，撤回的整行淡化。 */
function CommentList({ items, locale, preferences }: {
  items: readonly WorkCommentView[]
  locale: Locale
  preferences: Preferences
}) {
  if (items.length === 0) return <p className="ec-wb-muted">{t('panel.collab.commentsEmpty', locale)}</p>
  return (
    <div data-testid="ec-wb-collab-comments">
      {commentRows(items).map((row) => (
        <div key={row.commentId} className="ec-wb-row"
          data-testid="ec-wb-collab-comment" style={row.withdrawn ? { opacity: 0.55 } : undefined}>
          <span className="ec-wb-row-main">
            <small className="ec-wb-muted">
              {t('panel.collab.commentMeta', locale)
                .replace('{author}', row.authorId)
                .replace('{at}', formatDateTime(row.createdAt, preferences))}
              {row.edited ? ` · ${t('panel.collab.commentEdited', locale)}` : ''}
              {row.withdrawn ? ` · ${t('panel.collab.commentWithdrawn', locale)}` : ''}
            </small>
            <small className="ec-wb-muted">{row.text}</small>
          </span>
        </div>
      ))}
    </div>
  )
}

/** 发表框：一个多行输入与发表按钮；空内容不提交。 */
function CommentComposer({ locale, busy, value, onInput, onSubmit }: {
  locale: Locale
  busy: boolean
  value: string
  onInput(next: string): void
  onSubmit(): void
}) {
  return (
    <div data-testid="ec-wb-collab-comment-form">
      <p className="ec-wb-field-label">{t('panel.collab.commentInputLabel', locale)}</p>
      <textarea className="ec-wb-textarea" value={value} disabled={busy} rows={2}
        aria-label={t('panel.collab.commentInputLabel', locale)} placeholder={t('panel.collab.commentPlaceholder', locale)}
        data-testid="ec-wb-collab-comment-input" onChange={(event) => onInput(event.target.value)} />
      <div className="ec-wb-form-actions">
        <button type="button" className="ec-wb-button ec-wb-primary" disabled={busy}
          data-testid="ec-wb-collab-comment-submit" onClick={onSubmit}>
          {busy ? t('panel.collab.commentSubmitting', locale) : t('panel.collab.commentSubmit', locale)}
        </button>
      </div>
    </div>
  )
}

/** 工作对象的读取：token 变化时重读；失败只记录原因，不保留旧对象冒充本次事实。
 *  W-04：请求带序号守卫——workId 切换后旧响应一律丢弃并清空状态，不得跨工作覆盖。 */
function useWorkRead(api: WorkbenchApi, workId: string, token: number) {
  const [work, setWork] = useState<WorkbenchItem | null>(null)
  const [error, setError] = useState('')
  const seqRef = useRef(0)
  const reload = useCallback(async () => {
    const seq = ++seqRef.current
    setError('')
    try {
      const loaded = await api.getWork(workId)
      if (seqRef.current !== seq) return
      setWork((previous) => mergeWork(previous !== null && previous.workId === workId ? previous : null, loaded))
    } catch (reason) {
      if (seqRef.current !== seq) return
      setError(errorText(reason))
    }
  }, [api, workId])
  useEffect(() => {
    setWork(null)
    setError('')
    void reload()
  }, [reload, token])
  return { work, error, reload, merge: setWork }
}

/** 评论的读取：与工作对象分开，评论读不到不遮挡分派与编辑；过期响应同样按序号丢弃。 */
function useCommentsRead(api: WorkbenchApi, workId: string, token: number) {
  const [items, setItems] = useState<WorkCommentView[] | null>(null)
  const [error, setError] = useState('')
  const seqRef = useRef(0)
  const reload = useCallback(async () => {
    const seq = ++seqRef.current
    setError('')
    try {
      const page = await api.workComments(workId)
      if (seqRef.current !== seq) return
      setItems(page.items)
    } catch (reason) {
      if (seqRef.current !== seq) return
      setError(errorText(reason))
    }
  }, [api, workId])
  useEffect(() => {
    setItems(null)
    setError('')
    void reload()
  }, [reload, token])
  return { items, error, reload, append: setItems }
}

/** 共享范围的读取：与工作对象分开；读不到时退回默认 private，不让选择框冒充服务端事实。
 *  W-04：A 工作的范围晚到不得落到 B 上——否则 submitShare 会把 A 的范围写到 B。 */
function useShareRead(api: WorkbenchApi, workId: string, token: number) {
  const [scope, setScope] = useState<WorkShareScope | null>(null)
  const [error, setError] = useState('')
  const seqRef = useRef(0)
  const reload = useCallback(async () => {
    const seq = ++seqRef.current
    setError('')
    try {
      const view = await api.workShareScope(workId)
      if (seqRef.current !== seq) return
      setScope(view.scope)
    } catch (reason) {
      if (seqRef.current !== seq) return
      setError(errorText(reason))
    }
  }, [api, workId])
  useEffect(() => {
    setScope(null)
    setError('')
    void reload()
  }, [reload, token])
  return { scope, error, reload, setScope }
}

/** 写操作的统一收口：忙态、成功提示、失败原因各自成态；过期修订号交给 onStale 重读。 */
function useWorkWrite({ locale, onStale }: { locale: Locale; onStale(): Promise<void> }) {
  const [busy, setBusy] = useState<'' | 'assign' | 'edit' | 'comment' | 'share' | 'transfer'>('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const run = useCallback(async <T,>(
    kind: 'assign' | 'edit' | 'comment' | 'share' | 'transfer',
    task: () => Promise<T>,
    accept: (value: T) => void,
    done: string,
  ): Promise<boolean> => {
    setBusy(kind)
    setError('')
    setNotice('')
    try {
      accept(await task())
      setNotice(done)
      return true
    } catch (reason) {
      const failure = writeFailure(reason)
      if (failure.stale) {
        setNotice(t('panel.collab.stale', locale))
        await onStale()
      } else {
        setError(failure.message)
      }
      return false
    } finally {
      setBusy('')
    }
  }, [locale, onStale])
  return { busy, notice, error, setError, setNotice, run }
}

/** 工作协作面板：读取工作对象与评论，三类写操作共用一套忙态、提示与过期重读。 */
export function WorkCollabPanel({ api, workId, token, onChanged }: {
  api: WorkbenchApi
  workId: string
  token: number
  onChanged?(): void
}) {
  const preferences = usePreferences()
  const { locale } = preferences
  const workRead = useWorkRead(api, workId, token)
  const commentsRead = useCommentsRead(api, workId, token)
  const shareRead = useShareRead(api, workId, token)
  const write = useWorkWrite({
    locale,
    onStale: async () => { await Promise.all([workRead.reload(), commentsRead.reload(), shareRead.reload()]) },
  })
  const [draft, setDraft] = useState<WorkEditDraft | null>(null)
  const [assigneeInput, setAssigneeInput] = useState('')
  const [commentText, setCommentText] = useState('')
  const [transferInput, setTransferInput] = useState('')
  // 换工作就丢掉上一个工作的草稿与提示，避免把 A 的编辑内容带到 B；只随 workId 触发。
  useEffect(() => {
    setDraft(null)
    setAssigneeInput('')
    setCommentText('')
    setTransferInput('')
    write.setNotice('')
    write.setError('')
  }, [workId])

  const work = workRead.work
  const revision = revisionOf(work)
  const disabled = revision === null
  const acceptWork = (updated: WorkbenchItem) => { workRead.merge((previous) => mergeWork(previous, updated)); onChanged?.() }

  const submitAssignee = (value: string) => {
    if (revision === null) return
    const done = value.trim() === '' ? t('panel.collab.cleared', locale) : t('panel.collab.assignDone', locale)
    void write.run('assign', () => api.assignWork(workId, assignRequest(value, revision)), acceptWork, done)
      .then((ok) => { if (ok) setAssigneeInput('') })
  }

  const submitShare = () => {
    if (revision === null || shareRead.scope === null) return
    void write.run(
      'share',
      () => api.shareWork(workId, { scope: shareRead.scope as WorkShareScope, expectedRevision: revision }),
      (view) => shareRead.setScope(view.scope),
      textOf(locale, '共享范围已保存。', 'Sharing scope saved.'),
    )
  }

  const submitTransfer = () => {
    if (revision === null) return
    const target = transferInput.trim()
    if (target === '') { write.setError(textOf(locale, '请输入新负责人标识。', 'Enter a new owner identifier.')); return }
    void write.run(
      'transfer',
      () => api.transferWork(workId, { toActor: target, expectedRevision: revision }),
      acceptWork,
      textOf(locale, '已转交。', 'Transferred.'),
    ).then((ok) => { if (ok) setTransferInput('') })
  }

  const saveEdit = () => {
    if (work === null || draft === null) return
    if (draft.title.trim() === '') { write.setError(t('panel.collab.titleRequired', locale)); return }
    const request = editRequest(work, draft)
    if (request === null) { write.setNotice(t('panel.collab.noChange', locale)); return }
    void write.run('edit', () => api.updateWork(work.workId, request), acceptWork, t('panel.collab.saved', locale))
      .then((ok) => { if (ok) setDraft(null) })
  }

  const submitComment = () => {
    const text = commentText.trim()
    if (text === '') { write.setError(t('panel.collab.commentEmpty', locale)); return }
    void write.run(
      'comment',
      () => api.addWorkComment(workId, revision === null ? { text } : { text, expectedRevision: revision }),
      (comment) => { commentsRead.append((previous) => appendComment(previous ?? [], comment)); onChanged?.() },
      t('panel.collab.commentPosted', locale),
    ).then((ok) => { if (ok) setCommentText('') })
  }

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-collab" data-testid="ec-wb-collab-panel">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-collab">{t('panel.collab.title', locale)}</h2>
        {work === null && !workRead.error ? <span className="ec-wb-badge">…</span> : null}
      </div>
      {workRead.error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.collab.error', locale).replace('{message}', workRead.error)}</p>
        : work === null
          ? <p className="ec-wb-muted">…</p>
          : (
            <>
              <p className="ec-wb-muted" data-testid="ec-wb-collab-revision">
                {revision === null
                  ? t('panel.collab.revisionUnknown', locale)
                  : t('panel.collab.revision', locale).replace('{revision}', String(revision))}
              </p>
              <AssigneeRow work={work} locale={locale} busy={write.busy === 'assign'} disabled={disabled}
                input={assigneeInput} onInput={setAssigneeInput} onSubmit={submitAssignee} />
              <ShareTransferBlock scope={shareRead.scope} locale={locale}
                busy={write.busy === 'share' || write.busy === 'transfer' ? write.busy : ''}
                disabled={disabled} transferInput={transferInput}
                onScope={(value) => shareRead.setScope(value)} onShare={submitShare}
                onTransferInput={setTransferInput} onTransfer={submitTransfer} />
              <EditBlock work={work} locale={locale} draft={draft} busy={write.busy === 'edit'} disabled={disabled}
                onStart={() => { setDraft(workEditDraft(work)); write.setNotice(''); write.setError('') }}
                onDraft={(patch) => setDraft((previous) => (previous === null ? previous : { ...previous, ...patch }))}
                onCancel={() => setDraft(null)} onSave={saveEdit} />
              <p className="ec-wb-field-label">{t('panel.collab.comments', locale)}</p>
              {commentsRead.error
                ? <p className="ec-wb-error-text" role="alert">{t('panel.collab.commentsError', locale).replace('{message}', commentsRead.error)}</p>
                : commentsRead.items === null
                  ? <p className="ec-wb-muted">…</p>
                  : <CommentList items={commentsRead.items} locale={locale} preferences={preferences} />}
              <CommentComposer locale={locale} busy={write.busy === 'comment'}
                value={commentText} onInput={setCommentText} onSubmit={submitComment} />
            </>
          )}
      {write.notice ? <p className="ec-wb-muted" role="status" data-testid="ec-wb-collab-notice">{write.notice}</p> : null}
      {write.error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.collab.writeError', locale).replace('{message}', write.error)}</p>
        : null}
    </section>
  )
}

/** WP-14「问题」面板：按工作读取问题清单，逐条展示归类、归属、档位与答复历史，并可提交回答。
 *
 *  读取只走 `WorkbenchApi.issues`（E7），回答只走 `answerRunFinding`（发现项回答路由）；责任人
 *  只取视图模型 `classifyIssue` 的归类结果，类别与档位原样展示不改写。「只看 A1 待办」的口径
 *  完全复用 `humanTodoEntries`，不另立判定。提交带读取时的修订号；修订号过期由服务端拒绝，
 *  界面只提示刷新，绝不覆盖他人回答。
 */
import { useCallback, useEffect, useState } from 'react'
import { PlatformApiError, type WorkbenchApi } from '../api.js'
import {
  answerRevisionOf,
  classifyIssue,
  humanTodoEntries,
  type IssueAnswerRecord,
  type IssueCategory,
  type WorkbenchIssue,
} from '../view-models/issues.js'
import { t, usePreferences, type CopyKey, type Locale } from './i18n.js'

/** 问题类别 → 文案键；四类固定（WB-02），未知取值不会出现。 */
const CATEGORY_KEYS: Record<IssueCategory, CopyKey> = {
  'clarification': 'panel.issues.category.clarification',
  'native-authorization': 'panel.issues.category.native-authorization',
  'environment-failure': 'panel.issues.category.environment-failure',
  'business-review': 'panel.issues.category.business-review',
}

/** 发现项的业务键：控制面条目 id 形如 `<runId>:<finding.key>`，绑运行则剥掉前缀。
 *  条目合同没有单独的 key 字段，这里只做不猜测的还原。 */
export function issueKeyOf(issue: WorkbenchIssue): string {
  const prefix = issue.runId === undefined ? '' : `${issue.runId}:`
  return prefix !== '' && issue.id.startsWith(prefix) ? issue.id.slice(prefix.length) : issue.id
}

/** 提交失败的文案键：修订号过期单独成文案，其余一律通用失败文案（原因附在消息里）。 */
export function answerFailureKey(reason: unknown): CopyKey {
  return reason instanceof PlatformApiError && reason.code === 'ISSUE_REVISION_STALE'
    ? 'panel.issues.answerStale'
    : 'panel.issues.answerFailed'
}

/** 「只看 A1 待办」的过滤：口径取 `humanTodoEntries`，不在这里重复判定类别与档位。 */
export function todoOnlyIssues(issues: readonly WorkbenchIssue[], todoOnly: boolean): readonly WorkbenchIssue[] {
  if (!todoOnly) return issues
  const todo = new Set(humanTodoEntries(issues).map((issue) => issue.id))
  return issues.filter((issue) => todo.has(issue.id))
}

/** 一条问题的头行：类别 · 责任人（责任人只取 classifyIssue 的归类结果，显式 assignee 优先）。 */
const issueHeadline = (issue: WorkbenchIssue, locale: Locale): string => {
  const classification = classifyIssue(issue)
  return `${t(CATEGORY_KEYS[issue.category], locale)} · ${t('panel.issues.ownerLine', locale).replace('{owner}', classification.owner)}`
}

/** 归类事实行：业务键 · 是否登记声明 · 归属方 · 负责人；控制面没给的字段不编造。 */
const issueFacts = (issue: WorkbenchIssue, locale: Locale): string => {
  const parts = [t('panel.issues.key', locale).replace('{key}', issueKeyOf(issue))]
  if (typeof issue.declared === 'boolean') {
    parts.push(issue.declared ? t('panel.issues.declared', locale) : t('panel.issues.undeclared', locale))
  }
  if (issue.owningSide !== undefined) {
    parts.push(t('panel.issues.owningSide', locale).replace('{side}', issue.owningSide))
  }
  parts.push(t('panel.issues.assignee', locale).replace('{assignee}', classifyIssue(issue).owner))
  return parts.join(' · ')
}

/** 来源行：来源运行与修订；未绑运行的条目只显示修订号，不编造运行 id。 */
const issueMeta = (issue: WorkbenchIssue, locale: Locale): string =>
  issue.runId === undefined
    ? t('panel.issues.metaNoRun', locale).replace('{revision}', String(issue.revision))
    : t('panel.issues.metaLine', locale).replace('{runId}', issue.runId).replace('{revision}', String(issue.revision))

/** 一条答复：带它所回答的修订号，按答复历史顺序原样列出。 */
const answerLine = (answer: IssueAnswerRecord, locale: Locale): string =>
  t('panel.issues.answerLine', locale)
    .replace('{revision}', String(answerRevisionOf(answer)))
    .replace('{answer}', answer.answer)

/** 一次提交失败：文案键与原始原因分开存，渲染时再代入。 */
interface AnswerFailure {
  key: CopyKey
  message: string
}

/** 问题面板：按 workId 过滤读取，token 变化时重读；提交成功用返回条目就地替换并重读清单。 */
export function IssuesPanel({ api, workId, token }: { api: WorkbenchApi; workId: string; token: number }) {
  const { locale } = usePreferences()
  const [loaded, setLoaded] = useState<{ workId: string; items: readonly WorkbenchIssue[] } | null>(null)
  const [error, setError] = useState('')
  const [todoOnly, setTodoOnly] = useState(false)
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({})
  const [busy, setBusy] = useState('')
  const [failures, setFailures] = useState<Readonly<Record<string, AnswerFailure>>>({})

  const load = useCallback(async () => {
    setError('')
    try {
      const result = await api.issues({ workId })
      setLoaded({ workId, items: result.items })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [api, workId])
  useEffect(() => { void load() }, [load, token])

  const items = loaded !== null && loaded.workId === workId ? loaded.items : null
  const visible = items === null ? null : todoOnlyIssues(items, todoOnly)

  /** 提交一条回答：空回答不提交；成功用返回条目替换本地状态，再走既有的 load 重读。 */
  const submitAnswer = async (issue: WorkbenchIssue) => {
    if (issue.runId === undefined) return
    const answer = (drafts[issue.id] ?? '').trim()
    if (answer === '') return
    setBusy(issue.id)
    setFailures((prev) => {
      const next = { ...prev }
      delete next[issue.id]
      return next
    })
    try {
      const updated = await api.answerRunFinding(issue.runId, issueKeyOf(issue), {
        answer,
        expectedRevision: issue.revision,
      })
      setLoaded((prev) => (prev === null || prev.workId !== workId
        ? prev
        : { workId: prev.workId, items: prev.items.map((item) => (item.id === updated.id ? updated : item)) }))
      setDrafts((prev) => ({ ...prev, [issue.id]: '' }))
      await load()
    } catch (reason) {
      setFailures((prev) => ({
        ...prev,
        [issue.id]: {
          key: answerFailureKey(reason),
          message: reason instanceof Error ? reason.message : String(reason),
        },
      }))
    } finally {
      setBusy('')
    }
  }

  return (
    <section className="ec-wb-card" aria-labelledby="ec-wb-issues" data-testid="issues-panel">
      <div className="ec-wb-card-head">
        <h2 id="ec-wb-issues">{t('panel.issues.title', locale)}</h2>
        {items === null && !error
          ? <span className="ec-wb-badge">…</span>
          : items !== null ? <span className="ec-wb-badge">{items.length}</span> : null}
      </div>
      {error
        ? <p className="ec-wb-error-text" role="alert">{t('panel.issues.error', locale).replace('{message}', error)}</p>
        : items === null
          ? <p className="ec-wb-muted">…</p>
          : (
            <>
              <label className="ec-wb-checkline">
                <input type="checkbox" checked={todoOnly} onChange={(event) => setTodoOnly(event.target.checked)} />
                {t('panel.issues.todoOnly', locale)}
              </label>
              {visible === null || visible.length === 0
                ? <p className="ec-wb-muted">{todoOnly ? t('panel.issues.todoOnlyEmpty', locale) : t('panel.issues.empty', locale)}</p>
                : visible.map((issue) => {
                  const failure = failures[issue.id]
                  return (
                    <div key={issue.id} className="ec-wb-row">
                      <span className="ec-wb-row-main">
                        <small className="ec-wb-muted">{issueHeadline(issue, locale)}</small>
                        <small className="ec-wb-muted">{issueFacts(issue, locale)}</small>
                        {issue.summary !== undefined ? <small className="ec-wb-muted">{issue.summary}</small> : null}
                        <small className="ec-wb-muted">{issueMeta(issue, locale)}</small>
                        {(issue.answers ?? []).map((answer) => (
                          <small key={answerRevisionOf(answer)} className="ec-wb-muted">{answerLine(answer, locale)}</small>
                        ))}
                        {issue.runId === undefined
                          ? <small className="ec-wb-muted">{t('panel.issues.answerUnbound', locale)}</small>
                          : (
                            <span className="ec-wb-row-actions">
                              <input className="ec-wb-input" value={drafts[issue.id] ?? ''}
                                aria-label={t('panel.issues.answerInputLabel', locale).replace('{key}', issueKeyOf(issue))}
                                onChange={(event) => setDrafts((prev) => ({ ...prev, [issue.id]: event.target.value }))} />
                              <button type="button" className="ec-wb-button" disabled={busy !== ''}
                                onClick={() => void submitAnswer(issue)}>
                                {busy === issue.id
                                  ? t('panel.issues.answerSubmitting', locale)
                                  : t('panel.issues.answerSubmit', locale)}
                              </button>
                            </span>
                          )}
                        {failure !== undefined
                          ? (
                            <small className="ec-wb-error-text" role="alert">
                              {t(failure.key, locale).replace('{message}', failure.message)}
                            </small>
                          )
                          : null}
                      </span>
                      {issue.tier !== undefined
                        ? <span className="ec-wb-badge">{t('panel.issues.tier', locale).replace('{tier}', issue.tier)}</span>
                        : null}
                    </div>
                  )
                })}
            </>
          )}
    </section>
  )
}

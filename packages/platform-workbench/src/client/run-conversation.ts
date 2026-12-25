/** Run conversation projection helpers (pure, unit-testable).
 *
 *  The run conversation is a projection of the durable run record: input/status/step/result/
 *  failure/artifact items from `GET /api/works/:workId/runs/:runId/conversation`. The central
 *  conversation target switches between the Work's live chat and one run's projection
 *  (`{ kind: 'run', workId, runId }`). Page launch and follow-up chat input both create runs
 *  through the same `createRun` contract (source only: 'page' | 'chat'; CR-04 removed the
 *  client-side continuesRunId pseudo contract).
 */
import type {
  CreateRunInput,
  RunActivity,
  RunAnchor,
  RunConversation,
  RunConversationArtifact,
  RunConversationItem,
  RunConversationItemKind,
  RunDetail,
  WorkbenchApi,
} from '../api.js'
import { runInput } from '../forms.js'
import { formatBytes } from '../reports.js'
import { goalTaskSummary } from '../view-models/run-overview.js'
import { t, type CopyKey, type Locale } from './i18n.js'

/** The center's conversation target. */
export type ConversationTarget =
  | { readonly kind: 'work'; readonly workId: string }
  | { readonly kind: 'run'; readonly workId: string; readonly runId: string }

export const workConversationTarget = (workId: string): ConversationTarget => ({ kind: 'work', workId })

export const runConversationTarget = (workId: string, runId: string): ConversationTarget => ({
  kind: 'run',
  workId,
  runId,
})

export const conversationTargetKey = (target: ConversationTarget): string =>
  target.kind === 'run' ? `run:${target.workId}:${target.runId}` : `work:${target.workId}`

export type RunCreationSource = 'page' | 'chat'

/**
 * Unified createRun payload: page launches carry `source: 'page'`; chat follow-ups carry
 * `source: 'chat'`. CR-04（2026-12-22 主控裁定）：客户端只声明发起来源这一事实，血缘/续跑
 * 关系由控制面落库——不再发送客户端假契约 continuesRunId。
 */
export function createRunRequest(
  input: unknown,
  modelSelectionId: string,
  source: RunCreationSource,
): CreateRunInput {
  return { input, modelSelectionId, source }
}

/** Page-launched run (RunLauncher / rerun): always source 'page'. */
export function pageRunRequest(input: unknown, modelSelectionId: string): CreateRunInput {
  return createRunRequest(input, modelSelectionId, 'page')
}

/** Follow-up input typed in a run conversation: source 'chat' — it creates a NEW run; the
 *  control plane owns any lineage, the client sends no in-place continuation field. */
export function chatContinueRunRequest(text: string, modelSelectionId: string): CreateRunInput {
  return createRunRequest(runInput(text), modelSelectionId, 'chat')
}

/** Whether the run is associated with a conversation session (anchor) at all. */
export function runConversationHasSession(conversation: Pick<RunConversation, 'anchor'> | null | undefined): boolean {
  return conversation?.anchor != null
}

/** Training-derived outputs stay candidates until accepted; never label them effective. */
export function conversationArtifactIsCandidate(artifact: RunConversationArtifact | null | undefined): boolean {
  if (!artifact) return false
  return artifact.candidate === true || String(artifact.state ?? '').toUpperCase() === 'CANDIDATE'
}

export const RUN_CONVERSATION_KINDS: readonly RunConversationItemKind[] = ['input', 'status', 'step', 'activity', 'result', 'failure', 'artifact']

/** Group items by kind while preserving record order; unknown kinds stay in `items` only. */
export function runConversationSections(conversation: RunConversation | null | undefined): {
  anchor: RunAnchor | null
  items: RunConversationItem[]
  kinds: Record<RunConversationItemKind, RunConversationItem[]>
} {
  const items = Array.isArray(conversation?.items) ? [...conversation.items] : []
  const kinds: Record<RunConversationItemKind, RunConversationItem[]> = {
    input: [],
    status: [],
    step: [],
    activity: [],
    result: [],
    failure: [],
    artifact: [],
  }
  for (const item of items) {
    if (item && typeof item.kind === 'string' && (RUN_CONVERSATION_KINDS as readonly string[]).includes(item.kind)) {
      kinds[item.kind as RunConversationItemKind].push(item)
    }
  }
  return { anchor: conversation?.anchor ?? null, items, kinds }
}

/** Merge the live activity window (`runDetail.activities`) into a projection whose items lack
 *  `kind: 'activity'`. Until the control plane projects activities itself (after its restart),
 *  the operator still sees reasoning/text/tool-call/tool-result live. Transient activities are
 *  appended after the durable items with contiguous seq; blank texts stay out; a projection that
 *  already carries activity items (server-side projection) is returned unchanged, so the two
 *  sources never duplicate. */
export function mergeRunActivities(
  conversation: RunConversation,
  activities: readonly RunActivity[] | undefined | null,
): RunConversation {
  if (!Array.isArray(activities) || activities.length === 0) return conversation
  if (conversation.items.some((item) => item?.kind === 'activity')) return conversation
  let seq = conversation.items.reduce(
    (max, item) => (typeof item?.seq === 'number' && Number.isFinite(item.seq) && item.seq > max ? item.seq : max),
    0,
  )
  const items = conversation.items.slice()
  for (const activity of activities) {
    const text = String(activity?.text ?? activity?.detail ?? '').slice(0, 4000)
    if (text.trim().length === 0) continue
    seq += 1
    items.push({ seq, kind: 'activity', status: activity?.kind, text })
  }
  return { ...conversation, items }
}

/** Duck-typed loader source: the real WorkbenchApi satisfies it; test fakes may omit runDetail. */
export type RunConversationSource = Pick<WorkbenchApi, 'runConversation'> & { runDetail?: WorkbenchApi['runDetail'] }

/** Load one run's durable conversation projection and enrich it with the live activity window.
 *  runDetail is optional (existence guard) and its failure is ignored on purpose: it only adds
 *  the transient activity items, so a failure never breaks the durable conversation view. */
export async function loadRunConversationWithActivities(
  api: RunConversationSource,
  workId: string,
  runId: string,
): Promise<RunConversation> {
  const conversation = await api.runConversation(workId, runId)
  if (typeof api.runDetail !== 'function') return conversation
  try {
    const detail: RunDetail = await api.runDetail(runId)
    return mergeRunActivities(conversation, detail?.activities)
  } catch {
    return conversation
  }
}

// ── Chat-first 会话流（2026-12-22 P0）──────────────────────────────────────────
// 投影条目不再原样渲染：内部字段（projectId、stepId/roleId、errorCode、原始 JSON）不进
// 主文本，只进显式展开的技术详情；input 只留任务摘要气泡；连续 tool 项合并成一条
// 「AI 工作过程」折叠条；status/step 用人话分隔。这里只做纯变换，渲染在
// run-conversation-view.tsx。

/** chat 流里的一条渲染单元。 */
export interface ChatStreamEntry {
  seq: number
  kind: 'user' | 'assistant' | 'tool' | 'divider' | 'failure' | 'artifact' | 'result'
  /** 主文本：人话摘要/气泡正文，不含内部字段。 */
  text: string
  /** 折叠的技术详情（工具 JSON、失败原文）；主文本里绝不出现。 */
  detail?: string
  errorCode?: string
  artifact?: RunConversationArtifact
  candidate?: boolean
  tone?: 'ok' | 'muted' | 'error'
  /** assistant 正文超长时折叠，点开看全文。 */
  long?: boolean
  /** 合并的 tool 条数。 */
  count?: number
}

/** 会话投影 status 值 → 人话文案键；未登记的值一律「运行状态更新」，不把内部码画进流里。 */
const CONVERSATION_STATUS_KEYS: Record<string, CopyKey> = {
  running: 'runConversation.status.running',
  queued: 'runConversation.status.queued',
  starting: 'runConversation.status.starting',
  succeeded: 'runConversation.status.succeeded',
  completed: 'runConversation.status.completed',
  failed: 'runConversation.status.failed',
  cancelled: 'runConversation.status.cancelled',
  canceled: 'runConversation.status.cancelled',
  unknown: 'runConversation.status.unknown',
  'not-started': 'runConversation.status.not-started',
}

/** status 条目的人话分隔文本。 */
export function conversationStatusText(status: unknown, locale: Locale): string {
  if (typeof status !== 'string' || status.trim() === '') return t('runConversation.statusUpdate', locale)
  const key = CONVERSATION_STATUS_KEYS[status.trim().toLowerCase()]
  return key ? t(key, locale) : t('runConversation.statusUpdate', locale)
}

/** 单行摘要：压平空白、限长；工具条与步骤分隔共用。 */
function flatLine(text: unknown, limit: number): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

/** 复验修复 1（2026-12-22）：assistant/tool/failure 原文可能携带本机绝对路径（真实页面
 *  曾把 `D:\project\...` 泄进推理气泡）。渲染给用户的文本一律把「盘符+分隔符」开头的本机
 *  路径替换成中性「工作区内路径」，不保留盘符/目录串；盘符前再有字母或数字（如 http://）
 *  不按路径处理，普通文本与代码片段不受影响。 */
export function redactLocalPaths(text: unknown, locale?: Locale): string {
  const raw = String(text ?? '')
  return raw.replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'`<>|,，。；;）)]+/g, t('redact.workspacePath', locale))
}

/** CR-01：input 条目 → user 气泡文本。真实投影里 text 常是 JSON.stringify({ goal })——
 *  先 JSON.parse，对象含字符串任务字段（goal/task/prompt/input）时取该字符串再走
 *  goalTaskSummary；解析失败或没有可读任务字段时按纯文本/中性文案处理，
 *  原始 JSON、projectId、路径绝不进气泡。 */
const INPUT_TASK_FIELDS: readonly string[] = ['goal', 'task', 'prompt', 'input']

export function inputBubbleText(raw: unknown, locale: Locale): string {
  let text: string | undefined
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const record = parsed as Record<string, unknown>
          for (const field of INPUT_TASK_FIELDS) {
            const value = record[field]
            if (typeof value === 'string' && value.trim() !== '') { text = value; break }
          }
          // 对象里没有可读任务字段：不把对象 stringify 出来，交给中性文案。
          if (text === undefined) return t('runConversation.submitted', locale)
        } else {
          text = trimmed
        }
      } catch {
        text = raw
      }
    } else {
      text = raw
    }
  } else if (raw !== null && raw !== undefined) {
    text = String(raw)
  }
  const summary = text === undefined ? '' : goalTaskSummary(text)
  const bubble = redactLocalPaths(summary, locale)
  return bubble !== '' ? bubble : t('runConversation.submitted', locale)
}

/** 会话投影 → chat 流。连续的 tool 项（tool-call/tool-result）合并为一条；activity 的
 *  reasoning/text 是 assistant 气泡（超长折叠）；artifact 只露名称与大小；failure 的
 *  errorCode/text 只进技术详情。 */
export function chatStream(items: readonly RunConversationItem[], locale: Locale): ChatStreamEntry[] {
  const entries: ChatStreamEntry[] = []
  for (const item of items) {
    if (!item || typeof item.kind !== 'string') continue
    if (item.kind === 'input') {
      entries.push({ seq: item.seq, kind: 'user', text: inputBubbleText(item.text, locale) })
      continue
    }
    if (item.kind === 'status') {
      // CR-06：状态条目自带的 reason 原文（内部原因码）不进首屏，收进默认关闭的技术详情。
      const reason = typeof item.text === 'string' && item.text.trim() !== ''
        ? redactLocalPaths(item.text, locale)
        : undefined
      entries.push({ seq: item.seq, kind: 'divider', text: conversationStatusText(item.status, locale), detail: reason })
      continue
    }
    if (item.kind === 'step') {
      // step 的原文常带 stepId/roleId（内部标识）：一律不渲染文本，只给人话状态分隔。
      const status = typeof item.status === 'string' && item.status.trim() !== ''
        ? conversationStatusText(item.status, locale)
        : t('runConversation.stepDivider', locale)
      entries.push({ seq: item.seq, kind: 'divider', text: status, tone: 'muted' })
      continue
    }
    if (item.kind === 'activity') {
      const subtype = String(item.status ?? 'text')
      if (subtype === 'tool-call' || subtype === 'tool-result') {
        const line = flatLine(redactLocalPaths(item.text, locale), 200)
        const previous = entries[entries.length - 1]
        if (previous && previous.kind === 'tool') {
          previous.count = (previous.count ?? 1) + 1
          previous.detail = `${previous.detail ?? ''}\n${line}`
          continue
        }
        entries.push({ seq: item.seq, kind: 'tool', text: '', detail: line, count: 1 })
        continue
      }
      const text = redactLocalPaths(item.text, locale)
      entries.push({
        seq: item.seq,
        kind: 'assistant',
        text,
        tone: subtype === 'reasoning' ? 'muted' : undefined,
        long: text.length > 400,
      })
      continue
    }
    if (item.kind === 'result') {
      entries.push({ seq: item.seq, kind: 'result', text: redactLocalPaths(item.text, locale), tone: 'ok' })
      continue
    }
    if (item.kind === 'failure') {
      entries.push({
        seq: item.seq,
        kind: 'failure',
        text: t('runConversation.failureSentence', locale),
        detail: redactLocalPaths(item.text, locale),
        errorCode: typeof item.errorCode === 'string' ? item.errorCode : undefined,
        tone: 'error',
      })
      continue
    }
    if (item.kind === 'artifact' && item.artifact) {
      const parts: string[] = []
      if (item.artifact.name) parts.push(item.artifact.name)
      if (typeof item.artifact.bytes === 'number' && Number.isFinite(item.artifact.bytes)) {
        parts.push(formatBytes(item.artifact.bytes))
      }
      entries.push({
        seq: item.seq,
        kind: 'artifact',
        text: parts.length > 0 ? parts.join(' · ') : t('runConversation.artifactEmpty', locale),
        artifact: item.artifact,
        candidate: conversationArtifactIsCandidate(item.artifact),
      })
    }
  }
  return entries
}

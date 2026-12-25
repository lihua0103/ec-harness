/** WorkConsole 打开工作时的自动关联决策（2026-12-22 主控根因修复）。
 *
 *  打开一个 Work 时，若当前没有有效已选运行，就自动打开「最合适的主运行」的对话/记录视图：
 *  - 有活动运行（QUEUED/STARTING/RUNNING）时优先 lead 主运行（`context.formation.stepId === 'lead'`，
 *    队形 lead DONE 后 integrate RUNNING 的场景不会再把用户的中心绑到 integrate 子运行），
 *    否则取 createdAt 最新的活动运行；
 *  - 全部终态（SUCCEEDED/FAILED/CANCELLED/UNKNOWN…）时也必须选中：lead 主运行（终态也可）优先，
 *    否则最新一条——进入会话不再回落到空的 Work 原生会话；绝不返回 null，除非 runs 为空；
 *  - 决策是纯函数，便于单测；一次性语义（本挂载已自动关联、用户已主动关闭过运行视图、深链
 *    initialRunId 让位）由调用方的 ref 保证，刷新/轮询不抢用户选择。
 */

export const ACTIVE_RUN_STATES: readonly string[] = ['QUEUED', 'STARTING', 'RUNNING']

/** 队形 lead 步骤的标准 stepId（FormationStepIdentity.stepId，服务端创建时冻结）。 */
const LEAD_STEP_ID = 'lead'

export type AutoLinkRunSummary = {
  runId: string
  snapshot?: { state?: string } | undefined
  /** GET /works/:id/runs 原样携带的可信上下文：队形步骤运行带 context.formation.stepId。 */
  context?: { formation?: { stepId?: string | null } | null } | null
  createdAt?: string | null
  /** 运行关联的原生会话 id（publicRun.sessionId）：与工作绑定会话一致者即主运行。 */
  sessionId?: string | null
}

const isActive = (run: AutoLinkRunSummary): boolean =>
  ACTIVE_RUN_STATES.includes(String(run.snapshot?.state))

const isLead = (run: AutoLinkRunSummary): boolean =>
  String(run.context?.formation?.stepId ?? '').trim().toLowerCase() === LEAD_STEP_ID

/** createdAt 倒序；缺省/不可解析的时间按最旧处理，同分保持列表原序（列表即服务端顺序）。 */
const byNewestFirst = (left: AutoLinkRunSummary, right: AutoLinkRunSummary): number => {
  const leftTime = Date.parse(String(left.createdAt ?? ''))
  const rightTime = Date.parse(String(right.createdAt ?? ''))
  const leftMs = Number.isFinite(leftTime) ? leftTime : 0
  const rightMs = Number.isFinite(rightTime) ? rightTime : 0
  return rightMs - leftMs
}

/** 主运行判定（2026-12-22）：① 队形 lead 主运行（context.formation.stepId==='lead'）优先；
 *  ② 否则与工作绑定会话一致的原生会话 run（sessionId === preferredSessionId）；③ 否则 createdAt
 *  最新；runs 为空才返回 null。失败子步骤（如 integrate）不算整工作失败。 */
export function pickMainRunId(
  runs: readonly AutoLinkRunSummary[],
  options?: { preferredSessionId?: string | null },
): string | null {
  if (runs.length === 0) return null
  const lead = runs.find(isLead)
  if (lead) return lead.runId
  const preferred = typeof options?.preferredSessionId === 'string' && options.preferredSessionId !== ''
    ? runs.find((run) => run.sessionId === options.preferredSessionId)
    : undefined
  if (preferred) return preferred.runId
  return [...runs].sort(byNewestFirst)[0].runId
}

/** 返回应自动打开的主运行 runId；只在 runs 为空时返回 null。
 *  - `alreadyAutoLinked`：本次挂载已自动关联过、或用户已主动关闭过运行视图（深链 initialRunId
 *    已挂起 openRunIdRef 时调用方也传 true 让位）——一律不拉回；
 *  - `previousSelectedId` 仍是运行列表中的一条：保持用户当前选择；
 *  - 否则活动运行里先 lead 后最新；无活动运行时整表先 lead 后最新。 */
export function pickAutoLinkRunId(
  runs: readonly AutoLinkRunSummary[],
  previousSelectedId: string | null,
  alreadyAutoLinked: boolean,
  preferredSessionId?: string | null,
): string | null {
  if (alreadyAutoLinked) return null
  if (previousSelectedId !== null && runs.some((run) => run.runId === previousSelectedId)) return null
  const active = runs.filter(isActive)
  return pickMainRunId(active.length > 0 ? active : runs, { preferredSessionId })
}

/** 首帧/恢复坐标的初始运行决策（CR-01，2026-12-22 复审）：纯函数便于行为断言。
 *  - 无 initialRunId → none（保持原生会话）；
 *  - 非主运行的恢复坐标（旧版自动关联的子运行 ?run=）且非显式选择 → fallback-main；
 *  - 显式选择（控制台点运行历史/新建运行/详情点选）或主运行本身 → open（所选 run 生效）。 */
export type InitialRunDecision =
  | { kind: 'none' }
  | { kind: 'open'; runId: string }
  | { kind: 'fallback-main'; runId: string }

export function decideInitialRun(input: {
  initialRunId?: string
  initialRunExplicit?: boolean
  runs: readonly AutoLinkRunSummary[]
  preferredSessionId?: string | null
}): InitialRunDecision {
  const { initialRunId, initialRunExplicit, runs, preferredSessionId } = input
  if (initialRunId === undefined) return { kind: 'none' }
  const main = pickMainRunId(runs, { preferredSessionId })
  if (initialRunExplicit !== true && main !== null && initialRunId !== main) {
    return { kind: 'fallback-main', runId: main }
  }
  return { kind: 'open', runId: initialRunId }
}

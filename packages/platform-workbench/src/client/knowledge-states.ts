/** KT-4 工作台知识三态（个案 / 候选 / 已验证）的展示层决策。
 *
 *  语义合同（不改变、只遵守）：候选（CANDIDATE）不等于已验证（VERIFIED）。候选未通过独立验收，
 *  对 Run 永远不可见（候选不进快照）；个案是复盘用的项目侧记录（标识与结局），不是知识条目；
 *  只有通过独立验收并激活（ACTIVE）的条目才允许展示为「已验证」，且发布消费另见发布清单指针。
 *
 *  只做纯决策映射（无 React / DOM / 传输），仿 deliverable-states.ts 的形态以便单元测试。
 *  输入事实只来自服务端已记录的字段：知识生命周期状态（'CANDIDATE' | 'ACTIVE' | 'CONFLICT' |
 *  'SUPERSEDED' | 'REVOKED'，词汇与 platform-knowledge schema 一致）与个案引用标记。没有记录的
 *  状态显示为「未记录」，不猜测为已验证；已退场（撤销/替代/冲突）绝不渲染成已验证。
 */
import type { RunKnowledgeBinding } from '../api.js'

export type KnowledgeCardStateKind =
  /** 个案：复盘个案引用（标识与结局），不是知识。 */
  | 'case'
  /** 候选：候选知识草稿，未通过独立验收，对 Run 不可见。 */
  | 'candidate'
  /** 已验证（未激活）：技术验证通过（VALIDATED），但不自动 ACTIVE——发布消费另由受众指针决定。 */
  | 'validated'
  /** 已验证：通过独立验收并激活（ACTIVE）；是否经发布清单消费另看发布指针。 */
  | 'verified'
  /** 已退场：REVOKED / SUPERSEDED / CONFLICT 的历史条目，不再当作已验证可用知识。 */
  | 'retired'
  /** 非结论：服务端没有可展示的状态记录，这里不猜。 */
  | 'unknown'

export type KnowledgeCardIcon = 'check' | 'case' | 'draft' | 'withdrawn' | 'unknown'
export type KnowledgeCardTone = 'ok' | 'warn' | 'muted'

export interface KnowledgeCardStateView {
  kind: KnowledgeCardStateKind
  /** 员工可读的短标签。候选态固定为「候选（未验证）」——不得缩短或省略。 */
  label: string
  icon: KnowledgeCardIcon
  tone: KnowledgeCardTone
  /** 一句话说明该状态不能被读成什么，作为徽标的 title/aria 文本。 */
  hint: string
}

/** KT-4 要求的三态 + 退场与非结论两类诚实占位；每个状态独立字形，颜色不单独承载语义。 */
export const KNOWLEDGE_CARD_GLYPHS: Record<KnowledgeCardIcon, string> = {
  check: '✓',
  case: '◦',
  draft: '◌',
  withdrawn: '↩',
  unknown: '?',
}

/** 知识生命周期词汇（与 platform-knowledge schema 的 State 一致，只读引用不重新定义）。 */
const CANDIDATE = 'CANDIDATE'
const ACTIVE = 'ACTIVE'
const RETIRED_STATES = new Set(['CONFLICT', 'SUPERSEDED', 'REVOKED'])

function lifecycleKind(state: unknown): KnowledgeCardStateKind | null {
  if (state === CANDIDATE) return 'candidate'
  if (state === 'VALIDATED') return 'validated'
  if (state === ACTIVE) return 'verified'
  if (typeof state === 'string' && RETIRED_STATES.has(state)) return 'retired'
  return null
}

/** 已记录生命周期状态时的视图（候选优先于个案引用：进入候选即成为知识草稿，个案只留出处）。 */
function viewFor(kind: KnowledgeCardStateKind): KnowledgeCardStateView {
  switch (kind) {
    case 'case':
      return {
        kind,
        label: '个案 · 不是知识',
        icon: 'case',
        tone: 'muted',
        hint: '个案不是知识：它只是复盘用的项目侧记录（只含标识与结局），不进修订表、不进索引、不进快照；要成为知识必须走复盘分类→候选→独立验收→发布。',
      }
    case 'candidate':
      return {
        kind,
        label: '候选（未验证）',
        icon: 'draft',
        tone: 'warn',
        hint: '候选未通过独立验收，对 Run 不可见；不得当作已验证知识引用，也不因带方法形状就更可信。',
      }
    case 'validated':
      return {
        kind,
        label: '已验证（未激活）',
        icon: 'check',
        tone: 'ok',
        hint: '技术验证已通过（VALIDATED），但不自动进入 ACTIVE；只有受众指针下发布后才可被业务消费，验证不等于激活。',
      }
    case 'verified':
      return {
        kind,
        label: '已验证',
        icon: 'check',
        tone: 'ok',
        hint: '该条目已通过独立验收并激活（ACTIVE）；发布消费另见发布清单指针，激活不等于适用于当前场景——适用性仍按卡声明核对。',
      }
    case 'retired':
      return {
        kind,
        label: '已退场',
        icon: 'withdrawn',
        tone: 'muted',
        hint: '该条目已撤销/已被替代/处于冲突退场，历史留痕不改写；不再是已验证可用知识。',
      }
    case 'unknown':
      return {
        kind,
        label: '状态未记录',
        icon: 'unknown',
        tone: 'muted',
        hint: '服务端没有可展示的状态记录；这里不猜测为已验证，也不猜测为候选或个案。',
      }
  }
}

export interface KnowledgeCardFacts {
  /** 服务端记录的知识生命周期状态；缺省/未识别 = 没有该事实，不猜。 */
  lifecycle?: unknown
  /** 该条目是复盘个案（LearningCase）引用：标识与结局，不是知识。 */
  caseRef?: boolean
}

/** Map recorded server facts to the employee-facing knowledge state. Precedence: a recognized
 *  lifecycle state outranks the case reference (a case that entered the candidate pool has become
 *  a knowledge draft); only facts that the server recorded may produce a labeled state. */
export function knowledgeCardState(facts: KnowledgeCardFacts = {}): KnowledgeCardStateView {
  const fromLifecycle = lifecycleKind(facts.lifecycle)
  if (fromLifecycle) return viewFor(fromLifecycle)
  if (facts.caseRef) return viewFor('case')
  return viewFor('unknown')
}

/** 三态逐行说明（工作台「知识依据」卡的接线内容）。
 *
 *  三行恒在、各自独立：员工看到的三态区分是显式的，不靠颜色或合并措辞。只陈述载荷事实与平台
 *  合同（候选不进快照；个案不进快照），不做任何推断：
 *  - 快照记录按平台过滤链合同只含 ACTIVE（已独立验收）条目，据此标「已验证」并给出条数；
 *    绑定存在但清单未随行返回时如实说明，不冒称 0 条。
 *  - 候选行恒为「不出现在本运行」——这是合同事实，不是计数结果；文案固定带「候选（未验证）」。
 *  - 个案行说明个案不是知识，不计入知识条目。
 */
export function knowledgeStateLines(binding: RunKnowledgeBinding | undefined): string[] {
  const verifiedLine = (() => {
    if (!binding) return '已验证：未绑定知识快照（本运行不做固定集合检索，也未消费任何知识条目）。'
    const listed = binding.records?.length
    const count = listed !== undefined ? `${listed} 条` : `条目清单未随绑定返回（快照声明 ${binding.total} 条）`
    const release = binding.release ? `；消费发布清单 v${binding.release.version}` : '；未随本运行记录发布清单指针'
    return `已验证：${count}（快照按平台过滤链只含 ACTIVE 条目，即已通过独立验收者）${release}。`
  })()
  return [
    verifiedLine,
    '候选（未验证）：不出现在本运行——候选不进快照，对 Run 不可见；查看候选请走授权评审通道。',
    '个案：不计入知识条目——个案是项目侧复盘记录（只含标识与结局），不是知识。',
  ]
}

// ===== H03-04 审核面（W 泳道）：候选 / 回执 / 运行证据的只读视图 =====
//
//  语义合同（与 §3 状态表一致，只读引用不重新定义）：
//  - CANDIDATE：仅评审面可见，恒标「未验证」，对业务 Run 不可见。
//  - VALIDATED：技术验证通过（回执 PASSED），但**不自动 ACTIVE**；业务检索仍不可见。
//  - ACTIVE：仅表示当前受众指针下获批可消费，验证通过本身不产生 ACTIVE。
//  审核面只读展示候选 / 回执 / 运行证据（runId、candidateId、revision、validation outcome），
//  不提供模型可自批的激活入口；操作者验收动作只发命令（走后端标准事务，前端不新增绕过）。
//  候选存在性计数**只允许**出现在评审面 / 零命中诊断面；业务 Run 视图零候选命中、零计数泄露。

/** 审核面可读的三态生命周期（评审域专属；业务检索与快照只读 ACTIVE）。 */
export type ReviewLifecycle = 'CANDIDATE' | 'VALIDATED' | 'ACTIVE'

/** 技术验证结局（回执结算）；缺省 = 尚无有效回执（未验证）。 */
export type ReviewValidationOutcome = 'PASSED' | 'FAILED' | 'UNKNOWN' | 'STALE'

/** 审核面一行候选证据（只读）：标识、修订、来源 Run 与技术验证结局。 */
export interface KnowledgeReviewRow {
  /** 候选标识。 */
  candidateId: string
  /** 候选修订（新修订不覆盖旧证据）。 */
  revision: number
  /** 候选当前生命周期（评审面三态之一）。 */
  lifecycle: ReviewLifecycle
  /** 服务端记录的创建时间；用于区分既有条目与本轮新增候选。 */
  createdAt?: string
  /** 来源插件 / 项目；历史记录可能未携带。 */
  pluginId?: string
  projectId?: string
  clinicalRoleId?: string
  contentDigest?: string
  /** 运行证据：候选来源 / 验证关联的 Run。 */
  runId?: string
  /** 技术验证回执结局；缺省 = 未验证。 */
  validation?: {
    outcome: ReviewValidationOutcome
    /** 验证请求标识（回执绑定）。 */
    requestId?: string
    /** 回执摘要。 */
    receiptDigest?: string
    candidateDigest?: string
    expiresAt?: string
  }
}

/** 审核面单行视图：三态各自独立标签，CANDIDATE 恒「未验证」，任何态都不自动激活。 */
export interface KnowledgeReviewRowView {
  lifecycle: ReviewLifecycle
  /** 员工可读短标签；CANDIDATE 恒含「未验证」。 */
  label: string
  /** 是否未验证（CANDIDATE 恒 true）。 */
  unverified: boolean
  /** 是否自动激活——审核面恒 false（不提供模型可自批的激活）。 */
  autoActive: false
  /** 技术验证结局的可读文本；无回执时说明「未验证」。 */
  validationText: string
}

const REVIEW_LIFECYCLE_LABEL: Record<ReviewLifecycle, string> = {
  CANDIDATE: '候选（未验证）',
  VALIDATED: '已验证（未激活）',
  ACTIVE: '已激活（可消费）',
}

/** 把一行候选证据映射为审核面视图。CANDIDATE 恒未验证；任何态都不自动激活。 */
export function reviewRowView(row: KnowledgeReviewRow): KnowledgeReviewRowView {
  const unverified = row.lifecycle === 'CANDIDATE'
  const validationText = row.validation
    ? `验证结局：${row.validation.outcome}${row.validation.requestId ? `（请求 ${row.validation.requestId}）` : ''}`
    : '验证结局：未验证（无有效回执）'
  return {
    lifecycle: row.lifecycle,
    label: REVIEW_LIFECYCLE_LABEL[row.lifecycle],
    unverified,
    autoActive: false,
    validationText,
  }
}

/** 审核面候选清单（只读）：按修订升序稳定排序，CANDIDATE / VALIDATED / ACTIVE 全部可见。 */
export function reviewCandidateRows(rows: readonly KnowledgeReviewRow[]): KnowledgeReviewRow[] {
  return [...rows].sort((a, b) => a.revision - b.revision || a.candidateId.localeCompare(b.candidateId))
}

/** 零命中诊断面：候选存在性计数（**仅此面**可返回计数；业务 Run 视图永不调用）。 */
export interface ZeroHitDiagnosis {
  candidateCount: number
  /** 诊断行文本，含候选存在性计数与「仅评审面可见」声明。 */
  line: string
}

/** 零命中诊断：给出候选存在性计数，供评审 / 零命中诊断面诚实显示「有候选但本运行不可见」。 */
export function zeroHitDiagnosis(rows: readonly KnowledgeReviewRow[]): ZeroHitDiagnosis {
  const candidateCount = rows.length
  return {
    candidateCount,
    line: `候选存在性：${candidateCount} 条（仅评审面可见；业务 Run 零命中、不计数、不泄露正文）`,
  }
}

/** 业务 Run 视图的候选存在性计数：**恒为 undefined**（零计数泄露）。
 *  候选计数只属于评审 / 零命中诊断面；普通业务 Run 视图既不命中候选，也不暴露任何候选计数。 */
export function businessRunCandidateCount(): undefined {
  return undefined
}

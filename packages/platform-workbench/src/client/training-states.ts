/** P1-P2/P2-P2/P3-P1：训练控制器（U-01..U-06）的展示层决策。
 *
 *  只做纯决策映射（无 React/DOM/传输），仿 knowledge-states.ts / deliverable-states.ts 形态以便单元
 *  测试钉死交互验收判据（需求书 §7）。输入事实只来自调用方传入的服务端已记录字段；本模块不猜、
 *  不默认放行。核心合同：
 *  - U-01 缺任一必填项不能提交；ALS 豁免未定夺时 R1 起禁跑并显示原因（H-12）。
 *  - U-02 任一基线项缺失不可冻结；冻结后只提供"重算另起新列"，无原地改值入口。
 *  - U-03 前置闸未过时推进禁用并列出缺失项编号；INVALID 轮显示作废标记且产物只读归档。
 *  - U-04 覆盖率 <100% 关轮按钮禁用。
 *  - U-05 候选恒显「候选（未验证）」；撤回后历史 Run 显示「引用已撤回」（语义与 knowledge-states 一致）。
 *  - U-06 未过判定纪律时结论恒显「候选/参考」，绝不渲染成达标。
 */
import type { KnowledgeCardStateKind, KnowledgeCardStateView } from './knowledge-states.js'

export interface TrainingInputDraft {
  logicalName?: string
  sha256?: string
  type?: string
}

/** U-01：项目登记可提交性（缺项逐条枚举，不猜）。 */
export function projectRegistrationReadiness(draft: {
  codeName?: string
  controlledDir?: string
  inputs?: TrainingInputDraft[]
}): { canSubmit: boolean; missing: string[] } {
  const missing: string[] = []
  if (!draft.codeName || !draft.codeName.trim()) missing.push('codeName')
  if (!draft.controlledDir || !draft.controlledDir.trim()) missing.push('controlledDir')
  if (!Array.isArray(draft.inputs) || draft.inputs.length === 0) missing.push('inputs')
  else {
    draft.inputs.forEach((input, i) => {
      if (!input.logicalName || !input.logicalName.trim()) missing.push(`inputs[${i}].logicalName`)
      if (!input.sha256 || !/^[a-f0-9]{64}$/i.test(input.sha256)) missing.push(`inputs[${i}].sha256`)
      if (!input.type || !input.type.trim()) missing.push(`inputs[${i}].type`)
    })
  }
  return { canSubmit: missing.length === 0, missing }
}

const BASELINE_KEYS = ['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7', 'C-8', 'C-9'] as const

/** U-02：基线冻结可执行性（九项齐备才可冻结）；frozen=true 时只允许 recompute 入口。 */
export function baselineFreezeReadiness(baseline: Record<string, { hash?: string; value?: string }>, frozen: boolean): {
  canFreeze: boolean
  missing: string[]
  /** 冻结后唯一合法入口（U-02 合同：不提供原地改值）。 */
  onlyEntry: 'recompute-new-column' | 'freeze'
} {
  const missing = BASELINE_KEYS.filter((k) => !baseline[k] || !String(baseline[k].hash ?? '').trim() || !String(baseline[k].value ?? '').trim())
  return { canFreeze: !frozen && missing.length === 0, missing, onlyEntry: frozen ? 'recompute-new-column' : 'freeze' }
}

/** 依赖轮事实（U-03 前置闸评估的输入；值 = 轮次终态或验收要点）。 */
export interface RoundDependencyFacts {
  R0?: 'ACCEPTED' | 'INVALID' | 'ABORTED' | string
  R1StructureAcceptance?: string
  R2ProcessAuditDone?: boolean
  R3ClassificationCoverage?: number
  R4PublishedAcceptance?: string
}

/** U-03：轮次推进决策——缺失闸逐条枚举（编号与 training.ts roundGateIds 同词汇）。 */
export function roundAdvanceDecision(
  kind: 'R0' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5',
  deps: RoundDependencyFacts,
  roundAcceptance: Record<string, string>,
  projectSuspended: boolean,
): { enabled: boolean; missingGates: string[] } {
  const missing: string[] = []
  if (projectSuspended) missing.push('PROJECT_SUSPENDED')
  const gate = (id: string, ok: boolean) => { if (!ok) missing.push(id) }
  switch (kind) {
    case 'R0':
      gate('PRE_R0_ENV', roundAcceptance['PRE_R0_ENV'] === 'PASS')
      break
    case 'R1':
      gate('GATE_R0_ACCEPTED', deps.R0 === 'ACCEPTED')
      gate('H-12', roundAcceptance['H-12'] === 'PASS')
      break
    case 'R2':
      gate('GATE_R1_STRUCTURE_PASS', deps.R1StructureAcceptance === 'PASS')
      gate('H-08', roundAcceptance['H-08'] === 'PASS')
      gate('H-04', roundAcceptance['H-04'] === 'PASS')
      break
    case 'R3':
      gate('GATE_R2_PROCESS_AUDIT', deps.R2ProcessAuditDone === true)
      gate('H-05', roundAcceptance['H-05'] === 'PASS')
      gate('H-03', roundAcceptance['H-03'] === 'PASS')
      break
    case 'R4':
      gate('GATE_R3_CLASSIFIED_100', (deps.R3ClassificationCoverage ?? 0) >= 1)
      gate('H-09', roundAcceptance['H-09'] === 'PASS')
      break
    case 'R5':
      gate('GATE_R4_PUBLISHED', deps.R4PublishedAcceptance === 'PASS')
      gate('H-06', roundAcceptance['H-06'] === 'PASS')
      gate('H-07', roundAcceptance['H-07'] === 'PASS')
      gate('H-09', roundAcceptance['H-09'] === 'PASS')
      break
  }
  return { enabled: missing.length === 0, missingGates: missing }
}

/** U-04：差异复盘关轮决策——覆盖率 100% 才可关轮。 */
export function closeRoundDecision(classificationCoverage: number | undefined): { enabled: boolean; progress: number } {
  const progress = classificationCoverage ?? 0
  return { enabled: progress >= 1, progress }
}

/** U-05：知识卡候选/撤回的展示语义（与 knowledge-states 同口径；撤回单独文案）。 */
export function knowledgeRefBadge(state: 'CANDIDATE' | 'ACTIVE' | 'REVOKED' | 'SUPERSEDED' | 'CONFLICT' | undefined, runBound: boolean): {
  kind: KnowledgeCardStateKind
  view: Pick<KnowledgeCardStateView, 'label' | 'tone'>
} {
  if (state === 'REVOKED' && runBound) return { kind: 'retired', view: { label: '引用已撤回', tone: 'warn' } }
  if (state === 'REVOKED' || state === 'SUPERSEDED' || state === 'CONFLICT') return { kind: 'retired', view: { label: '已退场', tone: 'muted' } }
  if (state === 'ACTIVE') return { kind: 'verified', view: { label: '已验证', tone: 'ok' } }
  if (state === 'CANDIDATE') return { kind: 'candidate', view: { label: '候选（未验证）', tone: 'warn' } }
  return { kind: 'unknown', view: { label: '状态未记录', tone: 'muted' } }
}

/** U-06：评分结论——未过判定纪律（盲测资格/边界生效/门未出数）时恒「候选/参考」。 */
export function scoreVerdictLabel(facts: {
  gatePassed: boolean
  thresholdSigned: boolean
  boundaryEnforced: boolean
  blindEligible?: boolean
}): { label: '候选/参考' | '达标（待签署确认）'; hint: string } {
  if (!facts.boundaryEnforced) {
    return { label: '候选/参考', hint: 'BOUNDARY_NOT_ENFORCED：边界未生效的轮不计达标列' }
  }
  if (!facts.gatePassed) {
    return { label: '候选/参考', hint: '阶段门未过：只报候选/参考，不进泛化盲测' }
  }
  if (!facts.thresholdSigned || facts.blindEligible === false) {
    return { label: '候选/参考', hint: '阈值未签署（DEV-D07 TH 占位）或盲测资格未确认：结论不预填' }
  }
  return { label: '达标（待签署确认）', hint: '门与阈值均满足；正式达标以 DEV-D07 签署为准' }
}

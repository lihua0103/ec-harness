/** Run 终态学习闭环（AUT-06）：失败 / 纠正 / 成功轮在 Run 终态收口处自动开个案、给出套件激活结论、
 *  记录独立验证回执事实，并对 UNKNOWN Run 接既有对账内核。
 *
 *  复用边界：UNKNOWN 对账直接转调 autonomy/unknown-reconcile.ts 的 reconcileUnknownRun（不重写判据）；
 *  学习信号种类与知识侧 learning-signal-dispatch 的映射一致（run.failed / run.unknown / run.succeeded）。
 *  本文件只做「终态事实 → 四步闭环结论」的编排，不做知识的激活或发布——套件结论只是候选标记建议，
 *  激活与指针仍由其对应域按档位执行。 */
import type { ReconcileActionPorts, ReconcileEvidencePorts, ReconcileOutcome, UnknownRunForReconcile } from './unknown-reconcile.js';
import { reconcileUnknownRun } from './unknown-reconcile.js';

/** Run 终态四值（与运行台账同口径）。 */
export type TerminalRunState = 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';

/** 可自动开个案的学习信号：与 knowledge learning-signal-dispatch 的信号种类同名同义。 */
export type TerminalLearningSignalKind = 'run.failed' | 'run.unknown' | 'run.succeeded';

/** 终态 → 学习信号；取消轮与无知识上下文的轮次不自动开个案（null）。 */
export const TERMINAL_SIGNAL_OF: Readonly<Partial<Record<TerminalRunState, TerminalLearningSignalKind>>> = Object.freeze({
  FAILED: 'run.failed',
  UNKNOWN: 'run.unknown',
  SUCCEEDED: 'run.succeeded',
});

/** 自动开个案所需的知识上下文：只取标识与摘要，不含正文。 */
export interface TerminalLearningContext {
  pluginId: string;
  projectId: string;
  orgId?: string;
  region?: string;
  inputDigest?: string;
}

/** 一次终态收口的输入事实：结局、知识上下文、候选工件、已安装套件与 QC 回执事实。 */
export interface TerminalClosureInput {
  runId: string;
  state: TerminalRunState;
  knowledge?: TerminalLearningContext;
  artifacts: readonly { digest: string }[];
  /** 是否已有可用的已安装回归套件。 */
  installedSuite?: boolean;
  /** 是否有独立验证域签发的回执（不是模型自述的复核）。 */
  verificationReceipt?: boolean;
  /** UNKNOWN Run 的对账入参；缺省时记账为未对账。 */
  unknownRun?: UnknownRunForReconcile;
}

/** 四步闭环的结论：开个案、套件激活建议、独立验证回执事实、对账。 */
export interface TerminalClosurePlan {
  runId: string;
  state: TerminalRunState;
  openCase: { kind: TerminalLearningSignalKind; eventId: string } | null;
  /** 有已安装套件且候选工件可复算 → 只留在 TOOL_REGRESSION_ONLY；否则候选保持 CANDIDATE。 */
  suiteActivation: { mode: 'TOOL_REGRESSION_ONLY' | 'CANDIDATE'; reason: string };
  verificationReceipt: { required: boolean; present: boolean };
  reconcile: { required: boolean };
  basis: string[];
}

const isKnownSignalKind = (state: TerminalRunState): boolean => TERMINAL_SIGNAL_OF[state] !== undefined;

/** 终态事实 → 四步闭环计划：纯函数，不读时钟、不碰存储。 */
export function terminalClosurePlanOf(input: TerminalClosureInput): TerminalClosurePlan {
  const kind = TERMINAL_SIGNAL_OF[input.state];
  const contextReady = input.knowledge !== undefined
    && input.knowledge.pluginId.trim() !== ''
    && input.knowledge.projectId.trim() !== '';
  const openCase = kind !== undefined && contextReady
    ? { kind, eventId: `${input.runId}:terminal:${kind}` }
    : null;
  const artifactDigest = input.artifacts[0]?.digest;
  const suiteActivation: TerminalClosurePlan['suiteActivation'] = input.installedSuite
    ? {
        mode: 'TOOL_REGRESSION_ONLY',
        reason: artifactDigest !== undefined
          ? 'INSTALLED_SUITE_AND_ARTIFACT_PRESENT'
          : 'INSTALLED_SUITE_WITHOUT_ARTIFACT',
      }
    : { mode: 'CANDIDATE', reason: 'NO_INSTALLED_SUITE' };
  const verificationReceipt = {
    required: input.state !== 'CANCELLED',
    present: input.verificationReceipt === true && artifactDigest !== undefined,
  };
  const basis: string[] = [];
  if (openCase !== null) basis.push('AUTO_OPEN_LEARNING_CASE', openCase.kind.toUpperCase());
  else if (isKnownSignalKind(input.state)) basis.push('LEARNING_CONTEXT_ABSENT');
  else basis.push('CANCELLED_NO_LEARNING_CASE');
  basis.push(suiteActivation.mode);
  basis.push(verificationReceipt.present ? 'VERIFICATION_RECEIPT_PRESENT' : 'VERIFICATION_RECEIPT_ABSENT');
  if (input.state === 'UNKNOWN') basis.push('RECONCILE_REQUIRED');
  return {
    runId: input.runId,
    state: input.state,
    openCase,
    suiteActivation,
    verificationReceipt,
    reconcile: { required: input.state === 'UNKNOWN' },
    basis,
  };
}

/** 终态收口端口：开个案与 UNKNOWN 对账由调用方注入；未装配时如实跳过，不伪造结论。 */
export interface TerminalClosurePorts {
  dispatchSignal?: (input: {
    kind: TerminalLearningSignalKind;
    eventId: string;
    runId: string;
    inputDigest?: string;
    context: TerminalLearningContext;
  }) => void;
  /** 对账端口组；provided 时必须同时具备证据与动作端口，内部转调既有 reconcileUnknownRun。 */
  reconcile?: { evidence: ReconcileEvidencePorts; actions: ReconcileActionPorts };
}

/** 终态闭环结果：计划 + 实际执行到的两步事实。 */
export interface TerminalClosureResult {
  plan: TerminalClosurePlan;
  signalDispatched: boolean;
  reconcile?: ReconcileOutcome;
}

/** 转调既有 UNKNOWN 对账内核（不重写判据）：供终态收口与其它调用方共用。 */
export function reconcileTerminalUnknown(
  ports: ReconcileEvidencePorts & ReconcileActionPorts,
  run: UnknownRunForReconcile,
): ReconcileOutcome {
  return reconcileUnknownRun(ports, run);
}

/** 执行终态学习闭环：先算计划，再按装配情况开个案与对账；任一步未装配都如实记为未执行。 */
export function runTerminalLearningClosure(
  ports: TerminalClosurePorts,
  input: TerminalClosureInput,
): TerminalClosureResult {
  const plan = terminalClosurePlanOf(input);
  let signalDispatched = false;
  if (plan.openCase !== null && ports.dispatchSignal !== undefined && input.knowledge !== undefined) {
    ports.dispatchSignal({
      kind: plan.openCase.kind,
      eventId: plan.openCase.eventId,
      runId: input.runId,
      ...(input.knowledge.inputDigest !== undefined ? { inputDigest: input.knowledge.inputDigest } : {}),
      context: input.knowledge,
    });
    signalDispatched = true;
  }
  if (!plan.reconcile.required || input.unknownRun === undefined || ports.reconcile === undefined) {
    return { plan, signalDispatched };
  }
  const reconcile = reconcileUnknownRun({ ...ports.reconcile.evidence, ...ports.reconcile.actions }, input.unknownRun);
  return { plan, signalDispatched, reconcile };
}

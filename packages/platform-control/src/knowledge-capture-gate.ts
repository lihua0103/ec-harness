/** 学习类供稿 Run 完成前的知识沉淀回执门禁（沉淀成功即 PROPOSED 个案数 ≥ 1）：
 *  复用知识检索门禁的主体投影，判定学习类场景的供稿步骤是否已有沉淀回执，
 *  把「有/无回执」与「查询失败」折算成 pass/missing/unverified，
 *  并按 off/observe/enforce 给出是否失败收口；本模块只做纯判定，读 Run 与写审计/终态由服务层执行。 */
import type { RunRecord } from './store.js';
import { knowledgeRetrievalSubjectOf } from './knowledge-retrieval-gate.js';

/** 门禁模式：off 不检查、observe 只记审计事件、enforce 不满足即失败收口。 */
export type KnowledgeCaptureGateMode = 'off' | 'observe' | 'enforce';

/** 适用门禁的学习类场景（其余场景跳过，不调用知识服务）。 */
export const LEARNING_SCENARIOS: readonly string[] = Object.freeze(['dvp.distill', 'edc.distill']);

/** 两个门禁失败码；未启用 enforce 时不产生失败码。 */
export type KnowledgeCaptureGateFailureCode =
  | 'RUN_KNOWLEDGE_CAPTURE_MISSING'
  | 'RUN_KNOWLEDGE_CAPTURE_UNVERIFIED';

/** 知识服务沉淀回执查询结果的封闭形状。 */
export type KnowledgeCaptureQueryResult =
  | { ok: true; receipts: readonly unknown[] }
  | { ok: false; error: string };

/** 门禁判定所需的 Run 维度主体事实（由知识检索门禁主体投影，stepKind 为队形步骤的 kind）。 */
export interface KnowledgeCaptureGateSubject {
  runId: string;
  scenarioId: string | null;
  roleId: string | null;
  stepKind: string | null;
}

/** 一次门禁判定的完整结论。 */
export interface KnowledgeCaptureGateEvaluation {
  readonly applicable: boolean;
  readonly outcome: 'pass' | 'missing' | 'unverified';
  readonly captures: number | null;
  readonly failureCode: KnowledgeCaptureGateFailureCode | null;
}

/** 用途：从 Run 记录提取门禁主体事实；复用知识检索门禁的场景/角色/步骤 kind 投影。
 *  参数：run 为控制面 Run 记录；formationGet 为可选的队形快照查询。
 *  返回：门禁主体事实。 */
export function knowledgeCaptureSubjectOf(
  run: RunRecord,
  formationGet?: (formationId: string) => { steps: readonly { stepId: string; kind: string }[] } | undefined,
): KnowledgeCaptureGateSubject {
  const subject = knowledgeRetrievalSubjectOf(run, formationGet);
  return {
    runId: subject.runId,
    scenarioId: subject.scenarioId,
    roleId: subject.roleId,
    stepKind: subject.stepKind ?? null,
  };
}

/** 用途：判定该 Run 是否属于学习类供稿步骤门禁范围（学习类场景且队形步骤 kind 为 contribution）。
 *  参数：subject 为门禁主体事实。
 *  返回：需要检查为 true。 */
export function isKnowledgeCaptureGateApplicable(subject: KnowledgeCaptureGateSubject): boolean {
  return subject.scenarioId !== null
    && LEARNING_SCENARIOS.includes(subject.scenarioId)
    && subject.stepKind === 'contribution';
}

/** 用途：按模式与查询结果给出判定；off 或不适用的 Run 返回 applicable=false。
 *  参数：mode 为门禁模式；subject 为门禁主体事实；query 为沉淀回执查询结果。
 *  返回：判定结论（enforce 下不满足或查询失败给出对应失败码）。 */
export function evaluateKnowledgeCaptureGate(
  mode: KnowledgeCaptureGateMode,
  subject: KnowledgeCaptureGateSubject,
  query: KnowledgeCaptureQueryResult,
): KnowledgeCaptureGateEvaluation {
  if (mode === 'off' || !isKnowledgeCaptureGateApplicable(subject)) {
    return { applicable: false, outcome: 'pass', captures: null, failureCode: null };
  }
  if (!query.ok) {
    return {
      applicable: true,
      outcome: 'unverified',
      captures: null,
      failureCode: mode === 'enforce' ? 'RUN_KNOWLEDGE_CAPTURE_UNVERIFIED' : null,
    };
  }
  const captures = query.receipts.length;
  if (captures >= 1) {
    return { applicable: true, outcome: 'pass', captures, failureCode: null };
  }
  return {
    applicable: true,
    outcome: 'missing',
    captures,
    failureCode: mode === 'enforce' ? 'RUN_KNOWLEDGE_CAPTURE_MISSING' : null,
  };
}

/** 用途：组装 observe 下的审计事件详情（字段固定为 runId/scenarioId/roleId/captures/outcome）。
 *  参数：subject 为门禁主体事实；evaluation 为判定结论。
 *  返回：审计详情对象。 */
export function knowledgeCaptureGateAuditDetails(
  subject: KnowledgeCaptureGateSubject,
  evaluation: KnowledgeCaptureGateEvaluation,
): { runId: string; scenarioId: string | null; roleId: string | null; captures: number | null; outcome: string } {
  return {
    runId: subject.runId,
    scenarioId: subject.scenarioId,
    roleId: subject.roleId,
    captures: evaluation.captures,
    outcome: evaluation.outcome,
  };
}

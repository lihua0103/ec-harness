/** 生成类 Run 完成前的知识检索门禁（知识检索记录数 ≥ 1）：
 *  判定哪些 Run 属于生成类、把「有/无检索记录」与「查询失败」折算成 pass/missing/unverified，
 *  并按 off/observe/enforce 给出是否失败收口；本模块只做纯判定，读 Run 与写审计/终态由服务层执行。 */
import type { RunRecord } from './store.js';
import { executionRoleOf } from './execution-role.js';
import { runScenarioOf } from './scenarios/scenario-match.js';

/** 门禁模式：off 不检查、observe 只记审计事件、enforce 不满足即失败收口。 */
export type KnowledgeRetrievalGateMode = 'off' | 'observe' | 'enforce';

/** 适用门禁的生成类场景（其余场景跳过，不调用知识服务）。 */
export const GENERATION_SCENARIOS: readonly string[] = Object.freeze(['dvp.produce', 'dvp.revise', 'edc.build']);

/** 门禁失败码；未启用 enforce 时不产生失败码。
 *  EL-08/CR01：授权优先再收窄——RUN_KNOWLEDGE_ROLE_UNBOUND=生成类 Run 无服务端受信执行岗位，
 *  RUN_KNOWLEDGE_ROLE_MISMATCH=检索调用账岗位与受信执行岗位不符；两者判定只读标识字段，
 *  不读取查询命中清单（无权不泄露命中情况）。 */
export type KnowledgeRetrievalGateFailureCode =
  | 'RUN_KNOWLEDGE_RETRIEVAL_MISSING'
  | 'RUN_KNOWLEDGE_RETRIEVAL_UNVERIFIED'
  | 'RUN_KNOWLEDGE_ROLE_UNBOUND'
  | 'RUN_KNOWLEDGE_ROLE_MISMATCH';

/** 知识服务检索记录查询结果的封闭形状。 */
export type KnowledgeRetrievalQueryResult =
  | { readonly ok: true; readonly calls: readonly unknown[] }
  | { readonly ok: false; readonly error: string };

/** 知识服务访问面上门禁所需的检索记录方法（与其他码农的 HttpKnowledgeAccess 签名一致）。 */
export interface KnowledgeRetrievalAccess {
  retrievalCalls?(runId: string): Promise<readonly unknown[]>;
}

/** 门禁判定所需的 Run 维度主体事实；非绑定角色按 none 处理（只有明确 clinical.qc 才跳过）。
 *  stepKind 为队形步骤的 kind；独立 Run 或队形已不可读时为 null。 */
export interface KnowledgeRetrievalGateSubject {
  readonly runId: string;
  readonly scenarioId: string | null;
  readonly roleId: string | null;
  readonly knowledgeDeclaredNone: boolean;
  readonly stepKind?: string | null;
}

/** 一次门禁判定的完整结论。 */
export interface KnowledgeRetrievalGateEvaluation {
  readonly applicable: boolean;
  readonly outcome: 'pass' | 'missing' | 'unverified';
  readonly calls: number | null;
  readonly failureCode: KnowledgeRetrievalGateFailureCode | null;
}

/** 用途：取 Run 所属队形步骤的 kind；无队形身份、无查询面或队形已不可读时返回 null。
 *  参数：run 为控制面 Run 记录；formationGet 为队形快照只读查询。
 *  返回：步骤 kind 或 null。 */
const formationStepKindOf = (
  run: RunRecord,
  formationGet?: (formationId: string) => { steps: readonly { stepId: string; kind: string }[] } | undefined,
): string | null => {
  if (formationGet === undefined) return null;
  const context = run.context as (RunRecord['context'] & {
    formation?: { formationId?: unknown; stepId?: unknown };
  }) | undefined;
  const identity = context?.formation;
  if (identity === undefined || identity === null || typeof identity !== 'object') return null;
  if (typeof identity.formationId !== 'string' || typeof identity.stepId !== 'string') return null;
  const snapshot = formationGet(identity.formationId);
  if (snapshot === undefined) return null;
  return snapshot.steps.find((step) => step.stepId === identity.stepId)?.kind ?? null;
};

/** 用途：从 Run 记录提取门禁主体事实；场景取冻结事实，角色取 executionRoleOf，知识声明取 declared-none，
 *  队形步骤 kind 经可选查询面解析。
 *  参数：run 为控制面 Run 记录；formationGet 为可选的队形快照查询。
 *  返回：门禁主体事实。 */
export function knowledgeRetrievalSubjectOf(
  run: RunRecord,
  formationGet?: (formationId: string) => { steps: readonly { stepId: string; kind: string }[] } | undefined,
): KnowledgeRetrievalGateSubject {
  const knowledge = run.knowledge as { declaration?: unknown } | undefined;
  const execution = executionRoleOf(run);
  return {
    runId: run.runId,
    scenarioId: runScenarioOf(run)?.id ?? null,
    roleId: execution.kind === 'bound' ? execution.roleId : null,
    knowledgeDeclaredNone: knowledge?.declaration === 'declared-none',
    stepKind: formationStepKindOf(run, formationGet),
  };
}

/** 用途：判定该 Run 是否属于生成类门禁范围（场景匹配、非 clinical.qc、非 declared-none、
 *  非队形整合步骤 kind）。
 *  参数：subject 为门禁主体事实。
 *  返回：需要检查为 true。 */
export function isKnowledgeRetrievalGateApplicable(subject: KnowledgeRetrievalGateSubject): boolean {
  if (subject.scenarioId === null || !GENERATION_SCENARIOS.includes(subject.scenarioId)) return false;
  if (subject.roleId === 'clinical.qc') return false;
  // 队形推导产出的步骤 kind 是 integration；同时接受 integrate 别名（与 review 一样跳过汇总步骤）。
  if (subject.stepKind === 'integration' || subject.stepKind === 'integrate') return false;
  return !subject.knowledgeDeclaredNone;
}

/** 用途：按模式与查询结果给出判定；off 或不适用的 Run 返回 applicable=false。
 *  参数：mode 为门禁模式；subject 为门禁主体事实；query 为检索记录查询结果。
 *  返回：判定结论（enforce 下不满足或查询失败给出对应失败码）。 */
export function evaluateKnowledgeRetrievalGate(
  mode: KnowledgeRetrievalGateMode,
  subject: KnowledgeRetrievalGateSubject,
  query: KnowledgeRetrievalQueryResult,
): KnowledgeRetrievalGateEvaluation {
  if (mode === 'off' || !isKnowledgeRetrievalGateApplicable(subject)) {
    return { applicable: false, outcome: 'pass', calls: null, failureCode: null };
  }
  // EL-08/CR01：授权优先再收窄——生成类 Run 必须带服务端受信执行岗位；无绑定岗位不扩大授权，
  // enforce 下直接失败收口（calls=null，不读取查询结果，不泄露命中情况）。
  if (subject.roleId === null) {
    return {
      applicable: true,
      outcome: 'unverified',
      calls: null,
      failureCode: mode === 'enforce' ? 'RUN_KNOWLEDGE_ROLE_UNBOUND' : null,
    };
  }
  if (!query.ok) {
    return {
      applicable: true,
      outcome: 'unverified',
      calls: null,
      failureCode: mode === 'enforce' ? 'RUN_KNOWLEDGE_RETRIEVAL_UNVERIFIED' : null,
    };
  }
  // EL-08/CR01：检索调用账必须在本 Run 受信执行岗位下产生；账面 roleId 与受信岗位不符即授权
  // 不一致（只读标识判定，不读取命中清单）。有调用无命中=零命中（pass），与失败严格分离。
  for (const call of query.calls) {
    const row = (call ?? {}) as Record<string, unknown>;
    if (typeof row.roleId === 'string' && row.roleId !== subject.roleId) {
      return {
        applicable: true,
        outcome: 'unverified',
        calls: query.calls.length,
        failureCode: mode === 'enforce' ? 'RUN_KNOWLEDGE_ROLE_MISMATCH' : null,
      };
    }
  }
  const calls = query.calls.length;
  if (calls >= 1) {
    return { applicable: true, outcome: 'pass', calls, failureCode: null };
  }
  return {
    applicable: true,
    outcome: 'missing',
    calls,
    failureCode: mode === 'enforce' ? 'RUN_KNOWLEDGE_RETRIEVAL_MISSING' : null,
  };
}

/** 用途：组装 observe 下的审计事件详情（字段固定为 runId/scenarioId/roleId/calls/outcome）。
 *  参数：subject 为门禁主体事实；evaluation 为判定结论。
 *  返回：审计详情对象。 */
export function knowledgeRetrievalGateAuditDetails(
  subject: KnowledgeRetrievalGateSubject,
  evaluation: KnowledgeRetrievalGateEvaluation,
): { runId: string; scenarioId: string | null; roleId: string | null; calls: number | null; outcome: string } {
  return {
    runId: subject.runId,
    scenarioId: subject.scenarioId,
    roleId: subject.roleId,
    calls: evaluation.calls,
    outcome: evaluation.outcome,
  };
}

/** R1/r3 CR-01 受信供稿证据判定器（§9 纯函数小模块：无 IO、无存储、不抛错、fail-closed）。
 *
 *  服务端独立异步投影：判定「已计划医学/统计供稿角色」是否在本 Work 上形成了同 Run 的
 *  真实沉淀候选（有效供稿）。与客户端降级保护（scripts/lib/dvp-learning-round/contribution-guard.mjs
 *  guardPlannedFeedDegradation）判定互补：那边只认队形视图行内证据，这里把权威接受计划、
 *  权威执行步骤、真实 Run 与知识侧受信反查回执四方对齐。
 *
 *  输入全部由主机提供（不收客户端自报）：
 *  - snapshot：已鉴权 Work 的当前队形快照（workId/formationId/scenarioId/planId/planVersion
 *    与 FormationView 同源，steps 为权威执行步骤行，runId 为该步真实 Run 绑定）；
 *  - recheckSnapshot：同一来源的同步重读函数，异步查询结束后重核快照防漂移；
 *  - acceptedPlan：接受计划（服务端 orchestrationPlanGet(planId, version) 记录 + 解析后的
 *    计划步；只取 stepId/roleId 最小形状，结构兼容 runtime PlanStep）；
 *  - receiptsByRun：按 Run 受信反查供稿回执的端口。接线复用 service.captureReceiptsOf 的
 *    既有通道（访问面缺方法折算 unverified、主体与 context 取 Run 冻结知识绑定、按
 *    status='PROPOSED' 查询），本模块不重复实现查询与鉴权，只做四方对齐判定。
 *
 *  判定（逐个计划供稿角色）：
 *  - 供稿步认「贡献类步骤」：kind 显式非空且不等于 'contribution' 不算（与
 *    contribution-guard.mjs contributionLike 同规则）；缺失/空保守按可能是贡献；
 *  - 计划与快照绑定（workId/planId/version/scenarioId）不一致一律拒：含过期版本与
 *    同名计划错挂 Work；缺接受计划一律拒（不得以「未计划」放行）；
 *  - 计划供稿角色必须落到权威执行步骤行；缺行/缺贡献步为映射断裂，拒；
 *  - 贡献步未 DONE、带 degradedTo、未绑定真实 Run 一律拒（不改写 DONE、无降级例外）；
 *  - 同 Run 回执必须存在 status='PROPOSED' 且 sourceEvent.runId 等于该步 Run 的真实候选；
 *    查询失败、回执为空（无权威零差异）一律拒，无例外；
 *  - 「未计划」只认接受计划与快照均无该角色步骤行；此时不阻断（与 guard 未计划不强制一致）；
 *  - 异步结束后重核快照：绑定键或任一步骤行变化即拒（DRIFT），不返回中间态。
 *
 *  输出为最小状态：仅角色判定、绑定计划 id/版本、贡献步 id 与候选计数；不返回裸个案、
 *  contributor 身份或任何明文；端口故障只给固定理由，不透传底层错误文本。
 */

/** 一次判定的最终结论。 */
export type ContributionEvidenceVerdict = 'CONTRIBUTED' | 'BLOCKED' | 'UNPLANNED';

/** 拒绝码：除 UNPLANNED 外全部阻断，无例外。 */
export type ContributionEvidenceCode =
  | 'CONTRIBUTION_EVIDENCE_OK'
  | 'CONTRIBUTION_EVIDENCE_INVALID_SHAPE'
  | 'CONTRIBUTION_EVIDENCE_PLAN_MISSING'
  | 'CONTRIBUTION_EVIDENCE_PLAN_MISMATCH'
  | 'CONTRIBUTION_EVIDENCE_STEP_MISSING'
  | 'CONTRIBUTION_EVIDENCE_STEP_DEGRADED'
  | 'CONTRIBUTION_EVIDENCE_STEP_NOT_DONE'
  | 'CONTRIBUTION_EVIDENCE_RUN_MISSING'
  | 'CONTRIBUTION_EVIDENCE_QUERY_FAILED'
  | 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE'
  | 'CONTRIBUTION_EVIDENCE_DRIFT';

/** 主机投影的权威执行步骤行（来源：FormationView/formation_steps，只取判定所需字段）。 */
export interface ContributionEvidenceStep {
  readonly stepId: string;
  readonly roleId: string;
  /** 队形步骤 kind；缺失/空串按「可能是贡献」保守处理（同 contribution-guard 规则）。 */
  readonly kind: string | null;
  readonly state: string;
  /** 该步当前绑定的真实 Run；无绑定为 null。 */
  readonly runId: string | null;
  readonly degradedTo: string | null;
}

/** 主机投影的当前队形快照（与 FormationView 绑定键同源）。 */
export interface ContributionEvidenceSnapshot {
  readonly workId: string;
  readonly formationId: string;
  readonly scenarioId: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly steps: readonly ContributionEvidenceStep[];
}

/** 接受计划的最小形状（主机经 orchestrationPlanGet + parseOrchestrationPlan 得到）。 */
export interface ContributionEvidenceAcceptedPlan {
  readonly workId: string;
  readonly planId: string;
  readonly version: number;
  readonly scenarioId: string;
  /** 只有 'ACTIVE' 视为接受计划。 */
  readonly status: string;
  /** 解析后的计划步；结构兼容 runtime PlanStep，判定只用 stepId/roleId。 */
  readonly steps: readonly { readonly stepId: string; readonly roleId: string }[];
}

/** 受信反查回执端口：复用 captureReceiptsOf 通道的封闭结果形状。 */
export type ContributionEvidenceReceiptsPort = (
  runId: string,
) => Promise<{ ok: true; receipts: readonly unknown[] } | { ok: false; error: string }>;

/** 单个计划供稿角色的最小状态。 */
export interface ContributionEvidenceRoleStatus {
  readonly roleId: string;
  readonly verdict: ContributionEvidenceVerdict;
  readonly code: ContributionEvidenceCode | null;
  readonly planId: string;
  readonly planVersion: number;
  /** 该角色贡献类步骤 id（按计划步序）。 */
  readonly stepIds: readonly string[];
  /** 命中的同 Run PROPOSED 候选计数；未查询到该步为 0。 */
  readonly candidateReceipts: number;
}

/** 判定结论：onlyCode 为整体码，roles 为逐角色最小状态，reasons 为固定短语（不透传底层文本）。 */
export interface ContributionEvidenceJudgment {
  readonly ok: boolean;
  readonly code: ContributionEvidenceCode;
  readonly planId: string;
  readonly planVersion: number;
  readonly roles: readonly ContributionEvidenceRoleStatus[];
  readonly reasons: readonly string[];
}

/** 判定入参：快照、防漂移重读、接受计划、计划供稿角色与受信反查端口。 */
export interface ContributionEvidenceRequest {
  readonly snapshot: ContributionEvidenceSnapshot;
  /** 异步查询结束后由模块重读的同一来源快照；缺省视同无重核（主机必须提供，缺失按形状非法拒）。 */
  readonly recheckSnapshot: () => ContributionEvidenceSnapshot;
  /** 接受计划记录；null 表示服务端无权威计划（一律拒，不支持零差异例外）。 */
  readonly acceptedPlan: ContributionEvidenceAcceptedPlan | null;
  /** 计划供稿角色；缺省与本轮既定口径一致（clinical.medical / clinical.stats）。 */
  readonly plannedRoles?: readonly string[];
  readonly receiptsByRun: ContributionEvidenceReceiptsPort;
}

export const DEFAULT_PLANNED_FEED_ROLES: readonly string[] = Object.freeze([
  'clinical.medical',
  'clinical.stats',
]);

const CONTRIBUTION_KIND = 'contribution';
const DONE_STATE = 'DONE';
const ACTIVE_PLAN_STATUS = 'ACTIVE';
const PROPOSED_STATUS = 'PROPOSED';

const nonEmptyText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/** 显式非贡献 kind（非空字符串且不是 contribution）不算贡献；缺失/空/非字符串保守按可能是贡献。 */
function contributionLike(kind: string | null): boolean {
  if (nonEmptyText(kind)) return kind.trim() === CONTRIBUTION_KIND;
  return true;
}

function reject(
  code: ContributionEvidenceCode,
  planId: string,
  planVersion: number,
  roles: readonly ContributionEvidenceRoleStatus[],
  reasons: readonly string[],
): ContributionEvidenceJudgment {
  return Object.freeze({ ok: false, code, planId, planVersion, roles: Object.freeze([...roles]), reasons: Object.freeze([...reasons]) });
}

/** 输入形状校验；任何缺字段/错型一律 INVALID_SHAPE（fail-closed，不做部分判定）。 */
function shapeInvalid(request: ContributionEvidenceRequest): string | null {
  const { snapshot, recheckSnapshot, receiptsByRun } = request;
  if (!snapshot || typeof snapshot !== 'object') return '快照缺失或非对象';
  if (!nonEmptyText(snapshot.workId) || !nonEmptyText(snapshot.formationId)
    || !nonEmptyText(snapshot.scenarioId) || !nonEmptyText(snapshot.planId)
    || typeof snapshot.planVersion !== 'number' || !Number.isInteger(snapshot.planVersion)
    || snapshot.planVersion < 1) return '快照绑定键缺失或非法';
  if (!Array.isArray(snapshot.steps)) return '快照缺 steps 数组';
  for (const step of snapshot.steps) {
    if (!step || typeof step !== 'object' || !nonEmptyText(step.stepId) || !nonEmptyText(step.roleId)
      || !nonEmptyText(step.state)) return '步骤行缺 stepId/roleId/state';
  }
  if (typeof recheckSnapshot !== 'function') return '缺防漂移重读函数';
  if (typeof receiptsByRun !== 'function') return '缺受信反查端口';
  if (request.plannedRoles !== undefined
    && (!Array.isArray(request.plannedRoles) || request.plannedRoles.some((role) => !nonEmptyText(role)))) {
    return '计划供稿角色列表非法';
  }
  return null;
}

/** 快照绑定键与全部步骤行的等值比较（漂移重核用；字段集固定，不比较未声明键）。 */
function snapshotSame(left: ContributionEvidenceSnapshot, right: ContributionEvidenceSnapshot): boolean {
  if (left.workId !== right.workId || left.formationId !== right.formationId
    || left.scenarioId !== right.scenarioId || left.planId !== right.planId
    || left.planVersion !== right.planVersion || left.steps.length !== right.steps.length) return false;
  for (let i = 0; i < left.steps.length; i++) {
    const a = left.steps[i];
    const b = right.steps[i];
    if (a.stepId !== b.stepId || a.roleId !== b.roleId || a.kind !== b.kind
      || a.state !== b.state || a.runId !== b.runId || a.degradedTo !== b.degradedTo) return false;
  }
  return true;
}

/** 同 Run 真实供稿回执判定：形状合法、status 为 DELIVERED（统一知识库供稿回执）或旧 PROPOSED（学习个案），
 *  sourceEvent.runId 与该步 Run 一致。 */
function isSameRunProposedReceipt(receipt: unknown, runId: string): boolean {
  if (!receipt || typeof receipt !== 'object') return false;
  const record = receipt as { status?: unknown; sourceEvent?: unknown };
  if (record.status !== PROPOSED_STATUS && record.status !== 'DELIVERED') return false;
  if (!record.sourceEvent || typeof record.sourceEvent !== 'object') return false;
  return (record.sourceEvent as { runId?: unknown }).runId === runId;
}

/**
 * 受信供稿证据判定。只做四方对齐，不做查询、鉴权或写操作；永不抛错。
 * 阶段B接线：snapshot 由已鉴权 Work 的队形读口投影，acceptedPlan 由 orchestrationPlanGet
 * 提供，receiptsByRun 复用 captureReceiptsOf 通道；路由只对外返回本结论的最小状态。
 */
export async function judgeContributionEvidence(
  request: ContributionEvidenceRequest,
): Promise<ContributionEvidenceJudgment> {
  if (!request || typeof request !== 'object') {
    return reject('CONTRIBUTION_EVIDENCE_INVALID_SHAPE', '', 0, [], ['判定入参缺失或非对象']);
  }
  const shapeError = shapeInvalid(request);
  if (shapeError !== null) {
    return reject('CONTRIBUTION_EVIDENCE_INVALID_SHAPE', '', 0, [], [shapeError]);
  }
  const { snapshot, recheckSnapshot, acceptedPlan, receiptsByRun } = request;
  const plannedRoles = request.plannedRoles ?? DEFAULT_PLANNED_FEED_ROLES;
  if (acceptedPlan === null) {
    return reject('CONTRIBUTION_EVIDENCE_PLAN_MISSING', snapshot.planId, snapshot.planVersion, [],
      ['缺权威接受计划，不得按未计划放行']);
  }
  if (!acceptedPlan || typeof acceptedPlan !== 'object' || !Array.isArray(acceptedPlan.steps)) {
    return reject('CONTRIBUTION_EVIDENCE_INVALID_SHAPE', snapshot.planId, snapshot.planVersion, [],
      ['接受计划形状非法']);
  }
  if (acceptedPlan.status !== ACTIVE_PLAN_STATUS) {
    return reject('CONTRIBUTION_EVIDENCE_PLAN_MISMATCH', snapshot.planId, snapshot.planVersion, [],
      ['计划非 ACTIVE，不视为接受计划']);
  }
  if (acceptedPlan.workId !== snapshot.workId || acceptedPlan.planId !== snapshot.planId
    || acceptedPlan.version !== snapshot.planVersion || acceptedPlan.scenarioId !== snapshot.scenarioId) {
    return reject('CONTRIBUTION_EVIDENCE_PLAN_MISMATCH', acceptedPlan.planId, acceptedPlan.version, [],
      ['计划与快照绑定不一致（work/planId/version/scenario）']);
  }

  const roles: ContributionEvidenceRoleStatus[] = [];
  const reasons: string[] = [];
  let blocked = false;
  let firstBlockCode: ContributionEvidenceCode = 'CONTRIBUTION_EVIDENCE_INVALID_SHAPE';
  const fail = (roleId: string, code: ContributionEvidenceCode, reason: string, stepIds: readonly string[]) => {
    if (!blocked) firstBlockCode = code;
    blocked = true;
    roles.push(Object.freeze({
      roleId, verdict: 'BLOCKED', code,
      planId: acceptedPlan.planId, planVersion: acceptedPlan.version,
      stepIds: Object.freeze([...stepIds]), candidateReceipts: 0,
    }));
    reasons.push(`${roleId}: ${reason}`);
  };
  for (const roleId of plannedRoles) {
    const planRoleSteps = acceptedPlan.steps.filter((step) => step.roleId === roleId);
    const formationRoleSteps = snapshot.steps.filter((step) => step.roleId === roleId);
    if (planRoleSteps.length === 0 && formationRoleSteps.length === 0) {
      // 接受计划与权威队形均无该角色步骤行：明确未计划，不强制（与客户端 guard 口径一致）。
      roles.push(Object.freeze({
        roleId, verdict: 'UNPLANNED', code: null,
        planId: acceptedPlan.planId, planVersion: acceptedPlan.version,
        stepIds: Object.freeze([]), candidateReceipts: 0,
      }));
      continue;
    }
    // 计划供稿步必须逐个落到权威执行步骤行（按 stepId 对齐）。
    const stepIds: string[] = [];
    let mappingBroken = false;
    for (const planStep of planRoleSteps) {
      const row = formationRoleSteps.find((step) => step.stepId === planStep.stepId);
      if (row === undefined) {
        fail(roleId, 'CONTRIBUTION_EVIDENCE_STEP_MISSING', '计划供稿步未落到权威执行步骤行', stepIds);
        mappingBroken = true;
        break;
      }
      if (!contributionLike(row.kind)) continue;
      if (!stepIds.includes(row.stepId)) stepIds.push(row.stepId);
    }
    if (mappingBroken) continue;
    if (stepIds.length === 0) {
      fail(roleId, 'CONTRIBUTION_EVIDENCE_STEP_MISSING', '计划供稿角色无贡献类步骤行', []);
      continue;
    }
    let roleFailed = false;
    let candidateReceipts = 0;
    for (const stepId of stepIds) {
      const row = formationRoleSteps.find((step) => step.stepId === stepId) as ContributionEvidenceStep;
      if (row.degradedTo !== null && row.degradedTo !== undefined) {
        fail(roleId, 'CONTRIBUTION_EVIDENCE_STEP_DEGRADED', '供稿步带降级记录，不改写 DONE', stepIds);
        roleFailed = true;
        break;
      }
      if (row.state !== DONE_STATE) {
        fail(roleId, row.state === 'DEGRADED' ? 'CONTRIBUTION_EVIDENCE_STEP_DEGRADED' : 'CONTRIBUTION_EVIDENCE_STEP_NOT_DONE',
          '供稿步未以 DONE 终态完成', stepIds);
        roleFailed = true;
        break;
      }
      if (!nonEmptyText(row.runId)) {
        fail(roleId, 'CONTRIBUTION_EVIDENCE_RUN_MISSING', 'DONE 供稿步未绑定真实 Run', stepIds);
        roleFailed = true;
        break;
      }
      let receipts;
      try {
        receipts = await receiptsByRun(row.runId);
      } catch {
        // 端口故障只给固定理由，不透传底层错误文本（防泄漏）。
        fail(roleId, 'CONTRIBUTION_EVIDENCE_QUERY_FAILED', '供稿证据受信反查失败', stepIds);
        roleFailed = true;
        break;
      }
      if (!receipts.ok) {
        fail(roleId, 'CONTRIBUTION_EVIDENCE_QUERY_FAILED', '供稿证据受信反查失败', stepIds);
        roleFailed = true;
        break;
      }
      const sameRun = receipts.receipts.filter((receipt) => isSameRunProposedReceipt(receipt, row.runId as string));
      if (sameRun.length === 0) {
        fail(roleId, 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE', '同 Run 无有效候选（空审无权威零差异）', stepIds);
        roleFailed = true;
        break;
      }
      candidateReceipts += sameRun.length;
    }
    if (roleFailed) continue;
    roles.push(Object.freeze({
      roleId, verdict: 'CONTRIBUTED', code: null,
      planId: acceptedPlan.planId, planVersion: acceptedPlan.version,
      stepIds: Object.freeze([...stepIds]), candidateReceipts,
    }));
  }

  // 异步结束后重核快照防漂移：绑定键或任一步骤行变化即整体拒。
  const recheck = recheckSnapshot();
  if (!recheck || typeof recheck !== 'object' || !snapshotSame(snapshot, recheck)) {
    return reject('CONTRIBUTION_EVIDENCE_DRIFT', snapshot.planId, snapshot.planVersion, roles,
      [...reasons, '异步查询期间队形快照漂移']);
  }
  if (blocked) {
    return reject(firstBlockCode, acceptedPlan.planId, acceptedPlan.version, roles, reasons);
  }
  return Object.freeze({
    ok: true, code: 'CONTRIBUTION_EVIDENCE_OK',
    planId: acceptedPlan.planId, planVersion: acceptedPlan.version,
    roles: Object.freeze([...roles]), reasons: Object.freeze([...reasons]),
  });
}

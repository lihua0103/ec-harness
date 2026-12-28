/** A2/B r4 受信供稿证据控制面投影（§9 入口适配模块：无存储、不抛错、fail-closed）。
 *
 *  把主机（PlatformControlService）提供的权威事实——已授权 Work 的「同份工作快照」队形
 *  视图（含真实 formationId）、权威接受计划记录、受信反查回执端口与异步后复核闭包——
 *  适配到 judgeContributionEvidence 的四方对齐判定，并对外只投影最小状态 {workId,
 *  formationId, scenarioId, planId, planVersion, ok, code, roles:[{roleId, verdict, code}]}：
 *  不返回候选、步骤 id、计数或理由，不透传底层错误文本。
 *
 *  口径（PROD02/03，F1→F2 裁决）：
 *  - 绑定与防漂移只认真实 formationId：视图自带 formationId（主机每次投影与异步复核
 *    各自从同一份 store 工作快照读取当前队形号与步骤行，不拼接、不复用旧 id）；
 *    身份漂移由判定器现有封闭码 CONTRIBUTION_EVIDENCE_DRIFT 整体拒；
 *  - 供稿角色白名单固定为 DEFAULT_PLANNED_FEED_ROLES（clinical.medical / clinical.stats），
 *    不接受主机入参扩名单；其余角色即使有计划与执行步骤也不进入输出；
 *  - 逐案核项目域：候选回执必须 status='PROPOSED'、sourceEvent.runId 与该步 Run 一致、
 *    且 projectId 与已授权 Work 一致；PROPOSED 只证存在、不是批准；
 *  - 计划只按接受计划记录（workId/planId/version/scenarioId/status）对齐，不拿不同域
 *    修订号比大小；异步后主机复核工作授权与计划仍 ACTIVE，任一失败整体降级保守失败
 *    并清空 roles：未知、无授权、非本项目、缺队形 id 不得返回成功。
 */

import {
  judgeContributionEvidence, DEFAULT_PLANNED_FEED_ROLES,
  type ContributionEvidenceAcceptedPlan, type ContributionEvidenceCode,
  type ContributionEvidenceSnapshot, type ContributionEvidenceStep,
} from './contribution-evidence.js';

/** 主机投影的「同份工作快照」队形视图（真实 formationId 必带；来源 store 工作快照 + 视图行）。 */
export interface WorkContributionEvidenceView {
  /** 当前工作快照的真实队形号；缺失/空串按形状非法保守拒（judge INVALID_SHAPE）。 */
  readonly formationId: string;
  readonly scenarioId: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly steps: readonly {
    readonly stepId: string;
    readonly roleId: string;
    readonly kind: string | null;
    readonly state: string;
    readonly runId: string | null;
    readonly degradedTo: string | null;
  }[];
}

/** 权威接受计划记录最小形状（主机经 orchestrationPlanGet + parseOrchestrationPlan 只取 stepId/roleId）。 */
export interface WorkContributionEvidencePlanRecord {
  readonly workId: string;
  readonly planId: string;
  readonly version: number;
  readonly scenarioId: string;
  readonly status: string;
  readonly steps: readonly { readonly stepId: string; readonly roleId: string }[];
}

/** 受信反查端口：主机实现（captureReceiptsOf 通道）；失败只报 ok:false，不携带底层文本。 */
export type WorkContributionEvidenceReceiptsPort = (
  runId: string,
) => Promise<{ ok: true; receipts: readonly unknown[] } | { ok: false }>;

/** 主机事实与复核闭包：全部服务端权威来源，不收客户端自报。 */
export interface WorkContributionEvidenceHost {
  readonly workId: string;
  /** 已授权 Work 的项目域；缺失时所有候选按非本项目排除（fail-closed）。 */
  readonly projectId: string | undefined;
  /** 已授权 Work 的当前队形视图（含真实 formationId）；null 表示该 Work 尚无队形。 */
  readonly view: WorkContributionEvidenceView | null;
  /** 权威接受计划记录；null 表示无权威计划（一律拒，不支持零差异例外）。 */
  readonly planRecord: WorkContributionEvidencePlanRecord | null;
  /** 受信反查回执端口（captureReceiptsOf 通道）。 */
  readonly receiptsByRun: WorkContributionEvidenceReceiptsPort;
  /** 同步重读同一来源视图（异步结束后判定器重核快照防漂移）；读失败按漂移保守拒。 */
  readonly readView: () => WorkContributionEvidenceView;
  /** 异步后复核工作授权（getWork 真实授权；失败抛错，按保守失败降级）。 */
  readonly reauthorize: () => void;
  /** 异步后复核计划仍有效（记录存在、仍 ACTIVE 且绑定键不变；不比不同域修订号）。 */
  readonly planStillActive: () => boolean;
}

/** 对外最小投影：仅必要状态，不含候选、步骤 id、计数、理由或底层错误文本。 */
export interface WorkContributionEvidenceProjection {
  readonly workId: string;
  readonly formationId: string;
  readonly scenarioId: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly ok: boolean;
  readonly code: string;
  readonly roles: readonly { readonly roleId: string; readonly verdict: string; readonly code: string | null }[];
}

const nonEmptyText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/** 逐案核项目域与同 Run：只保留 status='PROPOSED'、sourceEvent.runId 与该步 Run 一致、
 *  且 projectId 与已授权 Work 一致的候选；项目域缺失/不等一律排除（保守，不猜归属）。 */
function sameDomainSameRunProposed(
  receipts: readonly unknown[],
  runId: string,
  projectId: string | undefined,
): readonly unknown[] {
  if (!nonEmptyText(projectId)) return [];
  return receipts.filter((receipt) => {
    if (!receipt || typeof receipt !== 'object') return false;
    const record = receipt as { status?: unknown; projectId?: unknown; sourceEvent?: unknown };
    if (record.status !== 'PROPOSED') return false;
    if (record.projectId !== projectId) return false;
    if (!record.sourceEvent || typeof record.sourceEvent !== 'object') return false;
    return (record.sourceEvent as { runId?: unknown }).runId === runId;
  });
}

/** 接受计划记录只取判定最小形状；记录缺失/形状非法按缺权威计划拒（主机已解析计划步）。 */
function acceptedPlanOf(record: WorkContributionEvidencePlanRecord | null): ContributionEvidenceAcceptedPlan | null {
  if (record === null || typeof record !== 'object' || !Array.isArray(record.steps)) return null;
  return {
    workId: record.workId,
    planId: record.planId,
    version: record.version,
    scenarioId: record.scenarioId,
    status: record.status,
    steps: record.steps,
  };
}

/** 把主机事实适配为判定并投影最小状态；永不抛错，任何异常路径折算保守失败。 */
export async function projectWorkContributionEvidence(
  host: WorkContributionEvidenceHost,
): Promise<WorkContributionEvidenceProjection> {
  if (!host || typeof host !== 'object') {
    return Object.freeze({
      workId: '', formationId: '', scenarioId: '', planId: '', planVersion: 0,
      ok: false, code: 'CONTRIBUTION_EVIDENCE_INVALID_SHAPE' as ContributionEvidenceCode,
      roles: Object.freeze([]),
    });
  }
  const view = host.view;
  if (view === null || typeof view !== 'object') {
    // 该 Work 尚无队形：无权威执行步骤与计划绑定，保守按缺计划拒，不返回成功。
    return Object.freeze({
      workId: host.workId, formationId: '', scenarioId: '', planId: '', planVersion: 0,
      ok: false, code: 'CONTRIBUTION_EVIDENCE_PLAN_MISSING', roles: Object.freeze([]),
    });
  }
  const toRows = (input: WorkContributionEvidenceView): ContributionEvidenceStep[] => input.steps.map((step) => ({
    stepId: step.stepId,
    roleId: step.roleId,
    kind: typeof step.kind === 'string' && step.kind.length > 0 ? step.kind : null,
    state: step.state,
    runId: step.runId ?? null,
    degradedTo: step.degradedTo ?? null,
  }));
  const snapshotOf = (input: WorkContributionEvidenceView): ContributionEvidenceSnapshot => Object.freeze({
    workId: host.workId,
    formationId: input.formationId,
    scenarioId: input.scenarioId,
    planId: input.planId,
    planVersion: input.planVersion,
    steps: Object.freeze(toRows(input)),
  });
  // 重读失败（授权变化/队形消失等）返回恒不等哨兵，由判定器折算 DRIFT，不透传原因。
  const recheckSnapshot = (): ContributionEvidenceSnapshot => {
    try {
      return snapshotOf(host.readView());
    } catch {
      return Object.freeze({
        workId: '', formationId: '', scenarioId: '', planId: '', planVersion: 0,
        steps: Object.freeze([]),
      });
    }
  };
  const acceptedPlan = acceptedPlanOf(host.planRecord);
  const receiptsByRun = async (runId: string) => {
    const query = await host.receiptsByRun(runId);
    if (!query.ok) return { ok: false as const, error: '受信反查不可用' };
    return { ok: true as const, receipts: sameDomainSameRunProposed(query.receipts, runId, host.projectId) };
  };
  let judgment;
  try {
    judgment = await judgeContributionEvidence({
      snapshot: snapshotOf(view),
      recheckSnapshot,
      acceptedPlan,
      // 白名单固定为默认两岗位，不接受任何入参扩名单。
      plannedRoles: DEFAULT_PLANNED_FEED_ROLES,
      receiptsByRun,
    });
  } catch {
    // 判定器契约是不抛错；此路径仅防主机事实形状异常，折算保守失败。
    return Object.freeze({
      workId: host.workId, formationId: view.formationId, scenarioId: view.scenarioId,
      planId: view.planId, planVersion: view.planVersion,
      ok: false, code: 'CONTRIBUTION_EVIDENCE_QUERY_FAILED', roles: Object.freeze([]),
    });
  }
  if (judgment.ok) {
    let rechecked = false;
    try {
      host.reauthorize();
      rechecked = host.planStillActive() === true;
    } catch {
      rechecked = false;
    }
    if (!rechecked) {
      // 异步后授权或计划复核未通过：整体降级保守失败并清空 roles，不返回成功、不留中间结论。
      return Object.freeze({
        workId: host.workId, formationId: view.formationId, scenarioId: view.scenarioId,
        planId: view.planId, planVersion: view.planVersion,
        ok: false, code: 'CONTRIBUTION_EVIDENCE_DRIFT', roles: Object.freeze([]),
      });
    }
  }
  return Object.freeze({
    workId: host.workId,
    formationId: view.formationId,
    scenarioId: view.scenarioId,
    planId: judgment.planId,
    planVersion: judgment.planVersion,
    ok: judgment.ok,
    code: judgment.code,
    roles: Object.freeze(judgment.roles.map((role) => Object.freeze({
      roleId: role.roleId,
      verdict: role.verdict,
      code: role.code,
    }))),
  });
}

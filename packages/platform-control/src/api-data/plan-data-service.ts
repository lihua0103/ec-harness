/** 控制面工作台计划数据服务（E2–E4 三个端点）。
 *
 *  只依赖注入的最小读写口，不持 PlatformControlService；映射与改派规则全部复用内核：
 *  planActivity 走 buildPlanActivityInput，planSnapshot 走 planSnapshotOf，reassign 走
 *  reassignPlan。http.ts 与 service.ts 的接线由后续任务完成。
 */
import type { OrchestrationPlan } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { FormationSnapshot } from '../formation-store.js';
import type { OrchestrationPlanRecord } from '../orchestration-plan-store.js';
import type { RunRecord } from '../store.js';
import {
  reassignPlan,
  type ReassignChange,
  type ReassignOutcome,
  type ReassignPorts,
} from '../formation-executor/plan-reassign.js';
import { buildPlanActivityInput, type GoalStepShape } from './plan-activity-input.js';
import { planSnapshotOf } from './plan-snapshot.js';

/** 计划数据服务的最小依赖：计划读口、队形/运行读口与改派写口。 */
export interface PlanDataPorts {
  /** 该 Work 当前参与调度的计划（ACTIVE 中 version 最大的一版）；没有返回 undefined。 */
  activePlanOf(workId: string): OrchestrationPlanRecord | undefined;
  /** 该 Work 的全部计划版本，按 version 升序；没有返回空数组。 */
  plansOf(workId: string): readonly OrchestrationPlanRecord[];
  /** 该 Work 最新队形快照；没有队形返回 undefined。 */
  formationOf(workId: string): FormationSnapshot | undefined;
  /** 该 Work 的 Run 记录清单；没有返回空数组。 */
  runsOf(workId: string): RunRecord[];
  /** 某个 Run 已登记的工件（名称与摘要）；没有返回空数组。 */
  artifactsOf(runId: string): readonly { name: string; digest: string }[];
  /** 该 Work 的某步骤是否已启动（运行中或已排队定序）。 */
  stepStartedOf(workId: string, stepId: string): boolean;
  /** 计划文档的摘要，由端口决定规范化口径。 */
  digestOf(plan: OrchestrationPlan): string;
  /** 旧版本 CAS 置 SUPERSEDED：返回 false 表示修订号已被并发改派抢先。 */
  supersedePlan(planId: string, version: number): boolean;
  /** 新版本计划落库。 */
  saveNewPlan(record: OrchestrationPlanRecord): void;
  /** 当前时刻（ISO 文本），新版本计划行的 createdAt。 */
  now(): string;
}

/** 改派入参：改动清单与调用方读到的计划修订号；workId 由端点路径给出。 */
export interface PlanReassignRequest {
  changes: readonly ReassignChange[];
  expectedPlanRevision: number;
}

/** 角色目标：取该步骤的产出清单；无产出时退回步骤 id，保证每个角色都有一条非空目标。 */
const goalOfStep = (step: GoalStepShape): string =>
  step.outputs.length > 0 ? `产出 ${step.outputs.join('、')}` : `执行步骤 ${step.stepId}`;

/** 运行状态查询：在该 Work 的 Run 清单里按 runId 找 Run，取其快照状态；找不到返回 undefined。 */
const runStateOfRuns = (runs: readonly RunRecord[]): ((runId: string) => string | undefined) => {
  const stateByRunId = new Map<string, string>(runs.map((run) => [run.runId, run.snapshot.state]));
  return (runId) => stateByRunId.get(runId);
};

/** 把计划数据端口收敛成改派内核的端口：六个成员逐一转调，不改变语义。 */
const reassignPortsOf = (deps: PlanDataPorts): ReassignPorts => ({
  activePlanOf: (workId) => deps.activePlanOf(workId),
  stepStartedOf: (workId, stepId) => deps.stepStartedOf(workId, stepId),
  digestOf: (plan) => deps.digestOf(plan),
  now: () => deps.now(),
  supersedePlan: (planId, version) => deps.supersedePlan(planId, version),
  saveNewPlan: (record) => deps.saveNewPlan(record),
});

/** 工作台计划数据服务：三个端点，读口只读，改派经内核落库。 */
export class PlanDataService {
  constructor(private readonly deps: PlanDataPorts) {}

  /** E2 GET /api/works/:id/plan-activity：计划版本 × 队形 × Run 工件 → 计划活动入参。
   *  plans 传该 Work 的全部版本（活动视图要展示改策前后各版），不是只取活动版。 */
  planActivity(workId: string): ReturnType<typeof buildPlanActivityInput> {
    const runs = this.deps.runsOf(workId);
    return buildPlanActivityInput({
      workId,
      plans: this.deps.plansOf(workId),
      formation: this.deps.formationOf(workId),
      goalOf: goalOfStep,
      runs,
      artifactsOf: (runId) => this.deps.artifactsOf(runId),
    });
  }

  /** E3 GET /api/works/:id/plan：活动计划 × 队形 × Run 状态 → 计划快照；没有活动计划抛 ORCHESTRATION_PLAN_NOT_FOUND。
   *  队形步骤与计划步骤按 stepId 对齐；队形头行的 planVersion 只作记录，不参与对齐（改派不重启队形）。 */
  planSnapshot(workId: string): ReturnType<typeof planSnapshotOf> {
    const plan = this.deps.activePlanOf(workId);
    if (plan === undefined) throw new PlatformError('ORCHESTRATION_PLAN_NOT_FOUND', workId);
    return planSnapshotOf({
      plan,
      formation: this.deps.formationOf(workId),
      runStateOf: runStateOfRuns(this.deps.runsOf(workId)),
    });
  }

  /** E4 POST /api/works/:id/plan/reassign：按内核规则改派未开始步骤；拒改返回 { ok: false, code }。
   *  返回合同就是内核的 ReassignOutcome：工作台按它实现（领域拒绝也走 ok:false、HTTP 200），
   *  不改成抛错。 */
  reassign(workId: string, input: PlanReassignRequest): ReassignOutcome {
    return reassignPlan(reassignPortsOf(this.deps), {
      workId,
      changes: input.changes,
      expectedPlanRevision: input.expectedPlanRevision,
    });
  }
}

export function createPlanDataService(deps: PlanDataPorts): PlanDataService {
  return new PlanDataService(deps);
}

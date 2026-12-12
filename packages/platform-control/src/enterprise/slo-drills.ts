/** ENT-06 SLO 演练与预案登记：在 SLI/SLO 目标之外，记录演练结果与三类预案的登记/查询。
 *  三类预案是封闭枚举（容量、依赖故障、数据损坏）；演练必须写明场景、结果与证据引用，
 *  没有证据引用的「通过」不算通过。纯内存台账，不读时钟，由启动层决定持久化。 */
import { PlatformError } from '../registry.js';

/** 三类预案的封闭枚举。 */
export const SLO_CONTINGENCY_KINDS = ['capacity', 'dependency-failure', 'data-corruption'] as const;

/** 一类预案。 */
export type SloContingencyKind = (typeof SLO_CONTINGENCY_KINDS)[number];

/** 演练结果：通过、失败或未执行（未执行必须给原因）。 */
export type SloDrillResult = 'PASS' | 'FAIL' | 'NOT_RUN';

/** 一次演练记录：场景、结果、证据引用与执行时刻。 */
export interface SloDrillRecord {
  drillId: string;
  serviceId: string;
  scenario: string;
  result: SloDrillResult;
  /** 证据位置；NOT_RUN 时可为空，PASS/FAIL 必须非空。 */
  evidenceRef: string;
  /** NOT_RUN 的原因；其余结果忽略。 */
  note?: string;
  executedAt: string;
}

/** 一份预案：覆盖哪类故障、处置步骤与负责人。 */
export interface SloContingencyPlan {
  planId: string;
  serviceId: string;
  kind: SloContingencyKind;
  steps: readonly string[];
  owner: string;
  registeredAt: string;
}

/** 登记与查询的公开方法面；同 ID 重复登记以首见为准（幂等）。 */
export interface SloDrillRegistry {
  recordDrill(record: SloDrillRecord): SloDrillRecord;
  recordPlan(plan: SloContingencyPlan): SloContingencyPlan;
  listDrills(serviceId?: string): SloDrillRecord[];
  listPlans(serviceId?: string): SloContingencyPlan[];
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** 创建内存台账；所有写入口先校验，非法记录抛 `SLO_DRILL_INVALID`，零写入。 */
export function createSloDrillRegistry(): SloDrillRegistry {
  const drills = new Map<string, SloDrillRecord>();
  const plans = new Map<string, SloContingencyPlan>();
  const cloneDrill = (record: SloDrillRecord): SloDrillRecord => ({ ...record });
  const clonePlan = (plan: SloContingencyPlan): SloContingencyPlan => ({ ...plan, steps: [...plan.steps] });
  return {
    recordDrill(record) {
      if (!nonEmpty(record.drillId) || !nonEmpty(record.serviceId) || !nonEmpty(record.scenario)) {
        throw new PlatformError('SLO_DRILL_INVALID', 'drillId/serviceId/scenario');
      }
      if (!['PASS', 'FAIL', 'NOT_RUN'].includes(record.result)) {
        throw new PlatformError('SLO_DRILL_INVALID', 'result');
      }
      if (record.result === 'NOT_RUN' ? !nonEmpty(record.note) : !nonEmpty(record.evidenceRef)) {
        throw new PlatformError('SLO_DRILL_INVALID', record.result === 'NOT_RUN' ? 'note' : 'evidenceRef');
      }
      if (!nonEmpty(record.executedAt) || !Number.isFinite(Date.parse(record.executedAt))) {
        throw new PlatformError('SLO_DRILL_INVALID', 'executedAt');
      }
      const existing = drills.get(record.drillId);
      if (existing !== undefined) return cloneDrill(existing);
      drills.set(record.drillId, cloneDrill(record));
      return cloneDrill(record);
    },
    recordPlan(plan) {
      if (!nonEmpty(plan.planId) || !nonEmpty(plan.serviceId) || !nonEmpty(plan.owner)) {
        throw new PlatformError('SLO_DRILL_INVALID', 'planId/serviceId/owner');
      }
      if (!SLO_CONTINGENCY_KINDS.includes(plan.kind)) throw new PlatformError('SLO_DRILL_INVALID', 'kind');
      if (!Array.isArray(plan.steps) || plan.steps.length === 0 || plan.steps.some((step) => !nonEmpty(step))) {
        throw new PlatformError('SLO_DRILL_INVALID', 'steps');
      }
      if (!nonEmpty(plan.registeredAt) || !Number.isFinite(Date.parse(plan.registeredAt))) {
        throw new PlatformError('SLO_DRILL_INVALID', 'registeredAt');
      }
      const existing = plans.get(plan.planId);
      if (existing !== undefined) return clonePlan(existing);
      plans.set(plan.planId, clonePlan(plan));
      return clonePlan(plan);
    },
    listDrills(serviceId) {
      return [...drills.values()]
        .filter((record) => serviceId === undefined || record.serviceId === serviceId)
        .sort((left, right) => left.executedAt.localeCompare(right.executedAt) || left.drillId.localeCompare(right.drillId))
        .map(cloneDrill);
    },
    listPlans(serviceId) {
      return [...plans.values()]
        .filter((plan) => serviceId === undefined || plan.serviceId === serviceId)
        .sort((left, right) => left.kind.localeCompare(right.kind) || left.planId.localeCompare(right.planId))
        .map(clonePlan);
    },
  };
}

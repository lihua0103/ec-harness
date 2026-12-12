/** ENT-07 成本中心对账与超阈告警：按成本中心与账期汇总「用量 × 单价」，与预算比较；
 *  超过阈值（默认预算 100%）即生成一条告警并写审计。同账期重复对账不重复告警（幂等键为
 *  成本中心 + 账期），告警可查询。纯内存台账，不读时钟；持久化由启动层决定。 */
import { PlatformError } from '../registry.js';

/** 预算：一个成本中心在一个账期的上限（分）。 */
export interface CostCenterBudget {
  costCenterId: string;
  period: string;
  budgetCents: number;
}

/** 用量登记：数量与单价（分）；同 entryId 重复登记以首见为准。 */
export interface CostUsageEntry {
  entryId: string;
  costCenterId: string;
  period: string;
  quantity: number;
  unitPriceCents: number;
}

/** 一条超阈告警：用量、预算与超出金额。 */
export interface CostAlert {
  alertId: string;
  costCenterId: string;
  period: string;
  usageCents: number;
  budgetCents: number;
  overByCents: number;
  createdAt: string;
}

/** 对账结果：有预算时给差异与是否超阈；没有预算时 varianceCents=null。 */
export interface CostReconciliation {
  costCenterId: string;
  period: string;
  usageCents: number;
  budgetCents: number | null;
  varianceCents: number | null;
  overBudget: boolean;
  /** 本次对账新产生的告警；重复对账返回 null。 */
  alert: CostAlert | null;
}

/** 审计回调：由调用方注入，事件名固定为 COST_CENTER_BUDGET_EXCEEDED。 */
export type CostAudit = (event: Record<string, unknown>) => void;

/** 成本中心台账的公开方法面。 */
export interface CostCenterLedger {
  recordBudget(budget: CostCenterBudget): CostCenterBudget;
  recordUsage(entry: CostUsageEntry): CostUsageEntry;
  reconcile(costCenterId: string, period: string, at: string, thresholdRatio?: number): CostReconciliation;
  alerts(costCenterId?: string): CostAlert[];
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const validCents = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 创建台账：写入前校验，非法输入抛 `COST_CENTER_INVALID`，零写入。 */
export function createCostCenterLedger(
  audit: CostAudit = () => {},
  now: () => string = () => new Date().toISOString(),
): CostCenterLedger {
  const budgets = new Map<string, CostCenterBudget>();
  const usage = new Map<string, CostUsageEntry>();
  const alerts = new Map<string, CostAlert>();
  const budgetKey = (costCenterId: string, period: string): string => `${costCenterId}::${period}`;
  return {
    recordBudget(budget) {
      if (!nonEmpty(budget.costCenterId) || !nonEmpty(budget.period)) {
        throw new PlatformError('COST_CENTER_INVALID', 'costCenterId/period');
      }
      if (!validCents(budget.budgetCents)) throw new PlatformError('COST_CENTER_INVALID', 'budgetCents');
      const existing = budgets.get(budgetKey(budget.costCenterId, budget.period));
      if (existing !== undefined) return { ...existing };
      budgets.set(budgetKey(budget.costCenterId, budget.period), { ...budget });
      return { ...budget };
    },
    recordUsage(entry) {
      if (!nonEmpty(entry.entryId) || !nonEmpty(entry.costCenterId) || !nonEmpty(entry.period)) {
        throw new PlatformError('COST_CENTER_INVALID', 'entryId/costCenterId/period');
      }
      if (
        typeof entry.quantity !== 'number' || !Number.isFinite(entry.quantity) || entry.quantity < 0 ||
        !validCents(entry.unitPriceCents)
      ) {
        throw new PlatformError('COST_CENTER_INVALID', 'quantity/unitPriceCents');
      }
      const existing = usage.get(entry.entryId);
      if (existing !== undefined) return { ...existing };
      usage.set(entry.entryId, { ...entry });
      return { ...entry };
    },
    reconcile(costCenterId, period, at, thresholdRatio = 1) {
      if (!nonEmpty(costCenterId) || !nonEmpty(period)) throw new PlatformError('COST_CENTER_INVALID', 'costCenterId/period');
      if (!Number.isFinite(thresholdRatio) || thresholdRatio <= 0) {
        throw new PlatformError('COST_CENTER_INVALID', 'thresholdRatio');
      }
      const usageCents = [...usage.values()]
        .filter((entry) => entry.costCenterId === costCenterId && entry.period === period)
        .reduce((sum, entry) => sum + Math.round(entry.quantity * entry.unitPriceCents), 0);
      const budget = budgets.get(budgetKey(costCenterId, period));
      if (budget === undefined) {
        return { costCenterId, period, usageCents, budgetCents: null, varianceCents: null, overBudget: false, alert: null };
      }
      const budgetCents = budget.budgetCents;
      const varianceCents = usageCents - budgetCents;
      const overBudget = usageCents > budgetCents * thresholdRatio;
      if (!overBudget) {
        return { costCenterId, period, usageCents, budgetCents, varianceCents, overBudget, alert: null };
      }
      const alertId = `cost-center-over-budget:${costCenterId}:${period}`;
      const existing = alerts.get(alertId);
      if (existing !== undefined) {
        return { costCenterId, period, usageCents, budgetCents, varianceCents, overBudget, alert: null };
      }
      const alert: CostAlert = {
        alertId, costCenterId, period, usageCents, budgetCents,
        overByCents: usageCents - budgetCents, createdAt: at,
      };
      alerts.set(alertId, alert);
      audit({
        event: 'COST_CENTER_BUDGET_EXCEEDED',
        alertId,
        costCenterId,
        period,
        usageCents,
        budgetCents,
        overByCents: alert.overByCents,
        createdAt: at,
      });
      return { costCenterId, period, usageCents, budgetCents, varianceCents, overBudget, alert: { ...alert } };
    },
    alerts(costCenterId) {
      return [...alerts.values()]
        .filter((alert) => costCenterId === undefined || alert.costCenterId === costCenterId)
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.alertId.localeCompare(right.alertId))
        .map((alert) => ({ ...alert }));
    },
  };
}

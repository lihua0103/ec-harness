/** 决策策略（AUT-01）：场景 × 角色 × 动作 → 自治档位 A0–A3，按版本并存并带生效时间。
 *  查询按 specificity 取最具体一条：场景精确 > 场景通配（'*'），角色精确 > 角色通配（'*'）；
 *  同分取版本高者、再取生效时间晚者。未命中返回 undefined，调用方按最保守档 A0 处理（AUT-02）。
 *  全局停止生效时的档位校正见 resolveEffectiveLevel（AUT-09）：A2/A3 降为 A1，A0/A1 不变。 */
import { DatabaseSync } from 'node:sqlite';
import {
  adjustedAutonomyLevel,
  shiftAutonomyByTier,
  tierAdjustmentOf,
  type AutonomyLevel,
  type AutonomyThresholds,
  type ExperienceLevel,
  type RoleScenarioRecord,
  type TrackAction,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';

/** 四档封闭清单（与 runtime 的 AutonomyLevel 同口径）。 */
export const DECISION_LEVELS: readonly AutonomyLevel[] = ['A0', 'A1', 'A2', 'A3'];

/** 未命中策略时的保守档（AUT-02：缺策略采用保守档，记录决策依据由调用方完成）。 */
export const CONSERVATIVE_LEVEL: AutonomyLevel = 'A0';

/** 场景或角色的通配值：只在策略规则里出现，查询入参不接受。 */
export const POLICY_WILDCARD = '*';

/** 一条策略规则的内存形态（decision_policy 一行）。 */
export interface DecisionPolicyRule {
  policyId: string;
  /** 目标场景 ID 或 '*'。 */
  scenarioId: string;
  /** 目标角色 ID 或 '*'。 */
  roleId: string;
  action: string;
  level: AutonomyLevel;
  version: number;
  /** 生效时刻（ISO 文本）；查询只取 effective_from <= at 的规则。 */
  effectiveFrom: string;
  createdAt: string;
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

const isLevel = (value: unknown): value is AutonomyLevel =>
  typeof value === 'string' && DECISION_LEVELS.some((level) => level === value);

/** 写入前的封闭校验：档位、版本、生效时间与标识形状；不合法抛 DECISION_POLICY_INVALID（零写入）。 */
function assertRule(record: DecisionPolicyRule): void {
  const fail = (detail: string): never => {
    throw new PlatformError('DECISION_POLICY_INVALID', detail);
  };
  if (typeof record.policyId !== 'string' || !identifier.test(record.policyId)) fail(`policyId: ${String(record.policyId)}`);
  if (typeof record.scenarioId !== 'string' || (record.scenarioId !== POLICY_WILDCARD && !identifier.test(record.scenarioId))) {
    fail(`scenarioId: ${String(record.scenarioId)}`);
  }
  if (typeof record.roleId !== 'string' || (record.roleId !== POLICY_WILDCARD && !identifier.test(record.roleId))) {
    fail(`roleId: ${String(record.roleId)}`);
  }
  if (typeof record.action !== 'string' || !identifier.test(record.action)) fail(`action: ${String(record.action)}`);
  if (!isLevel(record.level)) fail(`level: ${String(record.level)}`);
  if (!Number.isSafeInteger(record.version) || record.version < 1) fail(`version: ${String(record.version)}`);
  if (typeof record.effectiveFrom !== 'string' || Number.isNaN(Date.parse(record.effectiveFrom))) {
    fail(`effectiveFrom: ${String(record.effectiveFrom)}`);
  }
}

/** 写入一条策略规则；同 (policy_id, version) 覆盖写。不自带事务。副作用：插入或覆盖一行。 */
export function decisionPolicyRulePut(db: DatabaseSync, record: DecisionPolicyRule): void {
  assertRule(record);
  db.prepare(
    `INSERT INTO decision_policy(policy_id,scenario_id,role_id,action,level,version,effective_from,created_at)
     VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT(policy_id, version) DO UPDATE SET scenario_id=excluded.scenario_id, role_id=excluded.role_id,
       action=excluded.action, level=excluded.level, effective_from=excluded.effective_from, created_at=excluded.created_at`,
  ).run(
    record.policyId, record.scenarioId, record.roleId, record.action, record.level,
    record.version, record.effectiveFrom, record.createdAt,
  );
}

const decodeRuleRow = (row: Record<string, unknown>): DecisionPolicyRule => ({
  policyId: String(row.policy_id),
  scenarioId: String(row.scenario_id),
  roleId: String(row.role_id),
  action: String(row.action),
  level: String(row.level) as AutonomyLevel,
  version: Number(row.version),
  effectiveFrom: String(row.effective_from),
  createdAt: String(row.created_at),
});

/** 解析一条规则的完整记录（供调用方写审计依据）：返回命中的规则；未命中返回 undefined。只读。 */
export function resolvePolicyRule(
  db: DatabaseSync,
  query: { scenarioId: string; roleId: string; action: string; at?: string },
): DecisionPolicyRule | undefined {
  const rows = db.prepare(
    `SELECT * FROM decision_policy WHERE action=? AND (scenario_id=? OR scenario_id=?) AND (role_id=? OR role_id=?)
       AND effective_from<=? ORDER BY version DESC, effective_from DESC`,
  ).all(
    query.action, query.scenarioId, POLICY_WILDCARD, query.roleId, POLICY_WILDCARD,
    query.at ?? new Date().toISOString(),
  );
  let best: DecisionPolicyRule | undefined;
  let bestScore = -1;
  for (const row of rows) {
    const rule = decodeRuleRow(row);
    const scenarioExact = rule.scenarioId === query.scenarioId;
    const roleExact = rule.roleId === query.roleId;
    const score = (scenarioExact ? 2 : 0) + (roleExact ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = rule;
    }
  }
  return best;
}

/** 战绩驱动的档位调整入参（AUT-05 / ROL-07）：战绩、动作、租户上限、阈值与环境变更事实，
 *  tier 可选——给定时先按经验档位平移一档，再套动作区间与租户上限。 */
export interface PolicyTrackAdjustment {
  record: RoleScenarioRecord;
  action: TrackAction;
  tenantCap: AutonomyLevel;
  thresholds: AutonomyThresholds;
  environmentChanged: boolean;
  tier?: ExperienceLevel | null;
}

/** 解析场景 × 角色 × 动作的档位；未命中返回 undefined，调用方按 CONSERVATIVE_LEVEL（A0）处理。
 *  给了 adjustment 时在命中档位上按战绩收紧/放宽（区间沿用 runtime 的 ACTION_RANGES）：
 *  tier 先平移一档，再由 adjustedAutonomyLevel 按被纠正率与完成数调整。只读。 */
export function resolvePolicy(
  db: DatabaseSync,
  scenarioId: string,
  roleId: string,
  action: string,
  at?: string,
  adjustment?: PolicyTrackAdjustment,
): AutonomyLevel | undefined {
  const level = resolvePolicyRule(db, { scenarioId, roleId, action, ...(at === undefined ? {} : { at }) })?.level;
  if (level === undefined || adjustment === undefined) return level;
  const tiered = shiftAutonomyByTier(level, tierAdjustmentOf(adjustment.tier ?? null).autonomyDelta);
  return adjustedAutonomyLevel({
    base: tiered,
    action: adjustment.action,
    tenantCap: adjustment.tenantCap,
    record: adjustment.record,
    thresholds: adjustment.thresholds,
    environmentChanged: adjustment.environmentChanged,
  }).level;
}

/** 全局停止生效时的档位校正（AUT-09）：激活时 A2/A3 降为 A1，A0/A1 不变；
 *  未命中策略（undefined）按保守档 A0 处理。纯函数，不改入参。 */
export function resolveEffectiveLevel(policyLevel: AutonomyLevel | undefined, globalStopActive: boolean): AutonomyLevel {
  if (policyLevel === undefined) return CONSERVATIVE_LEVEL;
  if (globalStopActive && (policyLevel === 'A2' || policyLevel === 'A3')) return 'A1';
  return policyLevel;
}

/** 列出某场景的全部规则版本（按版本倒序），供策略变更审计与导出使用。只读。 */
export function decisionPolicyRulesForScenario(db: DatabaseSync, scenarioId: string): DecisionPolicyRule[] {
  const rows = db.prepare(
    'SELECT * FROM decision_policy WHERE scenario_id=? OR scenario_id=? ORDER BY version DESC, policy_id',
  ).all(scenarioId, POLICY_WILDCARD);
  return rows.map((row) => decodeRuleRow(row));
}

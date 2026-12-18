/** 决策策略（AUT-01）：场景 × 角色 × 动作 → 自治档位 A0–A3，按版本并存并带生效时间。
 *  查询按 specificity 取最具体一条：场景精确 > 场景通配（'*'），角色精确 > 角色通配（'*'）；
 *  同分取版本高者、再取生效时间晚者。未命中返回 undefined，调用方按最保守档 A0 处理（AUT-02）。
 *  全局停止生效时的档位校正见 resolveEffectiveLevel（AUT-09）：A2/A3 降为 A1，A0/A1 不变。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { AuthorizationError, type Principal } from '../policy.js';
import {
  adjustedAutonomyLevel,
  shiftAutonomyByTier,
  tierAdjustmentOf,
  type AutonomyLevel,
  type AutonomyThresholds,
  type AdjustedLevel,
  type ExperienceLevel,
  type RoleScenarioRecord,
  type TrackAction,
} from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { DecisionSwitches } from '../config.js';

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
export function decisionPolicyRulePut(db: PgConnection, record: DecisionPolicyRule): void {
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
  db: PgConnection,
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
 *  经验档仅能收紧或支持一次有证据的放宽，无法更改原始策略基准。 */
export interface PolicyTrackAdjustment {
  record: RoleScenarioRecord;
  /** 独立复核与纠正均可追溯至封存 Run 的样本数。累计完成数不能替代。 */
  verifiedCompletions?: number;
  action: TrackAction;
  tenantCap: AutonomyLevel;
  thresholds: AutonomyThresholds;
  environmentChanged: boolean;
  tier?: ExperienceLevel | null;
}

/** 解析场景 × 角色 × 动作的档位并套战绩调整，返回完整调整结论（档位 + 方向 + 依据）。
 *  给了 adjustment 时在命中档位上按战绩收紧/放宽；未命中策略返回 undefined。
 *  方向供调用方判定「首次放宽」是否要人确认（AUT-05），本函数只算不写。 */
export function resolvePolicyAdjustment(
  db: PgConnection,
  scenarioId: string,
  roleId: string,
  action: string,
  at: string | undefined,
  adjustment: PolicyTrackAdjustment,
): AdjustedLevel | undefined {
  const level = resolvePolicyRule(db, { scenarioId, roleId, action, ...(at === undefined ? {} : { at }) })?.level;
  if (level === undefined) return undefined;
  // 关闭、重置和上限从原始策略计算。专家档不能绕开战绩门槛，也不能叠加放宽。
  if (adjustment.action !== action || adjustment.record.roleId !== roleId || adjustment.record.scenarioId !== scenarioId) {
    return { level: 'A0', direction: 'TIGHTENED', basis: ['ADJUSTMENT_CONTEXT_MISMATCH'] };
  }
  const junior = tierAdjustmentOf(adjustment.tier ?? null).autonomyDelta < 0;
  const result = adjustedAutonomyLevel({
    base: level,
    action: adjustment.action,
    tenantCap: adjustment.tenantCap,
    record: adjustment.record,
    thresholds: adjustment.thresholds,
    environmentChanged: adjustment.environmentChanged,
  });
  if (result.direction === 'RELAXED' && (adjustment.verifiedCompletions !== adjustment.record.completed
      || !Number.isSafeInteger(adjustment.verifiedCompletions) || adjustment.record.completed < 1)) {
    return { level: junior ? shiftAutonomyByTier(level, -1) : level,
      direction: junior ? 'TIGHTENED' : 'UNCHANGED', basis: ['QUALITY_EVIDENCE_INCOMPLETE'] };
  }
  if (junior && level !== 'A0' && result.direction !== 'RESET') {
    const lower = shiftAutonomyByTier(level, -1);
    if (DECISION_LEVELS.indexOf(lower) < DECISION_LEVELS.indexOf(result.level)) {
      return { level: lower, direction: 'TIGHTENED', basis: ['ROLE_TIER_JUNIOR'] };
    }
  }
  return result;
}

/** 解析场景 × 角色 × 动作的档位；未命中返回 undefined，调用方按 CONSERVATIVE_LEVEL（A0）处理。
 *  给了 adjustment 时在命中档位上按战绩收紧/放宽（区间沿用 runtime 的 ACTION_RANGES）：
 *  原始档位优先，经验档和战绩不能重复加档。只读。 */
export function resolvePolicy(
  db: PgConnection,
  scenarioId: string,
  roleId: string,
  action: string,
  at?: string,
  adjustment?: PolicyTrackAdjustment,
): AutonomyLevel | undefined {
  if (adjustment === undefined) {
    return resolvePolicyRule(db, { scenarioId, roleId, action, ...(at === undefined ? {} : { at }) })?.level;
  }
  return resolvePolicyAdjustment(db, scenarioId, roleId, action, at, adjustment)?.level;
}

/** 全局停止生效时的档位校正（AUT-09）：激活时 A2/A3 降为 A1，A0/A1 不变；
 *  未命中策略（undefined）按保守档 A0 处理。纯函数，不改入参。 */
export function resolveEffectiveLevel(policyLevel: AutonomyLevel | undefined, globalStopActive: boolean): AutonomyLevel {
  if (policyLevel === undefined) return CONSERVATIVE_LEVEL;
  if (globalStopActive && (policyLevel === 'A2' || policyLevel === 'A3')) return 'A1';
  return policyLevel;
}

/** WP-03 开关判定所需的部署事实：缺省字段按该开关的关闭语义处理（无多步、无租户键、
 *  未命名空间化、无 shared 插件受众等）。 */
export interface DecisionSwitchFacts {
  /** run.multi-step-mode：本次 Run 计划的步骤数；>1 视为多步模式。 */
  stepCount?: number;
  /** tenant.region-keys：业务键的租户/区域归属；缺失或空值视为不可唯一归属。 */
  tenant?: { orgId?: string; region?: string };
  /** domain.namespace-dictionary：领域键的命名空间版本；缺失或空白视为未命名空间化。 */
  domainNamespace?: string;
  /** plugin.shared-controlled-channel：shared 插件的显式受众；undefined 表示不是 shared 请求。 */
  pluginAudience?: readonly string[];
  /** knowledge.binding-service-mode：本次 Run 是否经知识绑定服务完成绑定。 */
  knowledgeBindingViaService?: boolean;
  /** knowledge.auto-adoption：本次动作是否要求自动采纳知识。 */
  knowledgeAutoAdoption?: boolean;
  /** release.stop-propagation：是否存在撤权/紧急封禁的待传播停止意图。 */
  pendingStopIntent?: boolean;
  /** knowledge.auto-adoption：业务采纳是否已获独立人工授权。 */
  humanApproved?: boolean;
}

/** 一条开关违反：错误码同时作为审计 reason 与依据码。 */
export interface DecisionSwitchViolation {
  code: string;
}

/** WP-03 决策开关执行点：按开关值与部署事实判定本次动作是否越界，返回第一条违反或 undefined。
 *  关闭的开关按 fail-closed 处理能力类开关（自动采纳、shared 通道、多步模式）；打开的能力类
 *  开关附条件（独立授权、显式受众、绑定服务）。纯函数，不改入参。 */
export function decisionSwitchViolation(
  switches: DecisionSwitches,
  facts: DecisionSwitchFacts,
): DecisionSwitchViolation | undefined {
  // P-K：自动触发与自动采纳拆开。开关关闭时不得自动采纳；打开时采纳仍需独立业务授权。
  if (facts.knowledgeAutoAdoption === true) {
    if (!switches['knowledge.auto-adoption']) return { code: 'KNOWLEDGE_AUTO_ADOPTION_DISABLED' };
    if (facts.humanApproved !== true) return { code: 'KNOWLEDGE_ADOPTION_AUTHORIZATION_REQUIRED' };
  }
  // P-B：绑定必须经服务完成；关闭时保留旧文件通道，打开时缺服务绑定即拒绝。
  if (switches['knowledge.binding-service-mode'] && facts.knowledgeBindingViaService !== true) {
    return { code: 'KNOWLEDGE_BINDING_SERVICE_REQUIRED' };
  }
  // P-O：默认单步兼容模式；打开多步模式后 stepCount>1 才允许。
  if (!switches['run.multi-step-mode'] && (facts.stepCount ?? 0) > 1) {
    return { code: 'MULTI_STEP_MODE_DISABLED' };
  }
  // P-T：打开后业务键必须带租户与区域；关闭时维持单租户隔离试验。
  if (switches['tenant.region-keys'] && (!facts.tenant?.orgId || !facts.tenant?.region)) {
    return { code: 'TENANT_REGION_REQUIRED' };
  }
  // P-X：打开后领域键必须带命名空间版本；关闭时不校验旧字典形状。
  if (switches['domain.namespace-dictionary'] && !facts.domainNamespace?.trim()) {
    return { code: 'DOMAIN_NAMESPACE_REQUIRED' };
  }
  // P-R：打开后撤权/紧急封禁立即拒绝新增访问；关闭时普通更新只影响新基线。
  if (switches['release.stop-propagation'] && facts.pendingStopIntent === true) {
    return { code: 'STOP_PROPAGATION_ACTIVE' };
  }
  // P-G：shared 插件只走受控通道与显式受众。开关关闭时 shared 请求一律拒绝；打开时缺受众拒绝。
  if (facts.pluginAudience !== undefined) {
    if (!switches['plugin.shared-controlled-channel']) return { code: 'PLUGIN_SHARED_CHANNEL_DISABLED' };
    if (!facts.pluginAudience.length || facts.pluginAudience.some((audience) => !audience.trim())) {
      return { code: 'PLUGIN_AUDIENCE_REQUIRED' };
    }
  }
  return undefined;
}

/** 列出某场景的全部规则版本（按版本倒序），供策略变更审计与导出使用。只读。 */
export function decisionPolicyRulesForScenario(db: PgConnection, scenarioId: string): DecisionPolicyRule[] {
  const rows = db.prepare(
    'SELECT * FROM decision_policy WHERE scenario_id=? OR scenario_id=? ORDER BY version DESC, policy_id',
  ).all(scenarioId, POLICY_WILDCARD);
  return rows.map((row) => decodeRuleRow(row));
}

/** AUT-05：规则与阈值只能由具名管理员修改。具名口径：
 *  部署名单（ServiceOptions.autonomyAdminActors）给出且非空时按 actorId 点名放行——名单即
 *  部署的显式授权，命中即管理员；名单未配置时按平台角色口径放行——operator 主体缺省角色
 *  （旧 operator 全量）或 admin 角色，与 http.ts isIntegrationAuthorized 同口径。
 *  其余主体一律 AuthorizationError('AUTONOMY_POLICY_RULE_FORBIDDEN')（HTTP 403），
 *  调用方在写库前先走本门，拒绝路径零写入。 */
export function assertAutonomyPolicyAdmin(principal: Principal, adminActors?: readonly string[]): void {
  const operatorAdmin = principal.kind === 'operator' && (principal.role === undefined || principal.role === 'admin');
  const named = adminActors !== undefined && adminActors.length > 0
    ? adminActors.includes(principal.actorId)
    : operatorAdmin;
  if (!named) throw new AuthorizationError('AUTONOMY_POLICY_RULE_FORBIDDEN', principal.actorId);
}

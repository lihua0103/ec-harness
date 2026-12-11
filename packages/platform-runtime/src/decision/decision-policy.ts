/** 自治档位决策策略：场景 × 角色 × 动作 → 档位 A0–A3 的版本化映射。
 *  解析是封闭的（未知键即错、逐字段校验、同键规则去重），档位按 specificity 挑选，
 *  变更比对输出增/删/改供调用方写审计；本文件不做任何判定，只提供对象与查询。 */
export type AutonomyLevel = 'A0' | 'A1' | 'A2' | 'A3';

export interface DecisionRule {
  scenarioId: string | '*';
  roleId: string | '*';
  action: string;
  level: AutonomyLevel;
  rationale: string;
}

export interface DecisionPolicy {
  schema: 'dsh.decision-policy/1';
  version: number;
  entries: readonly DecisionRule[];
}

export interface DecisionRuleChange {
  key: string;
  before: DecisionRule;
  after: DecisionRule;
}

export interface DecisionPolicyDiff {
  added: readonly DecisionRule[];
  removed: readonly DecisionRule[];
  changed: readonly DecisionRuleChange[];
}

export class DecisionPolicyError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const POLICY_SCHEMA = 'dsh.decision-policy/1';
const POLICY_KEYS = new Set(['schema', 'version', 'entries']);
const RULE_KEYS = new Set(['scenarioId', 'roleId', 'action', 'level', 'rationale']);
const WILDCARD = '*';
const LEVELS: readonly AutonomyLevel[] = ['A0', 'A1', 'A2', 'A3'];
const identifier = (value: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value);

const invalid = (detail: string): DecisionPolicyError => new DecisionPolicyError('DECISION_POLICY_INVALID', detail);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const ruleKey = (rule: DecisionRule): string => `${rule.scenarioId}|${rule.roleId}|${rule.action}`;

const assertClosedKeys = (value: Record<string, unknown>, allowed: Set<string>, label: string): void => {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalid(`${label} 含未知键 ${key}`);
  }
};

const parseLevel = (value: unknown, label: string): AutonomyLevel => {
  const level = LEVELS.find((candidate) => candidate === value);
  if (level === undefined) throw invalid(`${label} 档位非法: ${String(value)}`);
  return level;
};

const parseScenarioRef = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || (value !== WILDCARD && !identifier(value))) {
    throw invalid(`${label} 非法: ${String(value)}`);
  }
  return value;
};

const parseRule = (value: unknown, index: number): DecisionRule => {
  if (!isPlainObject(value)) throw invalid(`entries[${index}] 不是对象`);
  assertClosedKeys(value, RULE_KEYS, `entries[${index}]`);
  const action = value.action;
  if (typeof action !== 'string' || !identifier(action)) throw invalid(`entries[${index}].action 非法: ${String(action)}`);
  const rationale = value.rationale;
  if (typeof rationale !== 'string' || !rationale.trim()) throw invalid(`entries[${index}].rationale 必须是非空文案`);
  return {
    scenarioId: parseScenarioRef(value.scenarioId, `entries[${index}].scenarioId`),
    roleId: parseScenarioRef(value.roleId, `entries[${index}].roleId`),
    action,
    level: parseLevel(value.level, `entries[${index}]`),
    rationale,
  };
};

/** 解析并校验一份决策策略：封闭键、逐字段校验、同一 (scenario, role, action) 不得重复；不合法抛 DECISION_POLICY_INVALID。 */
export function parseDecisionPolicy(value: unknown): DecisionPolicy {
  if (!isPlainObject(value)) throw invalid('策略必须是对象');
  assertClosedKeys(value, POLICY_KEYS, '策略');
  if (value.schema !== POLICY_SCHEMA) throw invalid(`schema 必须是 ${POLICY_SCHEMA}`);
  const version = value.version;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw invalid(`version 必须是正整数: ${String(version)}`);
  }
  const rawEntries: readonly unknown[] | undefined = Array.isArray(value.entries) ? value.entries : undefined;
  if (rawEntries === undefined) throw invalid('entries 必须是数组');
  const entries: DecisionRule[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < rawEntries.length; index += 1) {
    const rule = parseRule(rawEntries[index], index);
    const key = ruleKey(rule);
    if (seen.has(key)) throw invalid(`重复规则 ${key}`);
    seen.add(key);
    entries.push(rule);
  }
  return { schema: POLICY_SCHEMA, version, entries };
}

/** 按 specificity 取最具体的一条：场景精确 > 场景通配，角色精确 > 角色通配；同分取先声明者，无命中返回 undefined。 */
export function lookupRule(
  policy: DecisionPolicy,
  query: { scenarioId: string; roleId: string; action: string },
): DecisionRule | undefined {
  let best: DecisionRule | undefined;
  let bestScore = -1;
  for (const rule of policy.entries) {
    if (rule.action !== query.action) continue;
    const scenarioExact = rule.scenarioId === query.scenarioId;
    const roleExact = rule.roleId === query.roleId;
    if (!scenarioExact && rule.scenarioId !== WILDCARD) continue;
    if (!roleExact && rule.roleId !== WILDCARD) continue;
    const score = (scenarioExact ? 2 : 0) + (roleExact ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = rule;
    }
  }
  return best;
}

/** 比对两版策略：按 (scenario, role, action) 键输出新增、删除与档位/依据变更，各项键序稳定便于审计。 */
export function diffDecisionPolicies(before: DecisionPolicy, after: DecisionPolicy): DecisionPolicyDiff {
  const beforeByKey = new Map(before.entries.map((rule) => [ruleKey(rule), rule]));
  const afterByKey = new Map(after.entries.map((rule) => [ruleKey(rule), rule]));
  const byRuleKey = (left: DecisionRule, right: DecisionRule): number => ruleKey(left).localeCompare(ruleKey(right));
  const added = after.entries.filter((rule) => !beforeByKey.has(ruleKey(rule))).sort(byRuleKey);
  const removed = before.entries.filter((rule) => !afterByKey.has(ruleKey(rule))).sort(byRuleKey);
  const changed: DecisionRuleChange[] = [];
  for (const [key, afterRule] of afterByKey) {
    const beforeRule = beforeByKey.get(key);
    if (beforeRule === undefined) continue;
    if (beforeRule.level !== afterRule.level || beforeRule.rationale !== afterRule.rationale) {
      changed.push({ key, before: beforeRule, after: afterRule });
    }
  }
  changed.sort((left, right) => left.key.localeCompare(right.key));
  return { added, removed, changed };
}

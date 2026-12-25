/** EL-14 冻结角色上下文（dsh.frozen-role-context/1）：随编排计划冻结的供材/执行分列证明。
 *
 *  计划的 frozenRoleContext 可选字段携带：场景 id、不可变场景版本指纹（完整场景规范摘要）、
 *  供材清单、独立执行清单、角色来源与绑定规范摘要（覆盖去掉自身字段后的整份计划，含版本与
 *  budget，及角色来源）。生成（createFrozenRoleContext）与校验（verifyFrozenRoleContext）
 *  分离；校验是封闭的：未知键、空值、重复、别名混岗、错配与篡改一律拒绝。
 *  本模块不依赖控制面，由 plan-schema 的封闭解析调用并经 plan-schema 导出。 */
import { createHash } from 'node:crypto';

export const FROZEN_ROLE_CONTEXT_SCHEMA = 'dsh.frozen-role-context/1';
export const FROZEN_ROLE_SOURCE = 'plan-steps';
export const FROZEN_ROLE_CONTEXT_ERROR = 'FROZEN_ROLE_CONTEXT_INVALID';

/** 供材角色标识与兼容别名（只用于供材，不得出现在执行清单或计划步骤里）。 */
export const FROZEN_SUPPLIER_ROLE_ALIASES: readonly string[] = ['edc-builder', 'clinical.edc-builder'];

export interface FrozenRoleContext {
  schema: typeof FROZEN_ROLE_CONTEXT_SCHEMA;
  scenarioId: string;
  scenarioDigest: string;
  supplierRoles: readonly string[];
  executionRoles: readonly string[];
  roleSource: typeof FROZEN_ROLE_SOURCE;
  bindingDigest: string;
}

export interface FrozenRoleContextInput {
  scenarioId: string;
  scenarioDigest: string;
  supplierRoles: readonly string[];
  executionRoles: readonly string[];
  planWithoutContext: Record<string, unknown>;
}

export class FrozenRoleContextError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
    this.name = 'FrozenRoleContextError';
  }
}

const invalid = (detail: string): FrozenRoleContextError =>
  new FrozenRoleContextError(FROZEN_ROLE_CONTEXT_ERROR, detail);

const FROZEN_KEYS: readonly string[] = [
  'schema', 'scenarioId', 'scenarioDigest', 'supplierRoles', 'executionRoles', 'roleSource', 'bindingDigest',
];
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const DIGEST = /^[0-9a-f]{64}$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const assertClosedKeys = (value: Record<string, unknown>, allowed: readonly string[], label: string): void => {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid(`${label} 含未知键 ${key}`);
  }
};

const parseText = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw invalid(`${label} 非法: ${String(value)}`);
  return value;
};

const parseDigest = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || !DIGEST.test(value)) throw invalid(`${label} 非法: ${String(value)}`);
  return value;
};

const parseRoleList = (value: unknown, label: string): string[] => {
  if (!Array.isArray(value) || value.length === 0) throw invalid(`${label} 必须是非空数组`);
  const roles = value.map((roleId, index) => parseText(roleId, `${label}[${index}]`));
  if (new Set(roles).size !== roles.length) throw invalid(`${label} 含重复角色`);
  return roles;
};

const isSupplierAlias = (roleId: string): boolean => FROZEN_SUPPLIER_ROLE_ALIASES.includes(roleId);

/** 保留供材名判定：trim+lowercase 后比对，只用于拦截执行清单/步骤/重绑；供材只认规范名，其他 ID 精确。 */
const isReservedSupplierName = (roleId: string): boolean =>
  FROZEN_SUPPLIER_ROLE_ALIASES.includes(roleId.trim().toLowerCase());

const validatePartition = (supplierRoles: readonly string[], executionRoles: readonly string[]): void => {
  if (supplierRoles.length === 0) throw invalid('supplierRoles 不得为空');
  if (!supplierRoles.some(isSupplierAlias)) throw invalid('supplierRoles 缺少供材角色');
  for (const roleId of supplierRoles) {
    if (!isSupplierAlias(roleId)) throw invalid(`supplierRoles 含非供材角色: ${roleId}`);
  }
  for (const roleId of executionRoles) {
    if (isReservedSupplierName(roleId)) throw invalid(`executionRoles 混入供材角色: ${roleId}`);
  }
};

/** 稳定规范 JSON：对象键排序、跳过 undefined、数组保序；非 JSON 值抛错。 */
export function frozenCanonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(frozenCanonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${frozenCanonicalJson(value[key])}`).join(',')}}`;
  }
  throw invalid('non-json-value');
}

const sha256 = (value: unknown): string =>
  createHash('sha256').update(frozenCanonicalJson(value)).digest('hex');

/** 绑定规范摘要：角色来源与上下文头字段 + 去掉自身字段后的整份计划（含版本与 budget）。 */
export const frozenRoleContextDigest = (fields: {
  scenarioId: string;
  scenarioDigest: string;
  supplierRoles: readonly string[];
  executionRoles: readonly string[];
  roleSource: typeof FROZEN_ROLE_SOURCE;
  planWithoutContext: Record<string, unknown>;
}): string => {
  const { planWithoutContext, ...context } = fields;
  return sha256({
    context: { schema: FROZEN_ROLE_CONTEXT_SCHEMA, ...context },
    plan: planWithoutContext,
  });
};

const stepsExecutionRoles = (planWithoutContext: Record<string, unknown>): string[] => {
  const steps = planWithoutContext.steps;
  if (!Array.isArray(steps) || steps.length === 0) throw invalid('plan.steps 必须是非空数组');
  const roles: string[] = [];
  for (const step of steps) {
    if (!isPlainObject(step)) throw invalid('plan.steps[] 不是对象');
    const roleId = parseText(step.roleId, 'plan.steps[].roleId');
    if (!roles.includes(roleId)) roles.push(roleId);
  }
  return roles;
};

const withoutFrozenRoleContext = (plan: Record<string, unknown>): Record<string, unknown> => {
  const { frozenRoleContext: _omitted, ...rest } = plan;
  return rest;
};

const sameRoles = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((roleId, index) => roleId === right[index]);

/** 结构封闭解析：只校验字段形状与分列规则，不核对绑定摘要（校验与生成分离）。 */
export function parseFrozenRoleContext(value: unknown): FrozenRoleContext {
  if (!isPlainObject(value)) throw invalid('frozenRoleContext 必须是对象');
  assertClosedKeys(value, FROZEN_KEYS, 'frozenRoleContext');
  if (value.schema !== FROZEN_ROLE_CONTEXT_SCHEMA) {
    throw invalid(`schema 必须是 ${FROZEN_ROLE_CONTEXT_SCHEMA}`);
  }
  const scenarioId = parseText(value.scenarioId, 'scenarioId');
  const scenarioDigest = parseDigest(value.scenarioDigest, 'scenarioDigest');
  const supplierRoles = parseRoleList(value.supplierRoles, 'supplierRoles');
  const executionRoles = parseRoleList(value.executionRoles, 'executionRoles');
  validatePartition(supplierRoles, executionRoles);
  if (value.roleSource !== FROZEN_ROLE_SOURCE) throw invalid(`roleSource 必须是 ${FROZEN_ROLE_SOURCE}`);
  const bindingDigest = parseDigest(value.bindingDigest, 'bindingDigest');
  return {
    schema: FROZEN_ROLE_CONTEXT_SCHEMA,
    scenarioId,
    scenarioDigest,
    supplierRoles,
    executionRoles,
    roleSource: FROZEN_ROLE_SOURCE,
    bindingDigest,
  };
}

/** 生成：由冻结场景指纹、分列清单与去掉自身字段的计划产出绑定上下文；不写盘、不缓存。 */
export function createFrozenRoleContext(input: FrozenRoleContextInput): FrozenRoleContext {
  if (!isPlainObject(input)) throw invalid('input 必须是对象');
  if (!isPlainObject(input.planWithoutContext)) throw invalid('planWithoutContext 必须是对象');
  if ('frozenRoleContext' in input.planWithoutContext) throw invalid('planWithoutContext 不得含 frozenRoleContext');
  const scenarioId = parseText(input.scenarioId, 'scenarioId');
  const scenarioDigest = parseDigest(input.scenarioDigest, 'scenarioDigest');
  const supplierRoles = parseRoleList(input.supplierRoles, 'supplierRoles');
  const executionRoles = parseRoleList(input.executionRoles, 'executionRoles');
  validatePartition(supplierRoles, executionRoles);
  const plan = input.planWithoutContext;
  if (plan.scenarioId !== scenarioId) throw invalid('scenarioId 与计划不一致');
  const stepRoles = stepsExecutionRoles(plan);
  if (!sameRoles(stepRoles, executionRoles)) throw invalid('executionRoles 与计划步骤不一致');
  const bindingDigest = frozenRoleContextDigest({
    scenarioId,
    scenarioDigest,
    supplierRoles,
    executionRoles,
    roleSource: FROZEN_ROLE_SOURCE,
    planWithoutContext: plan,
  });
  return parseFrozenRoleContext({
    schema: FROZEN_ROLE_CONTEXT_SCHEMA,
    scenarioId,
    scenarioDigest,
    supplierRoles,
    executionRoles,
    roleSource: FROZEN_ROLE_SOURCE,
    bindingDigest,
  });
}

/** 校验：计划未携带冻结件返回 undefined（旧无件兼容）；携带则封闭解析、核对身份/分列/绑定摘要，
 *  任何错配或篡改抛 FROZEN_ROLE_CONTEXT_INVALID。 */
export function verifyFrozenRoleContext(plan: unknown): FrozenRoleContext | undefined {
  if (!isPlainObject(plan)) throw invalid('计划必须是对象');
  const raw = plan.frozenRoleContext;
  if (raw === undefined) return undefined;
  const context = parseFrozenRoleContext(raw);
  if (plan.scenarioId !== context.scenarioId) throw invalid('scenarioId 与计划不一致');
  const planWithoutContext = withoutFrozenRoleContext(plan);
  const stepRoles = stepsExecutionRoles(planWithoutContext);
  if (!sameRoles(stepRoles, context.executionRoles)) throw invalid('executionRoles 与计划步骤不一致');
  const expected = frozenRoleContextDigest({
    scenarioId: context.scenarioId,
    scenarioDigest: context.scenarioDigest,
    supplierRoles: context.supplierRoles,
    executionRoles: context.executionRoles,
    roleSource: context.roleSource,
    planWithoutContext,
  });
  if (context.bindingDigest !== expected) throw invalid('bindingDigest 与计划不一致');
  return context;
}

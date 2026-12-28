/** EL-14 控制面侧冻结角色上下文入口：只用公开包 namespace 做能力守卫，兼容未重建的旧运行时声明。
 *
 *  不静态导入新运行时才有的导出（旧 lib 链接期会崩），不复制 runtime 的校验/摘要规则；
 *  旧运行时能力缺失只在真正需要冻结的路径上抛 PlatformError(FROZEN_ROLE_RUNTIME_UNSUPPORTED)
 *  显式拒绝，无冻结旧链维持原行为，绝不降级为替代实现。 */
import * as runtime from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';

export const FROZEN_ROLE_RUNTIME_UNSUPPORTED = 'FROZEN_ROLE_RUNTIME_UNSUPPORTED';
export const FROZEN_ROLE_CONTEXT_ERROR_CODE = 'FROZEN_ROLE_CONTEXT_INVALID';

/** 新版 runtime 冻结件的最小结构合同（只声明形状，校验与摘要规则全部留在 runtime）。 */
export interface FrozenRoleContextLike {
  schema: 'dsh.frozen-role-context/1';
  scenarioId: string;
  scenarioDigest: string;
  supplierRoles: readonly string[];
  executionRoles: readonly string[];
  roleSource: 'plan-steps';
  bindingDigest: string;
}

export interface FrozenRoleContextInputLike {
  scenarioId: string;
  scenarioDigest: string;
  supplierRoles: readonly string[];
  executionRoles: readonly string[];
  planWithoutContext: Record<string, unknown>;
}

/** 计划（交叉扩展旧 OrchestrationPlan 声明）：frozenRoleContext 可选，键出现即视为冻结声明。 */
export type FrozenOrchestrationPlan = runtime.OrchestrationPlan & {
  frozenRoleContext?: FrozenRoleContextLike;
};

export interface FrozenRoleRuntime {
  createFrozenRoleContext(input: FrozenRoleContextInputLike): FrozenRoleContextLike;
  verifyFrozenRoleContext(plan: unknown): FrozenRoleContextLike | undefined;
  FrozenRoleContextError: new (code: string, message?: string) => Error;
}

const runtimeRecord = (): Record<string, unknown> =>
  runtime as unknown as Record<string, unknown>;

/** 冻结能力是否存在：只探测函数存在性，不调用、不降级。 */
export const hasFrozenRoleRuntime = (): boolean => {
  const record = runtimeRecord();
  return typeof record.createFrozenRoleContext === 'function'
    && typeof record.verifyFrozenRoleContext === 'function'
    && typeof record.FrozenRoleContextError === 'function';
};

/** 取冻结能力：旧运行时缺任一能力时显式 PlatformError，绝不返回替代实现。 */
export const frozenRoleRuntimeOf = (): FrozenRoleRuntime => {
  const record = runtimeRecord();
  if (!hasFrozenRoleRuntime()) {
    throw new PlatformError(FROZEN_ROLE_RUNTIME_UNSUPPORTED, 'platform-runtime 缺少冻结角色上下文能力');
  }
  const create = record.createFrozenRoleContext as FrozenRoleRuntime['createFrozenRoleContext'];
  const verify = record.verifyFrozenRoleContext as FrozenRoleRuntime['verifyFrozenRoleContext'];
  const errorCtor = record.FrozenRoleContextError as FrozenRoleRuntime['FrozenRoleContextError'];
  return {
    createFrozenRoleContext: (input) => create.call(runtime, input),
    verifyFrozenRoleContext: (plan) => verify.call(runtime, plan),
    FrozenRoleContextError: errorCtor,
  };
};

/** 计划对象是否声明了 frozenRoleContext（按自有键判断，含非法 null，不按值真值判断）。 */
export const hasFrozenRoleContext = (plan: unknown): boolean =>
  typeof plan === 'object' && plan !== null && !Array.isArray(plan)
  && Object.prototype.hasOwnProperty.call(plan, 'frozenRoleContext');

/** 读取冻结件原值（只读不校验；校验交给 runtime 专件）。 */
export const frozenRoleContextOf = (plan: unknown): FrozenRoleContextLike | undefined => {
  if (!hasFrozenRoleContext(plan)) return undefined;
  return (plan as { frozenRoleContext?: FrozenRoleContextLike }).frozenRoleContext;
};

export const createFrozenRoleContextStrict = (input: FrozenRoleContextInputLike): FrozenRoleContextLike =>
  frozenRoleRuntimeOf().createFrozenRoleContext(input);

export const verifyFrozenRoleContextStrict = (plan: unknown): FrozenRoleContextLike | undefined =>
  frozenRoleRuntimeOf().verifyFrozenRoleContext(plan);

/** 冻结计划严格解析：先确认新运行时有冻结能力（旧运行时显式 PlatformError），再走公开
 *  parseOrchestrationPlan（新包内封闭解析含冻结校验与分列绑定），错误统一映射 PlatformError。 */
export const parseFrozenPlanStrict = (value: unknown): FrozenOrchestrationPlan => {
  frozenRoleRuntimeOf();
  let parsed: runtime.OrchestrationPlan;
  try {
    parsed = runtime.parseOrchestrationPlan(value);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PlatformError('ORCHESTRATION_PLAN_INVALID', detail);
  }
  if (frozenRoleContextOf(parsed) === undefined) {
    throw new PlatformError('ORCHESTRATION_PLAN_INVALID', 'frozenRoleContext missing');
  }
  return parsed as FrozenOrchestrationPlan;
};

/** 是否 runtime 冻结件错误：仅当该构造器真实存在时用 instanceof，否则退到错误码核对。 */
export const isFrozenRoleContextError = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false;
  const ctor = runtimeRecord().FrozenRoleContextError;
  if (typeof ctor === 'function') {
    const candidate = ctor as unknown as new (...args: never[]) => unknown;
    if (error instanceof candidate) return true;
  }
  return (error as { code?: unknown }).code === FROZEN_ROLE_CONTEXT_ERROR_CODE;
};

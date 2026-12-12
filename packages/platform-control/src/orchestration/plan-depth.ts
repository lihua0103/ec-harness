/** 计划深度（ORC-06）：场景签发的「最大深度」维度按依赖链长度计量。
 *  深度 = 从无依赖步骤到任一步骤的最长依赖链步数（单步计划深度 1）；未知依赖步骤不计入链、
 *  成环即拒绝（不猜一个深度）。纯函数，不改入参。 */
import type { OrchestrationPlan } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';

/** 计划深度：按步骤依赖链计算最长链步数。依赖指向未知步骤或存在环时抛 PLAN_DEPTH_INVALID
 *  （计划本身已不合法，深度不能凭空给一个数）。 */
export function planDepthOf(plan: Pick<OrchestrationPlan, 'steps'>): number {
  const known = new Set(plan.steps.map((step) => step.stepId));
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const byId = new Map(plan.steps.map((step) => [step.stepId, step]));
  const resolve = (stepId: string): number => {
    const cached = depth.get(stepId);
    if (cached !== undefined) return cached;
    if (visiting.has(stepId)) throw new PlatformError('PLAN_DEPTH_INVALID', `cycle:${stepId}`);
    const step = byId.get(stepId);
    if (step === undefined) throw new PlatformError('PLAN_DEPTH_INVALID', `unknown:${stepId}`);
    visiting.add(stepId);
    let longest = 0;
    for (const dependency of step.dependsOn) {
      if (!known.has(dependency)) throw new PlatformError('PLAN_DEPTH_INVALID', `unknown:${dependency}`);
      longest = Math.max(longest, resolve(dependency));
    }
    visiting.delete(stepId);
    const value = longest + 1;
    depth.set(stepId, value);
    return value;
  };
  let longest = 0;
  for (const step of plan.steps) longest = Math.max(longest, resolve(step.stepId));
  return longest;
}

/** 场景最大深度判定：未声明限额时放行（返回 null）；超过限额返回实际深度与限额，供调用方拒绝。 */
export function depthLimitViolation(
  plan: Pick<OrchestrationPlan, 'steps'>,
  maxDepth: number | undefined,
): { depth: number; maxDepth: number } | null {
  const depth = planDepthOf(plan);
  if (maxDepth === undefined) return null;
  return depth > maxDepth ? { depth, maxDepth } : null;
}

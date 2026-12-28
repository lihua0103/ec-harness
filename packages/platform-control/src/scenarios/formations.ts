/** 场景队形（架构 §4.6）：队形目录、按计划图推导队形种类与角色上下限校验。
 *  队形种类不再是封闭枚举：内置七种队形作为目录条目，Harness 规划的计划可按依赖图形态
 *  推导出任意合法队形标签（标识形状校验），角色是否存在一律经注入的 roleExists 查询。 */
import { isIndependentReviewRole } from '@ec-clinical/platform-knowledge/role-cards';
import type { OrchestrationPlan } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import type { Scenario } from './scenario-schema.js';

/** 内置队形 ID（目录条目；不是封闭上限，规划计划可产生其他合法标识）。 */
export type FormationId = string;

/** 内置七种队形（中英名），只作目录与展示；声明方仍不得使用畸形标识。 */
export const FORMATION_IDS: ReadonlyArray<{ id: FormationId; nameZh: string; nameEn: string }> = [
  { id: 'coauthor', nameZh: '合著', nameEn: 'co-authoring' },
  { id: 'single-direct', nameZh: '单人直达', nameEn: 'single-direct' },
  { id: 'production-qc', nameZh: '生产—QC', nameEn: 'production-QC' },
  { id: 'review-board', nameZh: '评审会', nameEn: 'review board' },
  { id: 'relay', nameZh: '接力', nameEn: 'relay' },
  { id: 'consult', nameZh: '会诊', nameEn: 'consult' },
  { id: 'sparring', nameZh: '对练', nameEn: 'sparring' },
  { id: 'autonomous', nameZh: '自主编排', nameEn: 'autonomous' },
];

const FORMATION_LABEL = /^[a-z][a-z0-9-]{1,47}$/;

/** 判定一个值是否为合法队形标识（形状校验；内置名称与规划器推导标签均合法）。 */
export const isFormationId = (value: unknown): value is FormationId =>
  typeof value === 'string' && FORMATION_LABEL.test(value);

/** 按编排计划依赖图推导队形种类（数据驱动，不依赖固定场景或固定角色清单）：
 *  单步=单人直达；两步=生产—QC；含独立复核岗位且存在多上游汇聚=合著；链式依赖=接力；其余=自主编排。 */
export function formationKindOfPlan(plan: Pick<OrchestrationPlan, 'steps'>): FormationId {
  const steps = plan.steps;
  if (steps.length <= 1) return 'single-direct';
  if (steps.length === 2) return 'production-qc';
  const hasIndependentReview = steps.some((step) => isIndependentReviewRole(step.roleId));
  const maxFanIn = steps.reduce((max, step) => Math.max(max, step.dependsOn.length), 0);
  if (hasIndependentReview && maxFanIn >= 2) return 'coauthor';
  const chain = steps.every((step, index) => index === 0 || step.dependsOn.length === 1);
  if (chain) return 'relay';
  if (steps.every((step) => step.dependsOn.length === 0)) return 'review-board';
  return 'autonomous';
}

/** 队形判定：显式计划优先按计划图推导；模板场景按合著结构或声明的默认队形；自主场景未给计划时
 *  标记为 autonomous（真正队形种类在计划冻结时由 formationKindOfPlan 决定）。 */
export const formationForScenario = (
  scenario: Scenario,
  plan?: Pick<OrchestrationPlan, 'steps'>,
): FormationId => {
  if (scenario.coauthorStructure && scenario.coauthorStructure.contributions.length > 0) return 'coauthor';
  // 显式模板场景按声明模板种类（relay/production-qc 等语义由场景模板决定）；
  // 策略型场景（autonomous）的队形种类由计划依赖图推导。
  if (scenario.planningMode !== 'autonomous' && scenario.defaultFormation !== undefined) return scenario.defaultFormation;
  if (plan !== undefined) return formationKindOfPlan(plan);
  return scenario.defaultFormation ?? 'autonomous';
};

function fail(code: string, detail: string): never {
  throw new PlatformError(code, detail);
}

/** 角色上下限校验：场景声明了 allowedRoles（上限）或 requiredRoles（下限）时按其校验；
 *  自主场景不声明固定角色清单，由规划器/计划校验按岗位目录与独立性政策把关。 */
export function assertRoleBounds(
  scenario: Scenario,
  roleIds: readonly string[],
  roleExists: (roleId: string) => boolean,
): void {
  for (const roleId of roleIds) {
    if (!roleExists(roleId)) fail('SCENARIO_ROLE_UNKNOWN', roleId);
  }
  const allowedRoles = scenario.allowedRoles ?? [];
  if (allowedRoles.length > 0) {
    for (const roleId of roleIds) {
      if (!allowedRoles.includes(roleId)) fail('SCENARIO_ROLE_NOT_ALLOWED', roleId);
    }
  }
  for (const roleId of scenario.requiredRoles ?? []) {
    if (!roleIds.includes(roleId)) fail('SCENARIO_REQUIRED_ROLE_MISSING', roleId);
  }
  if (scenario.coauthorStructure && scenario.coauthorStructure.contributions.length > 0) {
    const contributors = scenario.coauthorStructure.contributions.flatMap((row) => row.contributorRoles);
    if (!contributors.some((roleId) => roleIds.includes(roleId))) {
      fail('SCENARIO_COAUTHOR_DEGRADED', `${scenario.id}:${scenario.coauthorStructure.leadAuthor.roleId}`);
    }
  }
}

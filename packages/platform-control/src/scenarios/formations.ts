/** 场景队形（架构 §4.6）：七种队形的封闭清单、队形判定与角色上下限校验。
 *  岗位是否存在一律通过注入的 roleExists 查询，本模块不依赖岗位字典的实现。 */
import { PlatformError } from '../registry.js';
import type { Scenario } from './scenario-schema.js';

export type FormationId =
  | 'coauthor'
  | 'single-direct'
  | 'production-qc'
  | 'review-board'
  | 'relay'
  | 'consult'
  | 'sparring';

/** 七种队形（中英名），封闭清单：新队形必须改这里，声明方不得自造字符串。 */
export const FORMATION_IDS: ReadonlyArray<{ id: FormationId; nameZh: string; nameEn: string }> = [
  { id: 'coauthor', nameZh: '合著', nameEn: 'co-authoring' },
  { id: 'single-direct', nameZh: '单人直达', nameEn: 'single-direct' },
  { id: 'production-qc', nameZh: '生产—QC', nameEn: 'production-QC' },
  { id: 'review-board', nameZh: '评审会', nameEn: 'review board' },
  { id: 'relay', nameZh: '接力', nameEn: 'relay' },
  { id: 'consult', nameZh: '会诊', nameEn: 'consult' },
  { id: 'sparring', nameZh: '对练', nameEn: 'sparring' },
];

/** 判定一个值是否为合法队形 ID（封闭枚举）。 */
export const isFormationId = (value: unknown): value is FormationId =>
  typeof value === 'string' && FORMATION_IDS.some((formation) => formation.id === value);

/** 队形判定：合著结构供稿岗位数大于零 → 'coauthor'（合著结构决定队形，v0.3 修订）；
 *  否则取场景声明的默认队形。 */
export const formationForScenario = (scenario: Scenario): FormationId =>
  scenario.coauthorStructure && scenario.coauthorStructure.contributions.length > 0
    ? 'coauthor'
    : scenario.defaultFormation;

function fail(code: string, detail: string): never {
  throw new PlatformError(code, detail);
}

/** 角色上下限校验：roleIds 是本次运行实际在场的岗位。字典查无 → SCENARIO_ROLE_UNKNOWN；
 *  超出允许角色上限 → SCENARIO_ROLE_NOT_ALLOWED；缺必备角色 → SCENARIO_REQUIRED_ROLE_MISSING；
 *  合著场景在场岗位没有任何供稿岗位（只剩主笔，等于贴帽队形）→ SCENARIO_COAUTHOR_DEGRADED。 */
export function assertRoleBounds(
  scenario: Scenario,
  roleIds: readonly string[],
  roleExists: (roleId: string) => boolean,
): void {
  for (const roleId of roleIds) {
    if (!roleExists(roleId)) fail('SCENARIO_ROLE_UNKNOWN', roleId);
  }
  if (scenario.allowedRoles !== undefined && scenario.allowedRoles.length > 0) {
    for (const roleId of roleIds) {
      if (!scenario.allowedRoles.includes(roleId)) fail('SCENARIO_ROLE_NOT_ALLOWED', roleId);
    }
  }
  for (const roleId of scenario.requiredRoles) {
    if (!roleIds.includes(roleId)) fail('SCENARIO_REQUIRED_ROLE_MISSING', roleId);
  }
  if (formationForScenario(scenario) === 'coauthor' && scenario.coauthorStructure) {
    const contributors = scenario.coauthorStructure.contributions.flatMap((row) => row.contributorRoles);
    if (!contributors.some((roleId) => roleIds.includes(roleId))) {
      fail('SCENARIO_COAUTHOR_DEGRADED', `${scenario.id}:${scenario.coauthorStructure.leadAuthor.roleId}`);
    }
  }
}

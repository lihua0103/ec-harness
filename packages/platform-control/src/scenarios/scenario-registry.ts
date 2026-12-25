/** 场景注册表：登记边界做封闭校验、岗位字典核对与用途门槛。
 *  岗位是否存在由注入的 roleExists 决定，本模块不依赖岗位字典的实现。 */
import { PlatformError } from '../registry.js';
import { KNOWLEDGE_CURATION_SCENARIO } from './knowledge-curation.js';
import { KNOWLEDGE_REVIEW_SCENARIO } from './knowledge-review.js';
import { SCENARIOS_FORMATION_V1, SCENARIOS_V1 } from './scenarios.v1.js';
import { parseScenario, type Scenario } from './scenario-schema.js';

export type ScenarioPurpose = 'production' | 'evaluation';

export interface ScenarioRegistryOptions {
  /** 岗位字典查询：返回 false 即字典查无此岗位。 */
  roleExists: (roleId: string) => boolean;
}

/** 登记与查询的最小面；匹配方与校验方都只依赖这个结构。 */
export interface ScenarioRegistry {
  register(scenario: unknown, options: { purpose: ScenarioPurpose }): Scenario;
  get(id: string): Scenario;
  has(id: string): boolean;
  list(): Scenario[];
}

/** 收集一个场景声明里出现的全部岗位 ID（合著结构、必备/允许角色），供字典核对。 */
const rolesOf = (scenario: Scenario): string[] => {
  const roles: string[] = [...scenario.requiredRoles, ...(scenario.allowedRoles ?? [])];
  if (scenario.coauthorStructure) {
    roles.push(scenario.coauthorStructure.leadAuthor.roleId);
    for (const row of scenario.coauthorStructure.contributions) {
      roles.push(...row.contributorRoles);
      if (row.arbitrationRole !== undefined) roles.push(row.arbitrationRole);
    }
    if (scenario.coauthorStructure.independentReview) {
      roles.push(scenario.coauthorStructure.independentReview.roleId);
    }
  }
  return [...new Set(roles)];
};

/** 创建场景注册表。登记时：封闭解析（SCENARIO_INVALID）→ 逐岗位查字典（SCENARIO_ROLE_UNKNOWN）
 *  → 重复 ID（SCENARIO_DUPLICATE）→ production 用途必须已核验（SCENARIO_UNVERIFIED）。 */
export const createScenarioRegistry = (options: ScenarioRegistryOptions): ScenarioRegistry => {
  const registered = new Map<string, Scenario>();
  return {
    register(scenario: unknown, registration: { purpose: ScenarioPurpose }): Scenario {
      const parsed = parseScenario(scenario);
      for (const roleId of rolesOf(parsed)) {
        if (!options.roleExists(roleId)) throw new PlatformError('SCENARIO_ROLE_UNKNOWN', roleId);
      }
      if (registered.has(parsed.id)) throw new PlatformError('SCENARIO_DUPLICATE', parsed.id);
      if (registration.purpose === 'production' && parsed.verification.status !== 'verified') {
        throw new PlatformError('SCENARIO_UNVERIFIED', parsed.id);
      }
      registered.set(parsed.id, parsed);
      return parsed;
    },
    get(id: string): Scenario {
      const scenario = registered.get(id);
      if (!scenario) throw new PlatformError('SCENARIO_NOT_FOUND', id);
      return scenario;
    },
    has(id: string): boolean {
      return registered.has(id);
    },
    list(): Scenario[] {
      return [...registered.values()];
    },
  };
};

/** 把首批五场景与三种队形场景以 evaluation 用途登记（核验未发生，production 登记会被拒）。 */
export const loadBuiltinScenarios = (registry: ScenarioRegistry): void => {
  for (const scenario of [...SCENARIOS_V1, ...SCENARIOS_FORMATION_V1]) {
    registry.register(scenario, { purpose: 'evaluation' });
  }
};

/** 内置场景注册表：登记首批五场景与三种队形场景（evaluation 用途）。内置声明是平台自有事实，
 *  登记时不查部署岗位字典——字典只用于部署侧应用声明的必备角色核对，避免内置声明与字典口径互相绑架。
 *  WP-C：复盘场景（knowledge-review）与系统知识沉淀场景（knowledge.curate）随默认注册表在此合入——
 *  loadBuiltinScenarios 的首批清单有独立的登记数回归钉，这两个场景的登记只走本函数，不并入首批清单。 */
export const createBuiltinScenarioRegistry = (): ScenarioRegistry => {
  const registry = createScenarioRegistry({ roleExists: () => true });
  loadBuiltinScenarios(registry);
  registry.register(KNOWLEDGE_REVIEW_SCENARIO, { purpose: 'evaluation' });
  registry.register(KNOWLEDGE_CURATION_SCENARIO, { purpose: 'evaluation' });
  return registry;
};

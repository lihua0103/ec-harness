/** 场景匹配（架构 §4.6）：声明优先，其次按应用×输入工件类型，最后落应用默认场景；
 *  每一步降级都带标注，不伪装成精确匹配。 */
import { formationForScenario, isFormationId, type FormationId } from './formations.js';
import type { ScenarioRegistry } from './scenario-registry.js';
import type { Scenario } from './scenario-schema.js';

export type ScenarioMatchKind = 'declared' | 'matched' | 'default';

export interface ScenarioMatchCriteria {
  appId: string;
  /** 本次 Run 声明的输入工件类型（inputManifest 同口径）。 */
  inputArtifactTypes: readonly string[];
  /** 元数据声明的场景 ID（createWorkRun 的 scenario 入参），优先于一切推断。 */
  declaredScenarioId?: string;
  /** 应用描述符声明的默认场景（descriptor.defaultScenario）。 */
  appDefaultScenarioId?: string;
}

export interface ScenarioMatchResult {
  scenario: Scenario | null;
  match: ScenarioMatchKind;
  formation: FormationId;
  /** 降级标注：SCENARIO_FALLBACK_DEFAULT（落应用默认）/ SCENARIO_FALLBACK_APP_DEFAULT（连默认也没有）。 */
  annotation?: string;
}

/** Run 记录上冻结的场景事实（封闭形状：{ id, formation, match, annotation? }）。 */
export interface RunScenarioFact {
  id: string | null;
  formation: FormationId;
  match: ScenarioMatchKind;
  annotation?: string;
}

export type ScenarioRegistryView = Pick<ScenarioRegistry, 'has' | 'get' | 'list'>;

/** 场景匹配：声明的场景优先；其次按应用与输入工件类型命中（工件类型有交集即命中，
 *  多个命中取登记序第一个，声明 ID 才能精确区分）；都没有时用应用默认场景（match='default'
 *  并标注 SCENARIO_FALLBACK_DEFAULT）；连默认也没有 → scenario=null、formation='single-direct'
 *  并标注 SCENARIO_FALLBACK_APP_DEFAULT。 */
export function matchScenario(registry: ScenarioRegistryView, criteria: ScenarioMatchCriteria): ScenarioMatchResult {
  if (criteria.declaredScenarioId !== undefined && registry.has(criteria.declaredScenarioId)) {
    const scenario = registry.get(criteria.declaredScenarioId);
    return { scenario, match: 'declared', formation: formationForScenario(scenario) };
  }
  const matched = registry
    .list()
    .find((scenario) => scenario.apps.includes(criteria.appId)
      && scenario.inputArtifacts.some((artifact) => criteria.inputArtifactTypes.includes(artifact)));
  if (matched) {
    return { scenario: matched, match: 'matched', formation: formationForScenario(matched) };
  }
  if (criteria.appDefaultScenarioId !== undefined && registry.has(criteria.appDefaultScenarioId)) {
    const scenario = registry.get(criteria.appDefaultScenarioId);
    return {
      scenario,
      match: 'default',
      formation: formationForScenario(scenario),
      annotation: 'SCENARIO_FALLBACK_DEFAULT',
    };
  }
  return {
    scenario: null,
    match: 'default',
    formation: 'single-direct',
    annotation: 'SCENARIO_FALLBACK_APP_DEFAULT',
  };
}

/** 匹配结论 → Run 记录上的封闭事实；没有场景时 id 如实记 null，不虚构。 */
export const toRunScenarioFact = (resolution: ScenarioMatchResult): RunScenarioFact => ({
  id: resolution.scenario?.id ?? null,
  formation: resolution.formation,
  match: resolution.match,
  ...(resolution.annotation !== undefined ? { annotation: resolution.annotation } : {}),
});

/** 读 Run 记录体上的场景事实（RunRecord 类型未声明该扩展键；记录体携带，未注入场景注册表的
 *  Run 如实返回 undefined）。形状不符一律 undefined，不猜测。 */
export const runScenarioOf = (run: unknown): RunScenarioFact | undefined => {
  if (run === null || typeof run !== 'object') return undefined;
  if (!('scenario' in run)) return undefined;
  const fact: unknown = run.scenario;
  if (fact === null || typeof fact !== 'object') return undefined;
  if (!('id' in fact) || !('formation' in fact) || !('match' in fact)) return undefined;
  const { id, formation, match } = fact;
  if (id !== null && typeof id !== 'string') return undefined;
  if (!isFormationId(formation)) return undefined;
  if (match !== 'declared' && match !== 'matched' && match !== 'default') return undefined;
  let annotation: string | undefined;
  if ('annotation' in fact) {
    if (typeof fact.annotation !== 'string') return undefined;
    annotation = fact.annotation;
  }
  return {
    id,
    formation,
    match,
    ...(annotation !== undefined ? { annotation } : {}),
  };
};

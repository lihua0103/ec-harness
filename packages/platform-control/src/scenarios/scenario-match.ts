/** 场景匹配（架构 §4.6）：声明优先，其次按应用×输入工件类型，最后落应用默认场景；
 *  每一步降级都带标注，不伪装成精确匹配。 */
import { PlatformError } from '../registry.js';
import { formationForScenario, isFormationId, type FormationId } from './formations.js';
import type { ScenarioRegistry } from './scenario-registry.js';
import { SCENARIO_ID, type Scenario } from './scenario-schema.js';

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

/** 两个目录共用的 SCN-04 判定。输入为各自有效版本的投影，不读取提示词、正文或用户岗位。
 * 同一工件可以是制作结果也可以是复跑输入。多个候选不得按登记顺序、默认场景或分值猜测。 */
export function selectScenario<T>(
  entries: readonly { id: string; apps: readonly string[]; artifacts: readonly string[]; value: T }[],
  criteria: ScenarioMatchCriteria,
  formationOf: (scenario: T) => FormationId,
): { scenario: T | null; match: ScenarioMatchKind; formation: FormationId; annotation?: string } {
  const applicable = entries.filter(entry => entry.apps.includes(criteria.appId));
  const declared = criteria.declaredScenarioId;
  if (declared !== undefined) {
    const row = applicable.find(entry => entry.id === declared);
    if (!row) throw new PlatformError('SCENARIO_INVALID', '声明场景不存在、已退役或不适用于当前应用');
    return { scenario: row.value, match: 'declared', formation: formationOf(row.value) };
  }
  const fallback = applicable.find(entry => entry.id === criteria.appDefaultScenarioId);
  if (criteria.appDefaultScenarioId !== undefined && !fallback) {
    throw new PlatformError('APP_SCENARIO_UNKNOWN', '默认场景不存在、已退役或不适用于当前应用');
  }
  const artifacts = new Set(criteria.inputArtifactTypes);
  const hits = applicable.filter(entry => entry.artifacts.some(artifact => artifacts.has(artifact)));
  if (hits.length > 1) {
    throw new PlatformError('SCENARIO_CLARIFICATION_REQUIRED', '输入工件匹配多个场景，请明确指定当前应用的场景');
  }
  if (hits.length === 1) {
    const scenario = hits[0]!.value;
    return { scenario, match: 'matched', formation: formationOf(scenario) };
  }
  if (fallback) {
    return { scenario: fallback.value, match: 'default', formation: formationOf(fallback.value),
      annotation: 'SCENARIO_FALLBACK_DEFAULT' };
  }
  return { scenario: null, match: 'default', formation: 'single-direct', annotation: 'SCENARIO_FALLBACK_APP_DEFAULT' };
}

export function matchScenario(registry: ScenarioRegistryView, criteria: ScenarioMatchCriteria): ScenarioMatchResult {
  return selectScenario(registry.list().map(value => ({
    id: value.id, apps: value.apps, artifacts: value.inputArtifacts, value,
  })), criteria, formationForScenario);
}

/** 匹配结论 → Run 记录上的封闭事实；没有场景时 id 如实记 null，不虚构。 */
export const toRunScenarioFact = (resolution: ScenarioMatchResult): RunScenarioFact => ({
  id: resolution.scenario?.id ?? null,
  formation: resolution.formation,
  match: resolution.match,
  ...(resolution.annotation !== undefined ? { annotation: resolution.annotation } : {}),
});

/** 缺省仅用于历史 Run。已落库的无场景必须符合 selectScenario 的回退形状。 */
export type ScenarioRead =
  | { state: 'ABSENT' | 'INVALID'; fact?: undefined }
  | { state: 'NONE' | 'BOUND'; fact: RunScenarioFact };

export function inspectRunScenario(run: unknown): ScenarioRead {
  const invalid = { state: 'INVALID' } as const;
  if (!run || typeof run !== 'object') return invalid;
  const binding = 'knowledge' in run ? run.knowledge : undefined;
  const frozen = binding && typeof binding === 'object' && 'scenario' in binding ? binding.scenario : undefined;
  if (!('scenario' in run)) return frozen === undefined ? { state: 'ABSENT' } : invalid;
  const fact = run.scenario;
  if (!fact || typeof fact !== 'object' || Array.isArray(fact) ||
      !('id' in fact) || !('formation' in fact) || !('match' in fact) ||
      Object.keys(fact).some(key => !['id', 'formation', 'match', 'annotation'].includes(key))) return invalid;
  const { id, formation, match } = fact;
  if (frozen !== undefined && frozen !== id) return invalid;
  if (!isFormationId(formation) || (match !== 'declared' && match !== 'matched' && match !== 'default')) return invalid;
  if (id !== null && (typeof id !== 'string' || !SCENARIO_ID.test(id))) return invalid;
  if (id === null && (match !== 'default' || formation !== 'single-direct')) return invalid;
  const annotation = 'annotation' in fact ? fact.annotation : undefined;
  const expected = id === null ? 'SCENARIO_FALLBACK_APP_DEFAULT' : 'SCENARIO_FALLBACK_DEFAULT';
  if (annotation !== undefined && (match !== 'default' || annotation !== expected)) return invalid;
  return {
    state: id === null ? 'NONE' : 'BOUND',
    fact: { id, formation, match, ...(annotation === undefined ? {} : { annotation: expected }) },
  };
}

/** 兼容只读展示。授权、判定和学习入口使用 inspectRunScenario 区分损坏和缺省。 */
export const runScenarioOf = (run: unknown): RunScenarioFact | undefined => inspectRunScenario(run).fact;

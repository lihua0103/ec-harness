/** KNW-29：知识使用事实纯函数内核。
 *
 *  只做判定，不 import 服务、存储、网络：
 *  - 知识召回、候选选择、上下文装入、引用、工件采用、人工纠正与最终结果分别存事实，
 *    并绑定具体 Run、角色及知识/工件修订；
 *  - 发生在模型内且无法观测的判断以 observed:false 留未知；
 *  - 无分母不报百分比，比例只按可解释的分母复算。
 */

/** 七种知识使用事实类别。 */
export type UsageFactKind =
  | 'RECALLED'
  | 'CANDIDATE_SELECTED'
  | 'CONTEXT_LOADED'
  | 'CITED'
  | 'ARTIFACT_ADOPTED'
  | 'HUMAN_CORRECTED'
  | 'FINAL_OUTCOME';

/** 事实观测：可观测时带时间与证据引用；不可观测时只留未知标记。 */
export type FactObservation =
  | { observed: true; at: string; evidenceRef: string }
  | { observed: false };

/** 事实的运行范围维度（KNW-13）：场景、EDC 族与用途；任一缺观测即不写该键（按 UNKNOWN 读）。 */
export interface UsageFactScope {
  scenarioId?: string;
  edcFamily?: string;
  purpose?: string;
}

/** 知识使用事实：绑定 Run、角色与可选的知识/工件修订。 */
export interface UsageFact {
  factId: string;
  kind: UsageFactKind;
  runId: string;
  roleId: string;
  knowledge?: { knowledgeId: string; revision: number };
  artifact?: { artifactId: string; revision: number };
  scope?: UsageFactScope;
  observation: FactObservation;
}

/** 合法的事实类别集合，用于运行时拒绝不在七种取值内的类别。 */
const USAGE_FACT_KINDS: ReadonlySet<string> = new Set([
  'RECALLED',
  'CANDIDATE_SELECTED',
  'CONTEXT_LOADED',
  'CITED',
  'ARTIFACT_ADOPTED',
  'HUMAN_CORRECTED',
  'FINAL_OUTCOME',
]);

/** 判断字符串去掉首尾空白后是否为空。
 *  @param value 待判断的字符串。
 *  @returns 空串或仅含空白时为 true。 */
function isBlank(value: string): boolean {
  return value.trim() === '';
}

/** 递归冻结对象及其所有子对象。
 *  @param value 待冻结的值。
 *  @returns 同一个值，对象及其嵌套对象全部只读。 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** 构造一条知识使用事实。
 *
 *  只接受七种类别之一；事实 ID、Run ID、角色 ID 任一为空白时拒绝。
 *  接受时复制知识/工件修订与观测结果，并递归冻结返回值，避免调用方后续改动。
 *
 *  @param input 事实 ID、类别、Run、角色、可选知识与工件修订、观测结果。
 *  @returns 冻结的事实对象；输入不合法时为 null。不抛异常。 */
export function buildUsageFact(input: {
  factId: string;
  kind: UsageFactKind;
  runId: string;
  roleId: string;
  knowledge?: { knowledgeId: string; revision: number };
  artifact?: { artifactId: string; revision: number };
  scope?: UsageFactScope;
  observation: FactObservation;
}): UsageFact | null {
  if (!USAGE_FACT_KINDS.has(input.kind)) return null;
  if (isBlank(input.factId) || isBlank(input.runId) || isBlank(input.roleId)) return null;
  const knowledge = input.knowledge === undefined
    ? undefined
    : { knowledgeId: input.knowledge.knowledgeId, revision: input.knowledge.revision };
  const artifact = input.artifact === undefined
    ? undefined
    : { artifactId: input.artifact.artifactId, revision: input.artifact.revision };
  // KNW-13：三个范围维度缺观测即不写键——不补默认值，读回按 UNKNOWN 处理。
  const scope: UsageFactScope | undefined = input.scope === undefined
    ? undefined
    : {
      ...(input.scope.scenarioId !== undefined && !isBlank(input.scope.scenarioId)
        ? { scenarioId: input.scope.scenarioId } : {}),
      ...(input.scope.edcFamily !== undefined && !isBlank(input.scope.edcFamily)
        ? { edcFamily: input.scope.edcFamily } : {}),
      ...(input.scope.purpose !== undefined && !isBlank(input.scope.purpose)
        ? { purpose: input.scope.purpose } : {}),
    };
  const observation: FactObservation = input.observation.observed
    ? { observed: true, at: input.observation.at, evidenceRef: input.observation.evidenceRef }
    : { observed: false };
  return deepFreeze({
    factId: input.factId,
    kind: input.kind,
    runId: input.runId,
    roleId: input.roleId,
    knowledge,
    artifact,
    ...(scope === undefined || Object.keys(scope).length === 0 ? {} : { scope }),
    observation,
  });
}

/** 计算分子事实条数占分母事实条数的比例。
 *
 *  分母为空表示没有可解释的分母，不报百分比；分子多于分母时封顶为 1。
 *
 *  @param numerator 分子事实清单。
 *  @param denominator 分母事实清单。
 *  @returns 0 到 1 的比例；分母为空时为 null。不抛异常。 */
export function usageRatio(numerator: readonly UsageFact[], denominator: readonly UsageFact[]): number | null {
  if (denominator.length === 0) return null;
  return Math.min(1, numerator.length / denominator.length);
}

/** 取出所有不可观测的事实。
 *  @param facts 待筛选的事实清单。
 *  @returns observation.observed 为 false 的事实清单，保持原有顺序。 */
export function unknownFacts(facts: readonly UsageFact[]): readonly UsageFact[] {
  return facts.filter((fact) => !fact.observation.observed);
}

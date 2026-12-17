// 场景命中回归的合成种子：两条记录同一关键词，分别显式声明 scenarios（trial / other）。
// KnowledgeDraft.scenarios 是正式字段（平台种子即如此，src/knowledge-seeds.ts:20 'scenarios: [platform]'）；
// 本夹具由测试经 store 层真实 insert 落库（不走 safeDraft——它把 scenarios 写死为空，src/service.ts:611），
// 之后的 digest、验证激活、发布、绑定、读取全部走服务正常链路，不伪造任何状态。
export const SCENARIO_PLUGIN = 'demo';
export const SCENARIO_KEYWORD = 'shared scenario method keyword';

/** 同一关键词、指定场景标签的合成草稿（claims 与场景一一对应，供验证套件覆盖）。 */
export const scenarioSeed = (knowledgeId, scenario) => ({
  knowledgeId,
  scope: 'plugin',
  pluginId: SCENARIO_PLUGIN,
  orgId: 'acme',
  region: 'eu',
  kind: 'technical_method',
  title: `Synthetic scenario card (${scenario})`,
  problemSignal: 'Scenario tagging regression fixture; synthetic records only',
  cause: 'Checked reusable scenario scoping; not a source incident record.',
  method: `Apply the synthetic scenario transformation: ${SCENARIO_KEYWORD}`,
  scenarios: [scenario],
  edc: [],
  topics: [],
  preconditions: ['Synthetic demo records only'],
  notApplicable: ['Not a real clinical rule'],
  counterexamples: ['Never treat retrieval hits as authorization'],
  sources: ['safe-abstraction/synthetic-cases'],
  claims: [`scenario ${scenario} claim`],
});

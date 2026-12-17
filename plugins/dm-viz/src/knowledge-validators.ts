/** 已安装业务验证器：用固定正/反/边界用例复现 dm-viz 的验收交付判据（dm_viz_design_pair → dm_viz_verify → dm_viz_deliver）。
 *  用例是固定代码；模型 JSON 只能选择运行哪个已注册验证器，不能提供用例本身。
 *  契约（plugins/dm-viz/src/index.ts 与 @ec-clinical/platform-viz accept/design）：
 *  - pairs 全 match → acceptPage 判 pass，验收记录（acceptance.json）可写、交付可封存；
 *  - pending 不得默认通过：acceptPage 对 pending 配对判 fail，交付拒绝；
 *  - diff 配对不阻止交付（acceptPage 仍判 pass），但同页再出现 pending 时仍阻断。 */
import {
  acceptPage,
  buildModel,
  pairDesignCharts,
  type Bundle,
  type ChartSpec,
  type Dataset,
  type DesignChart,
  type Layout,
} from '@ec-clinical/platform-viz';
import { digest, normalizeDraft } from '@ec-clinical/platform-knowledge/schema';
import type { ValidationSuite, KnowledgeRecord, MethodCase, KnowledgeDraft } from '@ec-clinical/platform-knowledge/schema';
import { vizSeeds, VIZ_PLUGIN_ID, VIZ_SEED_TOPICS } from './knowledge-seeds.js';

/** 种子内容摘要：按平台 safe-abstraction 归一化（与 KnowledgeService 的 safeDraft 合同一致）。
 *  摘要不一致时覆盖不生效，验证保持 TOOL_REGRESSION_ONLY——失败关闭，不会误激活。 */
function seedCandidateDigest(seed: (typeof vizSeeds)[number]): string {
  const a = seed.abstraction;
  const body: KnowledgeDraft = normalizeDraft({
    knowledgeId: seed.knowledgeId, scope: 'plugin', pluginId: VIZ_PLUGIN_ID, kind: 'technical_method',
    title: `Safe abstraction ${a.version}`, problemSignal: a.applicability.join('\n'),
    cause: 'Checked reusable abstraction; not a source incident record.', method: a.method,
    scenarios: [], edc: [], topics: [...seed.topics], preconditions: a.applicability, notApplicable: a.limitations,
    counterexamples: a.syntheticCases.map((c) => JSON.stringify(c)),
    sources: ['safe-abstraction/synthetic-cases'], claims: [a.validationStrategy],
    // KT-1：卡种子带 cardMeta，摘要必须与 safeDraft 落盘体一致，否则绑定不匹配、覆盖不生效。
    ...(seed.cardMeta ? { cardMeta: seed.cardMeta } : {}),
  });
  return digest(body);
}

const acceptanceSeed = vizSeeds.find((seed) => seed.knowledgeId === 'dm-viz.chart.acceptance');
if (!acceptanceSeed) throw new Error('VIZ_ACCEPTANCE_SEED_MISSING');
/** 窄判据：仅由下列固定用例逐条复现 pairs/验收交付契约；种子的宽正文（页面/设计稿摘要等价）
 *  不在验证范围——内容绑定失配时验证保持 TOOL_REGRESSION_ONLY，失败关闭，不会误激活。 */
const PAIRS_CONTRACT_CLAIMS = [
  '设计稿配对全 match 时配置验收判 pass',
  'pending 配对不得默认通过：配置验收判 fail 并拒绝交付',
  'diff 配对不阻止交付：配置验收仍判 pass，同页出现 pending 时仍阻断',
];
const SUITE_VERSION = '1.0.0';

type CaseInput = { op: 'acceptance'; design: 'mirror' | 'mutated' | 'extra' | 'mutated-extra' };

// 合成夹具：一组最小可渲染配置（与平台 tests/fixtures 同构，但不携带任何项目数据）。
const SUITE_DATASET: Dataset = {
  id: 'ds_suite',
  name: '验收套件合成数据',
  columns: [
    { key: 'site', label: '中心', type: 'text' },
    { key: 'pages', label: '页面数', type: 'number' },
  ],
  rows: [['S1', 10], ['S2', 8], ['S3', 5]],
};
const SUITE_SPEC: ChartSpec = {
  id: 's_suite', title: '套件图表', mode: 'data', type: 'horizontalbar', datasetId: 'ds_suite',
  slots: { category: 'site', values: [{ column: 'pages' }] },
};
const SUITE_LAYOUT: Layout = {
  pageId: 'suite-page', title: '验收套件页', columns: 24, rowHeight: 36,
  items: [{ kind: 'chart', i: 'c1', specId: 's_suite', x: 0, y: 0, w: 12, h: 6 }],
};

const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** 篡改系列数据得到确定的 diff 配对（与生成 option 逐字段可比，仅 data 槽位失配）。 */
function mutatedOption(option: DesignChart['option']): DesignChart['option'] {
  const mutated = cloneJson(option) as { series?: Array<{ data?: unknown }> };
  const series = mutated.series;
  if (!Array.isArray(series) || !series[0]) throw new Error('VIZ_SUITE_OPTION_SHAPE_UNEXPECTED');
  series[0]!.data = ['SUITE_MUTATED'];
  return mutated;
}

/** 按用例变体构造设计稿：mirror=与渲染页逐字段一致；mutated=数据失配；extra=多出一张设计图（pending）。 */
function designFor(variant: CaseInput['design'], generated: DesignChart['option']): DesignChart[] {
  const first: DesignChart = {
    order: 0, id: 'suite-design-1', card: 'd0c1', title: '套件图表',
    option: variant === 'mutated' || variant === 'mutated-extra' ? mutatedOption(generated) : cloneJson(generated),
  };
  if (variant === 'extra' || variant === 'mutated-extra') {
    return [first, { order: 1, id: 'suite-design-2', card: 'd0c2', title: '套件图表 2', option: cloneJson(generated) }];
  }
  return [first];
}

export const vizAcceptanceSuite: ValidationSuite = {
  id: 'dm-viz.acceptance-suite',
  version: SUITE_VERSION,
  knowledgeIds: ['dm-viz.chart.acceptance'],
  coverage: [
    {
      knowledgeId: 'dm-viz.chart.acceptance',
      candidateDigest: seedCandidateDigest(acceptanceSeed),
      claims: PAIRS_CONTRACT_CLAIMS,
      evidence: [{
        suiteId: 'dm-viz.acceptance-suite', suiteVersion: SUITE_VERSION,
        caseIds: ['pairs-all-match-accept-pass', 'pending-design-extra-blocks-accept', 'diff-pair-does-not-block', 'pending-blocks-despite-diff'],
      }],
    },
  ],
  cases: [
    { id: 'pairs-all-match-accept-pass', group: 'positive',
      input: { op: 'acceptance', design: 'mirror' } as CaseInput,
      expected: { verdicts: ['match'], result: 'pass' } },
    { id: 'pending-design-extra-blocks-accept', group: 'negative',
      input: { op: 'acceptance', design: 'extra' } as CaseInput,
      expected: { verdicts: ['match', 'pending'], result: 'fail' } },
    { id: 'diff-pair-does-not-block', group: 'boundary',
      input: { op: 'acceptance', design: 'mutated' } as CaseInput,
      expected: { verdicts: ['diff'], result: 'pass' } },
    { id: 'pending-blocks-despite-diff', group: 'boundary',
      input: { op: 'acceptance', design: 'mutated-extra' } as CaseInput,
      expected: { verdicts: ['diff', 'pending'], result: 'fail' } },
  ],
  async execute(_record: Readonly<KnowledgeRecord>, testCase: Readonly<MethodCase>): Promise<unknown> {
    const input = testCase.input as CaseInput;
    if (input.op !== 'acceptance') throw new Error('UNSUPPORTED_VALIDATION_OP');
    const bundle: Bundle = { datasets: [cloneJson(SUITE_DATASET)], specs: [cloneJson(SUITE_SPEC)], layout: cloneJson(SUITE_LAYOUT) };
    const model = buildModel(bundle);
    const rendered = model.items.find((item) => item.kind === 'chart');
    if (!rendered?.option) throw new Error('VIZ_SUITE_RENDERED_CHART_MISSING');
    const design = designFor(input.design, rendered.option);
    const { pairs } = pairDesignCharts(design, model);
    const record = acceptPage(bundle, pairs);
    return { verdicts: pairs.map((pair) => pair.verdict), result: record.result };
  },
};

/** 种子主题目录复用口：套件主题面与插件目录（VIZ_SEED_TOPICS）同源，防映射漂移。 */
export const vizAcceptanceSuiteTopics: readonly string[] = [...(VIZ_SEED_TOPICS['dm-viz.chart.acceptance'] ?? [])];

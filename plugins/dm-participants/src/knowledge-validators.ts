/** 已安装业务验证器：用固定正/反/边界用例复现 dm-participants 配对验收判据（pairing 种子的窄声明）。
 *  用例是固定代码；模型 JSON 只能选择运行哪个已注册验证器，不能提供用例本身。 */
import { acceptPage, buildModel, pairDesignCharts } from '@ec-clinical/platform-viz';
import type { Bundle, ChartSpec, Dataset, LayoutItem, PairResult } from '@ec-clinical/platform-viz';
import { digest, normalizeDraft } from '@ec-clinical/platform-knowledge/schema';
import type { ValidationSuite, KnowledgeRecord, MethodCase, KnowledgeDraft } from '@ec-clinical/platform-knowledge/schema';
import { ptSeeds, PT_PLUGIN_ID } from './knowledge-seeds.js';

/** 种子内容摘要：按平台 safe-abstraction 归一化（与 KnowledgeService 的 safeDraft 合同一致）。
 *  摘要不一致时覆盖不生效，验证保持 TOOL_REGRESSION_ONLY——失败关闭，不会误激活。 */
function seedCandidateDigest(seed: (typeof ptSeeds)[number]): string {
  const a = seed.abstraction;
  const body: KnowledgeDraft = normalizeDraft({
    knowledgeId: seed.knowledgeId, scope: 'plugin', pluginId: PT_PLUGIN_ID, kind: 'technical_method',
    title: `Safe abstraction ${a.version}`, problemSignal: a.applicability.join('\n'),
    cause: 'Checked reusable abstraction; not a source incident record.', method: a.method,
    scenarios: [], edc: [], topics: [...seed.topics], preconditions: a.applicability, notApplicable: a.limitations,
    counterexamples: a.syntheticCases.map((c) => JSON.stringify(c)),
    sources: ['safe-abstraction/synthetic-cases'], claims: [a.validationStrategy],
  });
  return digest(body);
}

const pairingSeed = ptSeeds.find((seed) => seed.knowledgeId === 'dm-participants.pairing.acceptance');
if (!pairingSeed) throw new Error('PARTICIPANTS_PAIRING_SEED_MISSING');
/** 窄声明：仅由下列固定用例逐条复现；宽方法正文不在验证范围。 */
const PAIRING_CLAIMS = [pairingSeed.abstraction.validationStrategy];
const SUITE_VERSION = '1.0.0';

/** 夹具：合成中心数据集与配置（固定代码，不含任何项目数据）。 */
const SITES_DATASET: Dataset = {
  id: 'ds_sites', name: '中心监测',
  columns: [
    { key: 'site', label: '中心', type: 'text' },
    { key: 'pages', label: '页面数', type: 'number' },
  ],
  rows: [['S001', 10], ['S002', 8]],
};
const EMPTY_DATASET: Dataset = {
  id: 'ds_empty', name: '空数据',
  columns: [
    { key: 'site', label: '中心', type: 'text' },
    { key: 'pages', label: '页面数', type: 'number' },
  ],
  rows: [],
};
const BAR_SPEC: ChartSpec = {
  id: 's_bar', title: '中心页面数', mode: 'data', type: 'horizontalbar', datasetId: 'ds_sites',
  slots: { category: 'site', values: [{ column: 'pages' }] },
};
const EMPTY_SPEC: ChartSpec = {
  id: 's_empty', title: '空图', mode: 'data', type: 'bar', datasetId: 'ds_empty',
  slots: { category: 'site', values: [{ column: 'pages' }] },
};
const DIVIDER: LayoutItem = { kind: 'divider', i: 'd1', title: '分区', x: 0, y: 0, w: 24, h: 1 };
const CHART_ITEM: LayoutItem = { kind: 'chart', i: 'c1', specId: 's_bar', x: 0, y: 1, w: 12, h: 6 };

/** 配对夹具：设计稿 option 与渲染 option 同源派生（baked 规格原样带出，仅加 animation:false）。 */
const PAIR_OPTION: Record<string, unknown> = {
  series: [{ type: 'bar', name: '页面数', data: [10, 8] }],
  yAxis: { type: 'category', data: ['S001', 'S002'] },
};

type AcceptCaseInput = {
  op: 'accept';
  datasets: Dataset[];
  specs: ChartSpec[];
  items: LayoutItem[];
  pairs: Array<{ specId: string; designRef: string; renderRef: string; verdict: PairResult['verdict']; knownDiffs: string[] }>;
};
type PairCaseInput = { op: 'pair'; options: Array<Record<string, unknown>> };
type CaseInput = AcceptCaseInput | PairCaseInput;

export const participantsAcceptanceSuite: ValidationSuite = {
  id: 'dm-participants.acceptance-suite',
  version: SUITE_VERSION,
  knowledgeIds: [pairingSeed.knowledgeId],
  coverage: [{
    knowledgeId: pairingSeed.knowledgeId,
    candidateDigest: seedCandidateDigest(pairingSeed),
    claims: PAIRING_CLAIMS,
    evidence: [{
      suiteId: 'dm-participants.acceptance-suite', suiteVersion: SUITE_VERSION,
      caseIds: [
        'pair-two-designs-one-rendered', 'pair-option-diff-recorded',
        'accept-clean-page-match-pass', 'accept-pending-blocks-pass',
        'accept-diff-keeps-verify-pass', 'accept-blank-item-fails',
      ],
    }],
  }],
  cases: [
    // 种子窄声明：两个图表块只渲染出一个时，配对成功一个并列出一个未配对项（pending）。
    { id: 'pair-two-designs-one-rendered', group: 'positive',
      input: { op: 'pair', options: [PAIR_OPTION, PAIR_OPTION] } as CaseInput,
      expected: [
        { specId: 's_bar', designRef: '卡1', renderRef: 'c1', verdict: 'match', knownDiffs: [] },
        { specId: 'd2', designRef: '卡2', renderRef: '', verdict: 'pending', knownDiffs: ['RENDER_ITEM_MISSING'] },
      ] },
    // 边界：设计稿与渲染的数据值不同 → diff 逐字保留字段名，不改判 match/pending。
    { id: 'pair-option-diff-recorded', group: 'boundary',
      input: {
        op: 'pair',
        options: [{ ...PAIR_OPTION, series: [{ type: 'bar', name: '页面数', data: [10, 9] }] }],
      } as CaseInput,
      expected: [
        { specId: 's_bar', designRef: '卡1', renderRef: 'c1', verdict: 'diff', knownDiffs: ['series[0].data'] },
      ] },
    // 正：页面结构干净且配对全 match → 配置级验收 pass。
    { id: 'accept-clean-page-match-pass', group: 'positive',
      input: {
        op: 'accept', datasets: [SITES_DATASET], specs: [BAR_SPEC], items: [DIVIDER, CHART_ITEM],
        pairs: [{ specId: 's_bar', designRef: '卡1', renderRef: 'c1', verdict: 'match', knownDiffs: [] }],
      } as CaseInput,
      expected: { result: 'pass', blank: 0, overlaps: 0, orphans: 0, match: 1, diff: 0, pending: 0 } },
    // 反：未确认项保持 pending，不得默认通过——存在 pending 即 fail。
    { id: 'accept-pending-blocks-pass', group: 'negative',
      input: {
        op: 'accept', datasets: [SITES_DATASET], specs: [BAR_SPEC], items: [DIVIDER, CHART_ITEM],
        pairs: [{ specId: 's_bar', designRef: '卡1', renderRef: 'c1', verdict: 'pending', knownDiffs: [] }],
      } as CaseInput,
      expected: { result: 'fail', blank: 0, overlaps: 0, orphans: 0, match: 0, diff: 0, pending: 1 } },
    // 边界：verify 语义里 diff 只记录不阻断 pass（与 pending 区分），且逐字保留在验收记录里。
    { id: 'accept-diff-keeps-verify-pass', group: 'boundary',
      input: {
        op: 'accept', datasets: [SITES_DATASET], specs: [BAR_SPEC], items: [DIVIDER, CHART_ITEM],
        pairs: [{ specId: 's_bar', designRef: '卡1', renderRef: 'c1', verdict: 'diff', knownDiffs: ['series[0].data'] }],
      } as CaseInput,
      expected: { result: 'pass', blank: 0, overlaps: 0, orphans: 0, match: 0, diff: 1, pending: 0 } },
    // 反：空数据图判 blank → fail，命名空项（验收不只看配对，也看结构）。
    { id: 'accept-blank-item-fails', group: 'negative',
      input: {
        op: 'accept', datasets: [SITES_DATASET, EMPTY_DATASET], specs: [EMPTY_SPEC],
        items: [{ kind: 'chart', i: 'c1', specId: 's_empty', x: 0, y: 0, w: 12, h: 6 }],
        pairs: [],
      } as CaseInput,
      expected: { result: 'fail', blank: 1, overlaps: 0, orphans: 0, match: 0, diff: 0, pending: 0 } },
  ],
  async execute(_record: Readonly<KnowledgeRecord>, testCase: Readonly<MethodCase>): Promise<unknown> {
    const input = testCase.input as CaseInput;
    if (input.op === 'pair') {
      const bundle: Bundle = {
        datasets: [],
        // baked 规格：渲染 option 由固定基准 option 原样派生；input.options 只提供设计稿一侧。
        specs: [{ id: 's_bar', title: '合成图', mode: 'baked', type: 'bar', option: { animation: false, ...PAIR_OPTION } }],
        layout: { pageId: 'pt-acceptance', title: '验收页', columns: 24, rowHeight: 36,
          items: [{ kind: 'chart', i: 'c1', specId: 's_bar', x: 0, y: 0, w: 12, h: 6 }] },
      };
      const design = input.options.map((option, index) => ({
        order: index, id: `d${index + 1}`, card: `卡${index + 1}`, title: '合成图', option: { animation: false, ...option },
      }));
      return pairDesignCharts(design, buildModel(bundle)).pairs;
    }
    if (input.op === 'accept') {
      const bundle: Bundle = { datasets: input.datasets, specs: input.specs, layout: { pageId: 'pt-acceptance', title: '验收页', columns: 24, rowHeight: 36, items: input.items } };
      const record = acceptPage(bundle, input.pairs as PairResult[]);
      return {
        result: record.result,
        blank: record.structure.blank,
        overlaps: record.structure.overlaps,
        orphans: record.structure.orphans,
        match: record.pairs.filter((pair) => pair.verdict === 'match').length,
        diff: record.pairs.filter((pair) => pair.verdict === 'diff').length,
        pending: record.pairs.filter((pair) => pair.verdict === 'pending').length,
      };
    }
    throw new Error('UNSUPPORTED_VALIDATION_OP');
  },
};

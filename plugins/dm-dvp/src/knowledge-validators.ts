/** 已安装业务验证器：用固定正/反/边界用例复现 DVP 种子的关键声明。
 *  用例是固定代码；模型 JSON 只能选择运行哪个已注册验证器，不能提供用例本身。 */
import { coerceChangeMark, coerceRuleInput } from './rules.js';
import { coerceManualReview } from './input.js';
import { parseLogic } from './firewhen.js';
import { renderChecks } from './render.js';
import { dvpSeeds, DVP_PLUGIN_ID } from './knowledge-seeds.js';
import { resolveConditionalRequiredVisits, resolveDateWindow } from './cards.js';
import { digest, normalizeDraft } from '@ec-clinical/platform-knowledge/schema';
import type { ValidationSuite, KnowledgeRecord, MethodCase, KnowledgeDraft } from '@ec-clinical/platform-knowledge/schema';

/** 种子内容摘要：按平台 safe-abstraction 归一化（与 KnowledgeService 的 safeDraft 合同一致）。
 *  摘要不一致时覆盖不生效，验证保持 TOOL_REGRESSION_ONLY——失败关闭，不会误激活。 */
function seedCandidateDigest(seed: (typeof dvpSeeds)[number]): string {
  const a = seed.abstraction;
  const body: KnowledgeDraft = normalizeDraft({
    knowledgeId: seed.knowledgeId, scope: 'plugin', pluginId: DVP_PLUGIN_ID, kind: 'technical_method',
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

type CaseInput =
  | { op: 'change-mark'; value: string }
  | { op: 'firewhen-status'; logic: string }
  | { op: 'null-operator'; logic: string }
  | { op: 'grouping-flag'; logic: string }
  | { op: 'programming-empty' }
  | { op: 'visit-applicability'; matrix: Record<string, string[]>; field: { form: string; displayVisits?: string[]; required: boolean } }
  | { op: 'date-window'; anchorDate?: string; window: { from: number; to: number; unit: 'day' | 'hour'; includeEndpoints: boolean }; collectedDate?: string };

const ruleFor = (logic: string) => coerceRuleInput({
  id: 'VAL', queryType: 'Custom', formName: 'Form', targetField: 'A', discrepancyText: 'd', logic,
});

const changeMarkSeed = dvpSeeds.find((seed) => seed.knowledgeId === 'dm-dvp.changemark.format');
if (!changeMarkSeed) throw new Error('DVP_CHANGEMARK_SEED_MISSING');
const fireWhenSeed = dvpSeeds.find((seed) => seed.knowledgeId === 'dm-dvp.firewhen.dialect');
if (!fireWhenSeed) throw new Error('DVP_FIREWHEN_SEED_MISSING');
const uatSeed = dvpSeeds.find((seed) => seed.knowledgeId === 'dm-dvp.uat.boundaries');
if (!uatSeed) throw new Error('DVP_UAT_SEED_MISSING');
const cardVisitSeed = dvpSeeds.find((seed) => seed.knowledgeId === 'dm-dvp.visits.conditional-required-matrix');
if (!cardVisitSeed) throw new Error('DVP_CARD_VISIT_SEED_MISSING');
const cardWindowSeed = dvpSeeds.find((seed) => seed.knowledgeId === 'dm-dvp.datewindow.anchor-unit-boundary');
if (!cardWindowSeed) throw new Error('DVP_CARD_WINDOW_SEED_MISSING');
/** 窄声明：仅由下列固定用例逐条复现；宽方法正文不在验证范围。 */
const FIREWHEN_CLAIMS = [fireWhenSeed.abstraction.validationStrategy];
const UAT_CLAIMS = [uatSeed.abstraction.validationStrategy];
/** 卡 claims 必须与卡正文一致：coverage 用同一窄声明做内容绑定，卡正文改动即绑定失效。 */
const CARD_VISIT_CLAIMS = [cardVisitSeed.abstraction.validationStrategy];
const CARD_WINDOW_CLAIMS = [cardWindowSeed.abstraction.validationStrategy];
const SUITE_VERSION = '1.2.0';

export const dvpMethodSuite: ValidationSuite = {
  id: 'dm-dvp.methods-suite',
  version: SUITE_VERSION,
  knowledgeIds: dvpSeeds.map((s) => s.knowledgeId),
  // 仅窄声明可被本套件逐条复现；template/protocol/cases 种子的宽正文保持 CANDIDATE（仅参考）。
  coverage: [
    {
      knowledgeId: 'dm-dvp.changemark.format',
      candidateDigest: seedCandidateDigest(changeMarkSeed),
      claims: [changeMarkSeed.abstraction.validationStrategy],
      evidence: [{ suiteId: 'dm-dvp.methods-suite', suiteVersion: SUITE_VERSION, caseIds: ['change-mark-add', 'change-mark-delete', 'change-mark-unknown-action'] }],
    },
    {
      knowledgeId: 'dm-dvp.firewhen.dialect',
      candidateDigest: seedCandidateDigest(fireWhenSeed),
      claims: FIREWHEN_CLAIMS,
      evidence: [{ suiteId: 'dm-dvp.methods-suite', suiteVersion: SUITE_VERSION, caseIds: ['firewhen-structured', 'firewhen-freeform', 'null-missing-operator', 'null-populated-operator', 'mixed-logic-grouping-flag'] }],
    },
    {
      knowledgeId: 'dm-dvp.uat.boundaries',
      candidateDigest: seedCandidateDigest(uatSeed),
      claims: UAT_CLAIMS,
      evidence: [{ suiteId: 'dm-dvp.methods-suite', suiteVersion: SUITE_VERSION, caseIds: ['programming-counts-forced-zero'] }],
    },
    // KT-1 两张场景判定卡：claims 由合成用例逐条复现（判据实现见 cards.ts）。
    {
      knowledgeId: 'dm-dvp.visits.conditional-required-matrix',
      candidateDigest: seedCandidateDigest(cardVisitSeed),
      claims: CARD_VISIT_CLAIMS,
      evidence: [{ suiteId: 'dm-dvp.methods-suite', suiteVersion: SUITE_VERSION, caseIds: ['card-visit-matrix-conditional-required', 'card-visit-matrix-missing-row', 'card-visit-not-required-excluded'] }],
    },
    {
      knowledgeId: 'dm-dvp.datewindow.anchor-unit-boundary',
      candidateDigest: seedCandidateDigest(cardWindowSeed),
      claims: CARD_WINDOW_CLAIMS,
      evidence: [{ suiteId: 'dm-dvp.methods-suite', suiteVersion: SUITE_VERSION, caseIds: ['card-window-inclusive-upper', 'card-window-after-upper', 'card-window-anchor-missing', 'card-window-hour-unit'] }],
    },
  ],
  cases: [
    { id: 'change-mark-add', group: 'positive',
      input: { op: 'change-mark', value: 'Add/V2.0' } as CaseInput,
      expected: { action: 'Add', version: 'V2.0' } },
    { id: 'change-mark-delete', group: 'boundary',
      input: { op: 'change-mark', value: 'Delete/V3.1' } as CaseInput,
      expected: { action: 'Delete', version: 'V3.1' } },
    { id: 'change-mark-unknown-action', group: 'negative',
      input: { op: 'change-mark', value: 'Bogus/V1' } as CaseInput,
      expected: null },
    { id: 'firewhen-structured', group: 'positive',
      input: { op: 'firewhen-status', logic: 'fire when A > 1' } as CaseInput,
      expected: 'structured' },
    { id: 'firewhen-freeform', group: 'negative',
      input: { op: 'firewhen-status', logic: 'review per manual process' } as CaseInput,
      expected: 'freeform' },
    { id: 'null-missing-operator', group: 'positive',
      input: { op: 'null-operator', logic: 'fire when DMSTDTC is missing' } as CaseInput,
      expected: 'IsMissing' },
    { id: 'null-populated-operator', group: 'boundary',
      input: { op: 'null-operator', logic: 'fire when AETERM is not missing' } as CaseInput,
      expected: 'IsPopulated' },
    { id: 'mixed-logic-grouping-flag', group: 'negative',
      input: { op: 'grouping-flag', logic: 'fire when (A > 1 OR B < 2) AND C = 3' } as CaseInput,
      expected: true },
    { id: 'programming-counts-forced-zero', group: 'positive',
      input: { op: 'programming-empty' } as CaseInput,
      expected: 0 },
    // 卡 A：条件显示 + 必填 → 访视适用填列；矩阵缺行 → 留空 + 待确认；必填为否 → 排除。
    { id: 'card-visit-matrix-conditional-required', group: 'positive',
      input: { op: 'visit-applicability', matrix: { F1: ['V1', 'V2'] }, field: { form: 'F1', displayVisits: ['V2'], required: true } } as CaseInput,
      expected: { visits: ['V2'], excluded: false, pending: [] } },
    { id: 'card-visit-matrix-missing-row', group: 'negative',
      input: { op: 'visit-applicability', matrix: {}, field: { form: 'F1', required: true } } as CaseInput,
      expected: { visits: [], excluded: false, pending: [{ form: 'F1', reason: 'matrix_missing' }] } },
    { id: 'card-visit-not-required-excluded', group: 'boundary',
      input: { op: 'visit-applicability', matrix: { F1: ['V1'] }, field: { form: 'F1', required: false } } as CaseInput,
      expected: { visits: [], excluded: true, pending: [] } },
    // 卡 B：含端点窗的上下界断言；越界结论；缺锚点不虚构区间；小时单位不内联换算。
    { id: 'card-window-inclusive-upper', group: 'positive',
      input: { op: 'date-window', anchorDate: '2020-01-01',
        window: { from: 7, to: 14, unit: 'day', includeEndpoints: true }, collectedDate: '2020-01-15' } as CaseInput,
      expected: { evaluated: true, unit: 'day', assertions: [{ kind: 'lower', unit: 'day', offset: 7 }, { kind: 'upper', unit: 'day', offset: 14 }],
        pending: [], lower: '2020-01-08', upper: '2020-01-15', verdict: 'within' } },
    { id: 'card-window-after-upper', group: 'boundary',
      input: { op: 'date-window', anchorDate: '2020-01-01',
        window: { from: 7, to: 14, unit: 'day', includeEndpoints: true }, collectedDate: '2020-01-16' } as CaseInput,
      expected: { evaluated: true, unit: 'day', assertions: [{ kind: 'lower', unit: 'day', offset: 7 }, { kind: 'upper', unit: 'day', offset: 14 }],
        pending: [], lower: '2020-01-08', upper: '2020-01-15', verdict: 'after-upper' } },
    { id: 'card-window-anchor-missing', group: 'negative',
      input: { op: 'date-window', window: { from: 7, to: 14, unit: 'day', includeEndpoints: true }, collectedDate: '2020-01-15' } as CaseInput,
      expected: { evaluated: false, unit: 'day', assertions: [{ kind: 'anchor-missing' }], pending: [{ reason: 'anchor_missing' }] } },
    { id: 'card-window-hour-unit', group: 'boundary',
      input: { op: 'date-window', anchorDate: '2020-01-01T00:00:00.000Z',
        window: { from: -48, to: 48, unit: 'hour', includeEndpoints: true }, collectedDate: '2020-01-03T00:00:00.000Z' } as CaseInput,
      expected: { evaluated: true, unit: 'hour', assertions: [{ kind: 'lower', unit: 'hour', offset: -48 }, { kind: 'upper', unit: 'hour', offset: 48 }],
        pending: [], lower: '2019-12-30T00:00:00.000Z', upper: '2020-01-03T00:00:00.000Z', verdict: 'within' } },
  ],
  async execute(_record: Readonly<KnowledgeRecord>, testCase: Readonly<MethodCase>): Promise<unknown> {
    const input = testCase.input as CaseInput;
    switch (input.op) {
      case 'change-mark':
        return coerceChangeMark(input.value);
      case 'firewhen-status':
        return parseLogic(input.logic).status;
      case 'null-operator': {
        const result = renderChecks([ruleFor(input.logic)], 'rave-steps');
        return result.rules[0].steps[0]?.operator ?? null;
      }
      case 'grouping-flag': {
        const result = renderChecks([ruleFor(input.logic)], 'rave-steps');
        return result.rules[0].warnings.includes('NEEDS_MANUAL_GROUPING');
      }
      case 'programming-empty': {
        const manual = coerceManualReview({
          id: 'MP-1', formName: 'Form', reportDescription: 'desc',
          programming: { assign: 'DMG', columnHeading: 'Listing' },
        });
        return manual.programming?.testCaseSubjectCount ?? -1;
      }
      case 'visit-applicability':
        return resolveConditionalRequiredVisits({ matrix: input.matrix, field: input.field });
      case 'date-window':
        return resolveDateWindow({
          ...(input.anchorDate !== undefined ? { anchorDate: input.anchorDate } : {}),
          window: input.window,
          ...(input.collectedDate !== undefined ? { collectedDate: input.collectedDate } : {}),
        });
      default:
        throw new Error('UNSUPPORTED_VALIDATION_OP');
    }
  },
};

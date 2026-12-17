/** 已安装业务验证器（V_CONV_DRAFT / V_CONV_PRETEXT / V_OID_LEN）：用固定正/反/边界用例复现
 *  三条种子（K1/K2/K7）的窄声明。用例与期望值是固定代码；模型 JSON 只能选跑哪个验证器，
 *  不能自带用例或期望。套件 id 与 knowledge/manifest.json seeds[].validator 一字不差。 */
import { digest, normalizeDraft } from '@ec-clinical/platform-knowledge/schema';
import type { KnowledgeDraft, KnowledgeRecord, MethodCase, ValidationSuite } from '@ec-clinical/platform-knowledge/schema';
import { EdcBuildError } from './errors.js';
import { assertNewOid } from './model/build-spec.js';
import { applyConventions, DRAFT_LOGIC } from './kernel/conventions.js';
import { edcBuildSeeds, EDC_BUILD_PLUGIN_ID } from './knowledge-seeds.js';
import type { BuildSpec } from './model/build-spec.js';

/** 种子内容摘要：按平台 safe-abstraction 归一化（与 KnowledgeService 的 safeDraft 合同一致）。
 *  摘要不一致时覆盖不生效，验证保持 TOOL_REGRESSION_ONLY——失败关闭，不会误激活。 */
function seedCandidateDigest(seed: (typeof edcBuildSeeds)[number]): string {
  const a = seed.abstraction;
  const body: KnowledgeDraft = normalizeDraft({
    knowledgeId: seed.knowledgeId, scope: 'plugin', pluginId: EDC_BUILD_PLUGIN_ID, kind: 'technical_method',
    title: `Safe abstraction ${a.version}`, problemSignal: a.applicability.join('\n'),
    cause: 'Checked reusable abstraction; not a source incident record.', method: a.method,
    scenarios: [], edc: [], topics: [...seed.topics], preconditions: a.applicability, notApplicable: a.limitations,
    counterexamples: a.syntheticCases.map((c) => JSON.stringify(c)),
    sources: ['safe-abstraction/synthetic-cases'], claims: [a.validationStrategy],
  });
  return digest(body);
}

const seedById = (knowledgeId: string) => {
  const seed = edcBuildSeeds.find((entry) => entry.knowledgeId === knowledgeId);
  if (!seed) throw new Error(`EDC_BUILD_SEED_MISSING: ${knowledgeId}`);
  return seed;
};

/** 固定合成规格：验证器用例的输入基座（不含任何真实项目形态）。 */
function syntheticSpec(logicMode: 'draft' | 'full', edcFamily: string): BuildSpec {
  return {
    project: 'DEMO', draftName: '', logicMode, edcFamily,
    forms: [{ oid: 'DEMO1', name: 'Demo', active: true, fields: [{ oid: 'DE1', variableOid: 'DE1', preText: '症状', sasLabel: '', headerText: '标题', helpText: '帮助', controlType: 'Text', dataFormat: '' }] }],
    folders: [], matrices: [], dictionaries: [],
    draftMeta: { draftVersion: '1', draftDate: '2026-12-16', logic: { checks: [], derivations: [], customFunctions: [], coderTerms: [], labMappings: [], emailAlerts: [] }, formVisitCounts: {} },
  };
}

const logicOids = (spec: BuildSpec) => ({
  checks: spec.draftMeta.logic.checks.map((entry) => entry.oid),
  derivations: spec.draftMeta.logic.derivations.map((entry) => entry.oid),
  customFunctions: spec.draftMeta.logic.customFunctions.map((entry) => entry.oid),
  coderTerms: spec.draftMeta.logic.coderTerms,
  labMappings: spec.draftMeta.logic.labMappings,
  emailAlerts: spec.draftMeta.logic.emailAlerts,
});

const DRAFT_SEED = seedById('edc-build.rave.structure-draft-first');
if (JSON.stringify(DRAFT_LOGIC.checks.map((c) => c.oid)) !== JSON.stringify(['CF_DRV_USUBJID', 'Set_Subject_Name'])) {
  throw new Error('EDC_BUILD_DRAFT_LOGIC_DRIFTED');
}
export const draftLogicSuite: ValidationSuite = {
  id: 'V_CONV_DRAFT',
  version: '1.0.0',
  knowledgeIds: [DRAFT_SEED.knowledgeId],
  coverage: [{
    knowledgeId: DRAFT_SEED.knowledgeId,
    candidateDigest: seedCandidateDigest(DRAFT_SEED),
    claims: [DRAFT_SEED.abstraction.validationStrategy],
    evidence: [{ suiteId: 'V_CONV_DRAFT', suiteVersion: '1.0.0', caseIds: ['draft-rave-minimal', 'full-unchanged', 'non-rave-not-applied'] }],
  }],
  cases: [
    { id: 'draft-rave-minimal', group: 'positive',
      input: { op: 'draft-logic', logicMode: 'draft', edcFamily: 'rave' },
      expected: { checks: ['CF_DRV_USUBJID', 'Set_Subject_Name'], derivations: ['DRV_NOW'], customFunctions: ['C_DRV_USUBJID'], coderTerms: [], labMappings: [], emailAlerts: [] } },
    { id: 'full-unchanged', group: 'negative',
      input: { op: 'draft-logic', logicMode: 'full', edcFamily: 'rave' },
      expected: { checks: [], derivations: [], customFunctions: [], coderTerms: [], labMappings: [], emailAlerts: [] } },
    { id: 'non-rave-not-applied', group: 'boundary',
      input: { op: 'draft-logic', logicMode: 'draft', edcFamily: 'zelta' },
      expected: { checks: [], derivations: [], customFunctions: [], coderTerms: [], labMappings: [], emailAlerts: [] } },
  ],
  async execute(_record: Readonly<KnowledgeRecord>, testCase: Readonly<MethodCase>): Promise<unknown> {
    const input = testCase.input as { op?: string; logicMode?: string; edcFamily?: string };
    if (input.op !== 'draft-logic') throw new Error('UNSUPPORTED_VALIDATION_OP');
    if (input.logicMode !== 'draft' && input.logicMode !== 'full') throw new EdcBuildError('VALIDATION_INPUT_INVALID');
    const family = input.edcFamily ?? 'rave';
    const spec = applyConventions(syntheticSpec(input.logicMode, family), family);
    return logicOids(spec);
  },
};

const PRETEXT_SEED = seedById('edc-build.rave.pretext-only');
export const pretextOnlySuite: ValidationSuite = {
  id: 'V_CONV_PRETEXT',
  version: '1.0.0',
  knowledgeIds: [PRETEXT_SEED.knowledgeId],
  coverage: [{
    knowledgeId: PRETEXT_SEED.knowledgeId,
    candidateDigest: seedCandidateDigest(PRETEXT_SEED),
    claims: [PRETEXT_SEED.abstraction.validationStrategy],
    evidence: [{ suiteId: 'V_CONV_PRETEXT', suiteVersion: '1.0.0', caseIds: ['pretext-rave-kept', 'pretext-non-rave-unchanged'] }],
  }],
  cases: [
    { id: 'pretext-rave-kept', group: 'positive',
      input: { op: 'pretext', edcFamily: 'rave' },
      expected: { preText: '症状', headerText: '', helpText: '' } },
    { id: 'pretext-non-rave-unchanged', group: 'negative',
      input: { op: 'pretext', edcFamily: 'zelta' },
      expected: { preText: '症状', headerText: '标题', helpText: '帮助' } },
  ],
  async execute(_record: Readonly<KnowledgeRecord>, testCase: Readonly<MethodCase>): Promise<unknown> {
    const input = testCase.input as { op?: string; edcFamily?: string };
    if (input.op !== 'pretext') throw new Error('UNSUPPORTED_VALIDATION_OP');
    const family = input.edcFamily ?? 'rave';
    const spec = applyConventions(syntheticSpec('draft', family), family);
    const field = spec.forms[0]!.fields[0]!;
    return { preText: field.preText, headerText: field.headerText, helpText: field.helpText };
  },
};

const OID_SEED = seedById('edc-build.convention.oid-and-structure');
export const oidLengthSuite: ValidationSuite = {
  id: 'V_OID_LEN',
  version: '1.0.0',
  knowledgeIds: [OID_SEED.knowledgeId],
  coverage: [{
    knowledgeId: OID_SEED.knowledgeId,
    candidateDigest: seedCandidateDigest(OID_SEED),
    claims: [OID_SEED.abstraction.validationStrategy],
    evidence: [{ suiteId: 'V_OID_LEN', suiteVersion: '1.0.0', caseIds: ['oid-short-ok', 'oid-eight-ok', 'oid-nine-rejected'] }],
  }],
  cases: [
    { id: 'oid-short-ok', group: 'positive', input: { op: 'oid-length', oid: 'DEMO1' }, expected: { ok: true, code: '' } },
    { id: 'oid-eight-ok', group: 'boundary', input: { op: 'oid-length', oid: 'ABCDEFGH' }, expected: { ok: true, code: '' } },
    { id: 'oid-nine-rejected', group: 'negative', input: { op: 'oid-length', oid: 'ABCDEFGHI' }, expected: { ok: false, code: 'OID_TOO_LONG' } },
  ],
  async execute(_record: Readonly<KnowledgeRecord>, testCase: Readonly<MethodCase>): Promise<unknown> {
    const input = testCase.input as { op?: string; oid?: string };
    if (input.op !== 'oid-length') throw new Error('UNSUPPORTED_VALIDATION_OP');
    try {
      assertNewOid(String(input.oid ?? ''), 'validator-case');
      return { ok: true, code: '' };
    } catch (error) {
      if (error instanceof EdcBuildError) return { ok: false, code: error.code };
      throw error;
    }
  },
};

export const edcBuildValidatorSuites: ValidationSuite[] = [draftLogicSuite, pretextOnlySuite, oidLengthSuite];

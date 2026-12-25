import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import {
  buildProducerView,
  buildReviewerView,
  checkCitations,
  citationVerdict,
  parseFinding,
  planReviewRun,
  redactFindingsForProducer,
  validateFindings,
  ReviewFindingError,
  ReviewRunError,
} from '../src/review/index.js';
import type {
  CitationRef,
  KnowledgeBindingEntry,
  ReviewFinding,
} from '../src/review/index.js';

const digestOf = (text: string): string => createHash('sha256').update(text).digest('hex');

const baseFinding = (): ReviewFinding => ({
  id: 'finding-1',
  severity: 'major',
  location: {
    artifactId: 'artifact-candidate',
    artifactRevision: 3,
    section: '§2 派生规则',
    lineStart: 10,
    lineEnd: 12,
    field: 'derivation',
  },
  evidence: [{ kind: 'candidate', refId: 'candidate-7', quote: '按肌酐清除率分层', digest: digestOf('candidate-content') }],
  suggestion: '改为按 SAP 4.3 的分层规则计算',
  reviewKind: 'deterministic',
  status: 'defect',
  premiseRefs: [],
});

const findingCode = (fn: () => unknown, expected: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof ReviewFindingError && error.code === expected);
};
const runCode = (fn: () => unknown, expected: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof ReviewRunError && error.code === expected);
};

test('QCP-03: parseFinding 接受结构化发现并冻结，拒绝未知键、坏枚举与坏摘要', () => {
  const parsed = parseFinding(JSON.parse(JSON.stringify(baseFinding())));
  assert.equal(parsed.id, 'finding-1');
  assert.equal(parsed.severity, 'major');
  assert.ok(Object.isFrozen(parsed));
  assert.ok(Object.isFrozen(parsed.evidence));
  const withUnknown: Record<string, unknown> = JSON.parse(JSON.stringify(baseFinding()));
  withUnknown['producerNote'] = '生产者自评';
  findingCode(() => parseFinding(withUnknown), 'REVIEW_FINDING_INVALID');
  const badSeverity: Record<string, unknown> = JSON.parse(JSON.stringify(baseFinding()));
  badSeverity['severity'] = 'trivial';
  findingCode(() => parseFinding(badSeverity), 'REVIEW_FINDING_INVALID');
  const badDigest: Record<string, unknown> = JSON.parse(JSON.stringify(baseFinding()));
  badDigest['evidence'] = [{ kind: 'input', refId: 'input-1', quote: '原文', digest: 'abc' }];
  findingCode(() => parseFinding(badDigest), 'REVIEW_FINDING_INVALID');
});

test('QCP-03: 合成稿一处错误引用记 defect、另一处缺证降 unresolved，均绑定该候选修订', () => {
  const context = {
    inputManifest: [{ refId: 'input-sap', digest: digestOf('sap-content') }],
    candidate: { artifactId: 'artifact-candidate', refId: 'candidate-7', revision: 3, digest: digestOf('candidate-content') },
  };
  const wrongCitation = parseFinding(JSON.parse(JSON.stringify({
    ...baseFinding(),
    id: 'finding-wrong-citation',
    evidence: [{ kind: 'candidate', refId: 'candidate-7', quote: '按肌酐清除率分层', digest: digestOf('candidate-content') }],
  })));
  const missingEvidence = parseFinding(JSON.parse(JSON.stringify({
    ...baseFinding(),
    id: 'finding-missing-evidence',
    status: 'unresolved',
    evidence: [{ kind: 'input', refId: 'input-unknown', quote: '出处待查', digest: digestOf('nowhere') }],
  })));
  const result = validateFindings([wrongCitation, missingEvidence], context);
  assert.equal(result.candidateRevision, 3);
  assert.deepEqual(result.items, [
    { findingId: 'finding-wrong-citation', evidenceLocated: true, status: 'defect' },
    { findingId: 'finding-missing-evidence', evidenceLocated: false, status: 'unresolved' },
  ]);
  assert.deepEqual(result.downgradedToUnresolved, ['finding-missing-evidence']);
});

test('QCP-03: 发现绑定修订与候选修订不一致即拒绝', () => {
  const stale = parseFinding(JSON.parse(JSON.stringify({
    ...baseFinding(),
    location: { ...baseFinding().location, artifactRevision: 2 },
  })));
  findingCode(
    () => validateFindings([stale], {
      inputManifest: [],
      candidate: { artifactId: 'artifact-candidate', refId: 'candidate-7', revision: 3, digest: digestOf('candidate-content') },
    }),
    'REVIEW_FINDING_REVISION_MISMATCH',
  );
});

test('QCP-02: 复核视图剔除生产者推理字段并保留基准件', () => {
  const view = buildReviewerView({
    inputs: [{
      refId: 'input-sap',
      content: { section: '4.3' },
      reasoning: '先试分层再试连续变量',
      trace: { steps: 3 },
      innerNote: { producerRationale: '为了省 token' },
    }],
    candidate: { refId: 'candidate-7', reasoningTrace: '起草思路' },
    baseline: { baselineId: 'baseline-2', digest: digestOf('baseline-content') },
  });
  assert.equal(view.inputs[0]?.reasoning, undefined);
  assert.equal(view.inputs[0]?.trace, undefined);
  assert.deepEqual(view.inputs[0]?.innerNote, {});
  assert.equal(view.candidate['reasoningTrace'], undefined);
  assert.deepEqual(view.baseline, { baselineId: 'baseline-2', digest: digestOf('baseline-content') });
  assert.deepEqual(view.removedKeys, [
    'candidate.reasoningTrace', 'inputs[0].innerNote.producerRationale', 'inputs[0].reasoning', 'inputs[0].trace',
  ]);
});

test('QCP-02: 生产者视图不含基准件字段', () => {
  const view = buildProducerView({
    inputs: [{ refId: 'input-sap', baselineDigest: digestOf('baseline-content'), baselineRef: 'baseline-2' }],
    candidate: { refId: 'candidate-7', baselineSection: '§2' },
  });
  assert.equal('baseline' in view, false);
  assert.equal(view.inputs[0]?.baselineDigest, undefined);
  assert.equal(view.inputs[0]?.baselineRef, undefined);
  assert.equal(view.candidate['baselineSection'], undefined);
  assert.deepEqual(view.removedKeys, ['candidate.baselineSection', 'inputs[0].baselineDigest', 'inputs[0].baselineRef']);
});

test('QCP-02: 数组内嵌对象与嵌套数组一并净化', () => {
  const view = buildReviewerView({
    inputs: [{
      refId: 'input-sap',
      notes: [{ reasoning: '先试分层' }, [{ rationale: '嵌套数组里的推理' }], 'plain'],
    }],
    candidate: { refId: 'candidate-7' },
  });
  assert.deepEqual(view.inputs[0]?.notes, [{}, [{}], 'plain']);
  assert.deepEqual(view.removedKeys, ['inputs[0].notes.rationale', 'inputs[0].notes.reasoning']);
});

test('QCP-02: 发现回流生产者只带缺陷描述与定位，不带基准件引用与内容', () => {
  const finding = parseFinding(JSON.parse(JSON.stringify({
    ...baseFinding(),
    premiseRefs: ['input-sap'],
  })));
  const redacted = redactFindingsForProducer([finding]);
  const item = redacted.findings[0];
  assert.equal(item?.id, 'finding-1');
  assert.deepEqual(item?.location, baseFinding().location);
  assert.equal('evidence' in item, false);
  assert.equal('premiseRefs' in item, false);
  assert.deepEqual(redacted.removedKeys, ['finding-1.evidence', 'finding-1.premiseRefs']);
});

const producers = (): {
  runId: string;
  roleId: string;
  principalId: string;
  modelFamily: string;
}[] => [{ runId: 'run-produce-1', roleId: 'author', principalId: 'p-author', modelFamily: 'glm' }];

test('QCP-01: 复核 Run 计划生成独立身份、会话、绑定、可见输入、只读工具面与异族路由', () => {
  const spec = planReviewRun({
    workId: 'work-9',
    candidateRevision: 3,
    reviewer: { roleId: 'qc', principalId: 'p-qc', modelFamily: 'deepseek' },
    producers: producers(),
    approvers: [{ principalId: 'p-approver' }],
    baselineAvailable: true,
  });
  assert.equal(spec.workId, 'work-9');
  assert.notEqual(spec.runId, 'run-produce-1');
  assert.ok(spec.runId.startsWith('review-'));
  assert.equal(spec.identity.runId, spec.runId);
  assert.equal(spec.identity.principalId, 'p-qc');
  assert.equal(spec.session.rootSessionId, spec.identity.sessionId);
  assert.deepEqual(spec.roleBinding, { roleId: 'qc', principalId: 'p-qc', kind: 'review', toolSurface: 'read-only' });
  assert.deepEqual(spec.visibleInputs, {
    scope: 'approved-input-manifest', candidate: true, baseline: true, producerReasoning: false,
  });
  assert.equal(spec.toolSurface, 'read-only');
  assert.deepEqual(spec.route, { modelFamily: 'deepseek', sameFamilyAsProducers: false });
  assert.equal(spec.modelFamilyWaiver, undefined);
});

test('QCP-01: 复核者兼任本修订生产者或批准者被拒绝', () => {
  const base = {
    workId: 'work-9',
    candidateRevision: 3,
    producers: producers(),
    approvers: [{ principalId: 'p-approver' }],
    baselineAvailable: false,
  };
  runCode(() => planReviewRun({ ...base, reviewer: { roleId: 'qc', principalId: 'p-author', modelFamily: 'deepseek' } }), 'REVIEWER_NOT_INDEPENDENT');
  runCode(() => planReviewRun({ ...base, reviewer: { roleId: 'qc', principalId: 'p-approver', modelFamily: 'deepseek' } }), 'REVIEWER_NOT_INDEPENDENT');
});

test('QCP-01: 与生产者同模型族需显式 waiver，放行后留痕', () => {
  const base = {
    workId: 'work-9',
    candidateRevision: 3,
    producers: producers(),
    approvers: [{ principalId: 'p-approver' }],
    baselineAvailable: false,
    reviewer: { roleId: 'qc', principalId: 'p-qc', modelFamily: 'glm' },
  };
  runCode(() => planReviewRun(base), 'REVIEWER_MODEL_FAMILY_SAME');
  const waiver = { reason: '场景内仅此一族可用', approvedBy: 'p-approver', grantedAt: '2026-12-09T08:00:00.000Z' };
  const spec = planReviewRun({ ...base, modelFamilyWaiver: waiver });
  assert.equal(spec.route.sameFamilyAsProducers, true);
  assert.deepEqual(spec.modelFamilyWaiver, waiver);
});

const binding = (): KnowledgeBindingEntry[] => [
  {
    refId: 'know-sap', kind: 'ruling', revision: 4, digest: digestOf('sap-knowledge'),
    inWorkBaseline: true, visibleToRoles: ['qc'], approvedClaims: ['sap-4.3'], status: 'available',
  },
  {
    refId: 'know-method-als', kind: 'method', revision: 2, digest: digestOf('als-method'),
    inWorkBaseline: true, visibleToRoles: [], approvedClaims: [], status: 'available',
  },
];

const violationsOf = (citations: readonly CitationRef[]): string[] => {
  const result = checkCitations({
    citations,
    inputManifest: [{ refId: 'input-als', digest: digestOf('als-content') }],
    knowledgeBinding: binding(),
  });
  return result.violations.map((violation) => violation.code);
};

test('QCP-07: 编造的输入与知识标识符各有一例被拦下', () => {
  assert.deepEqual(
    violationsOf([{ kind: 'input', refId: 'input-ghost', digest: digestOf('als-content') }]),
    ['CITATION_INPUT_NOT_FOUND'],
  );
  assert.deepEqual(
    violationsOf([{ kind: 'knowledge', refId: 'know-ghost', digest: digestOf('sap-knowledge') }]),
    ['CITATION_KNOWLEDGE_NOT_FOUND'],
  );
});

test('QCP-07: 空角色可见名单即「无任何角色可见」，角色引用一律判违规（fail-closed）', () => {
  assert.deepEqual(
    violationsOf([{ kind: 'knowledge', refId: 'know-method-als', digest: digestOf('als-method'), role: 'qc' }]),
    ['CITATION_NOT_IN_BINDING'],
  );
});

test('QCP-07: 知识引用缺 role 无法核验可见性，同样判违规（fail-closed）', () => {
  assert.deepEqual(
    violationsOf([{ kind: 'knowledge', refId: 'know-sap', digest: digestOf('sap-knowledge') }]),
    ['CITATION_NOT_IN_BINDING'],
  );
});

test('QCP-07: 不在绑定、摘要过期、方法引为裁定、缺前提均拒', () => {
  const codes = violationsOf([
    { kind: 'knowledge', refId: 'know-ghost2', digest: digestOf('x') },
    { kind: 'knowledge', refId: 'know-sap', digest: digestOf('stale-knowledge'), revision: 3 },
    { kind: 'knowledge', refId: 'know-sap', digest: digestOf('sap-knowledge'), claim: 'sap-9.9', role: 'author' },
    { kind: 'knowledge', refId: 'know-method-als', digest: digestOf('als-method'), use: 'ruling' },
    { kind: 'input', refId: 'input-als', digest: digestOf('als-content'), premiseRefs: ['know-ghost'] },
  ]);
  assert.equal(codes.filter((code) => code === 'CITATION_NOT_IN_BINDING').length >= 2, true);
  assert.ok(codes.includes('CITATION_KNOWLEDGE_NOT_FOUND'));
  assert.ok(codes.includes('CITATION_DIGEST_STALE'));
  assert.ok(codes.includes('CITATION_METHOD_AS_RULING'));
  assert.ok(codes.includes('CITATION_PREMISE_MISSING'));
  const result = checkCitations({
    citations: [{ kind: 'input', refId: 'input-ghost', digest: digestOf('als-content') }],
    inputManifest: [],
    knowledgeBinding: binding(),
  });
  assert.equal(result.status, 'reject');
});

test('QCP-07: 合格引用通过；连续两轮不合格判 calibration-failed 不交付', () => {
  const result = checkCitations({
    citations: [
      { kind: 'input', refId: 'input-als', digest: digestOf('als-content') },
      { kind: 'knowledge', refId: 'know-sap', digest: digestOf('sap-knowledge'), revision: 4, role: 'qc', claim: 'sap-4.3', use: 'evidence', premiseRefs: ['input-als'] },
    ],
    inputManifest: [{ refId: 'input-als', digest: digestOf('als-content') }],
    knowledgeBinding: binding(),
  });
  assert.deepEqual(result, { status: 'pass', violations: [] });
  assert.equal(citationVerdict([]), 'pass');
  assert.equal(citationVerdict([{ round: 1, status: 'reject' }]), 'reject');
  assert.equal(citationVerdict([{ round: 1, status: 'reject' }, { round: 2, status: 'reject' }]), 'calibration-failed');
  assert.equal(
    citationVerdict([{ round: 1, status: 'reject' }, { round: 2, status: 'reject' }, { round: 3, status: 'pass' }]),
    'pass',
  );
});

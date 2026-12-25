/** 知识沉淀回执门禁纯判定：学习类供稿步骤适用性、off/observe/enforce 下
 *  有回执/无回执/查询失败的结论与审计详情。全部合成输入，不连服务。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunRecord } from '../src/store.js';
import {
  LEARNING_SCENARIOS,
  evaluateKnowledgeCaptureGate,
  isKnowledgeCaptureGateApplicable,
  knowledgeCaptureGateAuditDetails,
  knowledgeCaptureSubjectOf,
  type KnowledgeCaptureGateSubject,
} from '../src/knowledge-capture-gate.js';

const subject = (overrides: Partial<KnowledgeCaptureGateSubject> = {}): KnowledgeCaptureGateSubject => ({
  runId: 'run-1', scenarioId: 'dvp.distill', roleId: 'clinical.dm', stepKind: 'contribution', ...overrides,
});

test('LEARNING_SCENARIOS 覆盖 dvp.distill 与 edc.distill', () => {
  assert.deepEqual([...LEARNING_SCENARIOS], ['dvp.distill', 'edc.distill']);
});

test('适用性判定：学习类场景的供稿步骤适用，其余步骤与场景不适用', () => {
  assert.equal(isKnowledgeCaptureGateApplicable(subject()), true);
  assert.equal(isKnowledgeCaptureGateApplicable(subject({ scenarioId: 'edc.distill' })), true);
  assert.equal(isKnowledgeCaptureGateApplicable(subject({ stepKind: 'lead' })), false);
  assert.equal(isKnowledgeCaptureGateApplicable(subject({ stepKind: 'integration' })), false);
  assert.equal(isKnowledgeCaptureGateApplicable(subject({ stepKind: 'review' })), false);
  assert.equal(isKnowledgeCaptureGateApplicable(subject({ stepKind: null })), false);
  assert.equal(isKnowledgeCaptureGateApplicable(subject({ scenarioId: 'dvp.produce' })), false);
  assert.equal(isKnowledgeCaptureGateApplicable(subject({ scenarioId: null })), false);
});

test('主体投影复用知识检索门禁：场景、角色与队形步骤 kind', () => {
  const run = {
    runId: 'run-projection',
    scenario: { id: 'dvp.distill', formation: 'coauthor', match: 'declared' },
    context: { formation: { formationId: 'form-1', stepId: 'step-1', roleId: 'clinical.dm' } },
    knowledge: { declaration: 'consumes' },
  } as unknown as RunRecord;
  const projected = knowledgeCaptureSubjectOf(run, () => ({ steps: [{ stepId: 'step-1', kind: 'contribution' }] }));
  assert.deepEqual(projected, {
    runId: 'run-projection', scenarioId: 'dvp.distill', roleId: 'clinical.dm', stepKind: 'contribution',
  });
  assert.equal(knowledgeCaptureSubjectOf(run).stepKind, null);
});

test('off 模式不适用也不产生失败码', () => {
  assert.deepEqual(evaluateKnowledgeCaptureGate('off', subject(), { ok: false, error: 'boom' }), {
    applicable: false, outcome: 'pass', captures: null, failureCode: null,
  });
});

test('observe 有回执/无回执/查询失败的结论均不产生失败码', () => {
  assert.deepEqual(evaluateKnowledgeCaptureGate('observe', subject(), { ok: true, receipts: [{}] }), {
    applicable: true, outcome: 'pass', captures: 1, failureCode: null,
  });
  assert.deepEqual(evaluateKnowledgeCaptureGate('observe', subject(), { ok: true, receipts: [] }), {
    applicable: true, outcome: 'missing', captures: 0, failureCode: null,
  });
  assert.deepEqual(evaluateKnowledgeCaptureGate('observe', subject(), { ok: false, error: 'boom' }), {
    applicable: true, outcome: 'unverified', captures: null, failureCode: null,
  });
});

test('enforce 无回执 → RUN_KNOWLEDGE_CAPTURE_MISSING；查询失败 → RUN_KNOWLEDGE_CAPTURE_UNVERIFIED', () => {
  assert.deepEqual(evaluateKnowledgeCaptureGate('enforce', subject(), { ok: true, receipts: [] }), {
    applicable: true, outcome: 'missing', captures: 0, failureCode: 'RUN_KNOWLEDGE_CAPTURE_MISSING',
  });
  assert.deepEqual(evaluateKnowledgeCaptureGate('enforce', subject(), { ok: false, error: 'boom' }), {
    applicable: true, outcome: 'unverified', captures: null, failureCode: 'RUN_KNOWLEDGE_CAPTURE_UNVERIFIED',
  });
});

test('enforce 有回执即通过；非适用场景即使 enforce 也不检查', () => {
  assert.deepEqual(evaluateKnowledgeCaptureGate('enforce', subject(), { ok: true, receipts: [{}, {}] }), {
    applicable: true, outcome: 'pass', captures: 2, failureCode: null,
  });
  assert.deepEqual(
    evaluateKnowledgeCaptureGate('enforce', subject({ scenarioId: 'dvp.produce' }), { ok: true, receipts: [] }),
    { applicable: false, outcome: 'pass', captures: null, failureCode: null },
  );
});

test('审计详情固定字段：runId/scenarioId/roleId/captures/outcome', () => {
  const verdict = evaluateKnowledgeCaptureGate('observe', subject(), { ok: true, receipts: [] });
  assert.deepEqual(knowledgeCaptureGateAuditDetails(subject(), verdict), {
    runId: 'run-1', scenarioId: 'dvp.distill', roleId: 'clinical.dm', captures: 0, outcome: 'missing',
  });
});

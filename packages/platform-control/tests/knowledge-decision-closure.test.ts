// 统一知识库决策点闭合账本（M3/D06：知识参与证据，不是失败门）——纯函数，不读数据库、不调用知识服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateRunDecisionClosure,
  skipDeclarationIsFunded,
  type RunDecisionClosureSubject,
} from '../src/knowledge-decision-closure.js';
import { validateConfig } from '../src/config.js';

const subject = (overrides: Partial<RunDecisionClosureSubject> = {}): RunDecisionClosureSubject => ({
  runId: 'run-closure',
  scenarioId: 'edc.build',
  roleId: 'clinical.qc',
  knowledgeDeclaredNone: false,
  decisions: [],
  ...overrides,
});

test('D06 应查未查如实记录事实但不阻断完成', () => {
  const evaluation = evaluateRunDecisionClosure(subject({
    decisions: [{ decisionPointId: 'edc.build.convention-check', retrievalRequirement: 'REQUIRED', hasRetrievalRecord: false }],
  }));
  assert.equal(evaluation.closed, true);
  assert.equal(evaluation.failureCode, null);
  assert.deepEqual(evaluation.incompleteDecisionPoints, []);
  assert.equal(evaluation.outcomes[0].failureCode, null);
  assert.match(evaluation.outcomes[0].reason, /未检索/);
});

test('D06 整单声明不再被拒绝：各决策点仍逐个记录事实', () => {
  const evaluation = evaluateRunDecisionClosure(subject({
    knowledgeDeclaredNone: true,
    roleId: 'clinical.qc',
    decisions: [{ decisionPointId: 'dvp.produce.check-logic-design', retrievalRequirement: 'REQUIRED', hasRetrievalRecord: false }],
  }));
  assert.equal(evaluation.closed, true);
  assert.equal(evaluation.failureCode, null);
  assert.equal(evaluation.outcomes.length, 1);
});

test('D03 合规免查：情境判定决策点确无业务判断时，受控免查声明被记录', () => {
  const evaluation = evaluateRunDecisionClosure(subject({
    scenarioId: 'viz.produce',
    decisions: [{
      decisionPointId: 'viz.produce.acceptance', retrievalRequirement: 'CONDITIONAL', hasRetrievalRecord: false,
      skip: { reasonCategory: 'NO_BUSINESS_JUDGMENT', active: true, complete: true },
    }],
  }));
  assert.equal(evaluation.closed, true);
  assert.equal(evaluation.failureCode, null);
  assert.match(evaluation.outcomes[0].reason, /免查/);
  assert.equal(skipDeclarationIsFunded({
    decisionPointId: 'viz.produce.acceptance', retrievalRequirement: 'CONDITIONAL', hasRetrievalRecord: false,
    skip: { reasonCategory: 'NO_BUSINESS_JUDGMENT', active: true, complete: true },
  }), true);
});

test('D04 免查不实：声明失效如实记录，不使 Run 失败', () => {
  const evaluation = evaluateRunDecisionClosure(subject({
    scenarioId: 'viz.produce',
    decisions: [{
      decisionPointId: 'viz.produce.acceptance', retrievalRequirement: 'CONDITIONAL', hasRetrievalRecord: false,
      skip: { reasonCategory: 'NO_BUSINESS_JUDGMENT', active: false, complete: true },
    }],
  }));
  assert.equal(evaluation.closed, true);
  assert.equal(evaluation.failureCode, null);
  assert.match(evaluation.outcomes[0].reason, /失效/);
});

test('D06 零命中/无适用/不可用/未检索均为事实记录，不产生失败码', () => {
  const zero = evaluateRunDecisionClosure(subject({
    decisions: [{ decisionPointId: 'edc.build.convention-check', retrievalRequirement: 'REQUIRED', hasRetrievalRecord: true, zeroHit: true }],
  }));
  assert.equal(zero.closed, true);
  assert.equal(zero.outcomes[0].failureCode, null);
  assert.match(zero.outcomes[0].reason, /无适用知识/);
  const noApplicable = evaluateRunDecisionClosure(subject({
    decisions: [{ decisionPointId: 'edc.build.convention-check', retrievalRequirement: 'REQUIRED', hasRetrievalRecord: true, noApplicable: true }],
  }));
  assert.equal(noApplicable.closed, true);
  assert.equal(noApplicable.outcomes[0].failureCode, null);
  const degraded = evaluateRunDecisionClosure(subject({
    decisions: [{ decisionPointId: 'edc.build.convention-check', retrievalRequirement: 'REQUIRED', hasRetrievalRecord: true, degraded: true }],
  }));
  assert.equal(degraded.closed, true);
  assert.equal(degraded.outcomes[0].failureCode, null);
  assert.match(degraded.outcomes[0].reason, /知识服务不可用/);
  const conditionalHit = evaluateRunDecisionClosure(subject({
    decisions: [{ decisionPointId: 'viz.produce.acceptance', retrievalRequirement: 'CONDITIONAL', hasRetrievalRecord: true }],
  }));
  assert.equal(conditionalHit.closed, true);
});

test('D06 配置：knowledgeDecisionClosure 开关已删除，声明该键按未知配置拒绝', () => {
  for (const value of ['off', 'observe', 'enforce', 'auto']) {
    assert.throws(
      () => validateConfig({ knowledgeDecisionClosure: value }),
      (error: unknown) => error instanceof Error && /knowledgeDecisionClosure/.test(error.message),
    );
  }
  assert.equal(Object.prototype.hasOwnProperty.call(validateConfig({}), 'knowledgeDecisionClosure'), false);
});

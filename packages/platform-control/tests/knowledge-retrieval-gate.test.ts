// EL-08/CR01 自检：知识检索门禁授权优先——无受信岗位不泄露命中、账面岗位不符即拒绝、
// 零命中与失败分离。纯函数判定，不读真实库、不发外网。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateKnowledgeRetrievalGate,
  type KnowledgeRetrievalGateSubject,
} from '../src/knowledge-retrieval-gate.js';

const subject = (roleId: string | null, overrides: Partial<KnowledgeRetrievalGateSubject> = {}):
  KnowledgeRetrievalGateSubject =>
  ({ runId: 'run-gate', scenarioId: 'dvp.produce', roleId, knowledgeDeclaredNone: false, stepKind: null, ...overrides });

test('CR01：enforce 下无受信岗位直接失败收口，不读取查询结果（不泄露命中）', () => {
  const evaluation = evaluateKnowledgeRetrievalGate('enforce', subject(null), {
    ok: true,
    calls: [{ roleId: 'clinical.dm', hits: [{ knowledgeId: 'k-1' }] }],
  });
  assert.equal(evaluation.failureCode, 'RUN_KNOWLEDGE_ROLE_UNBOUND');
  assert.equal(evaluation.calls, null, '无权时不读取查询命中，calls 为 null');
});

test('CR01：检索调用账岗位与受信执行岗位不符即 RUN_KNOWLEDGE_ROLE_MISMATCH', () => {
  const evaluation = evaluateKnowledgeRetrievalGate('enforce', subject('clinical.dm'), {
    ok: true,
    calls: [{ roleId: 'clinical.admin' }],
  });
  assert.equal(evaluation.failureCode, 'RUN_KNOWLEDGE_ROLE_MISMATCH');
});

test('CR01：受信岗位下零命中（有调用无命中）= pass，与失败严格分离', () => {
  const zeroHit = evaluateKnowledgeRetrievalGate('enforce', subject('clinical.dm'), {
    ok: true,
    calls: [{ roleId: 'clinical.dm' }],
  });
  assert.equal(zeroHit.outcome, 'pass');
  assert.equal(zeroHit.failureCode, null);
});

test('CR01：查询失败=UNVERIFIED、无检索调用=MISSING（既有失败码不变）', () => {
  const unverified = evaluateKnowledgeRetrievalGate('enforce', subject('clinical.dm'), { ok: false, error: 'SERVICE_DOWN' });
  assert.equal(unverified.failureCode, 'RUN_KNOWLEDGE_RETRIEVAL_UNVERIFIED');
  const missing = evaluateKnowledgeRetrievalGate('enforce', subject('clinical.dm'), { ok: true, calls: [] });
  assert.equal(missing.failureCode, 'RUN_KNOWLEDGE_RETRIEVAL_MISSING');
});

test('CR01：observe 模式记录结果但不产生失败码；off/不适用 Run 不检查', () => {
  const observed = evaluateKnowledgeRetrievalGate('observe', subject(null), { ok: true, calls: [{ roleId: 'x' }] });
  assert.equal(observed.failureCode, null);
  assert.equal(observed.outcome, 'unverified');
  const off = evaluateKnowledgeRetrievalGate('off', subject(null), { ok: true, calls: [] });
  assert.equal(off.applicable, false);
  const notGeneration = evaluateKnowledgeRetrievalGate('enforce', subject('clinical.dm', { scenarioId: 'edc.verify' }), { ok: true, calls: [] });
  assert.equal(notGeneration.applicable, false);
});

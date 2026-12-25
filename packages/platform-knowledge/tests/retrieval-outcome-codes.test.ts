import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RETRIEVAL_ERROR,
  RETRIEVAL_NO_HIT,
  classifyRetrievalOutcome,
  retrievalMustNotForceReference,
  type RetrievalOutcome,
} from '../src/retrieval/outcome-codes.ts';

test('零命中返回 KNOWLEDGE_NO_HIT，作为正常结果单独计数', () => {
  const outcome = classifyRetrievalOutcome({ hits: [], authorized: true });
  assert.equal(outcome.metric, 'NO_HIT');
  assert.equal(outcome.code, RETRIEVAL_NO_HIT);
  assert.equal(RETRIEVAL_NO_HIT, 'KNOWLEDGE_NO_HIT');
  assert.equal(outcome.countedAsNoHit, true);
  assert.equal(outcome.alert, false);
  assert.equal(outcome.hitCount, 0);
  assert.deepEqual(outcome.hits, []);
});

test('有命中返回正常结果，不产生零命中或错误码', () => {
  const hits = [{ knowledgeId: 'k1', revision: 1 }, { knowledgeId: 'k2', revision: 2 }];
  const outcome = classifyRetrievalOutcome({ hits, authorized: true });
  assert.equal(outcome.metric, 'HIT');
  assert.equal(outcome.code, null);
  assert.equal(outcome.hitCount, 2);
  assert.equal(outcome.countedAsNoHit, false);
  assert.equal(outcome.alert, false);
  assert.deepEqual(outcome.hits, hits);
});

test('检索错误返回 KNOWLEDGE_RETRIEVAL_ERROR 并告警，不得伪装成零命中', () => {
  assert.equal(RETRIEVAL_ERROR, 'KNOWLEDGE_RETRIEVAL_ERROR');
  const emptyWithError = classifyRetrievalOutcome({ hits: [], error: new Error('timeout'), authorized: true });
  assert.equal(emptyWithError.metric, 'RETRIEVAL_ERROR');
  assert.equal(emptyWithError.code, RETRIEVAL_ERROR);
  assert.equal(emptyWithError.alert, true);
  assert.equal(emptyWithError.countedAsNoHit, false);
  assert.equal(emptyWithError.hitCount, null);
  assert.equal(emptyWithError.hits, null);

  const hitsWithError = classifyRetrievalOutcome({ hits: [{ knowledgeId: 'k1' }], error: 'service unavailable' });
  assert.equal(hitsWithError.metric, 'RETRIEVAL_ERROR');
  assert.equal(hitsWithError.code, RETRIEVAL_ERROR);
  assert.equal(hitsWithError.hits, null);

  // 响应畸形（缺 hits 且无 error）也按错误处理，不当作零命中
  const malformed = classifyRetrievalOutcome({ authorized: true });
  assert.equal(malformed.metric, 'RETRIEVAL_ERROR');
  assert.equal(malformed.code, RETRIEVAL_ERROR);
  assert.equal(malformed.countedAsNoHit, false);
});

test('无权限拒绝不返回命中数、不返回命中、不记为零命中', () => {
  const denied = classifyRetrievalOutcome({
    hits: [{ knowledgeId: 'secret-1' }, { knowledgeId: 'secret-2' }],
    error: new Error('permission denied'),
    authorized: false,
  });
  assert.equal(denied.metric, 'AUTH_DENIED');
  assert.equal(denied.hitCount, null);
  assert.equal(denied.hits, null);
  assert.equal(denied.countedAsNoHit, false);
  assert.equal(denied.alert, false);
});

test('零命中、命中、错误与拒绝分列计数，不互相混入', () => {
  const outcomes: RetrievalOutcome[] = [
    classifyRetrievalOutcome({ hits: [], authorized: true }),
    classifyRetrievalOutcome({ hits: [{ knowledgeId: 'k1' }], authorized: true }),
    classifyRetrievalOutcome({ hits: [], error: new Error('timeout'), authorized: true }),
    classifyRetrievalOutcome({ hits: [{ knowledgeId: 'k1' }], authorized: false }),
  ];
  const counts: Record<string, number> = { HIT: 0, NO_HIT: 0, RETRIEVAL_ERROR: 0, AUTH_DENIED: 0 };
  for (const outcome of outcomes) counts[outcome.metric] += 1;
  assert.deepEqual(counts, { HIT: 1, NO_HIT: 1, RETRIEVAL_ERROR: 1, AUTH_DENIED: 1 });
  const noHit = outcomes.filter((outcome) => outcome.countedAsNoHit);
  assert.equal(noHit.length, 1);
  assert.equal(noHit[0].code, 'KNOWLEDGE_NO_HIT');
  const alerts = outcomes.filter((outcome) => outcome.alert);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].code, 'KNOWLEDGE_RETRIEVAL_ERROR');
  assert.equal(outcomes.filter((outcome) => outcome.code === 'KNOWLEDGE_NO_HIT').length, 1);
  assert.equal(outcomes.filter((outcome) => outcome.code === 'KNOWLEDGE_RETRIEVAL_ERROR').length, 1);
});

test('未引用知识不强制判失败，既有可配置引用策略不扩大', () => {
  const policy = retrievalMustNotForceReference();
  assert.equal(policy.forceReference, false);
  assert.equal(policy.blockWhenUnreferenced, false);
  assert.equal(policy.passWithoutReference, true);
  assert.equal(policy.existingConfigurableCode, 'KNOWLEDGE_REF_REQUIRED');
  assert.equal(Object.isFrozen(policy), true);
  // 检索结果分类不因“未引用”产生失败码
  const outcome = classifyRetrievalOutcome({ hits: [], authorized: true });
  assert.notEqual(outcome.code, policy.existingConfigurableCode);
  assert.equal(outcome.alert, false);
});

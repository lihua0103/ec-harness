// 真实 PG 同名修订、伪时钟证据和未结请求回归，仅使用合成数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const context = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
const operator = { ...context, actorId: 'reviewer', kind: 'operator' };
const valid = { passed: true, validationScope: 'CONTENT_CLAIMS' };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'review-integrity-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: receiptChecker });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  return service;
}

test('摘要、范围、时间和最近失败都阻止验收，投影与状态变更一致', t => {
  const service = fixture(t);
  for (const [id, change] of [
    ['expired', { expiresAt: '2000-01-01T00:00:00Z' }],
    ['future', { recordedAt: '2100-01-01T00:00:00Z' }],
    ['invalid', { expiresAt: 'invalid' }],
    ['wrong', { candidateDigest: '0'.repeat(64) }],
    ['scope', { validationScope: 'TOOL_REGRESSION_ONLY' }],
    ['failed', { passed: false }],
    ['orphan', { source: 'cross-process', requestId: 'no-request' }],
    ['binding', { orgId: 'other' }],
  ]) {
    const record = service.capture(context, receiptSeed(id));
    if (id === 'failed') service.store.validation('prior', record, { ...valid, recordedAt: '2025-01-01T00:00:00Z' });
    service.store.validation(id, { ...record, ...change }, { ...valid, ...change });
    const row = service.reviewCandidates(operator, context).find(item => item.candidateId === id);
    assert.notEqual(row.validation.outcome, 'PASSED', id);
    assert.throws(() => service.acceptReviewCandidate(operator, context, id, 1), /EVIDENCE_REQUIRED/);
    assert.equal(service.get(context, id).state, 'CANDIDATE');
  }
});

test('同名租户只使用本方证据，激活和审计不影响另一方', t => {
  const service = fixture(t);
  const id = 'sameid';
  const other = { ...context, orgId: 'other' };
  const peer = { ...operator, ...other };
  const own = service.capture(context, receiptSeed(id));
  const foreign = service.capture(other, receiptSeed(id));
  service.store.validation('first', own, valid);
  assert.equal(service.reviewCandidates(peer, other)[0].validation.outcome, 'UNKNOWN');
  assert.throws(() => service.acceptReviewCandidate(peer, other, id, 1), /EVIDENCE_REQUIRED/);
  assert.throws(() => service.acceptReviewCandidate(peer, context, id, 1), /NOT_ALLOWED/);
  assert.throws(() => service.acceptReviewCandidate({ ...operator, kind: 'agent' }, context, id, 1), /NOT_ALLOWED/);
  const accepted = service.acceptReviewCandidate(operator, context, id, 1);
  assert.equal(accepted.lifecycle, 'ACTIVE');
  assert.equal(accepted.validation.candidateDigest, own.contentDigest);
  assert.notEqual(accepted.validation.receiptDigest, own.contentDigest);
  assert.equal(accepted.acceptedEvents.length, 1);
  assert.equal(service.get(other, id).state, 'CANDIDATE');
  assert.equal(service.reviewCandidates(peer, other)[0].acceptedEvents, undefined);
  service.store.validation('second', foreign, valid);
  assert.equal(service.acceptReviewCandidate(peer, other, id, 1).lifecycle, 'ACTIVE');
  const renewal = service.requestRevalidation(other, peer, { knowledgeId: id, reasonCode: 'OTHER' });
  assert.throws(() => service.resolveRevalidation(context, renewal.request.requestId, operator), /NOT_FOUND/);
  assert.throws(() => service.acceptReviewCandidate(peer, other, id, 1), /EVIDENCE_REQUIRED/);
  assert.equal(service.reviewCandidates(operator, context)[0].validation.outcome, 'PASSED');
});

test('签发但未完成请求会阻断已有证据激活', t => {
  const service = fixture(t);
  const id = 'pending';
  const row = service.capture(context, receiptSeed(id));
  service.store.validation('prior', row, valid);
  service.registerValidator(context.pluginId, {
    id: 'suite', version: '1', knowledgeIds: [id], execute: (_, c) => c.input,
    cases: ['positive', 'negative', 'boundary'].map(group => ({ id: group, group, input: 1, expected: 1 })),
    coverage: [{ knowledgeId: id, candidateDigest: row.contentDigest, claims: row.claims }],
  });
  service.issueValidationRequest(operator, {
    pluginId: context.pluginId, knowledgeId: id, revision: 1, validatorId: 'suite', executionEpoch: 1, executorId: 'executor',
  });
  assert.equal(service.reviewCandidates(operator, context)[0].validation.outcome, 'STALE');
  assert.throws(() => service.acceptReviewCandidate(operator, context, id, 1), /EVIDENCE_REQUIRED/);
});

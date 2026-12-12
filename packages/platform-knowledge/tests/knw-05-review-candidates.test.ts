// U-05：审核面候选视图补齐——来源个案、syntheticCases、卫生类别计数、发布/撤回状态与指针版本，
// 验收回执可读（候选视图带 receipts/acceptedEvents）。全部为合成数据；不新增 schema 列或版本。
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/index.ts';
import type { HygieneChecker } from '../src/hygiene.ts';
import { digest } from '../src/schema.ts';
import { createValidationReceipt } from '../src/validation-protocol.ts';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

// 内容激活要求回执携带真实退出证据（与 V-01/V-02 同口径）。
const EXIT_PROOF = { exit: { outcome: 'COMPLETED', code: 0 } };
const cases = [
  { id: 'positive', group: 'positive' as const, input: 'positive', expected: 'positive' },
  { id: 'negative', group: 'negative' as const, input: 'negative', expected: 'negative' },
  { id: 'boundary', group: 'boundary' as const, input: 'boundary', expected: 'boundary' },
];
const results = cases.map((item) => ({
  id: item.id,
  group: item.group,
  passed: true,
  actualDigest: digest(item.input),
  expectedDigest: digest(item.expected),
}));

const ctx = { pluginId: 'demo', projectId: 'proj-u05', orgId: 'acme', region: 'eu' };
const operator = { actorId: 'op-u05', kind: 'operator' as const, orgId: 'acme', region: 'eu' };
const validator = { actorId: 'exec-u05', kind: 'validator' as const, orgId: 'acme', region: 'eu' };

const rig = (hygieneChecker?: HygieneChecker) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-u05-review-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {
    safetyChecker: receiptChecker,
    ...(hygieneChecker ? { hygieneChecker } : {}),
  });
  return { root, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const openCase = (service: KnowledgeService): string =>
  service.learningCaseOpen(ctx, {
    sourceEvent: { eventId: 'run-u05', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-u05' },
    hypothesisKey: 'PENDING_ANALYSIS',
  }).case.caseId;

const capture = (service: KnowledgeService, caseId: string) =>
  service.captureSafeAbstract(ctx, {
    schemaVersion: 1,
    idempotencyKey: randomUUID(),
    sourceCaseId: caseId,
    abstraction: structuredClone(receiptSeed('placeholder').abstraction),
  });

const activate = (service: KnowledgeService, knowledgeId: string, revision: number): void => {
  const record = service.get(ctx, knowledgeId);
  const suiteId = `suite-u05-${knowledgeId.slice(0, 8)}`;
  service.registerValidator('demo', {
    id: suiteId,
    version: '1.0.0',
    knowledgeIds: [knowledgeId],
    cases,
    coverage: [{ knowledgeId, candidateDigest: record.contentDigest, claims: record.claims ?? [] }],
    execute: async (_record, testCase) => testCase.input,
  });
  const request = service.createValidationRequestFor(ctx, knowledgeId, revision, suiteId, 'worker-u05');
  const receipt = createValidationReceipt(request, validator.actorId, results, EXIT_PROOF);
  const applied = service.validateWithReceipt(ctx, knowledgeId, revision, request, receipt, [validator.actorId]);
  assert.equal(applied.state, 'ACTIVE');
};

test('U-05：captureSafeAbstract 后候选视图带来源个案、合成用例与卫生计数', () => {
  const { service, close } = rig();
  try {
    const caseId = openCase(service);
    const delivered = capture(service, caseId);
    assert.equal(delivered.status, 'DELIVERED');
    if (delivered.status !== 'DELIVERED') throw new Error('capture not delivered');
    const row = service.reviewCandidates(operator, ctx).find((item) => item.candidateId === delivered.knowledgeId);
    assert.ok(row);
    assert.equal(row.sourceCaseId, caseId);
    assert.deepEqual(row.syntheticCases, [{ input: 'alpha', expected: 'alpha' }]);
    assert.deepEqual(row.hygiene, {}, 'ALLOW 路径也保留卫生命中（无命中 = 空计数）');
    assert.equal(row.release, undefined, '未发布时无 release');
  } finally {
    close();
  }
});

test('U-05：卫生 REJECT 保留类别计数（不落候选、不回显命中原文）', () => {
  const { service, close } = rig(() => ({ decision: 'REJECT', hits: { EMAIL: 1 } }));
  try {
    const caseId = openCase(service);
    const rejected = capture(service, caseId);
    assert.equal(rejected.status, 'NO_OUTPUT');
    if (rejected.status !== 'NO_OUTPUT') throw new Error('capture not rejected');
    assert.equal(rejected.code, 'HYGIENE_REJECTED');
    assert.deepEqual(rejected.hits, { EMAIL: 1 });
    assert.equal(service.reviewCandidates(operator, ctx).length, 0, 'REJECT 不落候选');
  } finally {
    close();
  }
});

test('U-05：发布后视图带指针版本；撤回后 state=WITHDRAWN 并带撤回原因', async () => {
  const { service, close } = rig();
  try {
    const caseId = openCase(service);
    const delivered = capture(service, caseId);
    assert.equal(delivered.status, 'DELIVERED');
    if (delivered.status !== 'DELIVERED') throw new Error('capture not delivered');
    activate(service, delivered.knowledgeId, delivered.revision);
    const published = service.publishRelease(operator, {
      pluginId: 'demo',
      audience: 'org:acme',
      entries: [{ knowledgeId: delivered.knowledgeId, revision: delivered.revision }],
      expectedVersion: 0,
    });
    const before = service.reviewCandidates(operator, ctx).find((item) => item.candidateId === delivered.knowledgeId);
    assert.ok(before?.release);
    if (!before?.release) throw new Error('release missing');
    assert.equal(before.release.releaseId, published.release.releaseId);
    assert.equal(before.release.state, 'CURRENT');
    assert.equal(before.release.pointerVersion, published.pointer.version);
    assert.ok((before.receipts ?? []).length > 0, '验收回执可读');

    service.withdrawRelease(operator, published.release.releaseId, 'synthetic-u05-withdrawal');
    const after = service.reviewCandidates(operator, ctx).find((item) => item.candidateId === delivered.knowledgeId);
    assert.equal(after?.release?.state, 'WITHDRAWN');
    assert.equal(after?.release?.withdrawnReason, 'synthetic-u05-withdrawal');
  } finally {
    close();
  }
});

test('U-05：无来源个案的候选不携带新字段（undefined，不报错）', () => {
  const { service, close } = rig();
  try {
    const record = service.capture({ pluginId: 'demo', orgId: 'acme', region: 'eu' }, receiptSeed('k-u05-no-case'));
    const row = service.reviewCandidates(operator, ctx).find((item) => item.candidateId === record.knowledgeId);
    assert.ok(row);
    assert.equal(row.sourceCaseId, undefined);
    assert.equal(row.syntheticCases, undefined);
    assert.equal(row.hygiene, undefined);
    assert.equal(row.release, undefined);
    assert.equal(row.receipts, undefined);
  } finally {
    close();
  }
});

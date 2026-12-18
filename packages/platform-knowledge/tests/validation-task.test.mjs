// 候选自动验证闭环：捕获即入队 → drain 签发 V-01 → 独立套件 → V-02 回执 → 条件激活。
// 全部输入为合成字符串，不涉及任何临床/业务数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';

const context = { pluginId: 'synthetic', orgId: 'org-synthetic', region: 'region-synthetic' };
const operator = { actorId: 'operator-synthetic', kind: 'operator' };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pk-auto-validation-'));
  const service = new KnowledgeService(join(root, 'db.sqlite'), { safetyChecker: () => 'ALLOW' });
  t.after(() => { service.close(); rmSync(root, { recursive: true, force: true }); });
  return service;
}

const openCase = (service) => service.learningCaseOpen(
  { ...context, projectId: 'project-synthetic' },
  {
    sourceEvent: { eventId: 'run-synthetic', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-synthetic' },
    hypothesisKey: 'PENDING_ANALYSIS',
  },
).case.caseId;

const payload = (caseId) => ({
  schemaVersion: 1,
  idempotencyKey: randomUUID(),
  sourceCaseId: caseId,
  abstraction: {
    applicability: ['Synthetic whitespace strings'],
    method: 'Trim whitespace',
    validationStrategy: 'Trimmed synthetic strings equal their trimmed form',
    limitations: ['Not a semantic validator'],
    syntheticCases: [{ input: ' a ', expected: 'a' }],
    version: '1.0.0',
  },
});

/** 只有已安装插件代码能提供这种工厂：它按候选运行时绑定内容摘要与全部 claims。 */
const factory = (record) => ({
  id: 'auto-suite',
  version: '1.0.0',
  knowledgeIds: [record.knowledgeId],
  cases: [
    { id: 'pos', group: 'positive', input: ' a ', expected: 'a' },
    { id: 'neg', group: 'negative', input: '  b', expected: 'b' },
    { id: 'bnd', group: 'boundary', input: '', expected: '' },
  ],
  execute: async (_record, testCase) => testCase.input.trim(),
  coverage: [{
    knowledgeId: record.knowledgeId,
    candidateDigest: record.contentDigest,
    claims: [...record.claims],
    evidence: [{ suiteId: 'auto-suite', suiteVersion: '1.0.0', caseIds: ['pos', 'neg', 'bnd'] }],
    claimChecks: record.claims.map((claim, index) => ({ claimId: `claim-${index}`, claim, checkType: 'equals', caseIds: ['pos', 'neg', 'bnd'] })),
  }],
});

test('capture enqueues exactly one task and drain activates the candidate', async (t) => {
  const service = fixture(t);
  service.registerValidatorFactory('synthetic', 'auto-suite', factory);
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract({ ...context, projectId: 'project-synthetic' }, payload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  assert.equal(service.get({ ...context, projectId: 'project-synthetic' }, delivered.knowledgeId).state, 'CANDIDATE');

  const queued = service.validationTasks(operator);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].state, 'QUEUED');
  assert.equal(queued[0].knowledgeId, delivered.knowledgeId);

  const drained = await service.drainValidationTasks({ limit: 5 });
  assert.deepEqual(drained, { claimed: 1, activated: 1, notActivated: 0, retried: 0, dead: 0 });
  assert.equal(service.get({ ...context, projectId: 'project-synthetic' }, delivered.knowledgeId).state, 'ACTIVE');

  const done = service.validationTasks(operator);
  assert.equal(done[0].state, 'COMPLETED');
  assert.equal(done[0].outcome, 'ACTIVATED');
  const row = service.reviewCandidates({ ...context, ...operator }, context)[0];
  assert.equal(row.validation.outcome, 'PASSED');
  assert.equal(row.validation.source, 'cross-process');
  assert.equal(row.validation.requestId, row.receipts[0].requestId);
  assert.equal(row.validation.receiptDigest, row.receipts[0].receiptDigest);
  assert.equal(row.validation.candidateDigest, row.contentDigest);
  assert.equal(row.validation.scope, 'CONTENT_CLAIMS');
});

test('without an installed validator factory no task is enqueued and the candidate stays CANDIDATE', async (t) => {
  const service = fixture(t);
  // 静态套件绑定的是已知知识 id，不覆盖新候选：不得因此把候选排进必然失败的任务。
  service.registerValidator('synthetic', {
    id: 'static-suite',
    version: '1.0.0',
    knowledgeIds: ['synthetic.known.seed'],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  const caseId = openCase(service);
  const delivered = service.captureSafeAbstract({ ...context, projectId: 'project-synthetic' }, payload(caseId));
  assert.equal(delivered.status, 'DELIVERED');
  assert.equal(service.validationTasks(operator).length, 0);
  const drained = await service.drainValidationTasks({ limit: 5 });
  assert.equal(drained.claimed, 0);
  assert.equal(service.get({ ...context, projectId: 'project-synthetic' }, delivered.knowledgeId).state, 'CANDIDATE');
});

test('duplicate capture is idempotent and never creates a second task', async (t) => {
  const service = fixture(t);
  service.registerValidatorFactory('synthetic', 'auto-suite', factory);
  const caseId = openCase(service);
  const input = payload(caseId);
  const first = service.captureSafeAbstract({ ...context, projectId: 'project-synthetic' }, input);
  const second = service.captureSafeAbstract({ ...context, projectId: 'project-synthetic' }, input);
  assert.equal(second.duplicate, true);
  assert.equal(second.knowledgeId, first.knowledgeId);
  assert.equal(service.validationTasks(operator).length, 1);
  const drained = await service.drainValidationTasks({ limit: 5 });
  assert.equal(drained.activated, 1);
  // 激活后再次 drain 不会重复激活或重建任务。
  const again = await service.drainValidationTasks({ limit: 5 });
  assert.equal(again.claimed, 0);
});

test('an expired lease is taken over with a higher epoch and the task can still activate', async (t) => {
  const service = fixture(t);
  service.registerValidatorFactory('synthetic', 'auto-suite', factory);
  const caseId = openCase(service);
  service.captureSafeAbstract({ ...context, projectId: 'project-synthetic' }, payload(caseId));
  const store = service.store;
  const nowIso = new Date().toISOString();
  const first = store.validationTaskClaim('validator:stale', nowIso, new Date(0).toISOString());
  assert.equal(first.state, 'LEASED');
  assert.equal(first.executionEpoch, 2);
  // 租约过期后，新执行器可接管；旧 epoch 的完成写入必须被拒绝。
  const drained = await service.drainValidationTasks({ limit: 5, executorId: 'validator:fresh', leaseTtlMs: 60_000 });
  assert.equal(drained.claimed, 1);
  assert.equal(drained.activated, 1);
  assert.equal(store.validationTaskComplete(first.taskId, 'validator:stale', first.executionEpoch, 'req-stale', 'ACTIVATED', {}, new Date().toISOString()), false);
});

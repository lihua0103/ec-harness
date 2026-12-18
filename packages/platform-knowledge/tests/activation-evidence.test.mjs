/** 激活证据（activation-evidence）：置为 ACTIVE 的事件详情必须携带三件摘要（正文/主张集合/覆盖）。
 *
 *  合同：
 *  1. 纯函数确定性：同样输入两次得到同样三件摘要（64 位小写 sha256 hex）；
 *  2. 拒绝在状态写入之前：正文为空、coverage 缺失、caseIds 为空一律 KNOWLEDGE_ACTIVATION_EVIDENCE_INCOMPLETE；
 *  3. V-01 validate 与操作者复核两条激活路径的 ACTIVE 事件详情都带 activationEvidence 三字段；
 *  4. 业务裁定（project_decision）不得经复核通道激活（KNOWLEDGE_NOT_TECHNICAL_CANDIDATE，与验证路径同码）。
 *  全部合成数据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, activationEvidence } from '../lib/index.js';
import { KnowledgeStore } from '../src/store.ts';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-activation-evidence-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: receiptChecker });
  return { root, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const ctx = (over = {}) => ({ pluginId: 'demo', orgId: 'acme', region: 'eu', ...over });
const operator = { actorId: 'op-ev-1', kind: 'operator', orgId: 'acme', region: 'eu' };
const validator = { actorId: 'exec-ev-1', kind: 'validator', orgId: 'acme', region: 'eu' };

const cases = [
  { id: 'pos', group: 'positive', input: 1, expected: 1 },
  { id: 'neg', group: 'negative', input: 2, expected: 2 },
  { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
];

const evidenceInput = () => ({
  knowledgeId: 'k-ev-pure',
  candidateRevision: 1,
  content: { title: 't', method: 'Return the input unchanged' },
  claims: ['claim-a', 'claim-b'],
  coverage: { suiteId: 'suite-ev', suiteVersion: '1.0.0', caseIds: ['pos', 'neg'], expectedDigests: ['d1', 'd2'] },
});

const activeEventOf = (service, context, knowledgeId, revision) =>
  service.events(context, knowledgeId).items.find((event) => event.operation === 'ACTIVE' && event.revision === revision);

test('同样输入两次得到同样三件摘要；摘要均为 64 位 hex；输入不同则覆盖摘要不同', () => {
  const first = activationEvidence(evidenceInput());
  const second = activationEvidence(evidenceInput());
  assert.deepEqual(first, second);
  for (const value of [first.contentDigest, first.claimSetDigest, first.coverageDigest]) {
    assert.match(value, /^[a-f0-9]{64}$/);
  }
  const differentCases = activationEvidence({ ...evidenceInput(), coverage: { ...evidenceInput().coverage, caseIds: ['pos'] } });
  assert.notEqual(differentCases.coverageDigest, first.coverageDigest);
});

test('正文为空、coverage 缺失、caseIds 为空一律 KNOWLEDGE_ACTIVATION_EVIDENCE_INCOMPLETE', () => {
  for (const content of [undefined, null, '']) {
    assert.throws(() => activationEvidence({ ...evidenceInput(), content }), /KNOWLEDGE_ACTIVATION_EVIDENCE_INCOMPLETE/);
  }
  assert.throws(
    () => activationEvidence({ ...evidenceInput(), coverage: undefined }),
    /KNOWLEDGE_ACTIVATION_EVIDENCE_INCOMPLETE/,
  );
  assert.throws(
    () => activationEvidence({ ...evidenceInput(), coverage: { ...evidenceInput().coverage, caseIds: [] } }),
    /KNOWLEDGE_ACTIVATION_EVIDENCE_INCOMPLETE/,
  );
});

test('V-01 validate 激活后，该修订 ACTIVE 事件详情带 activationEvidence 三个字段', async () => {
  const { service, close } = makeService();
  try {
    const record = service.capture(ctx(), receiptSeed('k-ev-v1'));
    service.registerValidator('demo', {
      id: 'suite-k-ev-v1', version: '1.0.0', knowledgeIds: ['k-ev-v1'], cases,
      execute: async (_record, testCase) => testCase.input,
      coverage: [{ knowledgeId: 'k-ev-v1', candidateDigest: record.contentDigest, claims: ['claim-a'] }],
    });
    const out = await service.validate(ctx(), 'k-ev-v1', record.revision, 'suite-k-ev-v1', validator);
    assert.equal(out.state, 'ACTIVE');
    const event = activeEventOf(service, ctx(), 'k-ev-v1', record.revision);
    assert.ok(event, '必须存在该修订的 ACTIVE 事件');
    const evidence = event.details.activationEvidence;
    assert.ok(evidence, 'ACTIVE 事件详情必须带 activationEvidence');
    for (const key of ['contentDigest', 'claimSetDigest', 'coverageDigest']) {
      assert.match(evidence[key], /^[a-f0-9]{64}$/);
    }
  } finally {
    close();
  }
});

test('acceptReviewCandidate 激活后，ACTIVE 事件详情同样带 activationEvidence 三个字段', () => {
  const { service, close } = makeService();
  try {
    const record = service.capture(ctx(), receiptSeed('k-ev-review'));
    // 孤立的 ACTIVATED 回执不能成为复核证据。补一份独立的当前进程内验证后才允许复核激活。
    const seeder = new KnowledgeStore(service.storePath);
    try {
      seeder.recordReceipt({
        receiptDigest: 'a'.repeat(64),
        requestId: 'req-k-ev-review',
        pluginId: 'demo',
        knowledgeId: 'k-ev-review',
        revision: record.revision,
        executorId: 'executor-1',
        outcome: 'ACTIVATED',
        validationScope: 'CONTENT_CLAIMS',
        detail: {},
        appliedAt: new Date().toISOString(),
      });
      assert.throws(
        () => service.acceptReviewCandidate(operator, ctx(), record.knowledgeId, record.revision),
        /KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED/,
      );
      seeder.validation('review-current', record, { passed: true, validationScope: 'CONTENT_CLAIMS' });
    } finally {
      seeder.close();
    }
    const view = service.acceptReviewCandidate(operator, ctx(), 'k-ev-review', record.revision);
    assert.equal(view.lifecycle, 'ACTIVE');
    const event = activeEventOf(service, ctx(), 'k-ev-review', record.revision);
    assert.ok(event, '必须存在该修订的 ACTIVE 事件');
    const evidence = event.details.activationEvidence;
    assert.ok(evidence, 'ACTIVE 事件详情必须带 activationEvidence');
    for (const key of ['contentDigest', 'claimSetDigest', 'coverageDigest']) {
      assert.match(evidence[key], /^[a-f0-9]{64}$/);
    }
  } finally {
    close();
  }
});

test('project_decision 候选经复核通道激活被拒（KNOWLEDGE_NOT_TECHNICAL_CANDIDATE）', () => {
  const { service, close } = makeService();
  try {
    // 复核面只对 technical_method 开放；业务裁定经 store 直写落库后必须在验收命令处被拒。
    const store = new KnowledgeStore(service.storePath);
    try {
      store.insert({
        knowledgeId: 'k-ev-decision', scope: 'project', ...ctx({ projectId: 'project-a' }),
        kind: 'project_decision', title: '裁定', problemSignal: '信号', cause: '原因', method: '方法',
        scenarios: [], edc: [], topics: ['decision'], preconditions: ['前置'], notApplicable: [],
        counterexamples: ['反例'], sources: ['manual'], claims: ['claim-a'],
      }, 0);
    } finally {
      store.close();
    }
    assert.throws(
      () => service.acceptReviewCandidate(operator, ctx({ projectId: 'project-a' }), 'k-ev-decision', 1),
      /KNOWLEDGE_NOT_TECHNICAL_CANDIDATE/,
    );
    assert.equal(service.get(ctx({ projectId: 'project-a' }), 'k-ev-decision').state, 'CANDIDATE');
  } finally {
    close();
  }
});

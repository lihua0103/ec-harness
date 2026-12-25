// CR-01 / CR-02（CODE-REVIEW-20261221）回归：
// CR-01 跨租户同 id@rev：租户 A 撤回发布条目后，租户 B 的 bindKnowledge 不得把 A 的撤回误套到
//  B 的快照（此前 computeBindExcluded 的 releaseWithdrawal / store.get 未带租户）；A 自身仍如实报 WITHDRAWN。
// CR-02 feedbackTenantKey：'' 与 'default' 两种入参归一到同一反馈表行键，真实租户原样保留。
// 全部合成夹具（临时 sqlite 存储、审定安全目录），不读真实知识库或临床资料，PG-free。
import test from 'node:test';
import assert from 'node:assert/strict';
import { KnowledgeService } from '../src/index.ts';
import { feedbackTenantKey } from '../src/pg/store/tenant.ts';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

// ':memory:' 走 legacy SQLite 存储（与 clinical-roundtrip 等既有 PG-free 测试同口径）。
const makeService = () => new KnowledgeService(':memory:', { safetyChecker: receiptChecker });
const validator = (org) => ({ actorId: 'exec-1', kind: 'validator', orgId: org, region: 'eu' });
const manager = (org) => ({ actorId: 'release:manager', kind: 'operator', orgId: org, region: 'eu' });
const activate = (service, id, org) => {
  const draft = receiptSeed(id);
  const captured = service.capture({ pluginId: 'demo', orgId: org, region: 'eu' }, draft);
  service.registerValidator('demo', {
    id: `suite-${org}-${id}`, version: '1', knowledgeIds: [id],
    coverage: [{ knowledgeId: id, candidateDigest: captured.contentDigest, claims: ['claim-a'] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  return service.validate({ pluginId: 'demo', projectId: 'P-1', orgId: org, region: 'eu' }, id, captured.revision, `suite-${org}-${id}`, validator(org));
};
const bindBase = (over = {}) => ({
  pluginId: 'demo', projectId: 'P-1', appId: 'app-demo', appVersion: '1.0.0',
  releaseDigest: 'release-digest-1', idempotencyKey: 'bind:run-1:1', ...over,
});

test('CR-01 跨租户同 id@rev：A 撤回不误伤 B 的快照，A 自身仍报 WITHDRAWN', async () => {
  const s = makeService();
  try {
    // makeService 直接返回 KnowledgeService 实例（无 .service 包装），activate 传实例本身。
    const a = await activate(s, 'demo.k1', 'acme');
    const b = await activate(s, 'demo.k1', 'other');
    assert.equal(a.state, 'ACTIVE');
    assert.equal(b.state, 'ACTIVE');
    const releaseA = s.publishRelease(manager('acme'), { pluginId: 'demo', audience: 'org:acme', entries: [{ knowledgeId: 'demo.k1', revision: a.revision }], expectedVersion: 0 });
    const releaseB = s.publishRelease(manager('other'), { pluginId: 'demo', audience: 'org:other', entries: [{ knowledgeId: 'demo.k1', revision: b.revision }], expectedVersion: 0 });
    assert.deepEqual(s.bindKnowledge(manager('acme'), bindBase()).excluded, []);
    assert.deepEqual(s.bindKnowledge(manager('other'), bindBase()).excluded, []);

    s.withdrawRelease(manager('acme'), releaseA.release.releaseId, '关键退化');

    const bindA2 = s.bindKnowledge(manager('acme'), bindBase({ idempotencyKey: 'bind:run-2:1' }));
    assert.deepEqual(bindA2.excluded, [{ knowledgeId: 'demo.k1', revision: a.revision, reason: 'WITHDRAWN' }]);
    const bindB2 = s.bindKnowledge(manager('other'), bindBase({ idempotencyKey: 'bind:run-2:2' }));
    assert.deepEqual(bindB2.excluded, [], '租户 B 不得继承租户 A 的撤回');
    assert.equal(releaseB.release.releaseId !== releaseA.release.releaseId, true);
  } finally {
    s.close();
  }
});

test("CR-02 feedbackTenantKey：'' 与 'default' 归一到同一反馈表行键，真实租户原样保留", () => {
  assert.deepEqual(feedbackTenantKey({ orgId: '', region: '' }), { orgId: '', region: '' });
  assert.deepEqual(feedbackTenantKey({ orgId: 'default', region: 'default' }), { orgId: '', region: '' });
  assert.deepEqual(feedbackTenantKey({ orgId: '', region: 'default' }), { orgId: '', region: '' });
  assert.deepEqual(feedbackTenantKey({ orgId: 'default', region: 'eu' }), { orgId: '', region: 'eu' });
  assert.deepEqual(feedbackTenantKey({ orgId: 'acme', region: 'eu' }), { orgId: 'acme', region: 'eu' });
});

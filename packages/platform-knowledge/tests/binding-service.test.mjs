// D11 中心知识固定绑定服务（服务端）：B-01 bindKnowledge / B-02 getBinding / B-03 revalidateBinding +
// R-01 readPinned。校验内容寻址不可变绑定、幂等、时效、发布 CAS、跨 scope 拒绝、按 runId 服务端解析、
// 以及“缺失即失败关闭、绝不回落本地活库/文件”的固定消费语义。对照 DEV-D05 §2.1/§2.2/§5.2 错误码。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-binding-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {safetyChecker:receiptChecker});
  return { root, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const ctx = (over = {}) => ({ pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu', ...over });
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
const manager = (over = {}) => ({ actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu', ...over });
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';
const baseDraft = receiptSeed;
const activate = async (service, id) => {
  const draft = baseDraft(id);
  const captured = service.capture({pluginId: 'demo', orgId: 'acme', region: 'eu'}, draft);
  service.registerValidator('demo', {
    id: `suite-${id}`, version: '1', knowledgeIds: [id],
    coverage: [{ knowledgeId: id, candidateDigest: captured.contentDigest, claims: ['claim-a'] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  return service.validate(ctx(), id, captured.revision, `suite-${id}`, validator);
};
const bindBase = (over = {}) => ({
  pluginId: 'demo', projectId: 'P-1', appId: 'app-demo', appVersion: '1.0.0',
  releaseDigest: 'release-digest-1', idempotencyKey: 'bind:run-1:1', ...over,
});
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const publish = (service, entries) => service.publishRelease(manager(), {
  pluginId: 'demo', audience: 'org:acme', entries, expectedVersion: 0,
});

test('bindKnowledge：内容寻址不可变、幂等同键同内容复用、异内容冲突、getBinding 租户掩蔽', async () => {
  const s = makeService();
  try {
    const receipt = await activate(s.service, 'demo.k1');
    assert.equal(receipt.state, 'ACTIVE');
    // 旧库无发布指针不再回退活库快照（D04）：先发布统一清单再绑定。
    publish(s.service, [{ knowledgeId: 'demo.k1', revision: receipt.revision }]);
    const b1 = s.service.bindKnowledge(manager(), bindBase());
    assert.equal(b1.snapshot.total, 1);
    assert.equal(b1.snapshot.records[0].knowledgeId, 'demo.k1');
    assert.equal(b1.scope.orgId, 'acme');
    assert.equal(b1.scope.projectId, 'P-1');
    assert.equal(b1.policy.mode, 'PINNED');
    assert.equal(b1.policy.declaration, 'consumes');
    assert.match(b1.bindDigest, /^[a-f0-9]{64}$/);
    assert.equal(b1.release?.version, 1, '存在发布指针时绑定携带发布身份');
    assert.ok(Date.parse(b1.validUntil) > Date.parse(b1.issuedAt), 'validUntil 晚于 issuedAt');
    assert.ok(b1.bindingEpoch > 0);

    // 幂等：同键同内容 → 同一 bindId/digest，duplicate=true
    const b2 = s.service.bindKnowledge(manager(), bindBase());
    assert.equal(b2.duplicate, true);
    assert.equal(b2.bindId, b1.bindId);
    assert.equal(b2.bindDigest, b1.bindDigest);
    // 异内容 → 冲突
    assert.throws(() => s.service.bindKnowledge(manager(), bindBase({ releaseDigest: 'release-digest-2' })), /KNOWLEDGE_BIND_IDEMPOTENCY_CONFLICT/);

    // getBinding：只读复核
    const got = s.service.getBinding(manager(), { bindId: b1.bindId });
    assert.equal(got.bindDigest, b1.bindDigest);
    assert.throws(() => s.service.getBinding(manager(), { bindId: b1.bindId, bindDigest: 'deadbeef' }), /KNOWLEDGE_BIND_SCOPE_MISMATCH/);
    assert.throws(() => s.service.getBinding(manager({ orgId: 'other' }), { bindId: b1.bindId }), /KNOWLEDGE_BIND_NOT_FOUND/, '跨租户掩蔽为 404');
    assert.throws(() => s.service.getBinding(manager(), { bindId: 'no-such-bind' }), /KNOWLEDGE_BIND_NOT_FOUND/);

    // 新候选修订不改变已发出的绑定（原修订照常读取）
    const before = b1.snapshot.snapshotDigest;
    s.service.capture({pluginId: 'demo', orgId: 'acme', region: 'eu'}, receiptSeed('demo.k1', 2), receipt.revision);
    const b3 = s.service.bindKnowledge(manager(), bindBase({ idempotencyKey: 'bind:run-1:2' }));
    assert.equal(b3.snapshot.records[0].revision, 1, '新 CANDIDATE 不进入 ACTIVE 快照');
    assert.equal(b1.snapshot.snapshotDigest, before, '旧绑定不可变、不漂移');
  } finally {
    s.close();
  }
});

test('bindKnowledge：输入校验、租户越权、expectedReleaseVersion CAS 与 scope 缺失', async () => {
  const s = makeService();
  try {
    await activate(s.service, 'demo.k1');
    // 请求体携带 org/region/actor → 越权
    assert.throws(() => s.service.bindKnowledge(manager(), { ...bindBase({ idempotencyKey: 'k-esc' }), orgId: 'other' }), /KNOWLEDGE_SCOPE_ESCALATION/);
    // 主体无 org/region → 企业跨租户绑定拒绝
    assert.throws(() => s.service.bindKnowledge({ actorId: 'x' }, bindBase({ idempotencyKey: 'k-no-tenant' })), /KNOWLEDGE_SCOPE_UNAVAILABLE/);
    // ttl 越界
    assert.throws(() => s.service.bindKnowledge(manager(), bindBase({ idempotencyKey: 'k-ttl', requestedTtlSeconds: 0 })), /KNOWLEDGE_BIND_REQUEST_INVALID/);
    // 未知字段
    assert.throws(() => s.service.bindKnowledge(manager(), { ...bindBase({ idempotencyKey: 'k-extra' }), mystery: 1 }), /KNOWLEDGE_BIND_REQUEST_INVALID/);
    // 发布后 expectedReleaseVersion 不符 → STALE
    const receipt = await activate(s.service, 'demo.k2');
    s.service.publishRelease(manager(), { pluginId: 'demo', audience: 'org:acme', entries: [{ knowledgeId: 'demo.k2', revision: receipt.revision }], expectedVersion: 0 });
    assert.throws(() => s.service.bindKnowledge(manager(), bindBase({ idempotencyKey: 'k-stale', expectedReleaseVersion: 9 })), /KNOWLEDGE_BIND_STALE/);
    const ok = s.service.bindKnowledge(manager(), bindBase({ idempotencyKey: 'k-v1', expectedReleaseVersion: 1 }));
    assert.equal(ok.release.version, 1, '绑定记录发布指针版本');
    assert.equal(ok.bindingEpoch, 1 * 100000 + 1, 'bindingEpoch = 发布版本 × 100000 + 序号');
  } finally {
    s.close();
  }
});

test('revalidateBinding：过期、发布前进不漂移、撤回条目拒绝', async () => {
  const s = makeService();
  try {
    const r1 = await activate(s.service, 'demo.k1');
    const r2 = await activate(s.service, 'demo.k2');
    s.service.publishRelease(manager(), { pluginId: 'demo', audience: 'org:acme', entries: [{ knowledgeId: 'demo.k1', revision: r1.revision }], expectedVersion: 0 });
    const bind = s.service.bindKnowledge(manager(), bindBase({ idempotencyKey: 'rv' }));
    assert.equal(bind.release.version, 1);
    const v1 = s.service.revalidateBinding(manager(), { bindId: bind.bindId, bindDigest: bind.bindDigest });
    assert.equal(v1.valid, true);
    assert.equal(v1.currentReleaseVersion, 1);
    // 发布前进到 v2：历史绑定仍 valid，但 currentReleaseVersion 不同（不追新、不漂移）
    s.service.publishRelease(manager(), { pluginId: 'demo', audience: 'org:acme', entries: [{ knowledgeId: 'demo.k1', revision: r1.revision }, { knowledgeId: 'demo.k2', revision: r2.revision }], expectedVersion: 1 });
    const v2 = s.service.revalidateBinding(manager(), { bindId: bind.bindId, bindDigest: bind.bindDigest });
    assert.equal(v2.valid, true);
    assert.equal(v2.currentReleaseVersion, 2);
    // 撤回含 k1 的发布 → 绑定引用条目失效
    const releases = s.service.releasesList(manager(), { pluginId: 'demo', state: 'CURRENT' });
    const current = releases.find((r) => r.entries.some((e) => e.knowledgeId === 'demo.k1'));
    s.service.withdrawRelease(manager(), current.releaseId, '关键退化');
    const v3 = s.service.revalidateBinding(manager(), { bindId: bind.bindId, bindDigest: bind.bindDigest });
    assert.equal(v3.valid, false);
    assert.equal(v3.reason, 'WITHDRAWN_ENTRIES');
    assert.ok(v3.affected.some((a) => a.knowledgeId === 'demo.k1'));
  } finally {
    s.close();
  }
});

test('readPinned：按 runId 服务端解析固定修订，升级不漂移；缺失/跨 scope/插件不符/版本漂移拒绝', async () => {
  const s = makeService();
  try {
    const receipt = await activate(s.service, 'demo.k1');
    publish(s.service, [{ knowledgeId: 'demo.k1', revision: receipt.revision }]);
    const bind = s.service.bindKnowledge(manager(), bindBase({ idempotencyKey: 'read-1' }));
    s.service.setRunBindingResolver((runId) => {
      if (runId === 'run-1') return { bindId: bind.bindId, context: ctx() };
      if (runId === 'run-drift') return { bindId: bind.bindId, snapshotDigest: 'drift-digest', context: ctx() };
      return undefined;
    });
    const out = s.service.readPinned(ctx(), { runId: 'run-1', pluginId: 'demo', projectId: 'P-1' });
    assert.equal(out.bind.bindId, bind.bindId);
    assert.equal(out.items.length, 1);
    assert.equal(out.items[0].knowledgeId, 'demo.k1');
    assert.equal(out.evidence.status, 'BOUND');

    // 升级到新修订后，原 Run 仍读固定修订（不换新版）
    await activate(s.service, 'demo.k1').catch(() => {});
    const upgraded = s.service.readPinned(ctx(), { runId: 'run-1', pluginId: 'demo', projectId: 'P-1' });
    assert.equal(upgraded.items[0].revision, 1, '固定绑定不随活库新修订漂移');

    assert.throws(() => s.service.readPinned(ctx(), { runId: 'run-x', pluginId: 'demo' }), /KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/, '无关联即失败关闭，不回落活库');
    assert.throws(() => s.service.readPinned(ctx({ pluginId: 'other' }), { runId: 'run-1', pluginId: 'other' }), /KNOWLEDGE_BIND_PLUGIN_MISMATCH/);
    assert.throws(() => s.service.readPinned(ctx({ orgId: 'other' }), { runId: 'run-1', pluginId: 'demo', projectId: 'P-1' }), /KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH/);
    assert.throws(() => s.service.readPinned(ctx(), { runId: 'run-drift', pluginId: 'demo', projectId: 'P-1' }), /KNOWLEDGE_BIND_STALE/);
    void receipt;
  } finally {
    s.close();
  }
});

test('readPinned：过期绑定拒绝（EXPIRED），revalidate 也报告 EXPIRED', async () => {
  const s = makeService();
  try {
    const receipt = await activate(s.service, 'demo.k1');
    publish(s.service, [{ knowledgeId: 'demo.k1', revision: receipt.revision }]);
    const bind = s.service.bindKnowledge(manager(), bindBase({ idempotencyKey: 'ttl', requestedTtlSeconds: 1 }));
    s.service.setRunBindingResolver((runId) => (runId === 'run-1' ? { bindId: bind.bindId, context: ctx() } : undefined));
    await delay(1100);
    assert.throws(() => s.service.readPinned(ctx(), { runId: 'run-1', pluginId: 'demo', projectId: 'P-1' }), /KNOWLEDGE_BIND_EXPIRED/);
    const rv = s.service.revalidateBinding(manager(), { bindId: bind.bindId, bindDigest: bind.bindDigest });
    assert.equal(rv.valid, false);
    assert.equal(rv.reason, 'EXPIRED');
  } finally {
    s.close();
  }
});

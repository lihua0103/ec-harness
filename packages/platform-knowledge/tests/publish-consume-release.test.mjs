// D29 发布 → 固定消费 → 撤回 合成链（经 D11 绑定/readPinned，而不是只测快照函数）：
// 1) publishRelease 后新 Run 绑定取到新版固定集合；旧 Run 绑定不漂移（revalidate 只报当前版本）；
// 2) withdrawRelease 后固定集合逐条 excluded=WITHDRAWN 不可取正文，新绑定不含撤回条目；
// 3) 旧引用（绑定/引用台账）留痕不改写；撤回条目不因重新发布复活。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-pubconsume-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  return { root, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const ctx = (over = {}) => ({ pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu', ...over });
// L01：写入上下文只含可信租户字段（plugin 域）。
const writeCtx = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
const manager = (over = {}) => ({ actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu', ...over });
const dispatcher = (over = {}) => ({ actorId: 'control:dispatcher', kind: 'service', orgId: 'acme', region: 'eu', ...over });
const validator = () => ({ actorId: 'exec:validator-1', kind: 'validator', orgId: 'acme', region: 'eu' });

/** D29 正向通道：受限合成候选 → validator 主体激活（不走工具面）。 */
const activate = async (service, id) => {
  const captured = service.capture(writeCtx, safeSeed(id));
  service.registerValidator('demo', {
    id: `suite-${id}`, version: '1', knowledgeIds: [id],
    coverage: [{ knowledgeId: id, candidateDigest: captured.contentDigest, claims: [...captured.claims] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  return service.validate(ctx(), id, captured.revision, `suite-${id}`, validator());
};

const bindBase = (over = {}) => ({
  pluginId: 'demo', projectId: 'P-1', appId: 'app-demo', appVersion: '1.0.0',
  releaseDigest: 'release-digest-1', ...over,
});

/** 模拟控制面的 Run→绑定关联（服务端解析，不由客户端自带快照）。 */
const associationTable = (service) => {
  const associations = new Map();
  service.setRunBindingResolver((runId) => associations.get(runId));
  return (runId, bind) => associations.set(runId, {
    bindId: bind.bindId,
    bindDigest: bind.bindDigest,
    snapshotDigest: bind.snapshot.snapshotDigest,
    context: ctx(),
  });
};

const snapshotOf = (bind) => ({
  context: bind.snapshot.context,
  records: bind.snapshot.records,
  snapshotDigest: bind.snapshot.snapshotDigest,
});

test('发布→新 Run 绑定新版固定集合；旧 Run 绑定不漂移、revalidate 只报当前版本', async () => {
  const s = makeService();
  try {
    const associate = associationTable(s.service);
    const r1 = await activate(s.service, 'demo.k1');
    const first = s.service.publishRelease(manager(), {
      pluginId: 'demo', audience: 'org:acme',
      entries: [{ knowledgeId: 'demo.k1', revision: r1.revision }],
      expectedVersion: 0,
    });
    const bindA = s.service.bindKnowledge(dispatcher(), bindBase({ idempotencyKey: 'run-A', expectedReleaseVersion: 1 }));
    associate('run-A', bindA);
    assert.equal(bindA.release.version, 1);
    assert.deepEqual(bindA.snapshot.records.map((ref) => ref.knowledgeId), ['demo.k1']);
    const runA = s.service.readPinned(ctx(), { runId: 'run-A' });
    assert.equal(runA.bind.bindId, bindA.bindId);
    assert.deepEqual(runA.items.map((item) => item.knowledgeId), ['demo.k1']);
    assert.equal(runA.evidence.status, 'BOUND');

    const r2 = await activate(s.service, 'demo.k2');
    const second = s.service.publishRelease(manager(), {
      pluginId: 'demo', audience: 'org:acme',
      entries: [
        { knowledgeId: 'demo.k1', revision: r1.revision },
        { knowledgeId: 'demo.k2', revision: r2.revision },
      ],
      expectedVersion: 1,
    });
    assert.equal(second.pointer.version, 2);
    const bindB = s.service.bindKnowledge(dispatcher(), bindBase({ idempotencyKey: 'run-B', expectedReleaseVersion: 2 }));
    associate('run-B', bindB);
    assert.equal(bindB.release.version, 2);
    const runB = s.service.readPinned(ctx(), { runId: 'run-B' });
    assert.deepEqual(runB.items.map((item) => item.knowledgeId), ['demo.k1', 'demo.k2'], '新 Run 绑定新版清单');

    // 旧 Run 不漂移：同一绑定、同一固定集合，发布前进不改写。
    const digestA = bindA.snapshot.snapshotDigest;
    const runAAgain = s.service.readPinned(ctx(), { runId: 'run-A' });
    assert.deepEqual(runAAgain.items.map((item) => item.knowledgeId), ['demo.k1']);
    assert.equal(runAAgain.bind.bindId, bindA.bindId);
    assert.equal(s.service.getBinding(dispatcher(), { bindId: bindA.bindId }).snapshot.snapshotDigest, digestA);
    const revalidated = s.service.revalidateBinding(dispatcher(), { bindId: bindA.bindId, bindDigest: bindA.bindDigest });
    assert.equal(revalidated.valid, true);
    assert.equal(revalidated.currentReleaseVersion, 2, '复核如实报告当前发布版本，但不追新');
  } finally {
    s.close();
  }
});

test('撤回链：固定集合逐条 WITHDRAWN 不可取正文、新绑定不含、旧引用留痕、重发不复活', async () => {
  const s = makeService();
  try {
    const associate = associationTable(s.service);
    const r1 = await activate(s.service, 'demo.k1');
    const r2 = await activate(s.service, 'demo.k2');
    const published = s.service.publishRelease(manager(), {
      pluginId: 'demo', audience: 'org:acme',
      entries: [
        { knowledgeId: 'demo.k1', revision: r1.revision },
        { knowledgeId: 'demo.k2', revision: r2.revision },
      ],
      expectedVersion: 0,
    });
    const bindA = s.service.bindKnowledge(dispatcher(), bindBase({ idempotencyKey: 'run-A', expectedReleaseVersion: 1 }));
    associate('run-A', bindA);
    // 撤回前先形成引用台账（答案确实引用了 k1）。
    const cited = s.service.cite(ctx(), 'run-A', snapshotOf(bindA), [
      { knowledgeId: 'demo.k1', revision: r1.revision },
    ]);
    assert.equal(cited.recorded.length, 1);
    assert.equal(s.service.readPinned(ctx(), { runId: 'run-A' }).items.length, 2);

    const withdrawal = s.service.withdrawRelease(manager(), published.release.releaseId, '关键退化：召回误导');
    assert.equal(withdrawal.entries.length, 2);

    // 旧 Run 的固定集合：引用仍在，但逐条不可取正文。
    const afterWithdraw = s.service.readPinned(ctx(), { runId: 'run-A' });
    assert.deepEqual(afterWithdraw.items, []);
    assert.deepEqual(
      afterWithdraw.evidence.excluded.map((ref) => ref.reason).sort(),
      ['WITHDRAWN', 'WITHDRAWN'],
    );
    assert.equal(afterWithdraw.evidence.returned.length, 0);
    assert.equal(afterWithdraw.evidence.status, 'DEGRADED');

    // 旧引用留痕：绑定与原快照不被改写，引用台账仍可追溯。
    const kept = s.service.getBinding(dispatcher(), { bindId: bindA.bindId });
    assert.deepEqual(kept.snapshot.records.map((ref) => ref.knowledgeId), ['demo.k1', 'demo.k2']);
    assert.equal(kept.snapshot.snapshotDigest, bindA.snapshot.snapshotDigest);
    const citations = s.service.citations(ctx(), 'run-A');
    assert.ok(citations.some((entry) => entry.knowledgeId === 'demo.k1' && entry.revision === r1.revision));
    const revalidated = s.service.revalidateBinding(dispatcher(), { bindId: bindA.bindId, bindDigest: bindA.bindDigest });
    assert.equal(revalidated.valid, false);
    assert.equal(revalidated.reason, 'WITHDRAWN_ENTRIES');
    assert.equal(revalidated.affected.length, 2);

    // 撤回后新 Run 的绑定：不含撤回条目（如实为空，不冒充可用）。
    const bindB = s.service.bindKnowledge(dispatcher(), bindBase({ idempotencyKey: 'run-B', expectedReleaseVersion: 1 }));
    associate('run-B', bindB);
    assert.equal(bindB.snapshot.total, 0);
    assert.equal(bindB.policy.mode, 'EMPTY_PINNED');
    assert.deepEqual(bindB.snapshot.records, []);
    const runB = s.service.readPinned(ctx(), { runId: 'run-B' });
    assert.deepEqual(runB.items, []);
    assert.equal(runB.evidence.status, 'EMPTY');

    // 撤回条目不因重新发布复活：新清单仍被撤回台账过滤。
    s.service.publishRelease(manager(), {
      pluginId: 'demo', audience: 'org:acme',
      entries: [{ knowledgeId: 'demo.k1', revision: r1.revision }, { knowledgeId: 'demo.k2', revision: r2.revision }],
      expectedVersion: 1,
    });
    const runC = s.service.snapshot(ctx(), 'run-C');
    assert.deepEqual(runC.records, [], '重新发布不能复活撤回正文');
  } finally {
    s.close();
  }
});
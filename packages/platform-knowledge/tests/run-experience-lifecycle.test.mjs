// 业务级全链路：旧 Run 和新 Run 经真实本地 HTTP（中心服务 + 远程 PinnedKnowledgeConsumer）
// 消费同一作用域，覆盖发布、限定场景与撤回全过程：
// 1) 发布 v1 → 旧 Run 绑定消费固定集合；发布 v2 → 新 Run 取新版清单，旧 Run 固定成员不漂移；
// 2) 绑定与读取限定 scenario：错误场景查询带不出固定集合外成员（不可扩大范围），
//    越权插件身份 → 结构化拒绝且 fallback 恒 NONE（拒绝时无回落）；
// 3) 撤回后新旧 Run 都拿不到被撤回正文（逐条 WITHDRAWN excluded）、撤回后新绑定如实为空、重发不复活。
// 成功读取同时核对 bind.snapshotDigest 与 evidence.snapshot.digest 同值（真实返回结构逐字段定位）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import {
  KnowledgeService,
  PinnedKnowledgeConsumer,
  createKnowledgeServiceServer,
  headerIdentityAuthenticator,
} from '../src/index.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';
import { KnowledgeStore } from '../src/store.ts';
import { scenarioSeed } from './fixtures/run-scenario-records.mjs';

// 写入侧只接受租户上下文（pluginId/orgId/region）；绑定/Run 侧带项目与限定场景。
const tenant = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
const context = { ...tenant, projectId: 'P-1', scenario: 'trial' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };

/** D29 正向通道：受限合成候选 → validator 主体激活（写入侧直连中心服务，与既有夹具一致）。 */
const activate = async (service, id) => {
  const captured = service.capture(tenant, safeSeed(id));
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
  return service.validate(tenant, id, captured.revision, `suite-${id}`, validator);
};

/** 中心知识服务（唯一写者）+ 本地 HTTP 面；消费端只带服务凭据，没有本机知识库。 */
const setupCenter = async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-run-exp-'));
  const service = new KnowledgeService(join(root, 'center-knowledge.sqlite'), { safetyChecker: safeChecker });
  const k1 = await activate(service, 'demo.k1');
  const k2 = await activate(service, 'demo.k2');
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'emp-token' }),
    serviceAuthenticator: headerIdentityAuthenticator({ token: 'svc-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (path, body, { kind, subject = 'svc:control' } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer svc-token',
        'x-dsh-subject': subject,
        'x-dsh-org': 'acme',
        'x-dsh-region': 'eu',
        ...(kind !== undefined ? { 'x-dsh-kind': kind } : {}),
      },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, payload: await response.json() };
  };
  const consumer = new PinnedKnowledgeConsumer({
    baseUrl: `http://127.0.0.1:${port}`,
    token: 'svc-token',
    knowledgePluginId: 'demo',
    principal: { actorId: 'svc:worker-home-b', orgId: 'acme', region: 'eu' },
  });
  return {
    root, service, server, call, consumer,
    revisions: { 'demo.k1': k1.revision, 'demo.k2': k2.revision },
    teardown: () => {
      server.close();
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const bindBody = (over = {}) => ({
  pluginId: 'demo', projectId: 'P-1', appId: 'app-demo', appVersion: '1.0.0', releaseDigest: 'rd-1',
  scenario: 'trial', ...over,
});

test('旧/新 Run 经真实本地 HTTP 消费同一作用域：发布→限定场景→撤回全程不漂移、不回落、不复活', async () => {
  const s = await setupCenter();
  try {
    // 模拟控制面的 Run→绑定关联（服务端解析，不由客户端自带快照）。
    const associations = new Map();
    s.service.setRunBindingResolver((runId) => associations.get(runId));
    const bindRun = async (runId, expectedReleaseVersion) => {
      const bound = await s.call('/binding/bind', bindBody({ idempotencyKey: runId, expectedReleaseVersion }));
      assert.equal(bound.status, 200, `${runId} 绑定应成功`);
      const bind = bound.payload.result;
      associations.set(runId, { bindId: bind.bindId, context });
      return bind;
    };
    const publish = async (entries, expectedVersion) => {
      const res = await s.call('/releases/publish', {
        pluginId: 'demo', audience: 'org:acme', entries, expectedVersion,
      }, { kind: 'operator', subject: 'release:manager' });
      assert.equal(res.status, 200, `发布（expectedVersion=${expectedVersion}）应成功`);
      return res.payload.result;
    };

    // 发布 v1（仅 k1）：旧 Run 绑定并经远程消费者读取固定集合。
    const first = await publish([{ knowledgeId: 'demo.k1', revision: s.revisions['demo.k1'] }], 0);
    assert.equal(first.pointer.version, 1);
    const bindA = await bindRun('run-A', 1);
    assert.equal(bindA.scope.scenario, 'trial', '绑定作用域限定场景');
    const runA1 = await s.consumer.searchRun({ runId: 'run-A', projectId: 'P-1', scenario: 'trial' });
    assert.equal(runA1.ok, true);
    assert.equal(runA1.mode, 'PINNED_SERVICE');
    assert.deepEqual(runA1.items.map((item) => item.knowledgeId), ['demo.k1']);
    assert.equal(runA1.evidence.status, 'BOUND');
    assert.equal(runA1.bind.snapshotDigest, bindA.snapshot.snapshotDigest);
    assert.equal(runA1.evidence.snapshot.digest, bindA.snapshot.snapshotDigest, '证据快照摘要与绑定摘要同值');

    // 发布 v2（k1+k2）：新 Run 取新版清单；旧 Run 固定成员不漂移、仍指向同一绑定。
    const second = await publish([
      { knowledgeId: 'demo.k1', revision: s.revisions['demo.k1'] },
      { knowledgeId: 'demo.k2', revision: s.revisions['demo.k2'] },
    ], 1);
    assert.equal(second.pointer.version, 2);
    const bindB = await bindRun('run-B', 2);
    const runB = await s.consumer.searchRun({ runId: 'run-B', projectId: 'P-1', scenario: 'trial' });
    assert.equal(runB.ok, true);
    assert.deepEqual(runB.items.map((item) => item.knowledgeId), ['demo.k1', 'demo.k2'], '新 Run 绑定新版清单');
    assert.equal(runB.bind.snapshotDigest, runB.evidence.snapshot.digest);
    assert.notEqual(bindB.snapshot.snapshotDigest, bindA.snapshot.snapshotDigest);
    const runA2 = await s.consumer.searchRun({ runId: 'run-A', projectId: 'P-1', scenario: 'trial' });
    assert.equal(runA2.bind.bindId, bindA.bindId, '旧 Run 仍指向同一绑定');
    assert.deepEqual(runA2.items.map((item) => item.knowledgeId), ['demo.k1'], '旧 Run 固定成员不漂移');
    assert.equal(runA2.bind.snapshotDigest, bindA.snapshot.snapshotDigest);

    // 限定场景：错误场景查询带不出固定集合外成员（合成记录无场景标签，过滤如实放行，作用域不变）。
    const wrongScenario = await s.consumer.searchRun({ runId: 'run-B', projectId: 'P-1', scenario: 'other' });
    assert.equal(wrongScenario.ok, true);
    for (const item of wrongScenario.items) {
      assert.ok(['demo.k1', 'demo.k2'].includes(item.knowledgeId), '错误场景不能带出固定集合外成员');
    }
    assert.equal(wrongScenario.bind.snapshotDigest, bindB.snapshot.snapshotDigest, '错误场景不改写绑定快照');

    // 越权插件身份 → 结构化拒绝，fallback 恒 NONE（拒绝时无回落）。
    const escalated = await s.consumer.searchRun({ runId: 'run-B', projectId: 'P-1', pluginId: 'other' });
    assert.equal(escalated.ok, false);
    assert.equal(escalated.error, 'KNOWLEDGE_SCOPE_ESCALATION');
    assert.equal(escalated.errorDetail.fallback, 'NONE');

    // 撤回 v2 全部条目：新旧 Run 都拿不到被撤回正文。
    const withdrawn = await s.call('/releases/withdraw', {
      releaseId: second.release.releaseId, reason: '关键退化：召回误导',
    }, { kind: 'operator', subject: 'release:manager' });
    assert.equal(withdrawn.status, 200);
    assert.equal(withdrawn.payload.result.entries.length, 2);
    const runAAfter = await s.consumer.searchRun({ runId: 'run-A', projectId: 'P-1', scenario: 'trial' });
    assert.deepEqual(runAAfter.items, [], '撤回后旧 Run 无正文可取');
    // 旧 Run 绑定的是 v1 清单（仅 k1）：撤回台账按 (knowledgeId, revision) 生效，逐条给 WITHDRAWN。
    assert.deepEqual(
      runAAfter.evidence.excluded.map((ref) => ({ knowledgeId: ref.knowledgeId, reason: ref.reason })),
      [{ knowledgeId: 'demo.k1', reason: 'WITHDRAWN' }],
    );
    assert.equal(runAAfter.evidence.status, 'DEGRADED');
    const runBAfter = await s.consumer.searchRun({ runId: 'run-B', projectId: 'P-1', scenario: 'trial' });
    assert.deepEqual(runBAfter.items, [], '撤回后新 Run 无正文可取');
    assert.deepEqual(runBAfter.evidence.excluded.map((ref) => ref.reason).sort(), ['WITHDRAWN', 'WITHDRAWN']);

    // 撤回后新绑定如实为空（不冒充可用）；重新发布不能复活撤回正文。
    const bindC = await bindRun('run-C', 2);
    assert.equal(bindC.snapshot.total, 0);
    assert.equal(bindC.policy.mode, 'EMPTY_PINNED');
    const runC = await s.consumer.searchRun({ runId: 'run-C', projectId: 'P-1', scenario: 'trial' });
    assert.deepEqual(runC.items, []);
    assert.equal(runC.evidence.status, 'EMPTY');
    const republish = await publish([
      { knowledgeId: 'demo.k1', revision: s.revisions['demo.k1'] },
      { knowledgeId: 'demo.k2', revision: s.revisions['demo.k2'] },
    ], 2);
    assert.equal(republish.pointer.version, 3);
    const runCAgain = await s.consumer.searchRun({ runId: 'run-C', projectId: 'P-1', scenario: 'trial' });
    assert.deepEqual(runCAgain.items, [], '重新发布不能复活撤回正文');
    assert.equal(runCAgain.bind.snapshotDigest, runCAgain.evidence.snapshot.digest);
  } finally {
    s.teardown();
  }
});

test('场景标签真实命中回归：同一关键词两卡分别声明 trial/other，绑定限定 trial 只见 trial 卡', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-run-scen-'));
  // 测试专用临时 store：两条带 scenarios 的合成种子走 store 层真实 insert（不经 safeDraft 造假），
  // 服务注入同一已装配存储实例（构造器支持）；digest、验证激活、发布、绑定、读取全走正常链路。
  const store = new KnowledgeStore(join(root, 'center-knowledge.sqlite'));
  const trialRecord = store.insert(scenarioSeed('demo.k-trial', 'trial'), 0);
  const otherRecord = store.insert(scenarioSeed('demo.k-other', 'other'), 0);
  const service = new KnowledgeService(store, { safetyChecker: safeChecker });
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'emp-token' }),
    serviceAuthenticator: headerIdentityAuthenticator({ token: 'svc-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const call = async (path, body, { kind, subject = 'svc:control' } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer svc-token',
        'x-dsh-subject': subject,
        'x-dsh-org': 'acme',
        'x-dsh-region': 'eu',
        ...(kind !== undefined ? { 'x-dsh-kind': kind } : {}),
      },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, payload: await response.json() };
  };
  const consumer = new PinnedKnowledgeConsumer({
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    token: 'svc-token',
    knowledgePluginId: 'demo',
    principal: { actorId: 'svc:worker-home-b', orgId: 'acme', region: 'eu' },
  });
  try {
    // 发布面要求 ACTIVE（release.ts RELEASE_ENTRY_NOT_ACTIVE）：按正常 digest→套件→validate 激活两条。
    for (const record of [trialRecord, otherRecord]) {
      service.registerValidator('demo', {
        id: `suite-${record.knowledgeId}`, version: '1', knowledgeIds: [record.knowledgeId],
        coverage: [{ knowledgeId: record.knowledgeId, candidateDigest: record.contentDigest, claims: [...record.claims] }],
        cases: [
          { id: 'pos', group: 'positive', input: 1, expected: 1 },
          { id: 'neg', group: 'negative', input: 2, expected: 2 },
          { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
        ],
        execute: async (_r, testCase) => testCase.input,
      });
      await service.validate(tenant, record.knowledgeId, record.revision, `suite-${record.knowledgeId}`, validator);
    }
    const published = await call('/releases/publish', {
      pluginId: 'demo', audience: 'org:acme',
      entries: [
        { knowledgeId: 'demo.k-trial', revision: trialRecord.revision },
        { knowledgeId: 'demo.k-other', revision: otherRecord.revision },
      ],
      expectedVersion: 0,
    }, { kind: 'operator', subject: 'release:manager' });
    assert.equal(published.status, 200, `发布两卡应成功: ${JSON.stringify(published.payload)}`);
    const bound = await call('/binding/bind', bindBody({ idempotencyKey: 'run-scen', expectedReleaseVersion: 1 }));
    assert.equal(bound.status, 200);
    const bind = bound.payload.result;
    assert.equal(bind.scope.scenario, 'trial', '绑定作用域明确限定 trial');
    service.setRunBindingResolver((runId) => (runId === 'run-scen' ? { bindId: bind.bindId, context } : undefined));

    // 真实固定读：绑定限定 trial，检索以绑定 boundContext 为准（service.ts readResolvedPinned）。
    const hit = await consumer.searchRun({ runId: 'run-scen', projectId: 'P-1', scenario: 'trial' });
    assert.equal(hit.ok, true);
    assert.deepEqual(hit.items.map((item) => item.knowledgeId), ['demo.k-trial'], '匹配场景只命中 trial 卡');
    // 错误场景请求：请求场景不替换绑定场景——如实断言读不到 other 卡，不强求抛错或空集。
    const wrong = await consumer.searchRun({ runId: 'run-scen', projectId: 'P-1', scenario: 'other' });
    assert.equal(wrong.ok, true);
    assert.equal(wrong.items.some((item) => item.knowledgeId === 'demo.k-other'), false, '错误场景读不到 other 卡');
  } finally {
    server.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

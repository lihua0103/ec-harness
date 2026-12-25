// D17 Worker 固定消费（跨 home）：cordis 知识检索改走 D11 readPinned（服务端按可信 Run 解析固定集合）。
// 断言：无本机 knowledge.sqlite 仍可消费；缺失/过期/跨 scope/不可达 → 结构化 KNOWLEDGE_BIND_* 且 fallback=NONE；
// 无 knowledgePluginId → 如实报“本应用不适用知识”而不是报错或空结果；活库/客户端快照显式拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import {
  KnowledgeService,
  PinnedKnowledgeConsumer,
  createKnowledgeServiceServer,
  headerIdentityAuthenticator,
} from '../src/index.ts';
import { apply } from '../src/cordis.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

// 写入侧只接受租户上下文（pluginId/orgId/region）；绑定/Run 侧仍带具体项目。
const tenant = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
const context = { ...tenant, projectId: 'P-1' };
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };

/** L01 之后写入只接受受限合成抽象：claimK1 是审定目录条目（claims=['claim k1']）。 */
const activate = async (service) => {
  const seed = safeSeed('demo.k1', 'claimK1');
  const captured = service.capture(tenant, seed);
  service.registerValidator('demo', {
    id: 'suite-consume', version: '1', knowledgeIds: [seed.knowledgeId],
    coverage: [{ knowledgeId: seed.knowledgeId, candidateDigest: captured.contentDigest, claims: captured.claims }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  return service.validate(tenant, seed.knowledgeId, captured.revision, 'suite-consume', validator);
};

/** 中心知识服务（唯一写者）；Worker 侧只有 HTTP 消费端，没有本地库。 */
const setupCenter = async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-consume-'));
  const service = new KnowledgeService(join(root, 'center-knowledge.sqlite'), { safetyChecker: safeChecker });
  await activate(service);
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'emp-token' }),
    serviceAuthenticator: headerIdentityAuthenticator({ token: 'svc-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const bindBody = (over = {}) => ({
    pluginId: 'demo', projectId: 'P-1', appId: 'app-demo', appVersion: '1.0.0', releaseDigest: 'rd-1', ...over,
  });
  const call = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer svc-token',
        'x-dsh-subject': 'svc:control',
        'x-dsh-org': 'acme',
        'x-dsh-region': 'eu',
      },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, payload: await response.json() };
  };
  return {
    root, service, server, port, call, bindBody,
    teardown: () => {
      server.close();
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const consumerFor = (port, over = {}) =>
  new PinnedKnowledgeConsumer({
    baseUrl: `http://127.0.0.1:${port}`,
    token: 'svc-token',
    knowledgePluginId: 'demo',
    principal: { actorId: 'svc:worker-home-b', orgId: 'acme', region: 'eu' },
    ...over,
  });

test('固定消费：执行端没有本机 knowledge.sqlite 仍按 Run 读取中心固定集合', async () => {
  const center = await setupCenter();
  const workerHome = mkdtempSync(join(tmpdir(), 'pk-consume-home-'));
  try {
    const bound = await center.call('/binding/bind', center.bindBody());
    assert.equal(bound.status, 200);
    const bind = bound.payload.result;
    center.service.setRunBindingResolver((runId) => (runId === 'run-1' ? { bindId: bind.bindId, context } : undefined));

    // 本机没有知识库：只有中心 baseUrl。DSH_HOME 指向空目录。
    process.env.DSH_HOME = workerHome;
    assert.equal(existsSync(join(workerHome, 'platform', 'knowledge.sqlite')), false);
    const consumer = consumerFor(center.port);
    assert.equal(consumer.applicable, true);
    const result = await consumer.searchRun({ runId: 'run-1', projectId: 'P-1', query: 'claim' });
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'PINNED_SERVICE');
    assert.equal(result.applicable, true);
    assert.equal(result.bind.bindId, bind.bindId);
    assert.equal(result.bind.snapshotDigest, bind.snapshot.snapshotDigest);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].knowledgeId, 'demo.k1');
    assert.equal(result.evidence.status, 'BOUND');
    assert.equal(existsSync(join(workerHome, 'platform', 'knowledge.sqlite')), false, '消费不创建本机活库');
  } finally {
    delete process.env.DSH_HOME;
    center.teardown();
    rmSync(workerHome, { recursive: true, force: true });
  }
});

test('绑定缺失/过期/跨 scope → 结构化 KNOWLEDGE_BIND_*，fallback 恒 NONE，不回落活库', async () => {
  const center = await setupCenter();
  try {
    const bound = await center.call('/binding/bind', center.bindBody());
    const bind = bound.payload.result;
    const expiring = await center.call('/binding/bind', center.bindBody({
      idempotencyKey: 'bind:run-exp', requestedTtlSeconds: 1, releaseDigest: 'rd-exp',
    }));
    center.service.setRunBindingResolver((runId) => {
      if (runId === 'run-1') return { bindId: bind.bindId, context };
      if (runId === 'run-exp') return { bindId: expiring.payload.result.bindId, context };
      return undefined;
    });
    const consumer = consumerFor(center.port);

    const unassociated = await consumer.searchRun({ runId: 'run-x', projectId: 'P-1' });
    assert.equal(unassociated.ok, false);
    assert.equal(unassociated.error, 'KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED');
    assert.equal(unassociated.errorDetail.family, 'BINDING');
    assert.equal(unassociated.errorDetail.fallback, 'NONE');
    assert.equal(unassociated.errorDetail.retryable, false);
    assert.match(unassociated.errorDetail.message, /不回落/);
    assert.equal(unassociated.items, undefined, '失败响应不携带任何本地/活库结果');

    await new Promise((resolve) => setTimeout(resolve, 1100));
    const expired = await consumer.searchRun({ runId: 'run-exp', projectId: 'P-1' });
    assert.equal(expired.ok, false);
    assert.equal(expired.error, 'KNOWLEDGE_BIND_EXPIRED');
    assert.equal(expired.errorDetail.fallback, 'NONE');

    const pluginEscalation = await consumer.searchRun({ runId: 'run-1', pluginId: 'other' });
    assert.equal(pluginEscalation.ok, false);
    assert.equal(pluginEscalation.error, 'KNOWLEDGE_SCOPE_ESCALATION');
    assert.equal(pluginEscalation.errorDetail.fallback, 'NONE');
  } finally {
    center.teardown();
  }
});

test('无 knowledgePluginId → 如实报“本应用不适用知识”，不是报错也不是空结果', async () => {
  const consumer = consumerFor(1, { knowledgePluginId: undefined });
  assert.equal(consumer.applicable, false);
  const status = consumer.status();
  assert.equal(status.ok, true);
  assert.equal(status.applicable, false);
  assert.match(status.message, /本应用不适用知识/);
  for (const refused of [consumer.liveSearchRefused(), consumer.localSnapshotRefused()]) {
    assert.equal(refused.ok, true);
    assert.equal(refused.applicable, false);
    assert.match(refused.message, /本应用不适用知识/);
  }
  const searched = await consumer.searchRun({ runId: 'run-1' });
  assert.equal(searched.ok, true);
  assert.equal(searched.applicable, false);
  assert.match(searched.message, /本应用不适用知识/);
});

test('活库检索与客户端自带快照在固定消费模式下显式拒绝', () => {
  const consumer = consumerFor(1);
  const live = consumer.liveSearchRefused();
  assert.equal(live.ok, false);
  assert.equal(live.error, 'KNOWLEDGE_CONSUME_LIVE_LIBRARY_DISABLED');
  assert.equal(live.errorDetail.family, 'CONSUME');
  assert.equal(live.errorDetail.fallback, 'NONE');
  assert.match(live.errorDetail.message, /platform_knowledge_search_run/);
  const snapshot = consumer.localSnapshotRefused();
  assert.equal(snapshot.ok, false);
  assert.equal(snapshot.error, 'KNOWLEDGE_CONSUME_LOCAL_SNAPSHOT_DISABLED');
  assert.equal(snapshot.errorDetail.family, 'CONSUME');
  assert.equal(snapshot.errorDetail.fallback, 'NONE');
});

test('中心不可达 → 服务不可用：失败关闭（可重试、无回落）', async () => {
  const center = await setupCenter();
  const baseUrlPort = center.port;
  center.teardown();
  const consumer = consumerFor(baseUrlPort);
  const failed = await consumer.searchRun({ runId: 'run-1' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'KNOWLEDGE_BIND_SERVICE_UNAVAILABLE');
  assert.equal(failed.errorDetail.family, 'SERVICE');
  assert.equal(failed.errorDetail.retryable, true);
  assert.equal(failed.errorDetail.fallback, 'NONE');
});

test('响应统一校验：快照证明缺失/格式不合法 → RESPONSE_INVALID，不一致 → STALE；失败不带 items、不回落', async () => {
  const hex = (ch) => ch.repeat(64);
  const consumerWith = (body) =>
    new PinnedKnowledgeConsumer(
      {
        baseUrl: 'http://127.0.0.1:1',
        knowledgePluginId: 'demo',
        principal: { actorId: 'svc:worker-home-b', orgId: 'acme', region: 'eu' },
      },
      { readPinned: async () => body } ,
    );
  const bind = (snapshotDigest, bindId = 'b-1', bindDigest = hex('d')) => ({
    bindId, bindingEpoch: 1, bindDigest, snapshotDigest,
  });
  const evidenceOf = (digest) => ({ status: 'BOUND', snapshot: { digest, total: 1 } });

  // 缺 evidence.snapshot.digest：此前静默成功，现必须结构化拒绝。
  const missingEvidence = await consumerWith({
    bind: bind(hex('a')), items: [{ knowledgeId: 'demo.k1' }], evidence: { status: 'BOUND' },
  }).searchRun({ runId: 'run-1' });
  assert.equal(missingEvidence.ok, false);
  assert.equal(missingEvidence.error, 'KNOWLEDGE_CONSUME_RESPONSE_INVALID');
  assert.equal(missingEvidence.errorDetail.family, 'CONSUME');
  assert.equal(missingEvidence.errorDetail.retryable, false);
  assert.equal(missingEvidence.errorDetail.fallback, 'NONE');
  assert.equal(missingEvidence.items, undefined, '失败响应不携带任何条目');
  assert.deepEqual(Object.keys(missingEvidence).sort(), ['error', 'errorDetail', 'ok'], '失败只带结构化错误字段');

  // 缺 bind.snapshotDigest / bind 字段整体缺失：同样拒绝。
  const missingBind = await consumerWith({ items: [], evidence: evidenceOf(hex('a')) }).searchRun({ runId: 'run-1' });
  assert.equal(missingBind.ok, false);
  assert.equal(missingBind.error, 'KNOWLEDGE_CONSUME_RESPONSE_INVALID');

  // 格式不合法（非 sha256 hex）：不进答案。
  const malformed = await consumerWith({ bind: bind('deadbeef'), items: [], evidence: evidenceOf('deadbeef') })
    .searchRun({ runId: 'run-1' });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error, 'KNOWLEDGE_CONSUME_RESPONSE_INVALID');

  // 两侧都合法但不一致 → 绑定过期/响应被改动。
  const stale = await consumerWith({ bind: bind(hex('a')), items: [{ knowledgeId: 'demo.k1' }], evidence: evidenceOf(hex('b')) })
    .searchRun({ runId: 'run-1' });
  assert.equal(stale.ok, false);
  assert.equal(stale.error, 'KNOWLEDGE_BIND_STALE');
  assert.equal(stale.errorDetail.fallback, 'NONE');
  assert.equal(stale.items, undefined);

  // legacy 内嵌快照（bindId/bindDigest 可空）且两摘要一致 → 正常放行。
  const legacy = await consumerWith({ bind: bind(hex('a'), null, null), items: [], evidence: evidenceOf(hex('a')) })
    .searchRun({ runId: 'run-1' });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.mode, 'PINNED_SERVICE');
  assert.deepEqual(legacy.items, []);
});

test('cordis 插件在 consume 模式下只注册固定消费工具，且不创建本机活库', async () => {
  const center = await setupCenter();
  const workerHome = mkdtempSync(join(tmpdir(), 'pk-consume-cordis-'));
  try {
    const bound = await center.call('/binding/bind', center.bindBody());
    center.service.setRunBindingResolver((runId) => (runId === 'run-1' ? { bindId: bound.payload.result.bindId, context } : undefined));
    process.env.DSH_HOME = workerHome;
    const registered = [];
    let provided;
    const ctx = {
      get: () => undefined,
      provide: (name, value) => { provided = { name, value }; },
      effect: (fn) => { fn(); },
      tools: { register: (tool) => registered.push(tool) },
    };
    apply(ctx, {
      consume: {
        baseUrl: `http://127.0.0.1:${center.port}`,
        token: 'svc-token',
        knowledgePluginId: 'demo',
        principal: { actorId: 'svc:worker-home-b', orgId: 'acme', region: 'eu' },
      },
    });
    assert.equal(provided, undefined, 'consume 模式不提供本地 KnowledgeService');
    assert.deepEqual(
      registered.map((tool) => tool.name).sort(),
      ['platform_knowledge_search', 'platform_knowledge_search_pinned', 'platform_knowledge_search_run', 'platform_knowledge_status'],
    );
    const byName = new Map(registered.map((tool) => [tool.name, tool]));
    const fixed = JSON.parse(await byName.get('platform_knowledge_search_run').execute({ runId: 'run-1', projectId: 'P-1', query: 'claim' }, {}));
    assert.equal(fixed.ok, true);
    assert.equal(fixed.mode, 'PINNED_SERVICE');
    assert.equal(fixed.items[0].knowledgeId, 'demo.k1');
    const live = JSON.parse(await byName.get('platform_knowledge_search').execute({ pluginId: 'demo', query: 'claim' }, {}));
    assert.equal(live.error, 'KNOWLEDGE_CONSUME_LIVE_LIBRARY_DISABLED');
    const snapshot = JSON.parse(await byName.get('platform_knowledge_search_pinned').execute({ pluginId: 'demo', snapshotJson: '{}' }, {}));
    assert.equal(snapshot.error, 'KNOWLEDGE_CONSUME_LOCAL_SNAPSHOT_DISABLED');
    const status = JSON.parse(await byName.get('platform_knowledge_status').execute({ pluginId: 'demo' }, {}));
    assert.equal(status.localStore, 'none');
    assert.equal(existsSync(join(workerHome, 'platform', 'knowledge.sqlite')), false, 'cordis consume 模式不落本机活库');
  } finally {
    delete process.env.DSH_HOME;
    center.teardown();
    rmSync(workerHome, { recursive: true, force: true });
  }
});

test('consume 配置校验：未声明的键、缺租户主体、非 http(s) baseUrl 都拒绝', () => {
  assert.throws(() => consumerFor(1, { mystery: 1 }), /KNOWLEDGE_CONFIG_INVALID:consume\.mystery/);
  assert.throws(
    () => consumerFor(1, { principal: { actorId: 'svc:worker-home-b', orgId: 'acme' } }),
    /KNOWLEDGE_CONFIG_INVALID:consume\.principal\.region/,
  );
  assert.throws(() => consumerFor(1, { baseUrl: 'file:///tmp/knowledge.sqlite' }), /KNOWLEDGE_CONFIG_INVALID:consume\.baseUrl/);
  assert.throws(() => consumerFor(1, { token: '' }), /KNOWLEDGE_CONFIG_INVALID:consume\.token/);
});

test('同一 profile 已有本地活库服务时，固定消费显式冲突失败（不静默退回活库语义）', () => {
  const ctx = {
    get: (name) => (name === 'clinicalKnowledge' ? { close() {} } : undefined),
    provide: () => {},
    effect: (fn) => { fn(); },
    tools: { register: () => {} },
  };
  assert.throws(
    () => apply(ctx, {
      consume: {
        baseUrl: 'http://127.0.0.1:1',
        principal: { actorId: 'svc:worker-home-b', orgId: 'acme', region: 'eu' },
        knowledgePluginId: 'demo',
      },
    }),
    /KNOWLEDGE_CONSUME_CONFLICT_LOCAL_SERVICE/,
  );
});
test('G03 中心检索和受信岗位引用，未命中、错岗位和过时版本不得写账', async () => {
  const { createPinnedCitationAuthority } = await import('../src/cordis.ts');
  const { writeFileSync } = await import('node:fs');
  const center = await setupCenter();
  try {
    const response = await center.call('/binding/bind', center.bindBody());
    assert.equal(response.status, 200);
    const bind = response.payload.result;
    const { bindId, bindDigest, bindingEpoch, snapshot } = bind;
    const { snapshotDigest, records } = snapshot;
    const runId = 'run-fixed';
    const actorId = 'worker:reviewer';
    const roleId = 'clinical.qc';
    const grant = { ...context, runId, actorId, roleId, bindId, bindDigest, bindingEpoch };
    let approved = grant;
    const authorize = createPinnedCitationAuthority(center.service, id => id === runId ? approved : undefined);
    const input = { runId, bindId, bindDigest, bindingEpoch, snapshotDigest, pluginId: context.pluginId, refs: records };
    await assert.rejects(authorize(input), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
    center.service.setRunBindingResolver(id => id === runId ? { bindId, bindDigest, bindingEpoch, snapshotDigest, context } : undefined);
    const path = join(center.root, 'job.json');
    writeFileSync(path, JSON.stringify({ runId, context, bindId, bindDigest, bindingEpoch, snapshotDigest, records,
      expiresAt: new Date(Date.now()+60000).toISOString() }));
    const tools = new Map();
    const ports = new Map([['clinicalPinnedCitationAuthority', authorize]]);
    apply({ get: k => ports.get(k), provide: (k,v) => ports.set(k,v), tools: { register: tool => tools.set(tool.name, tool) } },
      { runBindingFile:path,
        // K-20：固定消费模式必须声明 scopes（空 scopes 一律不可用，fail-closed）——按 Job 授予声明。
        scopes: [{ pluginId: context.pluginId, orgId: context.orgId, region: context.region, projectIds: [context.projectId] }],
        consume: { baseUrl:'http://127.0.0.1:' + center.port, token:'svc-token',
        knowledgePluginId:context.pluginId, principal:{actorId,orgId:context.orgId,region:context.region} } });
    const cite = async extra => JSON.parse(await tools.get('platform_knowledge_cite').execute({
      runId, refsJson: JSON.stringify(records), ...extra,
    }, {}));
    assert.equal((await cite()).ok, false);
    const result = await ports.get('clinicalKnowledge').searchPinnedForRun(context,runId,{states:['ACTIVE']});
    assert.equal(result.items[0].knowledgeId, records[0].knowledgeId);
    for (const patch of [{ roleId:'demo' }, { bindingEpoch:bindingEpoch+1 }, { projectId:'foreign' }]) {
      approved = { ...grant, ...patch };
      assert.equal((await cite()).ok, false);
    }
    approved = grant;
    assert.equal((await cite({roleId:'clinical.qc'})).ok, false);
    assert.equal((await cite({refsJson:JSON.stringify([{...records[0],revision:999}])})).ok, false);
    assert.equal(center.service.citations(context,runId).length,0);
    for (let attempt=0; attempt<2; attempt++) assert.deepEqual(await cite(), {ok:true,recorded:records});
    for (const patch of [{ actorId:'other-reviewer' }, { roleId:'clinical.dm' }]) {
      approved = { ...grant, ...patch };
      assert.equal((await cite()).ok, false);
    }
    const citations = center.service.citations(context,runId);
    assert.equal(citations.length,1);
    assert.equal(citations[0].citedBy,actorId);
    const facts = center.service.store.usageFactsFor(runId).filter(row => row.kind==='CITED');
    assert.deepEqual(facts.map(row => row.roleId),[roleId]);
  } finally { center.teardown(); }
});

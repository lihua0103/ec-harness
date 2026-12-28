/** (i) 执行端 Run 绑定随单投递——本包接收端。
 *
 *  dispatch 把本 Run 的绑定（只含标识与摘要）写进 job 目录，并经 per-run cordis patch 把路径
 *  注入 `ec-platform-knowledge.runBindingFile`。本测试锁三件事：
 *   1) Config 接受 `runBindingFile` 并拒绝非法形状；
 *   2) apply() 把它注册为 Run 快照解析器（worker-home 本地 miss 时命中文件）；
 *   3) 文件缺失/损坏/形状不符/`runId` 不符 → 失败关闭（服务层报
 *      KNOWLEDGE_RUN_BINDING_UNAVAILABLE），绝不静默造快照、绝不跨 Run 串用。
 *
 *  全部合成夹具（临时 sqlite、合成 pluginId/记录），不读真实知识库或临床资料。
 *  `digest` 用本包 schema 的 canonical 复算，保证快照摘要形状与真实绑定逐字节一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, createWorkerKnowledgeReader, searchPluginPinned } from '../src/cordis.ts';
import { digest } from '../src/schema.ts';
import { parseRunBindingFile, resolveRunBindingFile } from '../src/run-binding-file.ts';
import { authoritativeRunBinding } from '../src/binding.ts';

const context = { pluginId: 'dm-dvp', projectId: 'SYN-001', orgId: 'acme', region: 'eu' };
const records = [
  { knowledgeId: 'synthetic.one', revision: 1, contentDigest: 'a'.repeat(64) },
  { knowledgeId: 'synthetic.two', revision: 3, contentDigest: 'b'.repeat(64) },
];

/** 与 dispatch 投递工件同形：snapshotDigest 由 records 复算（服务端 boundSnapshot 会重算校验）。 */
const bindingFile = (runId, over = {}) => ({
  runId,
  context,
  snapshotDigest: digest({ context, records }),
  records,
  ...over,
});

/** 最小 Cordis ctx 替身：只需 get/provide/tools/effect。捕获 provided 的 KnowledgeService。 */
function stubContext() {
  const provided = new Map();
  return {
    provided,
    get: (name) => provided.get(name),
    provide: (name, value) => provided.set(name, value),
    effect: (fn) => fn(),
    tools: { register: () => {} },
  };
}

function withTempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'pk-run-binding-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  const cleanups = [];
  // 单个 after：先按注册逆序关闭（sqlite 句柄），再删目录——Windows 上句柄未关会 EPERM。
  t.after(() => {
    for (const fn of cleanups.reverse()) {
      try { fn(); } catch { /* 关闭失败不掩盖断言结果 */ }
    }
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const register = (fn) => { cleanups.push(fn); return fn; };
  return { root, register };
}

/** 用 apply() 装配真实 KnowledgeService，返回 { service, close }（close 已登记进 after）。 */
function install(scope, config, storeName = 'knowledge.sqlite') {
  const ctx = stubContext();
  const disposers = [];
  const realCtx = {
    get: (name) => ctx.get(name),
    provide: (name, value) => ctx.provide(name, value),
    effect: (fn) => { disposers.push(fn()); },
    tools: { register: () => {} },
  };
  apply(realCtx, { storePath: join(scope.root, storeName), ...config });
  const service = ctx.provided.get('clinicalKnowledge');
  assert.ok(service, 'apply 必须提供 KnowledgeService');
  const close = scope.register(() => {
    for (const fn of disposers) fn();
    service.close();
  });
  return { service, close };
}

test('runBindingFile：apply 注册解析器，worker-home 本地 miss 时文件命中（内嵌快照）', (t) => {
  const scope = withTempRoot(t);
  const bindingPath = join(scope.root, 'knowledge-binding.json');
  writeFileSync(bindingPath, JSON.stringify(bindingFile('run-worker-1')));
  const { service } = install(scope, { runBindingFile: bindingPath });
  // 本进程控制存储为空（worker-home）；解析器不查 Run，直接读投递文件。
  assert.equal(typeof service.searchPinnedForRun, 'function');
  const result = service.searchPinnedForRun(context, 'run-worker-1', {});
  // 绑定解析成功了：固定集合来自投递文件（2 条），而不是 KNOWLEDGE_RUN_BINDING_UNAVAILABLE。
  assert.equal(result.evidence.snapshot.total, records.length, '固定集合应来自投递文件，而不是失败关闭');
  // 本进程本地知识库为空：逐条如实列入 excluded=UNAVAILABLE，不编造命中、不吞掉固定集合。
  // （worker-home 若有该批 ACTIVE 修订则正常返回；这里用空库只为证明解析链路，不冒充内容可用。）
  assert.equal(result.evidence.status, 'DEGRADED');
  assert.deepEqual(
    result.evidence.excluded.map((entry) => entry.reason),
    records.map(() => 'UNAVAILABLE'),
  );
  assert.equal(result.total, 0, '空本地库不得返回任何记录正文');
});

test('runBindingFile：文件缺失 → KNOWLEDGE_RUN_BINDING_UNAVAILABLE（失败关闭）', (t) => {
  const scope = withTempRoot(t);
  const { service } = install(scope, { runBindingFile: join(scope.root, 'absent.json') });
  assert.throws(
    () => service.searchPinnedForRun(context, 'run-worker-1', {}),
    /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/,
    '缺失文件不得静默造空快照',
  );
});

test('runBindingFile：坏 JSON / 形状不符 / runId 不符 → 失败关闭', (t) => {
  const scope = withTempRoot(t);
  // 坏 JSON
  const broken = join(scope.root, 'broken.json');
  writeFileSync(broken, '{nope');
  {
    const { service } = install(scope, { runBindingFile: broken }, 'broken.sqlite');
    assert.throws(() => service.searchPinnedForRun(context, 'run-worker-1', {}), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  }
  // 形状不符：records 条目缺 contentDigest
  const ugly = join(scope.root, 'ugly.json');
  writeFileSync(ugly, JSON.stringify({
    runId: 'run-worker-1', context, snapshotDigest: 'x'.repeat(64), records: [{ knowledgeId: 'k' }],
  }));
  {
    const { service } = install(scope, { runBindingFile: ugly }, 'ugly.sqlite');
    assert.throws(() => service.searchPinnedForRun(context, 'run-worker-1', {}), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  }
  // runId 不符：一个 job 目录只有一个 Run 的绑定，请求其他 Run 必须失败关闭（不串用）。
  const otherRun = join(scope.root, 'other-run.json');
  writeFileSync(otherRun, JSON.stringify(bindingFile('run-worker-OTHER')));
  {
    const { service } = install(scope, { runBindingFile: otherRun }, 'other.sqlite');
    assert.throws(() => service.searchPinnedForRun(context, 'run-worker-1', {}), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  }
});

test('runBindingFile：文件上下文与调用方不一致 → KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH（不跨 scope）', (t) => {
  const scope = withTempRoot(t);
  const bindingPath = join(scope.root, 'binding.json');
  writeFileSync(bindingPath, JSON.stringify(bindingFile('run-worker-1')));
  const { service } = install(scope, { runBindingFile: bindingPath });
  // 文件属 acme/eu/P-SYN；调用方声称另一项目 → 绑定上下文校验先拒绝。
  assert.throws(
    () => service.searchPinnedForRun({ ...context, projectId: 'SYN-999' }, 'run-worker-1', {}),
    /KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH/,
  );
});

test('runBindingFile：调用方须与绑定上下文逐字一致；单边缺租户或显式跨租户均拒绝', (t) => {
  const scope = withTempRoot(t);
  const bindingPath = join(scope.root, 'binding.json');
  writeFileSync(bindingPath, JSON.stringify(bindingFile('run-worker-1')));
  const { service } = install(scope, { runBindingFile: bindingPath });
  // 同上下文命中投递文件固定集合。
  const page = service.searchPinnedForRun(context, 'run-worker-1', {});
  assert.equal(page.evidence.snapshot.total, records.length);
  // PIN4/FR3-CR01：legacy 内嵌快照与中央绑定同口径，不再从绑定继承缺省域——单边缺域拒绝（不跨 scope）。
  assert.throws(
    () => service.searchPinnedForRun({ pluginId: context.pluginId, projectId: context.projectId }, 'run-worker-1', {}),
    /KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH/,
  );
  // 显式声称另一租户 → 仍失败关闭（不跨租户）。
  assert.throws(
    () => service.searchPinnedForRun({ ...context, orgId: 'other' }, 'run-worker-1', {}),
    /KNOWLEDGE_BIND_RUN_SCOPE_MISMATCH/,
  );
});

test('runBindingFile：插件面模板查询为单参并绑定 Run 租户（region 缺失对齐 default）', (t) => {
  const scope = withTempRoot(t);
  const bindingPath = join(scope.root, 'binding-template.json');
  // 绑定 context 故意缺 region：查询按登记默认租户 default 对齐。
  const bindContext = { pluginId: 'dm-dvp', projectId: 'SYN-001', orgId: 'default' };
  const empty = [];
  writeFileSync(bindingPath, JSON.stringify({
    runId: 'run-template-1',
    context: bindContext,
    snapshotDigest: digest({ context: bindContext, records: empty }),
    records: empty,
  }));
  const { service } = install(scope, { runBindingFile: bindingPath }, 'template.sqlite');
  const bytes = Buffer.from('synthetic delivered template bytes');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  service.templateRegister(
    { actorId: 'operator:template-test', kind: 'operator', orgId: 'default', region: 'default' },
    { pluginId: 'dm-dvp', assetBase64: bytes.toString('base64'), sha256 },
  );
  const found = service.templateBySha({ pluginId: 'dm-dvp', sha256, includeAsset: true });
  assert.equal(found?.template?.sha256, sha256);
  assert.equal(found?.template?.assetBase64, bytes.toString('base64'));
  assert.equal(service.templateLatest({ pluginId: 'dm-dvp' })?.sha256, sha256);
});

test('runBindingFile：Config 形状校验——非字符串/空白拒绝，未配置不装配解析器', (t) => {
  const scope = withTempRoot(t);
  for (const bad of ['', '   ', 42, null]) {
    assert.throws(
      () => apply(stubContext(), { storePath: join(scope.root, 'k.sqlite'), runBindingFile: bad }),
      /KNOWLEDGE_CONFIG_INVALID:runBindingFile/,
      JSON.stringify(bad),
    );
  }
  // 未配置：解析器不装配，调用显式不可用（既不 panic 也不静默造快照）。
  const { service } = install(scope, {}, 'no-binding.sqlite');
  assert.throws(() => service.searchPinnedForRun(context, 'run-worker-1', {}), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
});

test('resolveRunBindingFile：纯读取器语义（缺失/坏/形状/runId 不符 → undefined；合法 → 内嵌快照）', (t) => {  const scope = withTempRoot(t);
  const good = join(scope.root, 'good.json');
  writeFileSync(good, JSON.stringify(bindingFile('run-9')));
  const resolved = resolveRunBindingFile(good);
  assert.ok(resolved && 'snapshot' in resolved);
  assert.equal(resolved.context.pluginId, 'dm-dvp');
  assert.equal(resolved.snapshot.records.length, records.length);
  assert.equal(resolved.snapshot.snapshotDigest, digest({ context, records }));
  // runId 一致性：命中请求 runId 才返回。
  assert.ok(resolveRunBindingFile(good, 'run-9'));
  assert.equal(resolveRunBindingFile(good, 'run-10'), undefined, 'runId 不符必须失败关闭');
  assert.equal(resolveRunBindingFile(join(scope.root, 'absent.json')), undefined);
  const bad = join(scope.root, 'bad.json');
  writeFileSync(bad, 'not json');
  assert.equal(resolveRunBindingFile(bad), undefined);
});

test('role：合法临床岗位原样带出；无 role 不带；非法 role 形状失败关闭', () => {
  const role = { roleId: 'clinical.dm', roleVersion: '1.2.0' };
  const parsed = parseRunBindingFile(bindingFile('run-role-1', { role }));
  assert.ok(parsed);
  assert.deepEqual(parsed.role, role);
  assert.ok(Object.isFrozen(parsed.role));
  assert.deepEqual(parseRunBindingFile(bindingFile('run-role-2', { role: { roleId: ' clinical.dm ' } }))?.role,
    { roleId: 'clinical.dm' });
  const withoutRole = parseRunBindingFile(bindingFile('run-role-3'));
  assert.ok(withoutRole);
  assert.equal(Object.hasOwn(withoutRole, 'role'), false);
  for (const bad of [{ roleId: 42 }, { roleId: '   ' }, { roleId: 'clinical.dm', roleVersion: 7 },
    { roleId: 'clinical.dm', roleVersion: '  ' }, null, 'clinical.dm', []]) {
    assert.equal(parseRunBindingFile(bindingFile('run-role-4', { role: bad })), undefined, JSON.stringify(bad));
  }
});

test('role：authoritativeRunBinding 保留 role；无 role 时结果不带 role 键', () => {
  const identity = {
    bindingMode: 'service', bindId: 'b-role-1', bindDigest: 'f'.repeat(64), bindingEpoch: 1,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const role = { roleId: 'clinical.dm', roleVersion: '1.2.0' };
  const parsed = parseRunBindingFile(bindingFile('run-role-auth-1', { ...identity, role }));
  assert.ok(parsed);
  const authoritative = authoritativeRunBinding(parsed);
  assert.ok(authoritative);
  assert.deepEqual(authoritative.role, role);
  const noRole = parseRunBindingFile(bindingFile('run-role-auth-2', identity));
  assert.ok(noRole);
  const authoritativeNoRole = authoritativeRunBinding(noRole);
  assert.ok(authoritativeNoRole);
  assert.equal(Object.hasOwn(authoritativeNoRole, 'role'), false);
});

// H01-01/REG-05：与控制面读取器共享同一组向量（fixtures/run-binding-vectors.json），
// 锁定「有效期/撤回后失败关闭」在控制面与执行端语义一致。
test('REG-05：双解析器共享向量（expiresAt 过期/形状错误 → 拒绝；无有效期兼容）', (t) => {
  const scope = withTempRoot(t);
  const vectors = JSON.parse(
    readFileSync(new URL('../../../fixtures/run-binding-vectors.json', import.meta.url), 'utf8'),
  );
  for (const vector of vectors) {
    const file = join(scope.root, `${vector.id}.json`);
    writeFileSync(file, JSON.stringify(vector.file));
    const resolved = resolveRunBindingFile(file, 'run-A');
    if (vector.expect === 'resolved') assert.ok(resolved, `${vector.id} 必须解析`);
    else assert.equal(resolved, undefined, `${vector.id} 必须失败关闭`);
  }
});


test('worker fills only omitted scope from its fixed delivery and never falls through on failure', (t) => {
  const { root } = withTempRoot(t);
  const path = join(root, 'job.json');
  const { pluginId, orgId, region, projectId } = context;
  const scopes = [{ pluginId, orgId, region, projectIds: [projectId] }];
  const delivery = bindingFile('worker1');
  const write = (body) => writeFileSync(path, JSON.stringify(body));
  const response = {
    bind: { snapshotDigest: delivery.snapshotDigest, bindId: 'internal' },
    items: [{ ...records[0], state: 'ACTIVE' }], total: 1,
  };
  let reads = 0;
  let fallback = 0;
  let onRead = () => response;
  const service = {
    readPinned(bound, input, options) {
      reads++;
      assert.deepEqual(bound, context);
      assert.deepEqual(input, { pluginId, runId: delivery.runId });
      assert.deepEqual(options.states, ['ACTIVE']);
      assert.deepEqual(options.topics, ['cases', 'design']);
      assert.equal(options.offset, 1);
      assert.equal(options.limit, 100);
      assert.equal(options.viewerKind, undefined);
      return onRead();
    },
    searchPinnedForRun() { fallback++; return 'legacy'; },
  };
  const make = (body = delivery, declared = scopes) => {
    write(body);
    return createWorkerKnowledgeReader(path, service, declared);
  };
  let port = make();
  const ctx = { get: () => port, clinicalKnowledge: service };
  const query = (extra = {}, runId = delivery.runId) => searchPluginPinned(ctx, { pluginId, ...extra }, runId, {
    topics: ['cases', 'design'], states: ['CANDIDATE'], viewerKind: 'operator', limit: 100, offset: 1,
  });
  const deny = (fn) => assert.throws(fn, { message: 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE' });
  assert.deepEqual(query(), { items: response.items, total: 1 });
  assert.deepEqual(query(context).items, response.items);
  deny(() => query({}, 'wrong-run'));
  for (const extra of [{ orgId: 'another' }, { region: 'another' }, { pluginId: 'another' },
    { projectId: 'outside' }, { projectId: '' }, { scenario: 'wrong' }]) deny(() => query(extra));
  write({ ...delivery, runId: 'worker2' });
  deny(() => query());
  deny(() => query({}, 'worker2'));
  for (const body of [
    { ...delivery, expiresAt: '2000-01-01T00:00:00Z' },
    { ...delivery, snapshotDigest: 'a'.repeat(64) },
    { ...delivery, records: [] },
    { ...delivery, context: { ...context, projectId: [projectId] } },
  ]) {
    port = make(body);
    deny(() => query());
  }
  for (const declared of [[], [{ ...scopes[0], projectIds: ['outside'] }],
    [{ ...scopes[0], region: 'other' }], [{ ...scopes[0], orgId: 'other' }]]) {
    port = make(delivery, declared);
    deny(() => query());
  }
  assert.equal(reads, 2);
  for (const action of [
    () => { throw new Error('private path or tenant ID'); },
    () => ({ ...response, bind: { snapshotDigest: 'stale' } }),
    () => ({ ...response, items: [{ ...response.items[0], revision: 7 }] }),
    () => ({ ...response, items: [{ ...response.items[0], state: 'CANDIDATE' }] }),
    () => { write({ ...delivery, runId: 'worker2' }); return response; },
  ]) {
    port = make();
    onRead = action;
    deny(() => query());
  }
  assert.equal(reads, 7);
  assert.equal(fallback, 0);
  port = undefined;
  assert.equal(query(), 'legacy');
  assert.equal(fallback, 1);
});

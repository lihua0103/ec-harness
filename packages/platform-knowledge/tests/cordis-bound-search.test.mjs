/** cordis platform_knowledge_search 绑定 Run 分流：配置 runBindingFile 且只查 ACTIVE 时走绑定快照
 *  （写 knowledge_retrieval_calls 采用账），含 CANDIDATE 或无绑定保持原活库路径；绑定失败不回落活库。
 *  全部合成夹具（临时存储、合成绑定文件与安全目录种子），不读真实知识库或临床资料。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/cordis.ts';
import { digest } from '../src/schema.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const pluginId = 'demo';
const orgId = 'acme';
const region = 'eu';
const projectId = 'P-1';
const context = { pluginId, orgId, region, projectId };
const writeContext = { pluginId, orgId, region };
const validator = { actorId: 'exec-1', kind: 'validator', orgId, region };

const refOf = (record) => ({
  knowledgeId: record.knowledgeId,
  revision: record.revision,
  contentDigest: record.contentDigest,
});

const bindingFile = (runId, records, over = {}) => ({
  runId,
  context,
  snapshotDigest: digest({ context, records }),
  records,
  expiresAt: '2099-01-01T00:00:00.000Z',
  ...over,
});

const writeBinding = (path, body) => writeFileSync(path, JSON.stringify(body));

function setup(t, { binding, noBinding = false, reviewTools = false, root: reuseRoot } = {}) {
  const root = reuseRoot ?? mkdtempSync(join(tmpdir(), 'pk-bound-search-'));
  const bindingPath = join(root, 'knowledge-binding.json');
  if (binding !== undefined) writeBinding(bindingPath, binding);
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  const provided = new Map([['clinicalKnowledgeSafetyChecker', safeChecker]]);
  const tools = new Map();
  const disposers = [];
  apply(
    {
      get: (name) => provided.get(name),
      provide: (name, value) => provided.set(name, value),
      tools: { register: (tool) => tools.set(tool.name, tool) },
      effect: (fn) => disposers.push(fn()),
    },
    {
      storePath: join(root, 'knowledge.sqlite'),
      reviewTools,
      ...(noBinding ? {} : { runBindingFile: bindingPath }),
      scopes: [{ pluginId, orgId, region, projectIds: [projectId] }],
    },
  );
  const service = provided.get('clinicalKnowledge');
  const dispose = () => {
    for (const disposer of disposers.splice(0).reverse()) {
      try { disposer(); } catch { /* 关闭失败不掩盖断言结果 */ }
    }
    try { service?.close?.(); } catch { /* 已由 effect 关闭时忽略 */ }
  };
  t.after(() => {
    dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, bindingPath, service, tools, provided, dispose };
}

const activate = async (service, knowledgeId, name = 'generic') => {
  const record = service.capture(writeContext, safeSeed(knowledgeId, name));
  const suiteId = `bound-search-${knowledgeId}`;
  const dispose = service.registerValidator(pluginId, {
    id: suiteId,
    version: '1.0.0',
    knowledgeIds: [knowledgeId],
    coverage: [{ knowledgeId, candidateDigest: record.contentDigest, claims: [...record.claims] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  try {
    const receipt = await service.validate(context, knowledgeId, record.revision, suiteId, validator);
    assert.equal(receipt.state, 'ACTIVE');
  } finally {
    dispose();
  }
  return record;
};

const spy = (target, method) => {
  const original = target[method].bind(target);
  const calls = [];
  target[method] = (...args) => {
    calls.push(args);
    return original(...args);
  };
  return { calls };
};

const callSearch = async (tools, args) =>
  JSON.parse(await tools.get('platform_knowledge_search').execute({ pluginId, ...args }, {}));

test('有绑定且只查 ACTIVE：走绑定 Run 路径并带 runId/pluginId，返回 bound/runId 与活库同形条目', async (t) => {
  const h = setup(t);
  const record = await activate(h.service, 'bound.active');
  writeBinding(h.bindingPath, bindingFile('run-bound-1', [refOf(record)]));
  const pinned = spy(h.service, 'searchPinnedForRun');
  const live = spy(h.service, 'search');
  const result = await callSearch(h.tools, { projectId, states: ['ACTIVE'], query: 'synthetic' });
  assert.equal(result.ok, undefined, JSON.stringify(result));
  assert.equal(result.bound, true);
  assert.equal(result.runId, 'run-bound-1');
  assert.equal(pinned.calls.length, 1, '必须走绑定 Run 检索路径');
  const [callContext, callRunId, callOptions] = pinned.calls[0];
  assert.equal(callRunId, 'run-bound-1');
  assert.equal(callContext.pluginId, pluginId);
  assert.deepEqual(callOptions.states, ['ACTIVE']);
  assert.equal(live.calls.length, 0, '绑定路径不得回落活库');
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].knowledgeId, record.knowledgeId);
  assert.equal(result.items[0].revision, record.revision);
  assert.equal(result.cards.length, 1);
  const livePage = h.service.search(context, { states: ['ACTIVE'] });
  assert.deepEqual(
    Object.keys(result.items[0]).sort(),
    Object.keys(livePage.items[0]).sort(),
    '绑定条目键集合应与活库一致',
  );
  for (const key of ['knowledgeId', 'revision', 'title', 'topics', 'state', 'contentDigest']) {
    assert.deepEqual(result.items[0][key], livePage.items[0][key], `条目键 ${key} 保持一致`);
  }
});

test('绑定路径检索写入 knowledge_retrieval_calls 采用账', async (t) => {
  // A01-01 r8：插件面隐藏 retrievalCalls，只读账经绑定上下文 retrievalContext().retrievalCalls；
  // 绑定 reader 要求投递文件在 worker 装配时即在场（固定绑定），故先激活记录、落绑定文件、再以同根装配。
  const prep = setup(t);
  const record = await activate(prep.service, 'bound.ledger');
  prep.dispose();
  const binding = bindingFile('run-ledger', [refOf(record)]);
  writeBinding(prep.bindingPath, binding);
  const h = setup(t, { root: prep.root, binding });
  const result = await callSearch(h.tools, { projectId, query: 'synthetic' });
  assert.equal(result.ok, undefined, JSON.stringify(result));
  assert.equal(result.bound, true);
  const retrievalContext = h.service.retrievalContext();
  assert.equal(retrievalContext.status, 'BOUND');
  assert.equal(retrievalContext.runId, 'run-ledger');
  const calls = await retrievalContext.retrievalCalls('run-ledger');
  assert.equal(calls.length, 1, '一次绑定检索落一条采用账');
  assert.equal(calls[0].runId, 'run-ledger');
  assert.equal(calls[0].query, 'synthetic');
  assert.deepEqual(calls[0].hits, [{ knowledgeId: record.knowledgeId, revision: record.revision }]);
});

test('有绑定且查 CANDIDATE 且有评审面：仍走活库路径', async (t) => {
  const h = setup(t, { reviewTools: true });
  const active = await activate(h.service, 'bound.active-for-candidate');
  writeBinding(h.bindingPath, bindingFile('run-candidate', [refOf(active)]));
  const candidate = h.service.capture(writeContext, safeSeed('bound.candidate'));
  const pinned = spy(h.service, 'searchPinnedForRun');
  const live = spy(h.service, 'search');
  const result = await callSearch(h.tools, { projectId, states: ['CANDIDATE'] });
  assert.equal(result.ok, undefined, JSON.stringify(result));
  assert.equal(result.bound, undefined);
  assert.equal(result.runId, undefined);
  assert.deepEqual(result.items.map((item) => item.knowledgeId), [candidate.knowledgeId]);
  assert.equal(live.calls.length, 1, '含候选应走活库');
  assert.equal(pinned.calls.length, 0, '含候选不得走绑定快照');
});

test('有绑定且查 CANDIDATE 且无评审面：仍被拒 KNOWLEDGE_REVIEW_SCOPE_REQUIRED', async (t) => {
  const h = setup(t);
  const record = await activate(h.service, 'bound.active-no-review');
  writeBinding(h.bindingPath, bindingFile('run-no-review', [refOf(record)]));
  const pinned = spy(h.service, 'searchPinnedForRun');
  const result = await callSearch(h.tools, { projectId, states: ['CANDIDATE'] });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'KNOWLEDGE_REVIEW_SCOPE_REQUIRED');
  assert.equal(pinned.calls.length, 0);
});

test('search 工具描述与 Run 绑定分流行为一致', (t) => {
  const h = setup(t, { noBinding: true });
  const description = h.tools.get('platform_knowledge_search').description;
  assert.equal(description.includes('非 Run 绑定'), false);
  assert.match(description, /只查 ACTIVE 走绑定快照/);
  assert.match(description, /其余（含候选或无绑定）走活库/);
});

test('无绑定：走活库且返回体 bound 不为 true', async (t) => {
  const h = setup(t, { noBinding: true });
  const record = await activate(h.service, 'bound.no-binding');
  const pinned = spy(h.service, 'searchPinnedForRun');
  const result = await callSearch(h.tools, { projectId, states: ['ACTIVE'] });
  assert.equal(result.ok, undefined, JSON.stringify(result));
  assert.notEqual(result.bound, true);
  assert.equal(result.bound, undefined);
  assert.equal(result.runId, undefined);
  assert.deepEqual(result.items.map((item) => item.knowledgeId), [record.knowledgeId]);
  assert.equal(pinned.calls.length, 0);
});

test('配置了绑定文件但文件不存在：报 KNOWLEDGE_RUN_BINDING_UNAVAILABLE 而非回落活库', async (t) => {
  const h = setup(t);
  await activate(h.service, 'bound.missing-file');
  const live = spy(h.service, 'search');
  const result = await callSearch(h.tools, { projectId, states: ['ACTIVE'] });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
  assert.equal(result.items, undefined);
  assert.equal(result.bound, undefined);
  assert.equal(live.calls.length, 0, '绑定不可用时不得回落活库');
});

test('topic / query 原样传给绑定路径并按其过滤', async (t) => {
  const prep = setup(t);
  const generic = await activate(prep.service, 'bound.topic-generic', 'generic');
  const faceted = await activate(prep.service, 'bound.topic-faceted', 'faceted');
  prep.dispose();
  const binding = bindingFile('run-topic', [refOf(generic), refOf(faceted)]);
  writeBinding(prep.bindingPath, binding);
  const h = setup(t, { root: prep.root, binding });
  const pinned = spy(h.service, 'searchPinnedForRun');
  const result = await callSearch(h.tools, {
    projectId,
    states: ['ACTIVE'],
    query: 'synthetic facet',
    topic: 'synthetic.facet',
  });
  assert.equal(result.ok, undefined, JSON.stringify(result));
  assert.equal(result.bound, true);
  assert.equal(pinned.calls.length, 1);
  const options = pinned.calls[0][2];
  assert.equal(options.query, 'synthetic facet');
  assert.deepEqual(options.topics, ['synthetic.facet']);
  assert.deepEqual(result.items.map((item) => item.knowledgeId), [faceted.knowledgeId]);
  const [call] = await h.service.retrievalContext().retrievalCalls('run-topic');
  assert.equal(call.query, 'synthetic facet');
});

test('绑定过期：错误码与 dm_dvp_methods 绑定缺失一致（KNOWLEDGE_RUN_BINDING_UNAVAILABLE）', async (t) => {
  const h = setup(t);
  const record = await activate(h.service, 'bound.expired');
  writeBinding(
    h.bindingPath,
    bindingFile('run-expired', [refOf(record)], { expiresAt: '2000-01-01T00:00:00.000Z' }),
  );
  const live = spy(h.service, 'search');
  const result = await callSearch(h.tools, { projectId, states: ['ACTIVE'] });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
  assert.equal(result.items, undefined);
  assert.equal(live.calls.length, 0, '绑定过期不得回落活库');
});

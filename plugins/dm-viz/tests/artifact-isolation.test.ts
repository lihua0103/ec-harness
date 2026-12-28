import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import Tools, { type ToolExecutionInput, type ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import * as Plugin from '../src/index.js';
import { RbqmClient } from '@ec-clinical/platform-viz';
import { createServer } from 'node:http';

interface SessionAgent { session: { id: string } }

async function withHost(check: (invoke: (name: string, args: unknown, agent: SessionAgent) => Promise<ToolExecutionResult>) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'p03-viz-'));
  const previous = process.env.DSH_HOME;
  const ctx = new Context();
  const prompt = { tools: () => () => {} } satisfies Pick<Context['systemPrompt'], 'tools'>;
  const skills = { register: () => () => {} } satisfies Pick<Context['skills'], 'register'>;
  const knowledge = {
    registerContribution: () => () => {},
    registerAgentManifest: () => () => {},
    importSeeds: () => ({ imported: 0, revised: 0, conflicts: [], digest: 'synthetic' }),
    unifiedPluginSearch: () => { throw new Error('unexpected knowledge access'); },
  } satisfies Pick<Context['clinicalKnowledge'], 'registerContribution' | 'registerAgentManifest' | 'importSeeds' | 'unifiedPluginSearch'>;
  try {
    process.env.DSH_HOME = home;
    ctx.provide('systemPrompt', prompt);
    await ctx.plugin(Tools);
    ctx.provide('skills', skills);
    ctx.provide('clinicalKnowledge', knowledge);
    const plugin = ctx.plugin(Plugin);
    await plugin;
    // alpha.4 resolves tool lookups through a mounted root; install the native one as the host does.
    ctx.tools.setRoot(new NativeToolRegistry());
    const pipeline = new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) });
    let sequence = 0;
    await check(async (name, args, agent) => {
      const prepared = await pipeline.prepare({
        callId: `p03-viz-${++sequence}` as ToolExecutionInput['callId'],
        name,
        arguments: args,
        signal: new AbortController().signal,
        agent: agent as unknown as NonNullable<ToolExecutionInput['agent']>,
      });
      const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared;
      return pipeline.complete(prepared.exec, outcome);
    });
    await plugin.dispose();
  } finally {
    try { await ctx.fiber.dispose(); } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
      await rm(home, { recursive: true, force: true });
    }
  }
}

function value(result: ToolExecutionResult): Record<string, unknown> {
  assert.equal(result.isError, false);
  assert.equal(typeof result.value, 'object');
  return result.value as Record<string, unknown>;
}

async function prepare(invoke: (name: string, args: unknown, agent: SessionAgent) => Promise<ToolExecutionResult>, agent: SessionAgent, canary: string): Promise<void> {
  value(await invoke('dm_viz_define_dataset', {
    id: 'shared-dataset', name: 'Shared', columnsJson: JSON.stringify([{ key: 'site', label: 'Site', type: 'text' }, { key: 'pages', label: 'Pages', type: 'number' }]),
    rowsJson: JSON.stringify([[canary, 1]]),
  }, agent));
  value(await invoke('dm_viz_build', {
    specsJson: JSON.stringify([{ id: 'shared-chart', title: canary, mode: 'data', type: 'bar', datasetId: 'shared-dataset', slots: { category: 'site', values: [{ column: 'pages' }] } }]),
    layoutJson: JSON.stringify({ pageId: 'shared-page', columns: 24, rowHeight: 36, items: [{ kind: 'chart', i: 'shared-item', specId: 'shared-chart', x: 0, y: 0, w: 12, h: 6 }] }),
  }, agent));
}

test('P03: identical page IDs in two host sessions never overwrite or cross content', async () => {
  await withHost(async invoke => {
    const agentA = { session: { id: 'A' } };
    const agentB = { session: { id: 'B' } };
    await prepare(invoke, agentA, 'SESSION_A_CANARY');
    await prepare(invoke, agentB, 'SESSION_B_CANARY');
    const [renderedA, renderedB] = await Promise.all([
      invoke('dm_viz_render', { pageId: 'shared-page' }, agentA),
      invoke('dm_viz_render', { pageId: 'shared-page' }, agentB),
    ]);
    const pathA = String(value(renderedA).path);
    const pathB = String(value(renderedB).path);
    assert.notEqual(pathA, pathB);
    const [contentA, contentB] = await Promise.all([readFile(pathA, 'utf8'), readFile(pathB, 'utf8')]);
    assert.match(contentA, /SESSION_A_CANARY/);
    assert.doesNotMatch(contentA, /SESSION_B_CANARY/);
    assert.match(contentB, /SESSION_B_CANARY/);
    assert.doesNotMatch(contentB, /SESSION_A_CANARY/);

    const rerenderedA = value(await invoke('dm_viz_render', { pageId: 'shared-page' }, agentA));
    const rerenderedPathA = String(rerenderedA.path);
    assert.notEqual(rerenderedPathA, pathA);
    assert.equal(await readFile(pathA, 'utf8'), contentA, 'the prior immutable artifact must not be overwritten');
  });
});

test('P06: a failed dm_viz_build leaves every visible page fact unchanged', async () => {
  await withHost(async invoke => {
    const agent = { session: { id: 'transaction' } };
    await prepare(invoke, agent, 'BEFORE_FAILURE_CANARY');
    const before = value(await invoke('dm_viz_status', {}, agent));
    const failed = value(await invoke('dm_viz_build', {
      specsJson: JSON.stringify([{ id: 'shared-chart', title: 'must not commit', mode: 'data', type: 'bar', datasetId: 'shared-dataset', slots: { category: 'site', values: [{ column: 'pages' }] } }]),
      layoutJson: JSON.stringify({ pageId: 'shared-page', columns: 12, rowHeight: 36, items: [{ kind: 'chart', i: 'shared-item', specId: 'shared-chart', x: 0, y: 0, w: 12, h: 6 }] }),
    }, agent));
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'LAYOUT_INVALID');
    const after = value(await invoke('dm_viz_status', {}, agent));
    assert.deepEqual(after, before);
  });
});

test('RBQM checks deployment targets and rejects redirects before any data upload', async t => {
  const tested = ['NODE_ENV', 'RBQM_USER', 'RBQM_PASSWORD', 'DM_VIZ_RBQM_API_BASE', 'DM_VIZ_RBQM_UPLOAD_BASE', 'DM_VIZ_RBQM_ENV_ID'];
  const saved = tested.map(key => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, v] of saved) { if (v === undefined) delete process.env[key]; else process.env[key] = v; }
  });
  const hits: string[] = [];
  const local = createServer((req, res) => {
    hits.push(req.url ?? '');
    if (req.url === '/user/loginAccessKey') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: { data: { keyId: 'k', key: '0123456789abcdef', iv: 'abcdef0123456789' } } }));
    } else if (req.url === '/user/login') {
      res.writeHead(307, { location: '/redirected' });
      res.end();
    } else res.end('{}');
  });
  await new Promise<void>(resolve => local.listen(0, '127.0.0.1', resolve));
  t.after(() => { local.close(); });
  const address = local.address();
  assert.ok(address && typeof address === 'object');
  const apiBase = 'http://127.0.0.1:' + address.port;
  const args = { pageId: 'shared-page', apiBase, uploadBase: apiBase, envId: 'test' };
  await withHost(async invoke => {
    const agent = { session: { id: 'protected' } };
    await prepare(invoke, agent, 'synthetic');
    const apply = async (overrides = {}) => value(await invoke('dm_viz_rbqm_apply', { ...args, ...overrides }, agent));
    Object.assign(process.env, { NODE_ENV: 'production', RBQM_USER: 'synthetic', RBQM_PASSWORD: 'synthetic',
      DM_VIZ_RBQM_API_BASE: apiBase, DM_VIZ_RBQM_UPLOAD_BASE: apiBase, DM_VIZ_RBQM_ENV_ID: 'test' });
    assert.equal((await apply()).code, 'RBQM_TARGET_DENIED');
    process.env.NODE_ENV = 'test';
    for (const changed of [{ envId: 'other' }, { apiBase: apiBase + '/other' }, { uploadBase: apiBase + '/other' }]) {
      assert.equal((await apply(changed)).code, 'RBQM_TARGET_DENIED');
    }
    delete process.env.DM_VIZ_RBQM_API_BASE;
    assert.equal((await apply()).code, 'RBQM_TARGET_DENIED');
    process.env.DM_VIZ_RBQM_API_BASE = apiBase;
    assert.deepEqual(hits, []);
    assert.equal((await apply()).code, 'RBQM_APPLY_FAILED');
    assert.deepEqual(hits, ['/user/loginAccessKey', '/user/login']);
    // 以下仅用本地替身核验批准的生产配置与部分失败分支，不连接外部系统。
    process.env.NODE_ENV = 'production';
    const trusted = 'https://synthetic.invalid';
    process.env.DM_VIZ_RBQM_API_BASE = trusted;
    process.env.DM_VIZ_RBQM_UPLOAD_BASE = trusted;
    const target = { apiBase: trusted, uploadBase: trusted };
    const client = RbqmClient.prototype;
    t.mock.method(client, 'login', async () => {});
    t.mock.method(client, 'enterEnvironment', async () => {});
    t.mock.method(client, 'ensureDataset', async () => ({ tableId: '1', tableName: 'T', columns: {} }));
    t.mock.method(client, 'saveType', async () => ({ rowId: 1, typeCode: 2 }));
    let configError = false;
    t.mock.method(client, 'saveConfig', async (name: string) => {
      if (configError && name === 'VIZ second-chart') throw Error('private synthetic diagnostic');
      return 3;
    });
    let layouts = 0;
    t.mock.method(client, 'saveLayout', async () => { layouts++; });
    const success = await apply(target);
    assert.equal(success.ok, true);
    assert.equal(success.layoutSaved, true);
    assert.equal(layouts, 1);
    const chartIds = ['shared-chart', 'second-chart'];
    const built = value(await invoke('dm_viz_build', {
      specsJson: JSON.stringify(chartIds.map(id => ({
        id, title: id, mode: 'data', type: 'bar', datasetId: 'shared-dataset',
        slots: { category: 'site', values: [{ column: 'pages' }] },
      }))),
      layoutJson: JSON.stringify({
        pageId: 'shared-page', columns: 24, rowHeight: 36,
        items: chartIds.map((specId, i) => ({ kind: 'chart', i: specId, specId, x: i * 12, y: 0, w: 12, h: 6 })),
      }),
    }, agent));
    assert.equal(built.ok, true);
    configError = true;
    const failed = await apply(target);
    assert.equal(failed.applied, 1);
    assert.equal(failed.ok, false);
    assert.equal(failed.failed, 1);
    assert.equal(failed.layoutSaved, false);
    assert.equal(layouts, 1);
    assert.ok(!JSON.stringify(failed).includes('private synthetic diagnostic'));
  });
});

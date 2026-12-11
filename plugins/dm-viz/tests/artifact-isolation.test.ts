import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import Tools, { type ToolExecutionInput, type ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import * as Plugin from '../src/index.js';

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
    search: () => { throw new Error('unexpected knowledge access'); },
  } satisfies Pick<Context['clinicalKnowledge'], 'registerContribution' | 'registerAgentManifest' | 'importSeeds' | 'search'>;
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

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import Tools, { type ToolExecutionInput, type ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import * as Plugin from '../src/index.js';
import { buildPtLiveModel } from '../src/participant-page.js';
import { verifyDelivery } from '@ec-clinical/platform-viz';

interface SessionAgent { session: { id: string } }

async function withHost(check: (invoke: (name: string, args: unknown, agent: SessionAgent) => Promise<ToolExecutionResult>) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'p03-participants-'));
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
        callId: `p03-participants-${++sequence}` as ToolExecutionInput['callId'],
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

test('P03: Participants sessions using the fixed page ID receive separate immutable artifacts', async () => {
  await withHost(async invoke => {
    const agentA = { session: { id: 'A' } };
    const agentB = { session: { id: 'B' } };
    value(await invoke('pt_viz_build', { mode: 'fixture' }, agentA));
    value(await invoke('pt_viz_build', { mode: 'fixture' }, agentB));
    const [renderedA, renderedB] = await Promise.all([
      invoke('pt_viz_render', {}, agentA),
      invoke('pt_viz_render', {}, agentB),
    ]);
    const pathA = String(value(renderedA).path);
    const pathB = String(value(renderedB).path);
    assert.notEqual(pathA, pathB);
    assert.match(pathA, /sessions[\\/][0-9a-f-]{36}[\\/]executions[\\/][0-9a-f-]{36}[\\/]/);
    assert.match(pathB, /sessions[\\/][0-9a-f-]{36}[\\/]executions[\\/][0-9a-f-]{36}[\\/]/);
    assert.notEqual(pathA.match(/sessions[\\/]([^\\/]+)/)?.[1], pathB.match(/sessions[\\/]([^\\/]+)/)?.[1]);
  });
});

// 合成对照只验证配对、验收、封存的状态约束。独立设计稿和浏览器渲染另验。
function designChartFixture() {
  return buildPtLiveModel().items.map((item, order) => ({
    order, id: item.i, card: item.i, title: item.i, option: item.option ?? {},
  }));
}

test('P05: the actual Participants page is sealed, hashed and tamper-evident', async () => {
  await withHost(async invoke => {
    const agent = { session: { id: 'delivery' } };
    value(await invoke('pt_viz_build', { mode: 'fixture' }, agent));
    const designJson = JSON.stringify(designChartFixture());
    const { pairs } = value(await invoke('pt_viz_design_pair', { designJson }, agent));
    const report = value(await invoke('pt_viz_verify', { pairsJson: JSON.stringify(pairs) }, agent));
    assert.equal(report.result, 'pass');
    const delivered = value(await invoke('pt_viz_deliver', {}, agent));
    const manifest = delivered.manifest as {
      primaryPage: string;
      files: Array<{ name: string; sha256: string; bytes: number }>;
    };
    assert.equal(manifest.primaryPage, 'participants.html');
    assert.ok(manifest.files.some(file => file.name === 'participants.html'));
    assert.ok(manifest.files.some(file => file.name === 'acceptance.json'));
    const pagePath = String(delivered.page);
    const directory = String(delivered.directory);
    assert.ok((await readFile(pagePath, 'utf8')).length > 0);
    assert.equal((await verifyDelivery(directory)).primaryPage, 'participants.html');
    await writeFile(pagePath, 'tampered after sealing');
    await assert.rejects(verifyDelivery(directory), /DELIVERY_DIGEST_MISMATCH/);
  });
});

test('Participants rejects absent, self-declared, changed, incomplete, conflicting and stale acceptance', async () => {
  await withHost(async invoke => {
    const agent = { session: { id: 'strict' } };
    const run = async (name: string, args: unknown = {}) => value(await invoke(name, args, agent));
    const deny = async (args: unknown = {}) => assert.equal((await run('pt_viz_deliver', args)).code, 'DELIVERY_ACCEPTANCE_REQUIRED');
    const build = () => run('pt_viz_build', { mode: 'fixture' });
    const design = designChartFixture();
    const pair = async (charts = design) => (await run('pt_viz_design_pair', { designJson: JSON.stringify(charts) })).pairs as Record<string, unknown>[];
    const verify = (pairs: unknown) => run('pt_viz_verify', { pairsJson: JSON.stringify(pairs) });
    await build();
    await deny();
    assert.equal((await run('pt_viz_verify')).result, 'fail');
    const pending = await pair(design.slice(1));
    assert.equal((await verify(pending)).result, 'fail');
    await deny();
    const diff = await pair(design.map((chart, i) => i === 0 ? { ...chart, option: { series: [] } } : chart));
    assert.ok(diff.some(item => item.verdict === 'diff'));
    assert.equal((await verify(diff)).result, 'fail');
    await deny();
    const pairs = await pair();
    assert.equal(pairs.length, 18);
    await deny({ pairsJson: JSON.stringify(pairs) });
    assert.equal((await verify([...pairs.slice(1), pairs[1]])).result, 'fail');
    const report = await verify(pairs);
    assert.equal(report.result, 'pass');
    await deny({ pairsJson: JSON.stringify(diff) });
    await writeFile(String(report.path), '{}');
    await deny();
    assert.equal((await verify(pairs)).result, 'pass');
    await build();
    await deny();
    assert.equal((await verify(pairs)).result, 'fail');
    await deny();
  });
});

import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import Tools, { type ToolExecutionInput, type ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import * as Plugin from '../src/index.js';

// D2: parseJson failure surfaces must not echo raw input. Real plugin definitions and the
// public host pipeline; only the unused prompt/skill dependencies and the knowledge boundary
// are fixtures — neither plugin execute/run nor the pipeline's error handling is replaced.
const secret = 'ZZSECRETZZ';
const fragment = 'PII_INPUT_FRAGMENT';

async function withHost(
  check: (
    invoke: (name: string, args: unknown) => Promise<ToolExecutionResult>,
    invokeUnscoped: (name: string, args: unknown) => Promise<ToolExecutionResult>,
  ) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'd2-participants-'));
  const previousHome = process.env.DSH_HOME;
  const ctx = new Context();
  // Deliberate synthetic identity: host uses it as scope key; plugin uses only
  // agent.session as Map key. No model, real user session or Agent lifecycle claim.
  const agent = Object.freeze({ session: Object.freeze({}) }) as unknown as NonNullable<ToolExecutionInput['agent']>;
  const prompt = { tools: () => () => {} } satisfies Pick<Context['systemPrompt'], 'tools'>;
  const skills = { register: () => () => {} } satisfies Pick<Context['skills'], 'register'>;
  const knowledge = {
    registerContribution: () => () => {},
    registerAgentManifest: () => () => {},
    importSeeds: () => ({ imported: 0, revised: 0, conflicts: [], digest: 'synthetic-seed-fixture' }),
    unifiedPluginSearch: (): never => { throw new Error('unexpected knowledge access'); },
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
    assert.ok(ctx.tools.get('pt_viz_methods'), 'the actual plugin must be mounted');
    assert.ok(ctx.tools.get('pt_viz_status'));
    const pipeline = new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) });
    let sequence = 0;
    const runThrough = async (name: string, args: unknown, scoped: boolean): Promise<ToolExecutionResult> => {
      // Opaque branded correlation ID only; no fabricated execution/agent/service cast.
      const callId = `d2-participants-${++sequence}` as ToolExecutionInput['callId'];
      const input: ToolExecutionInput = { callId, name, arguments: args, signal: new AbortController().signal };
      const prepared = await pipeline.prepare(scoped ? { ...input, agent } : input);
      const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared;
      return pipeline.complete(prepared.exec, outcome);
    };
    await check(
      async (name, args) => runThrough(name, args, true),
      async (name, args) => runThrough(name, args, false),
    );
    await plugin.dispose();
    assert.equal(ctx.tools.get('pt_viz_methods'), undefined);
  } finally {
    try { await ctx.fiber.dispose(); } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      await rm(home, { recursive: true, force: true }); // own temporary tree only
    }
  }
}

function value(result: ToolExecutionResult): Record<string, unknown> {
  assert.equal(result.isError, false);
  assert.equal(result.error, undefined);
  assert.equal(typeof result.value, 'object');
  return result.value as Record<string, unknown>;
}

test('D2: pt_viz_design_pair parse failure keeps the structured envelope free of raw input', async () => {
  await withHost(async (invoke) => {
    assert.equal(value(await invoke('pt_viz_build', { mode: 'fixture' })).ok, true);
    // Unterminated JSON array: every character is attacker/user-controlled input.
    const designJson = `[{"designRef":"${secret}","label":"${fragment}"`;
    const result = await invoke('pt_viz_design_pair', { designJson });
    assert.deepEqual(value(result), {
      ok: false,
      code: 'DESIGN_JSON_INVALID',
      detail: `DESIGN_JSON_INVALID: invalid JSON (length=${designJson.length})`,
    });
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.value) }]);
    const serialized = JSON.stringify(result.value);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes(fragment), false);
    assert.equal(serialized.includes('designRef'), false, 'no other raw-input fragment may survive either');
  });
});

test('D2: no-detail VizError still renders message equal to its code', async () => {
  await withHost(async (_invoke, invokeUnscoped) => {
    // No Agent is valid for standalone pipeline calls; this tool requires one.
    const result = await invokeUnscoped('pt_viz_status', {});
    assert.deepEqual(value(result), {
      ok: false, code: 'LIVE_AGENT_REQUIRED', detail: 'LIVE_AGENT_REQUIRED',
    });
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.value) }]);
  });
});

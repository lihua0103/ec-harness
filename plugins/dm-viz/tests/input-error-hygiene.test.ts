import test from 'node:test';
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
  check: (invoke: (name: string, args: unknown, signal?: AbortSignal) => Promise<ToolExecutionResult>) => Promise<void>,
): Promise<void> {
  const ctx = new Context();
  const prompt = { tools: () => () => {} } satisfies Pick<Context['systemPrompt'], 'tools'>;
  const skills = { register: () => () => {} } satisfies Pick<Context['skills'], 'register'>;
  const knowledge = {
    registerContribution: () => () => {},
    registerAgentManifest: () => () => {},
    importSeeds: () => ({ imported: 0, revised: 0, conflicts: [], digest: 'synthetic-seed-fixture' }),
    unifiedPluginSearch: (): never => { throw new Error('unexpected knowledge access'); },
  } satisfies Pick<Context['clinicalKnowledge'], 'registerContribution' | 'registerAgentManifest' | 'importSeeds' | 'unifiedPluginSearch'>;
  try {
    ctx.provide('systemPrompt', prompt);
    await ctx.plugin(Tools);
    ctx.provide('skills', skills);
    ctx.provide('clinicalKnowledge', knowledge);
    const plugin = ctx.plugin(Plugin);
    await plugin;
    // alpha.4 resolves tool lookups through a mounted root; install the native one as the host does.
    ctx.tools.setRoot(new NativeToolRegistry());
    assert.ok(ctx.tools.get('dm_viz_methods'), 'the actual plugin must be mounted');
    assert.ok(ctx.tools.get('dm_viz_status'));
    const pipeline = new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) });
    let sequence = 0;
    await check(async (name, args, signal = new AbortController().signal) => {
      // Opaque branded correlation ID only; no fabricated execution/agent/service cast.
      const callId = `d2-viz-${++sequence}` as ToolExecutionInput['callId'];
      const prepared = await pipeline.prepare({ callId, name, arguments: args, signal });
      const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared;
      return pipeline.complete(prepared.exec, outcome);
    });
    await plugin.dispose();
    assert.equal(ctx.tools.get('dm_viz_methods'), undefined);
  } finally {
    await ctx.fiber.dispose();
  }
}

function value(result: ToolExecutionResult): Record<string, unknown> {
  assert.equal(result.isError, false);
  assert.equal(result.error, undefined);
  assert.equal(typeof result.value, 'object');
  return result.value as Record<string, unknown>;
}

test('D2: dm_viz_plan parse failure keeps the structured envelope free of raw input', async () => {
  await withHost(async (invoke) => {
    // Unterminated JSON array: every character is attacker/user-controlled input.
    const specsJson = `[{"id":"${secret}","title":"${fragment}","mode":"data"`;
    const result = await invoke('dm_viz_plan', { specsJson });
    // parseJson runs before storeOf, so no Agent is needed to reach this failure.
    assert.deepEqual(value(result), {
      ok: false,
      code: 'SPECS_JSON_INVALID',
      detail: `SPECS_JSON_INVALID: invalid JSON (length=${specsJson.length})`,
    });
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.value) }]);
    const serialized = JSON.stringify(result.value);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes(fragment), false);
    assert.equal(serialized.includes('mode'), false, 'no other raw-input fragment may survive either');
  });
});

test('D2: dm_viz_define_dataset parse failure never echoes raw input at the host boundary', async () => {
  await withHost(async (invoke) => {
    const columnsJson = `[{"key":"${secret}","label":"${fragment}","type":"text"`;
    const result = await invoke('dm_viz_define_dataset', { id: 'd2-ds', name: 'D2', columnsJson, rowsJson: '[]' });
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes(fragment), false);
    assert.equal(serialized.includes(columnsJson), false);
  });
});

test('D2: no-detail VizError still renders message equal to its code', async () => {
  await withHost(async (invoke) => {
    // No Agent is valid for standalone pipeline calls; this tool requires one.
    const result = await invoke('dm_viz_status', {});
    assert.deepEqual(value(result), {
      ok: false, code: 'LIVE_AGENT_REQUIRED', detail: 'LIVE_AGENT_REQUIRED',
    });
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.value) }]);
  });
});

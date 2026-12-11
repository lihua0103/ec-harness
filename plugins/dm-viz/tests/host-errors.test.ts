import test from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import Tools, { type ToolExecutionInput, type ToolExecutionResult } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import * as Plugin from '../src/index.js';

// P07: actual plugin definitions, Cordis registry and public host pipeline.
// Knowledge is an assembly/fault fixture only, NOT knowledge safety evidence.
// Only unused prompt/skill dependencies and the knowledge boundary are fixtures;
// neither plugin execute/run nor the pipeline's error handling is replaced.
const sensitive = 'P07_SYNTHETIC_SECRET';
const privatePath = 'D:/synthetic-private-study/participant-record.xlsx';
const diagnostic = `${sensitive}: EACCES open ${privatePath}`;

async function withHost(
  search: () => never,
  check: (invoke: (name: string, args: unknown, signal?: AbortSignal) => Promise<ToolExecutionResult>, home: string) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'p07-host-'));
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
    // H02-05/REG-06：受管消费必须 runId——方法工具只走 Run 固定快照，故障注入点随之改为 searchPinnedForRun。
    searchPinnedForRun: search,
  } satisfies Pick<Context['clinicalKnowledge'], 'registerContribution' | 'registerAgentManifest' | 'importSeeds' | 'searchPinnedForRun'>;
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
    assert.ok(ctx.tools.get('dm_viz_methods'), 'the actual plugin must be mounted');
    assert.ok(ctx.tools.get('dm_viz_status'));
    const pipeline = new ToolExecutionPipeline(ctx, { get: (name, scope) => ctx.tools.get(name, scope) });
    const observed: ToolExecutionResult[] = [];
    ctx.on('tools/result', (_exec, result) => { observed.push(result); });
    let sequence = 0;
    await check(async (name, args, signal = new AbortController().signal) => {
      const count = observed.length;
      // Opaque correlation ID; execution itself is created by the real pipeline.
      const callId = `p07-viz-${++sequence}` as ToolExecutionInput['callId'];
      const prepared = await pipeline.prepare({ callId, name, arguments: args, signal, agent });
      const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared;
      const result = await pipeline.complete(prepared.exec, outcome);
      assert.equal(observed.length, count + 1);
      assert.strictEqual(observed[count], result, 'assert the final host-observed outcome');
      assert.ok(Object.isFrozen(result));
      return result;
    }, home);
    await plugin.dispose();
    assert.equal(ctx.tools.get('dm_viz_methods'), undefined);
  } finally {
    try { await ctx.fiber.dispose(); } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      await rm(home, { recursive: true, force: true }); // own temporary tree only
    }
  }
}

function assertSanitizedFailure(result: ToolExecutionResult, message: string): void {
  assert.equal(result.isError, true);
  assert.equal(result.error?.message, message);
  assert.deepEqual(result.content, [{ type: 'text', text: `Error: ${message}` }]);
  assert.equal(Object.hasOwn(result, 'value'), false, 'failure must not retain a success value');
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(sensitive), false);
  assert.equal(serialized.includes(privatePath), false);
  assert.equal(serialized.includes('EACCES'), false);
}


for (const failure of [
  { label: 'unexpected Error', make: () => new Error(diagnostic, { cause: new Error(sensitive) }) },
  { label: 'non-Error thrown value', make: () => ({ message: diagnostic, secret: sensitive }) },
]) {
  test(`P07: dm_viz_methods ${failure.label} becomes sanitized isError`, async () => {
    let calls = 0;
    await withHost(() => { calls++; throw failure.make(); }, async (invoke) => {
      const result = await invoke('dm_viz_methods', { topic: 'pipeline', runId: 'run-p07' });
      assert.equal(calls, 1, 'failure must originate inside the real tool body');
      assertSanitizedFailure(result, 'VIZ_OPERATION_FAILED');
    });
  });
}

for (const kind of ['AbortError', 'ASK_ABORTED'] as const) {
  test(`P07: dm_viz_methods ${kind} during execution retains host cancellation identity`, async () => {
    const controller = new AbortController();
    let calls = 0;
    await withHost(() => {
      calls++;
      const error = kind === 'AbortError'
        ? Object.assign(new Error(diagnostic), { name: 'AbortError' })
        : Object.assign(new Error(diagnostic), { code: 'ASK_ABORTED' });
      controller.abort(error);
      throw error;
    }, async (invoke) => {
      const result = await invoke('dm_viz_methods', { topic: 'pipeline', runId: 'run-p07' }, controller.signal);
      assert.equal(calls, 1, 'do not merely test a host pre-dispatch cancellation');
      assertSanitizedFailure(result, 'VIZ_OPERATION_CANCELLED');
      assert.deepEqual(result.error?.info, { name: 'AbortError', code: 'ABORTED' });
    });
  });
}

test('P07: pre-cancelled dm_viz_methods never enters the dependency', async () => {
  let calls = 0;
  await withHost(() => { calls++; throw new Error(diagnostic); }, async (invoke) => {
    const result = await invoke('dm_viz_methods', { topic: 'pipeline', runId: 'run-p07' }, AbortSignal.abort(new Error(diagnostic)));
    assert.equal(calls, 0);
    assertSanitizedFailure(result, 'tool call aborted before dispatch');
    assert.deepEqual(result.error?.info, { name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' });
  });
});

// Contract baseline: upstream 9c2670d3bce5275e0d1610272958121af87787bb.
type Invoke = Parameters<Parameters<typeof withHost>[1]>[0];
async function windowsCommand(file: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', chunk => chunks.push(Buffer.from(chunk)));
    child.stderr.on('data', chunk => chunks.push(Buffer.from(chunk)));
    child.once('error', reject);
    child.once('close', code => resolve({ code: code ?? -1, stdout: Buffer.concat(chunks).toString('latin1') }));
  });
}

/** Deny writes only on an owned temporary directory and always provide a restore action. */
async function denyCurrentUserWrite(directory: string): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') throw new Error('ACL_DENY_UNSUPPORTED');
  const systemRoot = process.env.SystemRoot ?? 'C:/Windows';
  const identity = await windowsCommand(join(systemRoot, 'System32', 'whoami.exe'), ['/user']);
  const sid = identity.stdout.match(/S-1-\d+(?:-\d+)+/)?.[0];
  if (identity.code !== 0 || !sid) throw new Error('ACL_IDENTITY_UNAVAILABLE');
  const denied = await windowsCommand(join(systemRoot, 'System32', 'icacls.exe'), [directory, '/deny', `*${sid}:(W)`]);
  if (denied.code !== 0) throw new Error('ACL_DENY_UNAVAILABLE');
  let restored = false;
  return async () => {
    if (restored) return;
    const result = await windowsCommand(join(systemRoot, 'System32', 'icacls.exe'), [directory, '/remove:d', `*${sid}`]);
    if (result.code !== 0) throw new Error('ACL_RESTORE_FAILED');
    restored = true;
  };
}

const unusedSearch = (): never => { throw new Error('unexpected knowledge access'); };
function business(result: ToolExecutionResult): Record<string, unknown> {
  assert.equal(result.isError, false);
  assert.equal(result.error, undefined);
  assert.equal(typeof result.value, 'object');
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(result.value) }]);
  return result.value as Record<string, unknown>;
}
const pendingSpec = 'synthetic-chart';
const verifyArgs = { pageId: 'synthetic-page' };
async function build(invoke: Invoke): Promise<void> {
  const specs = [{ id: pendingSpec, title: 'Synthetic', type: 'bar', mode: 'baked', note: 'synthetic static fixture', option: {
    xAxis: { type: 'category', data: ['A'] }, yAxis: { type: 'value' }, series: [{ type: 'bar', data: [1] }],
  } }];
  const layout = { pageId: verifyArgs.pageId, columns: 24, rowHeight: 36, items: [
    { kind: 'chart', i: 'synthetic-item', specId: pendingSpec, x: 0, y: 0, w: 12, h: 8 },
  ] };
  assert.equal(business(await invoke('dm_viz_build', { specsJson: JSON.stringify(specs), layoutJson: JSON.stringify(layout) })).ok, true);
}

test('P07 host: real missing workbook I/O is sanitized isError', async () => {
  await withHost(unusedSearch, async (invoke, home) => {
    const path = join(home, `${sensitive}-missing.xlsx`);
    await assert.rejects(readFile(path), { code: 'ENOENT' });
    const result = await invoke('dm_viz_import_xlsx', { path, datasetId: 'synthetic' });
    assertSanitizedFailure(result, 'VIZ_PATH_NOT_FOUND');
    assert.equal(JSON.stringify(result).includes('ENOENT'), false);
  });
});

test('P07 host: real artifact mkdir failure (not permission simulation)', async () => {
  await withHost(unusedSearch, async (invoke, home) => {
    await build(invoke);
    const root = join(home, 'dm-viz');
    await writeFile(root, sensitive, { flag: 'wx' });
    await assert.rejects(mkdir(join(root, 'probe'), { recursive: true }));
    assertSanitizedFailure(await invoke('dm_viz_verify', verifyArgs), 'VIZ_OPERATION_FAILED');
    assert.equal(await readFile(root, 'utf8'), sensitive);
  });
});

test('P07 host: real permission-denied artifact write', async (t) => {
  await withHost(unusedSearch, async (invoke, home) => {
    await build(invoke);
    const root = join(home, 'dm-viz');
    await mkdir(root);
    let restore: (() => Promise<void>) | undefined;
    if (process.platform === 'win32') {
      try {
        restore = await denyCurrentUserWrite(root);
      } catch (error) {
        t.skip(`Windows deny-write ACL unavailable: ${error instanceof Error ? error.message : 'UNKNOWN'}`);
        return;
      }
    } else {
      await chmod(root, 0o500);
      restore = async () => { await chmod(root, 0o700); };
    }
    try {
      try {
        await mkdir(join(root, 'probe'));
        t.skip('Identity bypasses write denial; not permission evidence');
        return;
      } catch (error) {
        assert.ok(error instanceof Error && 'code' in error && (error.code === 'EACCES' || error.code === 'EPERM'));
      }
      assertSanitizedFailure(await invoke('dm_viz_verify', verifyArgs), 'VIZ_PERMISSION_DENIED');
    } finally { await restore(); }
  });
});

test('P07 host: legitimate pending acceptance is business output, not isError', async () => {
  await withHost(unusedSearch, async (invoke) => {
    await build(invoke);
    const pairs = [{ specId: pendingSpec, designRef: 'synthetic', renderRef: 'synthetic', verdict: 'pending', knownDiffs: [] }];
    const value = business(await invoke('dm_viz_verify', { ...verifyArgs, pairsJson: JSON.stringify(pairs) }));
    assert.equal(value.ok, true);
    assert.equal(value.result, 'fail');
    assert.deepEqual(value.pairs, pairs);
    assert.equal(typeof value.path, 'string');
    const persisted = JSON.parse(await readFile(String(value.path), 'utf8'));
    assert.equal(persisted.result, 'fail');
    assert.deepEqual(persisted.pairs, pairs);
  });
});

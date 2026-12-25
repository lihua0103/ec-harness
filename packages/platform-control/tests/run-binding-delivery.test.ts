/** (i) Run 知识绑定随单投递测试：dispatch 把绑定（只含标识与摘要）写进 job 目录并经 per-run
 *  patch 交给 worker 宿主；解析器文件回退失败关闭。worker-home 控制存储分离 → 执行端与对话
 *  路径同源解析。全部合成夹具。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunOutcome } from '../src/service.js';
import { DshProfileExecutor, type WorkerHarnessFactory } from '../src/worker.js';
import { knowledgeBindingArtifact, resolveRunBindingFile } from '../src/knowledge-binding.js';
import { parseRunBindingFile } from '@ec-clinical/platform-knowledge/run-binding-file';
import type { RunRecord } from '../src/store.js';
import { draft } from './helpers.js';

const operator = { actorId: 'session:binding-test', kind: 'operator' as const };

const syntheticKnowledge = (over: Record<string, unknown> = {}) => ({
  snapshotDigest: 'c'.repeat(64),
  total: 2,
  pluginId: 'dm-dvp',
  projectId: 'a5d2c33e-f7b8-4323-a7d9-a2a578f16113',
  boundAt: '2026-12-03T00:00:00.000Z',
  records: [
    { knowledgeId: 'k.one', revision: 1, contentDigest: 'a'.repeat(64) },
    { knowledgeId: 'k.two', revision: 3, contentDigest: 'b'.repeat(64) },
  ],
  ...over,
});

test('knowledgeBindingArtifact：绑定→文件形状+patch 引用路径；未绑定→undefined；OFF 臂空 records 照写', () => {
  const run = { runId: 'run-i-1', knowledge: syntheticKnowledge(), inputManifest: { artifacts: [], digest: 'd'.repeat(64) } } as unknown as Pick<RunRecord, 'runId' | 'knowledge' | 'inputManifest'>;
  const artifact = knowledgeBindingArtifact(run, 'D:\\job\\knowledge-binding.json');
  assert.ok(artifact);
  assert.equal(artifact.file.runId, 'run-i-1');
  assert.equal(artifact.file.context.pluginId, 'dm-dvp');
  assert.equal(artifact.file.snapshotDigest, 'c'.repeat(64));
  assert.equal(artifact.file.records.length, 2);
  assert.deepEqual(artifact.file.inputManifest, { artifacts: [], digest: 'd'.repeat(64) });
  assert.ok(artifact.patchYaml.includes('- id: ec-platform-knowledge'), 'patch 指向 worker profile 中真实存在的知识 bundle');
  assert.ok(artifact.patchYaml.includes('runBindingFile: "D:\\\\job\\\\knowledge-binding.json"'), 'Windows 路径安全转义');
  // 未绑定知识：不写文件不出 patch（绑定不可用是如实语义）。
  assert.equal(knowledgeBindingArtifact({ runId: 'run-i-2' } as Pick<RunRecord, 'runId'>, 'x.json'), undefined);
  // OFF 臂：records 恒空，文件照写、快照如实为空。
  const off = knowledgeBindingArtifact(
    { runId: 'run-i-3', knowledge: syntheticKnowledge({ records: [], snapshotDigest: '', total: 0, declaration: 'declared-none' }) } as unknown as Pick<RunRecord, 'runId' | 'knowledge'>,
    'off.json',
  );
  assert.ok(off && off.file.records.length === 0 && off.file.snapshotDigest === '');
});

test('knowledgeBindingArtifact：临床角色 run 带 role（roleId + roleVersion），非临床不带；非法 role 解析失败关闭', () => {
  const roleKnowledge = () => syntheticKnowledge({
    orgId: 'ORG', region: 'CN', bindingMode: 'service',
    bindId: 'b-role-1', bindDigest: 'f'.repeat(64), bindingEpoch: 1,
    validUntil: new Date(Date.now() + 60_000).toISOString(),
  });
  const roleRun = (roleId: string, version: string) => ({
    runId: 'run-role-1',
    knowledge: roleKnowledge(),
    clinicalRoleSelection: { roles: [{ id: roleId, version }] },
  }) as unknown as RunRecord;

  const clinical = roleRun('clinical.dm', '1.2.0');
  const artifact = knowledgeBindingArtifact(clinical, 'job.json');
  assert.ok(artifact);
  assert.deepEqual(artifact.file.role, { roleId: 'clinical.dm', roleVersion: '1.2.0' });
  const resolved = parseRunBindingFile(artifact.file, clinical.runId, true);
  assert.ok(resolved);
  assert.deepEqual(resolved.role, { roleId: 'clinical.dm', roleVersion: '1.2.0' });

  const nonClinical = roleRun('general.operator', '1.0.0');
  const other = knowledgeBindingArtifact(nonClinical, 'job.json');
  assert.ok(other);
  assert.equal(Object.hasOwn(other.file, 'role'), false);
  const resolvedOther = parseRunBindingFile(other.file, nonClinical.runId, true);
  assert.ok(resolvedOther);
  assert.equal(Object.hasOwn(resolvedOther, 'role'), false);

  for (const bad of [{ roleId: 42 }, { roleId: '  ' }, { roleId: 'clinical.dm', roleVersion: 7 }, null, 'clinical.dm']) {
    assert.equal(parseRunBindingFile({ ...artifact.file, role: bad }, clinical.runId, true), undefined, JSON.stringify(bad));
  }
});

test('resolveRunBindingFile：合法文件→解析；缺失/坏 JSON/形状不符→undefined（失败关闭）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'run-binding-'));
  try {
    const good = join(root, 'binding.json');
    await writeFile(good, JSON.stringify({
      runId: 'run-9',
      context: { pluginId: 'dm-dvp', projectId: 'P-1' },
      snapshotDigest: 'c'.repeat(64),
      records: [{ knowledgeId: 'k.one', revision: 1, contentDigest: 'a'.repeat(64) }],
    }));
    const resolved = resolveRunBindingFile(good);
    if (!resolved || !('snapshot' in resolved)) throw new Error('合法文件必须解析出内嵌快照');
    assert.equal(resolved.context.pluginId, 'dm-dvp');
    assert.equal(resolved.snapshot.records.length, 1);
    assert.equal(resolved.snapshot.snapshotDigest, 'c'.repeat(64));
    // 缺失文件。
    assert.equal(resolveRunBindingFile(join(root, 'absent.json')), undefined);
    // 坏 JSON。
    const bad = join(root, 'bad.json');
    await writeFile(bad, '{nope');
    assert.equal(resolveRunBindingFile(bad), undefined);
    // 形状不符：records 条目缺 contentDigest。
    const ugly = join(root, 'ugly.json');
    await writeFile(ugly, JSON.stringify({ runId: 'r', context: { pluginId: 'dm-dvp' }, snapshotDigest: 'x', records: [{ knowledgeId: 'k' }] }));
    assert.equal(resolveRunBindingFile(ugly), undefined);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('dispatch 投递集成：绑定文件+patch 落 job 目录，harness 收到 per-run patch', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'run-binding-dispatch-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const app = service.registerApp(draft(), operator);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  // 合成绑定（真实绑定由 run 创建时的知识源写入；这里直接构造同形状记录）。
  const runWithBinding = { ...run, knowledge: syntheticKnowledge({ declaration: undefined }) } as unknown as RunRecord;
  const dshHome = join(root, 'home');
  await mkdir(dshHome, { recursive: true });
  await mkdir(join(root, 'work'));
  const config = {
    profile: 'synthetic', dshHome, workspace: join(root, 'work'),
    runtimeBundleDigest: app.plan.runtimeBundleDigest, timeoutMs: 5000, killTimeoutMs: 2000, shutdownTimeoutMs: 25,
  };
  let capturedPatches: string[] | undefined;
  const factory: WorkerHarnessFactory = { async create(_config, _runId, _model, hooks) {
    capturedPatches = hooks?.patches;
    return {
      async run() { return { sessionId: 's', finalResponse: 'ok', finishReason: 'completed', events: [], notifications: [] }; },
      async close() {},
    };
  } };
  const executor = new DshProfileExecutor(config, factory);
  const launch = await executor.dispatch({ run: runWithBinding, plan: app.plan, launchId: 'binding-launch', fencingToken: 1 });
  const outcome = await launch.outcome as RunOutcome;
  assert.equal(outcome.exitProven, true);
  assert.ok(capturedPatches && capturedPatches.length === 1, 'harness 收到 per-run 绑定 patch');
  const patchText = await readFile(capturedPatches![0], 'utf8');
  assert.ok(patchText.includes('- id: ec-platform-knowledge'));
  const bindingPath = /runBindingFile: ("(.+)")/.exec(patchText)?.[2];
  assert.ok(bindingPath, 'patch 带 runBindingFile 路径');
  const binding = JSON.parse(await readFile(bindingPath, 'utf8'));
  assert.equal(binding.context.pluginId, 'dm-dvp');
  assert.equal(binding.records.length, 2);
  // 解析器读真实投递文件能还原（闭环）。
  const resolved = resolveRunBindingFile(bindingPath);
  if (!resolved || !('snapshot' in resolved)) throw new Error('投递文件必须能被解析器还原');
  assert.equal(resolved.snapshot.records.length, 2);
});

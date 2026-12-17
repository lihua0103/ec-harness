// W6：开发替身豁免的装配回归。validateConfig 永不收 deployment 数据的 developmentDouble，
// 豁免只经 run-live 注入的 DSH_DEVELOPMENT_DOUBLE='1' 在 configureControlService 装配点生效；
// 生效后 child-process 执行器在 executionDomain 缺省、pluginArtifactPaths 缺省时不再 fail-closed。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { ChildProcessWorkerExecutor, type ChildWorkerConfig } from '../src/child-worker.js';
import { configureControlService } from '../src/bootstrap.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import type { Config } from '../src/config.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:child-double', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:child-double', kind: 'service' };

const RUNNER = `import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const job = JSON.parse(await readFile(process.argv[2], 'utf8'));
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
await writeFile(join(job.workspace, 'out.txt'), 'hello');
await writeFile(join(job.workspace, 'platform-result.json'), JSON.stringify({ status: 'succeeded', summary: 'done', artifacts: [{ name: 'out.txt', path: 'out.txt', mediaType: 'text/plain' }] }));
emit({ type: 'notification', notification: { method: 'session.event', params: { sessionId: 's1', event: { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: 'hello' }] } } } } } });
emit({ type: 'result', result: { sessionId: 's1', finalResponse: 'done', finishReason: 'completed', events: [
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: 'i1', content: [{ type: 'text', text: job.prompt }] }] } },
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
] } });
process.exit(0);
`;

const waitForTerminal = async (service: PlatformControlService, runId: string): Promise<string> => {
  for (let attempt = 0; attempt < 400; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run did not reach a terminal state');
};

// 合成证据注入：仅证明本进程树退出。executionDomain 缺省时的 teardown 证明不走域监督，
// 与 child-worker.test.ts 的合成口径一致。
const syntheticProof: NonNullable<ChildWorkerConfig['verifyTreeStopped']> = async ({ launchId }) => ({ launchId, stopped: true });

test('developmentDouble=true keeps a launch alive without executionDomain and artifact declarations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-child-double-'));
  const workspace = join(root, 'work');
  const dshHome = join(root, 'worker-home');
  await mkdir(workspace, { recursive: true });
  await mkdir(dshHome, { recursive: true });
  const runnerPath = join(root, 'runner.mjs');
  await writeFile(runnerPath, RUNNER);
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    // 无 executionDomain、无 pluginArtifactPaths：开发替身豁免让启动不因缺声明被拒。
    service.setExecutor(new ChildProcessWorkerExecutor({
      profile: 'worker', dshHome, workspace, runtimeBundleDigest: 'b'.repeat(64),
      runnerPath, developmentDouble: true, timeoutMs: 20_000, killTimeoutMs: 3000,
      verifyTreeStopped: syntheticProof,
    }, {
      record: (launchId, proven) => service.recordExitEvidence(launchId, proven),
      read: (launchId) => service.readExitEvidence(launchId),
    }));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(await waitForTerminal(service, run.runId), 'SUCCEEDED',
      service.getRun(run.runId, operator).snapshot.reason ?? '');
    assert.equal(await readFile(join(workspace, run.runId, 'out.txt'), 'utf8'), 'hello');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('without the development-double marker a missing artifact declaration stays fail-closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-child-double-off-'));
  const workspace = join(root, 'work');
  const dshHome = join(root, 'worker-home');
  await mkdir(workspace, { recursive: true });
  await mkdir(dshHome, { recursive: true });
  const runnerPath = join(root, 'runner.mjs');
  await writeFile(runnerPath, RUNNER);
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    // 同一配置去掉 developmentDouble：受管口径恢复，缺 pluginArtifactPaths 在启动前被拒。
    service.setExecutor(new ChildProcessWorkerExecutor({
      profile: 'worker', dshHome, workspace, runtimeBundleDigest: 'b'.repeat(64),
      runnerPath, timeoutMs: 20_000, killTimeoutMs: 3000,
      verifyTreeStopped: syntheticProof,
    }, {
      record: (launchId, proven) => service.recordExitEvidence(launchId, proven),
      read: (launchId) => service.readExitEvidence(launchId),
    }));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await assert.rejects(
      service.dispatchRun(run.runId, run.snapshot.revision, supervisor),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_ARTIFACT_PATHS_MISSING',
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("DSH_DEVELOPMENT_DOUBLE='1' wires the exemption through configureControlService", async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-child-double-asm-'));
  const workspace = join(root, 'work');
  const dshHome = join(root, 'worker-home');
  await mkdir(workspace, { recursive: true });
  await mkdir(dshHome, { recursive: true });
  // isolateRunHome 需要部署好的 profile 目录供 run-home 链接。
  await mkdir(join(dshHome, 'profiles', 'worker'), { recursive: true });
  const runnerPath = join(root, 'runner.mjs');
  await writeFile(runnerPath, RUNNER);
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  process.env.DSH_DEVELOPMENT_DOUBLE = '1';
  try {
    const config = {
      worker: {
        profile: 'worker',
        mode: 'child-process',
        dshHome,
        workspace,
        runtimeBundleDigest: 'b'.repeat(64),
        runnerPath,
        // 无 pluginArtifactPaths、无 executionDomain：装配点读 env 后豁免生效，启动越过 artifact 门。
        isolateRunHome: true,
        envAllowlist: [],
        osDomainPolicy: 'development-double',
      } as Config['worker'],
    } as Config;
    configureControlService(service, config);
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    // 装配无 verifyTreeStopped 注入：teardown 未证明走 UNKNOWN（fail-closed 保持），但业务工作
    // 已真实执行——证明启动未被 artifact 门拒绝，豁免确实经 env 装配进执行器。
    assert.equal(await waitForTerminal(service, run.runId), 'UNKNOWN');
    assert.match(service.getRun(run.runId, operator).snapshot.reason ?? '', /WORKER_CLEANUP_UNPROVEN/);
    assert.equal(await readFile(join(workspace, run.runId, 'out.txt'), 'utf8'), 'hello');
  } finally {
    delete process.env.DSH_DEVELOPMENT_DOUBLE;
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

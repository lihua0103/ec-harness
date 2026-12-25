/** EL-07/J6（CR01/03/04）：封套随代不可变 + 既有 verifyReleaseEnvelope 契约消费（缺配置不自授/不跳过），
 *  部署端与受管 worker 同严（开发替身不得发布不可派发指针）、knowledge 工件随代不可变与单指针切换、
 *  child 真实字节核验同代封套与入口绑定；并补齐可独立运行的并发、切换失败、替身、子进程反例与构建入口检查。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, readFile, readdir, stat, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDeployment } from '../src/deployment.js';
import {
  buildAppReleaseDraft,
  buildClinicalRoleSnapshotDeclaration,
  buildReleaseEnvelope,
  readClinicalRoleManifests,
} from '../src/release-manifest.js';
import {
  assertWorkerReleaseEnvelope,
  createChildReleaseBinding,
  verifyReleaseEnvelope,
  type ChildReleaseBinding,
  type WorkerConfig,
} from '../src/worker.js';
import { ChildProcessWorkerExecutor } from '../src/child-worker.js';
import { PlatformError } from '../src/registry.js';

const RUNTIME = 'b'.repeat(64);
const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const formatFailure = (result: { stdout: string; stderr: string }): string =>
  `stdout=${result.stdout.slice(0, 400)} stderr=${result.stderr.slice(0, 400)}`;

const envelopeFor = (
  patches: { id: string; digest: string }[] = [],
  options: { developmentDouble?: boolean } = {},
) => buildReleaseEnvelope({
  source: {
    engine: {
      checkout: 'engine',
      commit: options.developmentDouble === true ? 'unknown' : 'a'.repeat(40),
      package: 'engine-pkg',
      version: '1.0.0',
    },
    packages: [], generator: { script: 'scripts/workbench-deployment.cjs', inputs: {} },
    developmentDouble: options.developmentDouble === true,
  },
  effective: {
    profile: 'worker', runtimeBundleDigest: RUNTIME, bundles: ['@deepseek-ai/dsh'],
    patches, overlays: [], sdk: { client: '@deepseek-ai/dsh-sdk-client', version: '1.0.0' },
    dependencies: { lock: null }, plugins: [],
    model: {
      defaultSelectionId: 'model.test',
      routes: [{ provider: 'test', model: 'test', baseURL: 'https://example.invalid', apiKeyEnv: 'TEST_KEY', adapter: 'pi-ai', adapterVersion: '1.0.0' }],
    },
  },
});

const baseConfig = (root: string, overrides: Partial<WorkerConfig> = {}): WorkerConfig => ({
  profile: 'worker', dshHome: join(root, 'home'), workspace: join(root, 'ws'), runtimeBundleDigest: RUNTIME,
  ...overrides,
});

interface GenerationFixture {
  genDir: string;
  deploymentPath: string;
  envelopePath: string;
  patchPath: string;
  entryPath: string;
  entryRelative: string;
  releaseEnvelope: { path: string; patches: Record<string, string> };
}

/** 真实同代布局：releases/<gen>/{release-envelope.json, model-route.patch.yml, release-listing.json}，
 *  deployment.json 为唯一指针，声明 releaseEnvelope 与该代入口。 */
const writeGeneration = async (
  root: string,
  name: string,
  options: { developmentDouble?: boolean } = {},
): Promise<GenerationFixture> => {
  const genDir = join(root, 'releases', name);
  await mkdir(genDir, { recursive: true });
  const patchPath = join(genDir, 'model-route.patch.yml');
  const patchText = `route: ${name}\n`;
  await writeFile(patchPath, patchText);
  const envelopePath = join(genDir, 'release-envelope.json');
  await writeFile(envelopePath, JSON.stringify(envelopeFor([{ id: 'model-route', digest: sha(patchText) }], options)));
  const entryPath = join(genDir, 'release-listing.json');
  await writeFile(entryPath, JSON.stringify({ descriptor: { appId: 'listing', version: '1.0.0' } }));
  const entryRelative = `releases/${name}/release-listing.json`;
  const deploymentPath = join(root, 'deployment.json');
  const releaseEnvelope = { path: envelopePath, patches: { 'model-route': patchPath } };
  await writeFile(deploymentPath, JSON.stringify({
    config: { worker: { releaseEnvelope } },
    applications: [entryRelative],
  }));
  return { genDir, deploymentPath, envelopePath, patchPath, entryPath, entryRelative, releaseEnvelope };
};

/** 复制真实 worker-runner.mjs 到临时目录并放置测试用 SDK 桩；桩只在 child 真正通过核验后才被 import。 */
const installRunner = async (root: string, writeBindingMarker: boolean): Promise<string> => {
  const runnerCopy = join(root, 'worker-runner.mjs');
  await copyFile(fileURLToPath(new URL('../scripts/worker-runner.mjs', import.meta.url)), runnerCopy);
  const sdkDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-sdk-client');
  await mkdir(sdkDir, { recursive: true });
  await writeFile(join(sdkDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-sdk-client', version: '0.0.0-test', type: 'module', exports: './index.js',
  }));
  await writeFile(join(sdkDir, 'index.js'), `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const job = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (process.env.SDK_MARKER) writeFileSync(process.env.SDK_MARKER, 'imported');
export class DeepSeekHarness {
  constructor(options) { this.options = options; }
  async run() {
    ${writeBindingMarker ? `writeFileSync(join(job.workspace, 'stub-binding.json'), JSON.stringify({ runId: job.runId, launchId: job.releaseBinding?.launchId ?? null, envelopeDigest: job.releaseBinding?.envelopeDigest ?? null, entryDigest: job.releaseBinding?.entryDigest ?? null }));` : ''}
    return { sessionId: 's1', finalResponse: 'stub-ok', finishReason: 'completed' };
  }
  async close() {}
}
`);
  return runnerCopy;
};

test('运行期封套契约：已配置按既有 verifyReleaseEnvelope 消费；缺配置且权威部署存在时拒绝跳过、不自授路径', async () => {
  const root = await mkdtemp(join(tmpdir(), 'envl-contract-'));
  try {
    const patch = join(root, 'model-route.patch.yml');
    await writeFile(patch, 'route: ok\n');
    const envelopePath = join(root, 'release-envelope.json');
    await writeFile(envelopePath, JSON.stringify(envelopeFor([{ id: 'model-route', digest: sha('route: ok\n') }])));
    const config = baseConfig(root, {
      deploymentPath: join(root, 'deployment.json'),
      releaseEnvelope: { path: envelopePath, patches: { 'model-route': patch }, overlays: {} },
    });
    await assert.doesNotReject(() => assertWorkerReleaseEnvelope(config));
    // 缺 releaseEnvelope：即使 deployment.json 自带封套声明也不自授/不跳过（禁自行推导），直接拒绝。
    await writeFile(join(root, 'deployment.json'), JSON.stringify({ config: { worker: { releaseEnvelope: { path: envelopePath } } } }));
    await assert.rejects(
      () => assertWorkerReleaseEnvelope(baseConfig(root, { deploymentPath: join(root, 'deployment.json') })),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_ENVELOPE_NOT_CONFIGURED',
    );
    // 旧封套缺失仍拒：声明的封套文件不存在时不得跳过。
    await assert.rejects(
      () => assertWorkerReleaseEnvelope(baseConfig(root, {
        deploymentPath: join(root, 'deployment.json'),
        releaseEnvelope: { path: join(root, 'missing-envelope.json') },
      })),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_ENVELOPE_MISMATCH',
    );
    // 直接构造（无权威 deploymentPath）兼容旧行为：无封套声明不阻断。
    await assert.doesNotReject(() => assertWorkerReleaseEnvelope(baseConfig(root)));
    // 字节篡改按既有契约拒绝。
    await writeFile(patch, 'route: tampered\n');
    await assert.rejects(
      () => assertWorkerReleaseEnvelope(config),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_ENVELOPE_MISMATCH',
    );
    // 封套内容篡改拒绝
    await writeFile(envelopePath, JSON.stringify(envelopeFor([])));
    assert.throws(
      () => verifyReleaseEnvelope({ ...envelopeFor([]), effective: { ...envelopeFor([]).effective, profile: 'other' } }, { runtimeBundleDigest: RUNTIME }),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_ENVELOPE_EFFECTIVE_DIGEST_MISMATCH',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('开发替身拒绝 + 代际一致静态契约：部署端与 worker 同严、knowledge 工件随代不可变、核验后才切指针', async () => {
  const root = await mkdtemp(join(tmpdir(), 'envl-double-'));
  try {
    const devEnvelopePath = join(root, 'release-envelope.json');
    const devEnvelope = envelopeFor([], { developmentDouble: true });
    await writeFile(devEnvelopePath, JSON.stringify(devEnvelope));
    // 受管 worker 入口拒绝开发替身封套（requireManaged: true）。
    await assert.rejects(
      () => assertWorkerReleaseEnvelope(baseConfig(root, {
        deploymentPath: join(root, 'deployment.json'),
        releaseEnvelope: { path: devEnvelopePath },
      })),
      (error: unknown) => error instanceof PlatformError && /^WORKER_ENVELOPE_/.test(error.code),
    );
    assert.throws(
      () => verifyReleaseEnvelope(devEnvelope, { runtimeBundleDigest: RUNTIME, requireManaged: true }),
      (error: unknown) => error instanceof PlatformError && /^WORKER_ENVELOPE_/.test(error.code),
    );
    // 部署生成端契约（静态检查，因 platform-control/lib/index.js 待另单构建，不在此运行生成脚本）：
    // 1) verifyReleaseEnvelope 与 worker.ts:199 同严（requireManaged: true），不得按 developmentDouble 放宽；
    // 2) knowledge 权威工件写入本代 artifactDir（generationDir），不再提前写共享 outDir；
    // 3) 封套与 knowledge 工件核验全部在 renameSync 切唯一指针之前。
    const deploymentScript = await readFile(
      fileURLToPath(new URL('../../../scripts/workbench-deployment.cjs', import.meta.url)), 'utf8',
    );
    assert.match(deploymentScript, /requireManaged:\s*true/);
    assert.doesNotMatch(deploymentScript, /requireManaged:\s*!developmentDouble/);
    assert.match(deploymentScript, /artifactDir:\s*generationDir/);
    assert.match(deploymentScript, /path\.join\(artifactDir, 'release-policy\.json'\)/);
    assert.match(deploymentScript, /path\.join\(artifactDir, 'knowledge-service\.json'\)/);
    assert.match(deploymentScript, /config: `\$\{generationRelative\}\/knowledge-service\.json`/);
    const verifyEnvelopeAt = deploymentScript.indexOf('control.verifyReleaseEnvelope(');
    const verifyKnowledgeAt = deploymentScript.indexOf('verifyGenerationKnowledgeArtifacts(generationDir,');
    const switchAt = deploymentScript.indexOf("renameSync(deploymentTemp, path.join(outDir, 'deployment.json'))");
    assert.ok(verifyEnvelopeAt > 0 && verifyKnowledgeAt > verifyEnvelopeAt && switchAt > verifyKnowledgeAt,
      '切指针必须发生在封套与 knowledge 工件核验之后');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('新一代失败不破坏旧代：旧代封套核验仍通过，新代封套/字节篡改仅拒新代', async () => {
  const root = await mkdtemp(join(tmpdir(), 'envl-gen-'));
  try {
    const oldDir = join(root, 'releases', 'gen-old');
    const newDir = join(root, 'releases', 'gen-new');
    await mkdir(oldDir, { recursive: true });
    await mkdir(newDir, { recursive: true });
    const oldEnvelope = join(oldDir, 'release-envelope.json');
    const newEnvelope = join(newDir, 'release-envelope.json');
    const oldPatch = join(oldDir, 'model-route.patch.yml');
    const newPatch = join(newDir, 'model-route.patch.yml');
    await writeFile(oldPatch, 'old-route\n');
    await writeFile(newPatch, 'new-route\n');
    await writeFile(oldEnvelope, JSON.stringify(envelopeFor([{ id: 'model-route', digest: sha('old-route\n') }])));
    await writeFile(newEnvelope, JSON.stringify(envelopeFor([{ id: 'model-route', digest: sha('new-route\n') }])));
    const oldConfig = baseConfig(root, { releaseEnvelope: { path: oldEnvelope, patches: { 'model-route': oldPatch }, overlays: {} } });
    const newConfig = baseConfig(root, { releaseEnvelope: { path: newEnvelope, patches: { 'model-route': newPatch }, overlays: {} } });
    await assert.doesNotReject(() => assertWorkerReleaseEnvelope(oldConfig));
    await assert.doesNotReject(() => assertWorkerReleaseEnvelope(newConfig));
    // 新代写失败/被篡改：只拒新代，旧代封套与旧文件仍可核验。
    await writeFile(newEnvelope, '{"corrupted":');
    await assert.rejects(() => assertWorkerReleaseEnvelope(newConfig), (error: unknown) =>
      error instanceof PlatformError && error.code === 'WORKER_ENVELOPE_MISMATCH');
    await assert.doesNotReject(() => assertWorkerReleaseEnvelope(oldConfig));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('切换失败：新代核验失败不切指针，旧指针与旧代封套/入口保持可核验', async () => {
  const root = await mkdtemp(join(tmpdir(), 'envl-switch-'));
  try {
    const oldFixture = await writeGeneration(root, 'gen-old');
    const oldDeploymentBytes = await readFile(oldFixture.deploymentPath);
    const oldConfig = baseConfig(root, {
      deploymentPath: oldFixture.deploymentPath,
      releaseEnvelope: oldFixture.releaseEnvelope,
    });
    const verifiedOld = await assertWorkerReleaseEnvelope(oldConfig);
    assert.ok(verifiedOld);
    const oldBinding = await createChildReleaseBinding(oldConfig, verifiedOld, {
      runId: 'run-old', launchId: 'launch-old', appId: 'listing', appVersion: '1.0.0',
    });
    // 新代封套损坏：核验拒绝，且模拟生成端留下的临时指针文件未替换 deployment.json。
    const newGenDir = join(root, 'releases', 'gen-new');
    await mkdir(newGenDir, { recursive: true });
    const brokenEnvelope = join(newGenDir, 'release-envelope.json');
    await writeFile(brokenEnvelope, '{"corrupted":');
    await assert.rejects(
      () => assertWorkerReleaseEnvelope(baseConfig(root, { releaseEnvelope: { path: brokenEnvelope } })),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_ENVELOPE_MISMATCH',
    );
    await writeFile(join(root, '.deployment.gen-new.tmp'), JSON.stringify({ pending: true }));
    assert.ok((await readFile(oldFixture.deploymentPath)).equals(oldDeploymentBytes), '失败的新代不得替换 deployment.json 指针');
    // 旧代封套、补丁、入口字节与父侧绑定摘要仍一致（旧文件未删除、未被影响）。
    assert.equal(sha(await readFile(oldFixture.envelopePath)), oldBinding.envelopeDigest);
    assert.equal(sha(await readFile(oldFixture.entryPath)), oldBinding.entryDigest);
    assert.equal(sha(await readFile(oldFixture.patchPath)), sha('route: gen-old\n'));
    await assert.doesNotReject(() => assertWorkerReleaseEnvelope(oldConfig));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('child 同代绑定（真实 worker-runner.mjs）：缺绑定/封套缺失/篡改/指针漂移/job 自报伪造均在加载 SDK 前拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'envl-child-'));
  try {
    const runnerCopy = await installRunner(root, false);
    const makeWorld = async (name: string) => {
      const dir = join(root, name);
      await mkdir(dir, { recursive: true });
      const fixture = await writeGeneration(dir, 'gen-a');
      const config = baseConfig(dir, { deploymentPath: fixture.deploymentPath, releaseEnvelope: fixture.releaseEnvelope });
      const verified = await assertWorkerReleaseEnvelope(config);
      assert.ok(verified);
      const binding = await createChildReleaseBinding(config, verified, {
        runId: 'run-c', launchId: 'launch-c', appId: 'listing', appVersion: '1.0.0',
      });
      const job = () => ({
        runId: 'run-c', appId: 'listing', appVersion: '1.0.0', prompt: 'stub', cwd: dir, workspace: dir,
        deploymentPath: fixture.deploymentPath,
        releaseBinding: JSON.parse(JSON.stringify(binding)) as ChildReleaseBinding,
        harness: { profile: 'worker', dshHome: dir },
      });
      return { dir, fixture, config, binding, job };
    };
    const runChild = async (dir: string, label: string, job: unknown) => {
      const jobPath = join(dir, `${label}.job.json`);
      await writeFile(jobPath, JSON.stringify(job));
      const marker = join(dir, `${label}.sdk-imported`);
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
        const child = spawn(process.execPath, [runnerCopy, jobPath], {
          cwd: dir, env: { ...process.env, SDK_MARKER: marker }, windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
        child.on('error', rejectRun);
        child.on('close', (code) => resolveRun({ code, stdout, stderr }));
      });
      const imported = await readFile(marker).then(() => true, () => false);
      return { ...result, imported };
    };

    // 正向：合法同代绑定通过并启动桩 SDK；绑定字段固定自父侧核验字节。
    const positive = await makeWorld('positive');
    assert.equal(positive.binding.envelopePath, positive.fixture.envelopePath);
    assert.equal(positive.binding.entryPath, positive.fixture.entryPath);
    assert.match(positive.binding.entryDigest ?? '', /^[a-f0-9]{64}$/);
    const ok = await runChild(positive.dir, 'positive', positive.job());
    assert.equal(ok.code, 0, formatFailure(ok));
    assert.equal(ok.imported, true);
    assert.match(ok.stdout, /"type":"result"/);

    // 反例 1：job 声明 deploymentPath 但缺父侧绑定 → 不得跳过封套核验。
    const missing = await makeWorld('missing-binding');
    const missingJob = missing.job() as Record<string, unknown>;
    delete missingJob.releaseBinding;
    const missingRun = await runChild(missing.dir, 'missing', missingJob);
    assert.equal(missingRun.code, 4);
    assert.match(missingRun.stderr, /WORKER_RELEASE_BINDING_MISSING/);
    assert.equal(missingRun.imported, false);

    // 反例 2：封套文件缺失（旧封套缺失仍拒）。
    const gone = await makeWorld('envelope-missing');
    await rm(gone.fixture.envelopePath);
    const goneRun = await runChild(gone.dir, 'gone', gone.job());
    assert.equal(goneRun.code, 4);
    assert.match(goneRun.stderr, /WORKER_RELEASE_BINDING_MISMATCH:envelope:unreadable/);
    assert.equal(goneRun.imported, false);

    // 反例 3：封套字节被篡改（与父侧绑定摘要不符）。
    const tamperedEnvelope = await makeWorld('envelope-tampered');
    await writeFile(tamperedEnvelope.fixture.envelopePath, JSON.stringify(envelopeFor([])));
    const tamperedEnvelopeRun = await runChild(tamperedEnvelope.dir, 'tampered-envelope', tamperedEnvelope.job());
    assert.equal(tamperedEnvelopeRun.code, 4);
    assert.match(tamperedEnvelopeRun.stderr, /WORKER_RELEASE_BINDING_MISMATCH:envelope:digest/);
    assert.equal(tamperedEnvelopeRun.imported, false);

    // 反例 4：同代补丁字节被篡改（与封套封印摘要不符）。
    const tamperedPatch = await makeWorld('patch-tampered');
    await writeFile(tamperedPatch.fixture.patchPath, 'route: tampered\n');
    const tamperedPatchRun = await runChild(tamperedPatch.dir, 'tampered-patch', tamperedPatch.job());
    assert.equal(tamperedPatchRun.code, 4);
    assert.match(tamperedPatchRun.stderr, /WORKER_RELEASE_BINDING_MISMATCH:patch:model-route:digest/);
    assert.equal(tamperedPatchRun.imported, false);

    // 反例 5：同代入口被篡改。
    const tamperedEntry = await makeWorld('entry-tampered');
    await writeFile(tamperedEntry.fixture.entryPath, JSON.stringify({ descriptor: { appId: 'other', version: '9.9.9' } }));
    const tamperedEntryRun = await runChild(tamperedEntry.dir, 'tampered-entry', tamperedEntry.job());
    assert.equal(tamperedEntryRun.code, 4);
    assert.match(tamperedEntryRun.stderr, /WORKER_RELEASE_BINDING_MISMATCH:entry:digest/);
    assert.equal(tamperedEntryRun.imported, false);

    // 反例 6：父侧核验后 deployment.json 指针切到新一代 → child 不得漂移读新代，拒绝执行。
    const switched = await makeWorld('pointer-switched');
    const switchedJob = switched.job();
    const newGen = await writeGeneration(switched.dir, 'gen-b');
    await assert.notEqual(sha(await readFile(newGen.envelopePath)), switched.binding.envelopeDigest);
    const switchedRun = await runChild(switched.dir, 'switched', switchedJob);
    assert.equal(switchedRun.code, 4);
    assert.match(switchedRun.stderr, /WORKER_RELEASE_BINDING_MISMATCH:deployment:digest/);
    assert.equal(switchedRun.imported, false);
    // 切换后旧代文件仍保留且可按旧配置核验（旧代不受影响）。
    await assert.doesNotReject(() => assertWorkerReleaseEnvelope(switched.config));
    assert.equal(sha(await readFile(switched.fixture.entryPath)), switched.binding.entryDigest);

    // 反例 7：job 自报把封套引用改到另一路径（即使字节/摘要都合法匹配）→ 与冻结的 deployment 声明不符即拒。
    const forged = await makeWorld('forged');
    const forgedJob = forged.job() as { releaseBinding: ChildReleaseBinding };
    const copiedEnvelopePath = join(forged.fixture.genDir, 'release-envelope-copy.json');
    await writeFile(copiedEnvelopePath, await readFile(forged.fixture.envelopePath));
    forgedJob.releaseBinding.envelopePath = copiedEnvelopePath;
    const forgedRun = await runChild(forged.dir, 'forged', forgedJob);
    assert.equal(forgedRun.code, 4);
    assert.match(forgedRun.stderr, /WORKER_RELEASE_BINDING_MISMATCH:deployment:envelopePath/);
    assert.equal(forgedRun.imported, false);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('可运行并发：同部署并派发两个真实子进程，各自持同代绑定且互不串扰', async () => {
  const root = await mkdtemp(join(tmpdir(), 'envl-concurrent-'));
  const fixture = await writeGeneration(root, 'gen-a');
  const runnerCopy = await installRunner(root, true);
  const dshHome = join(root, 'home');
  const workspace = join(root, 'ws');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const executor = new ChildProcessWorkerExecutor({
    profile: 'worker', dshHome, workspace, runtimeBundleDigest: RUNTIME, runnerPath: runnerCopy,
    developmentDouble: true, deploymentPath: fixture.deploymentPath, releaseEnvelope: fixture.releaseEnvelope,
    timeoutMs: 20_000,
    verifyTreeStopped: ({ launchId, pid }) => ({ launchId, stopped: pid > 0 }),
  });
  try {
    const makeRun = (runId: string) => ({
      runId, workId: null, appId: 'listing', appVersion: '1.0.0',
      releaseDigest: 'r'.repeat(64), planDigest: 'p'.repeat(64), inputDigest: 'i'.repeat(64),
      input: { goal: '合成目标' }, model: null, dispatchedThrough: null, result: null,
      snapshot: { revision: 1, state: 'RUNNING', fencingToken: 0, createdAt: '2026-01-01T00:00:00.000Z' },
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }) as unknown as Parameters<ChildProcessWorkerExecutor['dispatch']>[0]['run'];
    const plan = {
      appId: 'listing', appVersion: '1.0.0', runtimeBundleDigest: RUNTIME, requirements: [], capabilities: [],
      planDigest: 'p'.repeat(64), planContractVersion: '3',
    } as unknown as Parameters<ChildProcessWorkerExecutor['dispatch']>[0]['plan'];
    const [first, second] = await Promise.all([
      executor.dispatch({ run: makeRun('run-a'), plan, launchId: 'launch-a', fencingToken: 1 }),
      executor.dispatch({ run: makeRun('run-b'), plan, launchId: 'launch-b', fencingToken: 1 }),
    ]);
    const [firstOutcome, secondOutcome] = await Promise.all([first.outcome, second.outcome]);
    assert.ok(firstOutcome && secondOutcome);
    assert.equal(firstOutcome.status, 'succeeded', String(firstOutcome.error ?? ''));
    assert.equal(secondOutcome.status, 'succeeded', String(secondOutcome.error ?? ''));
    const bindingOf = async (runId: string) => JSON.parse(
      await readFile(join(workspace, runId, 'stub-binding.json'), 'utf8'),
    ) as { runId: string; launchId: string; envelopeDigest: string; entryDigest: string };
    const firstBinding = await bindingOf('run-a');
    const secondBinding = await bindingOf('run-b');
    assert.equal(firstBinding.runId, 'run-a');
    assert.equal(secondBinding.runId, 'run-b');
    assert.equal(firstBinding.launchId, 'launch-a');
    assert.equal(secondBinding.launchId, 'launch-b');
    assert.equal(firstBinding.envelopeDigest, secondBinding.envelopeDigest);
    assert.equal(firstBinding.entryDigest, secondBinding.entryDigest);
    assert.equal(firstBinding.envelopeDigest, sha(await readFile(fixture.envelopePath)));
  } finally {
    await executor.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('真实子进程配置传值：权威 deploymentPath 与同代核验绑定走 job 配置透传，环境白名单不放宽（非 PG）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'envl-child-config-'));
  const fixture = await writeGeneration(root, 'gen-c');
  const dshHome = join(root, 'home');
  const workspace = join(root, 'ws');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const runnerPath = join(root, 'runner.mjs');
  await writeFile(runnerPath, `import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const job = JSON.parse(await readFile(process.argv[2], 'utf8'));
const info = JSON.stringify({
  deploymentPath: job.deploymentPath ?? null,
  bindingEnvelope: job.releaseBinding?.envelopePath ?? null,
  bindingDigest: job.releaseBinding?.envelopeDigest ?? null,
  leak: process.env.QA_LEAK ?? null,
  allowed: process.env.QA_ALLOWED ?? null,
});
await writeFile(join(job.workspace, 'out.txt'), info);
await writeFile(process.env.QA_OUT, info);
await writeFile(join(job.workspace, 'platform-result.json'), JSON.stringify({ status: 'succeeded', summary: info, artifacts: [{ name: 'out.txt', path: 'out.txt', mediaType: 'text/plain' }] }));
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
emit({ type: 'notification', notification: { method: 'session.event', params: { sessionId: 's1', event: { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: info }] } } } } } });
emit({ type: 'result', result: { sessionId: 's1', finalResponse: 'done', finishReason: 'completed', events: [
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: 'i1', content: [{ type: 'text', text: job.prompt }] }] } },
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
] } });
process.exit(0);
`);
  process.env.QA_LEAK = 'must-not-leak';
  process.env.QA_ALLOWED = 'ok';
  const infoPath = join(root, 'child-info.json');
  process.env.QA_OUT = infoPath;
  try {
    const executor = new ChildProcessWorkerExecutor({
      profile: 'worker', dshHome, workspace, runtimeBundleDigest: RUNTIME, runnerPath,
      developmentDouble: true, envAllowlist: ['PATH', 'Path', 'SystemRoot', 'QA_ALLOWED', 'QA_OUT'],
      deploymentPath: fixture.deploymentPath, releaseEnvelope: fixture.releaseEnvelope, timeoutMs: 20_000,
      verifyTreeStopped: ({ launchId, pid }) => ({ launchId, stopped: pid > 0 }),
    });
    const run = {
      runId: 'run-j6', workId: null, appId: 'listing', appVersion: '1.0.0',
      releaseDigest: 'r'.repeat(64), planDigest: 'p'.repeat(64), inputDigest: 'i'.repeat(64),
      input: { goal: '合成目标' }, model: null, dispatchedThrough: null, result: null,
      snapshot: { revision: 1, state: 'RUNNING', fencingToken: 0, createdAt: '2026-01-01T00:00:00.000Z' },
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    } as unknown as Parameters<ChildProcessWorkerExecutor['dispatch']>[0]['run'];
    const plan = {
      appId: 'listing', appVersion: '1.0.0', runtimeBundleDigest: RUNTIME, requirements: [], capabilities: [],
      planDigest: 'p'.repeat(64), planContractVersion: '3',
    } as unknown as Parameters<ChildProcessWorkerExecutor['dispatch']>[0]['plan'];
    const launch = await executor.dispatch({ run, plan, launchId: 'launch-j6', fencingToken: 1 });
    const outcome = await launch.outcome;
    assert.ok(outcome);
    assert.equal(outcome.status, 'succeeded', String(outcome.error ?? ''));
    const info = JSON.parse(await readFile(infoPath, 'utf8')) as Record<string, unknown>;
    assert.equal(info.deploymentPath, fixture.deploymentPath);
    assert.equal(info.bindingEnvelope, fixture.envelopePath);
    assert.match(String(info.bindingDigest ?? ''), /^[a-f0-9]{64}$/);
    assert.equal(info.leak, null, '未列入白名单的环境变量不得进入子进程');
    assert.equal(info.allowed, 'ok', '白名单内变量仍按契约透传');
  } finally {
    delete process.env.QA_LEAK;
    delete process.env.QA_ALLOWED;
    delete process.env.QA_OUT;
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('构建/入口导出检查（独立运行，不构建）：包导出契约、runner 独立语法与 worker 新导出', async () => {
  const pkg = JSON.parse(
    await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
  ) as { main?: string; exports?: Record<string, unknown>; files?: string[]; scripts?: Record<string, string> };
  assert.equal(pkg.main, './lib/index.js');
  assert.equal(pkg.exports?.['.'], './lib/index.js');
  assert.ok(pkg.files?.includes('scripts') && pkg.files?.includes('lib'));
  assert.ok(pkg.scripts?.build && pkg.scripts?.typecheck);
  const runnerPath = fileURLToPath(new URL('../scripts/worker-runner.mjs', import.meta.url));
  const runnerSource = await readFile(runnerPath, 'utf8');
  assert.doesNotMatch(runnerSource, /from '\.\.\/src\//, 'runner 必须独立于未编译 TS 源码（构建产物 scripts/ 可直接运行）');
  const check = spawnSync(process.execPath, ['--check', runnerPath], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const workerSource = await readFile(fileURLToPath(new URL('../src/worker.ts', import.meta.url)), 'utf8');
  assert.match(workerSource, /export async function assertWorkerReleaseEnvelope/);
  assert.match(workerSource, /export async function createChildReleaseBinding/);
  assert.match(workerSource, /export interface ChildReleaseBinding/);
});

const runNodeScript = (args: string[], cwd: string) => new Promise<{ code: number | null; stdout: string; stderr: string }>(
  (resolveRun, rejectRun) => {
    const child = spawn(process.execPath, args, { cwd, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', rejectRun);
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
  },
);
const exists = (file: string) => stat(file).then(() => true, () => false);

test('开发替身入口明确拒绝且不落任何文件（真实脚本子进程反例，入口先判后写）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'envl-double-entry-'));
  try {
    const script = fileURLToPath(new URL('../../../scripts/workbench-deployment.cjs', import.meta.url));
    const outDir = join(root, 'out');
    const run = await runNodeScript([script, '--development-double', '--out', outDir], root);
    assert.equal(run.code, 2, `stdout=${run.stdout} stderr=${run.stderr}`);
    assert.match(run.stderr, /--development-double is not supported/);
    assert.equal(await exists(outDir), false, '拒绝必须发生在任何目录/文件写入之前（绝不写半成）');
    const source = await readFile(script, 'utf8');
    const guardAt = source.indexOf("args.includes('--development-double')");
    const firstWriteAt = source.indexOf('mkdirSync(outDir');
    assert.ok(guardAt > 0 && firstWriteAt > guardAt, 'development-double 判定必须在首次写盘之前');
    assert.doesNotMatch(source, /--development-double records an explicitly untrusted identity/);
    assert.match(source, /Development-double generation is not supported/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('--knowledge-only 拒绝受管同代部署（先判再写，无备份/根工件写入；旧非代路径保持兼容）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'envl-knowledge-only-'));
  try {
    const outDir = join(root, 'deploy');
    await mkdir(outDir, { recursive: true });
    const deploymentPath = join(outDir, 'deployment.json');
    const deployment = {
      clinicalRoleSnapshot: 'releases/gen-a/clinical-role-snapshot.json',
      knowledgeService: { config: 'releases/gen-a/knowledge-service.json' },
      config: {
        knowledgeStorePath: join(outDir, 'knowledge', 'knowledge.sqlite'),
        knowledgeServiceUrl: 'http://127.0.0.1:4310',
      },
    };
    const original = JSON.stringify(deployment, null, 2);
    await writeFile(deploymentPath, original);
    const script = fileURLToPath(new URL('../../../scripts/workbench-deployment.cjs', import.meta.url));
    const run = await runNodeScript([script, '--knowledge-only', '--out', outDir], root);
    assert.equal(run.code, 1, `stdout=${run.stdout} stderr=${run.stderr}`);
    assert.match(run.stderr, /--knowledge-only 拒绝受管同代部署/);
    assert.equal(await readFile(deploymentPath, 'utf8'), original, '拒绝不得改写 deployment.json');
    assert.deepEqual(await readdir(outDir), ['deployment.json'], '拒绝不得写出 backup、根 knowledge-service/release-policy');
    const source = await readFile(script, 'utf8');
    const guardAt = source.indexOf('deployment.knowledgeService !== undefined');
    const backupAt = source.indexOf('writeFileSync(backupPath');
    assert.ok(guardAt > 0 && backupAt > guardAt, '受管拒绝必须在 backup/任何写盘之前判定');

    // EL-07/J8b：无 knowledgeService 指针但部署引用的既有代目录含受管 knowledge 工件（enforceReleasePolicy:true）仍拒绝，先判再写。
    const managedOutDir = join(root, 'deploy-managed-gen');
    const managedGenDir = join(managedOutDir, 'releases', 'gen-m');
    await mkdir(managedGenDir, { recursive: true });
    await writeFile(join(managedGenDir, 'knowledge-service.json'), JSON.stringify({
      storePath: join(managedOutDir, 'knowledge', 'knowledge.sqlite'), port: 4310, host: '127.0.0.1', enforceReleasePolicy: true,
    }));
    const managedGenDeployment = {
      config: {
        knowledgeStorePath: join(managedOutDir, 'knowledge', 'knowledge.sqlite'),
        knowledgeServiceUrl: 'http://127.0.0.1:4310',
        worker: { releaseEnvelope: { path: join(managedGenDir, 'release-envelope.json') } },
      },
      applications: ['releases/gen-m/release-app.json'],
    };
    const managedGenDeploymentPath = join(managedOutDir, 'deployment.json');
    const originalManagedGen = JSON.stringify(managedGenDeployment, null, 2);
    await writeFile(managedGenDeploymentPath, originalManagedGen);
    const managedGenRun = await runNodeScript([script, '--knowledge-only', '--out', managedOutDir], root);
    assert.equal(managedGenRun.code, 1, `stdout=${managedGenRun.stdout} stderr=${managedGenRun.stderr}`);
    assert.match(managedGenRun.stderr, /--knowledge-only 拒绝指向既有受管代目录的部署/);
    assert.equal(await readFile(managedGenDeploymentPath, 'utf8'), originalManagedGen, '拒绝不得改写 deployment.json');
    assert.deepEqual((await readdir(managedOutDir)).sort(), ['deployment.json', 'releases'], '拒绝不得写出 backup、根 knowledge-service/release-policy');

    // 反例（证据不足不猜受管）：代目录没有开启强制策略的受管 knowledge 工件时仍走旧非代迁移，不误判受管。
    const legacyOutDir = join(root, 'deploy-legacy-gen');
    const legacyGenDir = join(legacyOutDir, 'releases', 'gen-l');
    await mkdir(legacyGenDir, { recursive: true });
    await writeFile(join(legacyGenDir, 'knowledge-service.json'), JSON.stringify({
      storePath: join(legacyOutDir, 'knowledge', 'knowledge.sqlite'), port: 4310, host: '127.0.0.1',
    }));
    const legacyGenDeployment = {
      config: {
        knowledgeStorePath: join(legacyOutDir, 'knowledge', 'knowledge.sqlite'),
        knowledgeServiceUrl: 'http://127.0.0.1:4310',
        worker: { releaseEnvelope: { path: join(legacyGenDir, 'release-envelope.json') } },
      },
      applications: ['releases/gen-l/release-app.json'],
    };
    await writeFile(join(legacyOutDir, 'deployment.json'), JSON.stringify(legacyGenDeployment, null, 2));
    const legacyGenRun = await runNodeScript([script, '--knowledge-only', '--out', legacyOutDir], root);
    assert.doesNotMatch(legacyGenRun.stderr, /拒绝指向既有受管代目录|拒绝受管同代部署/);

    // J9/CR01：损坏的引用代工件必须显拒（不静默当成未受管），错误不回显内容，且拒绝前零写。
    const corruptOutDir = join(root, 'deploy-corrupt-gen');
    const corruptGenDir = join(corruptOutDir, 'releases', 'gen-c');
    await mkdir(corruptGenDir, { recursive: true });
    await writeFile(join(corruptGenDir, 'knowledge-service.json'), '{corrupt-MARKER-content');
    const corruptDeployment = {
      config: {
        knowledgeStorePath: join(corruptOutDir, 'knowledge', 'knowledge.sqlite'),
        knowledgeServiceUrl: 'http://127.0.0.1:4310',
        worker: { releaseEnvelope: { path: join(corruptGenDir, 'release-envelope.json') } },
      },
      applications: ['releases/gen-c/release-app.json'],
    };
    const corruptDeploymentPath = join(corruptOutDir, 'deployment.json');
    const originalCorrupt = JSON.stringify(corruptDeployment, null, 2);
    await writeFile(corruptDeploymentPath, originalCorrupt);
    const corruptRun = await runNodeScript([script, '--knowledge-only', '--out', corruptOutDir], root);
    assert.equal(corruptRun.code, 1, `stdout=${corruptRun.stdout} stderr=${corruptRun.stderr}`);
    assert.match(corruptRun.stderr, /knowledge 工件损坏/);
    assert.doesNotMatch(corruptRun.stderr, /corrupt-MARKER-content/, '错误不得回显工件内容');
    assert.equal(await readFile(corruptDeploymentPath, 'utf8'), originalCorrupt, '损坏拒绝不得改写 deployment.json');
    assert.deepEqual((await readdir(corruptOutDir)).sort(), ['deployment.json', 'releases'], '损坏拒绝不得写出 backup、根工件');

    // J9/CR01：引用代工件是目录（读错非 ENOENT）必须显拒，同样拒前零写。
    const dirOutDir = join(root, 'deploy-dir-gen');
    const dirGenDir = join(dirOutDir, 'releases', 'gen-d');
    await mkdir(join(dirGenDir, 'knowledge-service.json'), { recursive: true });
    const dirDeployment = {
      config: {
        knowledgeStorePath: join(dirOutDir, 'knowledge', 'knowledge.sqlite'),
        knowledgeServiceUrl: 'http://127.0.0.1:4310',
        worker: { releaseEnvelope: { path: join(dirGenDir, 'release-envelope.json') } },
      },
      applications: ['releases/gen-d/release-app.json'],
    };
    const dirDeploymentPath = join(dirOutDir, 'deployment.json');
    const originalDir = JSON.stringify(dirDeployment, null, 2);
    await writeFile(dirDeploymentPath, originalDir);
    const dirRun = await runNodeScript([script, '--knowledge-only', '--out', dirOutDir], root);
    assert.equal(dirRun.code, 1, `stdout=${dirRun.stdout} stderr=${dirRun.stderr}`);
    assert.match(dirRun.stderr, /无法读取引用代目录的 knowledge 工件/);
    assert.equal(await readFile(dirDeploymentPath, 'utf8'), originalDir, '目录读错拒绝不得改写 deployment.json');
    assert.deepEqual((await readdir(dirOutDir)).sort(), ['deployment.json', 'releases'], '目录读错拒绝不得写出 backup、根工件');

    // J9/CR01：仅文件缺失（ENOENT）保持旧非代兼容，迁移可正常完成。
    const missingOutDir = join(root, 'deploy-missing-gen');
    const missingGenDir = join(missingOutDir, 'releases', 'gen-n');
    await mkdir(missingGenDir, { recursive: true });
    const missingDeployment = {
      config: {
        knowledgeStorePath: join(missingOutDir, 'knowledge', 'knowledge.sqlite'),
        knowledgeServiceUrl: 'http://127.0.0.1:4310',
        worker: { releaseEnvelope: { path: join(missingGenDir, 'release-envelope.json') } },
      },
      applications: ['releases/gen-n/release-app.json'],
    };
    await writeFile(join(missingOutDir, 'deployment.json'), JSON.stringify(missingDeployment, null, 2));
    const missingRun = await runNodeScript([script, '--knowledge-only', '--out', missingOutDir], root);
    assert.equal(missingRun.code, 0, `stdout=${missingRun.stdout} stderr=${missingRun.stderr}`);
    assert.match(await readFile(join(missingOutDir, 'knowledge-service.json'), 'utf8'), /"enforceReleasePolicy": true/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const REAL_MANIFEST = JSON.parse(
  await readFile(new URL('../../platform-knowledge/knowledge/manifest.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;
const ROLE_MANIFEST = {
  ...REAL_MANIFEST,
  pluginId: 'test-role-provider',
  clinicalRoles: [{ id: 'clinical.dm', version: '2.0.0', topics: ['review'], capabilities: [], priority: 100, guidance: 'DM 角色指引（合成）。' }],
};
delete (ROLE_MANIFEST as Record<string, unknown>).clinicalRoleRequirements;

const withStrictGuidance = async <T>(fn: () => Promise<T>): Promise<T> => {
  const previous = process.env.GUIDANCE_DIGEST_STRICT;
  process.env.GUIDANCE_DIGEST_STRICT = '1';
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.GUIDANCE_DIGEST_STRICT;
    else process.env.GUIDANCE_DIGEST_STRICT = previous;
  }
};

const buildReadDeploymentFixture = async (root: string) => {
  const trusted = join(root, 'trusted');
  await mkdir(join(trusted, 'knowledge'), { recursive: true });
  await writeFile(join(trusted, 'package.json'), JSON.stringify({ name: '@ec-clinical/test-role-provider', version: '0.1.0' }));
  await writeFile(join(trusted, 'knowledge', 'manifest.json'), JSON.stringify(ROLE_MANIFEST));
  const genDir = join(root, 'releases', 'gen-a');
  await mkdir(genDir, { recursive: true });
  const draft = buildAppReleaseDraft({
    application: {
      appId: 'ec.listing', displayName: 'Listing', description: '合成',
      capabilityId: 'ec.listing.develop', capabilityVersion: '3.0.0', knowledgePluginId: 'test-role-provider',
    },
    manifest: { name: '@ec-clinical/test-plugin', version: '0.2.0' },
    pluginId: 'test-plugin', artifactDigest: 'a'.repeat(64), runtimeBundleDigest: RUNTIME,
    clinicalRoleManifests: readClinicalRoleManifests([trusted]),
  }).draft;
  await writeFile(join(genDir, 'release-app.json'), JSON.stringify(draft, null, 2));
  await writeFile(
    join(genDir, 'clinical-role-snapshot.json'),
    JSON.stringify(buildClinicalRoleSnapshotDeclaration([trusted]), null, 2),
  );
  const policyPath = join(genDir, 'release-policy.json');
  const policyBytes = Buffer.from(`${JSON.stringify({
    policyVersion: 'managed-test', approvedBy: 'org:test', allowAudienceRelease: false, allowDefaultPromote: false,
    maxShrinkRatio: 0.5, expiresAt: '2099-01-01T00:00:00.000Z',
  }, null, 2)}\n`);
  await writeFile(policyPath, policyBytes);
  const policyDigest = sha(policyBytes);
  const knowledgeStorePath = join(root, 'knowledge', 'knowledge.sqlite');
  const knowledgePath = join(genDir, 'knowledge-service.json');
  const writeKnowledge = async (overrides: Record<string, unknown> = {}) => writeFile(knowledgePath, JSON.stringify({
    storePath: knowledgeStorePath, port: 4310, host: '127.0.0.1',
    enforceReleasePolicy: true, releasePolicyFile: policyPath, releasePolicyDigest: policyDigest, ...overrides,
  }, null, 2));
  await writeKnowledge();
  const envelopePath = join(genDir, 'release-envelope.json');
  await writeFile(envelopePath, '{}');
  const deploymentPath = join(root, 'deployment.json');
  const base = () => ({
    clinicalRoleSnapshot: 'releases/gen-a/clinical-role-snapshot.json',
    knowledgeService: {
      config: 'releases/gen-a/knowledge-service.json',
      releasePolicy: 'releases/gen-a/release-policy.json',
      releasePolicyDigest: policyDigest,
    },
    config: {
      storePath: join(root, 'control.sqlite'), requireArtifacts: false,
      knowledgeStorePath, knowledgeServiceUrl: 'http://127.0.0.1:4310',
      worker: {
        profile: 'worker', dshHome: join(root, 'home'), workspace: join(root, 'runs'),
        patches: [], runtimeBundleDigest: RUNTIME, osDomainPolicy: 'development-double',
        releaseEnvelope: { path: envelopePath },
      },
    },
    applications: ['releases/gen-a/release-app.json'],
    catalog: {
      catalogId: 'local.test', runtimeBundleDigest: RUNTIME, defaultSelectionId: 'model.test',
      entries: [{
        selectionId: 'model.test', provider: 'test', model: 'test', displayName: 'Test', description: '测试路由',
        adapter: 'pi-ai', adapterVersion: '1.0.0', enabled: true, verification: 'provider-declared',
        capabilities: { contextWindow: 1000, modalities: ['text'] }, parameters: { maxTokens: true },
      }],
    },
  });
  const writeDeployment = (value: Record<string, unknown>) => writeFile(deploymentPath, JSON.stringify(value, null, 2));
  await writeDeployment(base());
  return { root, deploymentPath, genDir, policyPath, knowledgePath, envelopePath, writeKnowledge, base, writeDeployment };
};

const isDeploymentKnowledgeError = (code: string, field?: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code
  && (field === undefined || error.message.includes(field));

test('readDeployment 消费同代 knowledge 指针：配置/封套/策略真实摘要一致才通过，缺件/漂移/篡改/越界/机密均拒', async () => {
  const roots: string[] = [];
  const fixture = async () => {
    const root = await mkdtemp(join(tmpdir(), 'envl-deploy-'));
    roots.push(root);
    return buildReadDeploymentFixture(root);
  };
  try {
    const valid = await fixture();
    const loaded = await withStrictGuidance(() => readDeployment(valid.deploymentPath));
    assert.equal(loaded.config.worker?.deploymentPath, resolve(valid.deploymentPath));

    // 旧非代部署（无 knowledgeService 指针）保持兼容。
    const legacy = await fixture();
    const legacyValue = legacy.base() as Record<string, unknown>;
    delete legacyValue.knowledgeService;
    await legacy.writeDeployment(legacyValue);
    await assert.doesNotReject(() => withStrictGuidance(() => readDeployment(legacy.deploymentPath)));

    // 缺知识配置件。
    const missingConfig = await fixture();
    await rm(missingConfig.knowledgePath);
    await assert.rejects(() => readDeployment(missingConfig.deploymentPath),
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_MISSING', 'knowledgeService.config'));

    // 策略真实字节被篡改（摘要与指针/配置不一致）。
    const policyTampered = await fixture();
    await writeFile(policyTampered.policyPath, `${await readFile(policyTampered.policyPath, 'utf8')} `);
    await assert.rejects(() => readDeployment(policyTampered.deploymentPath),
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'releasePolicyDigest'));

    // 指针摘要与知识配置摘要漂移。
    const digestDrift = await fixture();
    const driftValue = digestDrift.base() as { knowledgeService: Record<string, unknown> };
    driftValue.knowledgeService.releasePolicyDigest = 'c'.repeat(64);
    await digestDrift.writeDeployment(driftValue as Record<string, unknown>);
    await assert.rejects(() => readDeployment(digestDrift.deploymentPath),
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'releasePolicyDigest'));

    // 封套不在同一代目录（缺件/漂移）。
    const envelopeDrift = await fixture();
    const envelopeValue = envelopeDrift.base() as { config: { worker: { releaseEnvelope: { path: string } } } };
    envelopeValue.config.worker.releaseEnvelope.path = join(envelopeDrift.root, 'releases', 'gen-b', 'release-envelope.json');
    await envelopeDrift.writeDeployment(envelopeValue as Record<string, unknown>);
    await assert.rejects(() => readDeployment(envelopeDrift.deploymentPath),
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.envelope'));

    // 指针路径越界。
    const escape = await fixture();
    const escapeValue = escape.base() as { knowledgeService: Record<string, unknown> };
    escapeValue.knowledgeService.config = '../escape.json';
    await escape.writeDeployment(escapeValue as Record<string, unknown>);
    await assert.rejects(() => readDeployment(escape.deploymentPath),
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.config'));

    // 策略文件缺失。
    const missingPolicy = await fixture();
    await rm(missingPolicy.policyPath);
    await assert.rejects(() => readDeployment(missingPolicy.deploymentPath),
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_MISSING', 'knowledgeService.releasePolicy'));

    // 策略强制开启但指针缺少策略引用。
    const missingPointer = await fixture();
    const pointerValue = missingPointer.base() as { knowledgeService: Record<string, unknown> };
    delete pointerValue.knowledgeService.releasePolicy;
    delete pointerValue.knowledgeService.releasePolicyDigest;
    await missingPointer.writeDeployment(pointerValue as Record<string, unknown>);
    await assert.rejects(() => readDeployment(missingPointer.deploymentPath),
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.releasePolicy'));

    // 机密不回显：明文 token 被拒且错误消息不含其值。
    const secret = await fixture();
    await secret.writeKnowledge({ token: 'plain-SECRET-token-abc' });
    await assert.rejects(() => readDeployment(secret.deploymentPath), (error: unknown) =>
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.token')(error)
      && !(error instanceof Error && error.message.includes('plain-SECRET-token-abc')));

    // 配置 JSON 损坏。
    const broken = await fixture();
    await writeFile(broken.knowledgePath, '{broken');
    await assert.rejects(() => readDeployment(broken.deploymentPath),
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_MISSING', 'knowledgeService.config'));
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

test('J8b/QA02-04：受管指针端点按 HTTP(S) 默认端口与回环匹配、token env 严格且双端一致、相对路径只按合同 root 解析', async () => {
  const roots: string[] = [];
  const fixture = async () => {
    const root = await mkdtemp(join(tmpdir(), 'envl-deploy-j8b-'));
    roots.push(root);
    return buildReadDeploymentFixture(root);
  };
  type MutableConfig = {
    knowledgeServiceUrl?: string;
    knowledgeServiceToken?: string;
    knowledgeStorePath?: string;
  };
  try {
    // QA02：http 默认 80 / https 默认 443 与 knowledge.port 匹配通过。
    const httpDefault = await fixture();
    const httpValue = httpDefault.base() as { config: MutableConfig };
    httpValue.config.knowledgeServiceUrl = 'http://127.0.0.1';
    await httpDefault.writeKnowledge({ port: 80 });
    await httpDefault.writeDeployment(httpValue as unknown as Record<string, unknown>);
    await assert.doesNotReject(() => withStrictGuidance(() => readDeployment(httpDefault.deploymentPath)));
    const httpsDefault = await fixture();
    const httpsValue = httpsDefault.base() as { config: MutableConfig };
    httpsValue.config.knowledgeServiceUrl = 'https://127.0.0.1';
    await httpsDefault.writeKnowledge({ port: 443 });
    await httpsDefault.writeDeployment(httpsValue as unknown as Record<string, unknown>);
    await assert.doesNotReject(() => withStrictGuidance(() => readDeployment(httpsDefault.deploymentPath)));
    // https 无端口（443）不得按固定 80 匹配 knowledge.port=80。
    const httpsMismatch = await fixture();
    const httpsMismatchValue = httpsMismatch.base() as { config: MutableConfig };
    httpsMismatchValue.config.knowledgeServiceUrl = 'https://127.0.0.1';
    await httpsMismatch.writeKnowledge({ port: 80 });
    await httpsMismatch.writeDeployment(httpsMismatchValue as unknown as Record<string, unknown>);
    await assert.rejects(() => readDeployment(httpsMismatch.deploymentPath),
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.url'));
    // 受管回环端点不漂移：外部 host、显式端口漂移均拒（带凭据/非 HTTP(S) URL 已由 config 校验先拒）。
    for (const badUrl of ['http://10.0.0.5:4310', 'http://127.0.0.1:4311']) {
      const bad = await fixture();
      const badValue = bad.base() as { config: MutableConfig };
      badValue.config.knowledgeServiceUrl = badUrl;
      await bad.writeDeployment(badValue as unknown as Record<string, unknown>);
      await assert.rejects(() => readDeployment(bad.deploymentPath),
        isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.url'), badUrl);
    }

    // QA03：token env 严格标识符且双端一致；错误不回显 env 名或明文值。
    const withTokenEnv = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      const previous = process.env[name];
      process.env[name] = 'synthetic-j8b-token-value';
      try {
        return await fn();
      } finally {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
    };
    const tokenValid = await fixture();
    const tokenValidValue = tokenValid.base() as { config: MutableConfig };
    tokenValidValue.config.knowledgeServiceToken = 'env:J8B_TEST_KNOWLEDGE_TOKEN';
    await tokenValid.writeKnowledge({ token: 'env:J8B_TEST_KNOWLEDGE_TOKEN' });
    await tokenValid.writeDeployment(tokenValidValue as unknown as Record<string, unknown>);
    await withTokenEnv('J8B_TEST_KNOWLEDGE_TOKEN', () => withStrictGuidance(() => readDeployment(tokenValid.deploymentPath)));
    const tokenInvalid = await fixture();
    await tokenInvalid.writeKnowledge({ token: 'env:BAD-NAME' });
    await assert.rejects(() => readDeployment(tokenInvalid.deploymentPath), (error: unknown) =>
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_INVALID', 'knowledgeService.token')(error)
      && !(error instanceof Error && error.message.includes('BAD-NAME')));
    const tokenDrift = await fixture();
    const tokenDriftValue = tokenDrift.base() as { config: MutableConfig };
    tokenDriftValue.config.knowledgeServiceToken = 'env:J8B_TEST_KNOWLEDGE_TOKEN';
    await tokenDrift.writeKnowledge({ token: 'env:OTHER_KNOWLEDGE_TOKEN' });
    await tokenDrift.writeDeployment(tokenDriftValue as unknown as Record<string, unknown>);
    await withTokenEnv('J8B_TEST_KNOWLEDGE_TOKEN', () => assert.rejects(() => readDeployment(tokenDrift.deploymentPath),
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.token')));
    const tokenSingleEnd = await fixture();
    await tokenSingleEnd.writeKnowledge({ token: 'env:DSH_KNOWLEDGE_HTTP_TOKEN' });
    await assert.rejects(() => readDeployment(tokenSingleEnd.deploymentPath),
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.token'));

    // QA04：相对路径只按合同 root 解析（cwd 在仓库根，不是临时部署根），越界/换代仍拒；不放松绝对封套约束。
    const relPolicy = await fixture();
    await relPolicy.writeKnowledge({ releasePolicyFile: 'releases/gen-a/release-policy.json' });
    await assert.doesNotReject(() => withStrictGuidance(() => readDeployment(relPolicy.deploymentPath)));
    const escapePolicy = await fixture();
    await escapePolicy.writeKnowledge({ releasePolicyFile: '../escape-policy.json' });
    await assert.rejects(() => readDeployment(escapePolicy.deploymentPath),
      isDeploymentKnowledgeError('DEPLOYMENT_KNOWLEDGE_MISMATCH', 'knowledgeService.releasePolicy'));
    const relStore = await fixture();
    await relStore.writeKnowledge({ storePath: 'knowledge/knowledge.sqlite' });
    await assert.doesNotReject(() => withStrictGuidance(() => readDeployment(relStore.deploymentPath)));
    const relEnvelope = await fixture();
    const relEnvelopeValue = relEnvelope.base() as { config: { worker: { releaseEnvelope: { path: string } } } };
    relEnvelopeValue.config.worker.releaseEnvelope.path = 'releases/gen-a/release-envelope.json';
    await relEnvelope.writeDeployment(relEnvelopeValue as unknown as Record<string, unknown>);
    await assert.rejects(() => readDeployment(relEnvelope.deploymentPath),
      (error: unknown) => error instanceof PlatformError && error.code === 'PLATFORM_CONFIG_INVALID');
  } finally {
    for (const root of roots) await rm(root, { recursive: true, force: true });
  }
});

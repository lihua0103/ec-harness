import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateConfig } from '../src/config.js';
import { readDeployment } from '../src/deployment.js';
import { configureControlService } from '../src/bootstrap.js';
import { PlatformControlService } from '../src/service.js';
import { ChildProcessWorkerExecutor, type ChildWorkerConfig } from '../src/child-worker.js';
import { PlatformError } from '../src/registry.js';
import { buildReleaseEnvelope, directoryDigest } from '../src/release-manifest.js';
import { assertWorkerReleaseEnvelope, type WorkerConfig } from '../src/worker.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:isolation-test', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:isolation-test', kind: 'service' };
const base = (): WorkerConfig => ({
  profile: 'synthetic', dshHome: tmpdir(), workspace: tmpdir(), runtimeBundleDigest: 'b'.repeat(64),
  osDomainPolicy: 'development-double',
});
const invalid = (error: unknown) => error instanceof PlatformError && error.code === 'PLATFORM_CONFIG_INVALID';

// Synthetic no-descendant runner ONLY. Exit evidence is never deployment data, so the proof is
// injected in code for these fixtures. This proves the evidence contract, NOT OS isolation — real
// Job-Object supervision is covered by execution-domain.test.ts (Windows).
const syntheticProof: NonNullable<ChildWorkerConfig['verifyTreeStopped']> = async ({ launchId }) => ({ launchId, stopped: true });

test('DP06-T01: configuration preserves isolation options and owns its allowlist copy', () => {
  const names = ['PATH', '_SYNTHETIC_1'];
  const worker = validateConfig({ worker: { ...base(), mode: 'child-process', isolateRunHome: true, envAllowlist: names } }).worker!;
  assert.equal(worker.isolateRunHome, true);
  assert.deepEqual(worker.envAllowlist, names);
  assert.notEqual(worker.envAllowlist, names);
  names.push('LATE_MUTATION');
  assert.deepEqual(worker.envAllowlist, ['PATH', '_SYNTHETIC_1']);
  // D15: a managed child-process deployment must explicitly declare BOTH isolateRunHome and an env
  // allowlist; an explicit empty array counts as declared.
  const empty = validateConfig({ worker: { ...base(), mode: 'child-process', isolateRunHome: true, envAllowlist: [] } }).worker!;
  assert.equal(empty.isolateRunHome, true);
  assert.deepEqual(empty.envAllowlist, []);
  assert.equal(validateConfig({ worker: base() }).worker?.envAllowlist, undefined);
  assert.equal(validateConfig({ worker: { ...base(), isolateRunHome: false } }).worker?.isolateRunHome, false);
});

test('OS domain policy is explicit: required refuses in-process or a missing execution domain', () => {
  const bare = () => ({ profile: 'synthetic', dshHome: tmpdir(), workspace: tmpdir(), runtimeBundleDigest: 'b'.repeat(64) });
  // 没写策略 = 配置拒绝：不允许“缺省即放行”。
  assert.throws(() => validateConfig({ worker: bare() }), invalid);
  assert.throws(() => validateConfig({ worker: { ...bare(), osDomainPolicy: 'required' } }), invalid);
  assert.throws(() => validateConfig({ worker: { ...bare(), mode: 'in-process', osDomainPolicy: 'required' } }), invalid);
  assert.throws(
    () => validateConfig({ worker: { ...bare(), mode: 'child-process', isolateRunHome: true, envAllowlist: [], osDomainPolicy: 'required' } }),
    invalid,
    'required 但没有 executionDomain',
  );
  const production = validateConfig({
    worker: {
      ...bare(), mode: 'child-process', isolateRunHome: true, envAllowlist: [],
      osDomainPolicy: 'required', executionDomain: { kind: 'windows-job' },
    },
  }).worker!;
  assert.equal(production.osDomainPolicy, 'required');
  assert.deepEqual(production.executionDomain, { kind: 'windows-job' });
  // in-process 只在显式 development-double 下放行（开发/测试替身）。
  const dev = validateConfig({ worker: { ...bare(), osDomainPolicy: 'development-double' } }).worker!;
  assert.equal(dev.osDomainPolicy, 'development-double');
  assert.equal(dev.mode, undefined);
});

test('DP06-T01/T03: invalid types, names, reserved keys and unsupported modes fail closed', () => {
  const patches: Record<string, unknown>[] = [
    { isolateRunHome: 'true' }, { isolateRunHome: null }, { isolateRunHome: 1 },
    { envAllowlist: 'PATH' }, { envAllowlist: null }, { envAllowlist: [1] },
    ...['', ' ', 'BAD-NAME', '1BAD', 'A=B', 'A\u0000B', 'DSH_HOME', 'dsh_home', 'DsH_HoMe'].map((name) => ({ envAllowlist: [name] })),
    { unknownIsolationOption: true }, { mode: 'container' },
  ];
  for (const patch of patches) {
    assert.throws(() => validateConfig({ worker: { ...base(), mode: 'child-process', isolateRunHome: true, envAllowlist: [], ...patch } }), invalid, JSON.stringify(patch));
  }
  for (const mode of [undefined, 'in-process']) {
    for (const patch of [{ isolateRunHome: true }, { envAllowlist: [] }, { envAllowlist: ['PATH'] }]) {
      assert.throws(() => validateConfig({ worker: { ...base(), mode, ...patch } }), invalid);
    }
  }
  // D15: managed child-process must declare isolateRunHome=true AND an env allowlist (either missing
  // is a refusal). A relative release-envelope path or relative patch file is refused too.
  assert.throws(() => validateConfig({ worker: { ...base(), mode: 'child-process' } }), invalid);
  assert.throws(() => validateConfig({ worker: { ...base(), mode: 'child-process', isolateRunHome: true } }), invalid);
  assert.throws(() => validateConfig({ worker: { ...base(), mode: 'child-process', envAllowlist: [] } }), invalid);
  assert.throws(() => validateConfig({ worker: { ...base(), mode: 'child-process', isolateRunHome: false, envAllowlist: [] } }), invalid);
  assert.throws(() => validateConfig({ worker: { ...base(), mode: 'child-process', isolateRunHome: true, envAllowlist: [], releaseEnvelope: { path: 'relative.json' } } }), invalid);
  assert.throws(() => validateConfig({ worker: { ...base(), mode: 'child-process', isolateRunHome: true, envAllowlist: [], releaseEnvelope: { path: join(tmpdir(), 'e.json'), patches: { 'model-route': 'rel.yml' } } } }), invalid);
  const released = validateConfig({ worker: { ...base(), mode: 'child-process', isolateRunHome: true, envAllowlist: [], releaseEnvelope: { path: join(tmpdir(), 'e.json'), patches: { 'model-route': join(tmpdir(), 'p.yml') } } } }).worker!;
  assert.deepEqual(released.releaseEnvelope, { path: join(tmpdir(), 'e.json'), patches: { 'model-route': join(tmpdir(), 'p.yml') } });
  // D15/R2: the execution-domain declaration is child-process only and closed-schema.
  const domain = validateConfig({
    worker: { ...base(), mode: 'child-process', isolateRunHome: true, envAllowlist: [], executionDomain: { kind: 'windows-job', helperPath: join(tmpdir(), 'helper.exe') } },
  }).worker!;
  assert.deepEqual(domain.executionDomain, { kind: 'windows-job', helperPath: join(tmpdir(), 'helper.exe') });
  for (const patch of [
    { executionDomain: { kind: 'container' } },
    { executionDomain: { kind: 'windows-job', helperPath: 'relative.exe' } },
    { executionDomain: { kind: 'windows-job', startTimeoutMs: 0 } },
    { executionDomain: { kind: 'windows-job', unknownOption: true } },
    { executionDomain: null },
  ]) {
    assert.throws(
      () => validateConfig({ worker: { ...base(), mode: 'child-process', isolateRunHome: true, envAllowlist: [], ...patch } }),
      invalid,
      JSON.stringify(patch),
    );
  }
  assert.throws(
    () => validateConfig({ worker: { ...base(), mode: 'in-process', executionDomain: { kind: 'windows-job' } } }),
    invalid,
  );
});

test('bootstrap rejects unsupported options even when configuration parsing is bypassed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dp06-bootstrap-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  try {
    assert.throws(() => configureControlService(service, { worker: { ...base(), isolateRunHome: true } }), invalid);
    assert.throws(() => configureControlService(service, { worker: { ...base(), mode: 'in-process', envAllowlist: [] } }), invalid);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an isolated run home refuses to start when the deployed profile is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dp06-profile-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    const home = join(root, 'home');
    const workspace = join(root, 'work');
    await mkdir(home);
    await mkdir(workspace);
    const artifactDir = join(root, 'installed', 'plugin-listing', 'lib');
    await mkdir(artifactDir, { recursive: true });
    await writeFile(join(artifactDir, 'index.js'), 'synthetic');
    const runnerPath = join(root, 'runner.mjs');
    await writeFile(runnerPath, runner);
    const app = draft();
    app.providers[0].artifactDigest = directoryDigest(artifactDir);
    service.setExecutor(new ChildProcessWorkerExecutor({
      ...base(), dshHome: home, workspace, runnerPath, mode: 'child-process', isolateRunHome: true,
      timeoutMs: 10_000, pluginArtifactPaths: { 'plugin-listing': artifactDir },
    } as WorkerConfig));
    service.registerApp(app, operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await assert.rejects(
      service.dispatchRun(run.runId, run.snapshot.revision, supervisor),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_PROFILE_MISSING',
    );
    assert.equal(service.attempts(run.runId, operator)[0].state, 'FAILED');
    // The profile was missing before any runner existed: a provable refusal settles as a
    // diagnostic terminal failure, not UNKNOWN and not an automatic retry.
    const settled = service.getRun(run.runId, operator).snapshot;
    assert.equal(settled.state, 'FAILED');
    assert.match(settled.reason ?? '', /WORKER_LAUNCH_NOT_STARTED:WORKER_PROFILE_MISSING/);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// The runner inspects only synthetic variable presence, never environment or credential values.
const runner = `import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const job = JSON.parse(await readFile(process.argv[2], 'utf8'));
const observation = {
  homeMatches: process.env.DSH_HOME === job.harness.dshHome,
  isolated: job.harness.dshHome.endsWith(join('run-home', job.runId)),
  allowedPresent: Object.hasOwn(process.env, 'DP06_ALLOWED_SYNTHETIC'),
  sentinelPresent: Object.hasOwn(process.env, 'DP06_DENIED_SYNTHETIC'),
  homeKeyCount: Object.keys(process.env).filter(k => k.toUpperCase() === 'DSH_HOME').length,
  parentMarkerCopied: await readFile(join(job.harness.dshHome, 'parent-synthetic-marker'), 'utf8').then(() => true, () => false),
  profileVisible: await readFile(join(job.harness.dshHome, 'profiles', job.harness.profile, 'package.json'), 'utf8').then(() => true, () => false),
};
await writeFile(join(job.workspace, 'observation.json'), JSON.stringify(observation));
await writeFile(join(job.workspace, 'platform-result.json'), JSON.stringify({ status: 'succeeded', summary: 'synthetic boundary verified', artifacts: [{ name: 'observation.json', path: 'observation.json' }] }));
process.stdout.write(JSON.stringify({ type: 'result', result: { sessionId: 'synthetic', finalResponse: 'synthetic boundary verified', finishReason: 'completed', events: [
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: 'synthetic-input', content: [{ type: 'text', text: job.prompt }] }] } },
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
] } }) + '\\n');
`;

for (const scenario of ['allowed', 'empty', 'reserved-direct', 'inherited-direct'] as const) {
  test(`DP06-T01/T03 synthetic standard entry / child boundary: ${scenario}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dp06-boundary-'));
    const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
    const keys = ['DSH_HOME', 'dsh_home', 'DsH_HoMe', 'DP06_ALLOWED_SYNTHETIC', 'DP06_DENIED_SYNTHETIC'];
    const saved = keys.map((key) => process.env[key]);
    try {
      process.env.DSH_HOME = join(root, 'parent-not-worker');
      process.env.dsh_home = join(root, 'alias-not-worker');
      process.env.DsH_HoMe = join(root, 'mixed-not-worker');
      process.env.DP06_ALLOWED_SYNTHETIC = 'synthetic';
      process.env.DP06_DENIED_SYNTHETIC = 'synthetic';
      const home = join(root, 'home');
      const workspace = join(root, 'work');
      await mkdir(home);
      await writeFile(join(home, 'parent-synthetic-marker'), 'synthetic-only');
      // The deployed profile must remain visible from every home; an isolated home gets a link.
      await mkdir(join(home, 'profiles', base().profile), { recursive: true });
      await writeFile(join(home, 'profiles', base().profile, 'package.json'), JSON.stringify({ name: 'synthetic-profile' }));
      await mkdir(workspace);
      const runnerPath = join(root, 'runner.mjs');
      await writeFile(runnerPath, runner);
      // DP03: a managed child entrance requires complete installed-artifact coverage. The
      // synthetic install is a real directory whose digest is bound into the registered release.
      const artifactDir = join(root, 'installed', 'plugin-listing', 'lib');
      await mkdir(artifactDir, { recursive: true });
      await writeFile(join(artifactDir, 'index.js'), 'synthetic-managed-artifact');
      const app = draft();
      app.providers[0].artifactDigest = directoryDigest(artifactDir);
      const config: WorkerConfig = {
        ...base(), dshHome: home, workspace, runnerPath, mode: 'child-process', isolateRunHome: true,
        timeoutMs: 10_000,
        pluginArtifactPaths: { 'plugin-listing': artifactDir },
        ...(scenario === 'inherited-direct' ? {} : { envAllowlist: scenario === 'empty' ? [] : ['DP06_ALLOWED_SYNTHETIC'] }),
      };
      if (scenario === 'allowed' || scenario === 'empty') {
        await writeFile(join(root, 'app.json'), JSON.stringify(app));
        await writeFile(join(root, 'deployment.json'), JSON.stringify({
          config: { worker: config, knowledgeStorePath: join(root, 'absent-knowledge.sqlite') },
          applications: ['app.json'],
          catalog: {
            catalogId: 'synthetic.catalog', runtimeBundleDigest: 'b'.repeat(64), defaultSelectionId: 'synthetic.model',
            entries: [{ selectionId: 'synthetic.model', provider: 'synthetic', model: 'synthetic', displayName: 'Synthetic', adapter: 'synthetic', adapterVersion: '1', enabled: true, verification: 'provider-declared', capabilities: { contextWindow: 1000, modalities: ['text'] }, parameters: { maxTokens: true } }],
          },
        }));
        const deployment = await readDeployment(join(root, 'deployment.json'));
        assert.deepEqual(deployment.config.worker?.envAllowlist, config.envAllowlist);
        assert.equal(deployment.config.worker?.isolateRunHome, config.isolateRunHome);
        configureControlService(service, deployment.config);
        // Exit evidence is code-only (never deployment data), so this synthetic no-descendant
        // fixture binds the proof explicitly after the managed wiring is validated. The boundary
        // assertions below are unchanged; OS-domain supervision is exercised in execution-domain.test.ts.
        service.setExecutor(new ChildProcessWorkerExecutor({ ...config, verifyTreeStopped: syntheticProof }));
        for (const app of deployment.applications) service.registerApp(app, operator);
      } else {
        // Defense in depth: direct executor callers cannot replace platform home either.
        if (scenario === 'reserved-direct') config.envAllowlist!.push('DSH_HOME', 'dsh_home', 'DsH_HoMe');
        service.setExecutor(new ChildProcessWorkerExecutor({ ...config, verifyTreeStopped: syntheticProof }));
        service.registerApp(app, operator);
      }
      const homes = new Set<string>();
      for (let runIndex = 0; runIndex < 2; runIndex++) {
        const run = service.createRun('listing', '1.0.0', {}, operator);
        homes.add(config.isolateRunHome ? join(home, 'run-home', run.runId) : home);
        await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
        let state = '';
        for (let attempt = 0; attempt < 1000; attempt++) {
          state = service.getRun(run.runId, operator).snapshot.state;
          if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(state, 'SUCCEEDED', service.getRun(run.runId, operator).snapshot.reason ?? 'child did not settle');
        const observation = JSON.parse(await readFile(join(workspace, run.runId, 'observation.json'), 'utf8'));
        assert.deepEqual(observation, {
          homeMatches: true, isolated: true,
          // H01-05：默认最小白名单（未显式声明 envAllowlist，'inherited-direct'）→ 红标
          //  sentinel 不可见；显式允许清单（'allowed'/'reserved-direct'）才透传白名单变量。
          allowedPresent: scenario === 'allowed' || scenario === 'reserved-direct', sentinelPresent: false, homeKeyCount: 1,
          parentMarkerCopied: false, profileVisible: true,
        });
        assert.equal(service.attempts(run.runId, operator)[0].processMode, 'child-process');
        assert.equal(service.artifacts(run.runId, operator).length, 1);
      }
      assert.equal(homes.size, 2);
      for (const runHome of homes) {
        assert.equal(await readFile(join(runHome, 'parent-synthetic-marker'), 'utf8').then(() => true, () => false), false);
      }
      assert.equal(await readFile(join(home, 'parent-synthetic-marker'), 'utf8'), 'synthetic-only');
    } finally {
      keys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
      service.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
}

// ---------------------------------------------------------------------------------------------------
// D15 — per-Run authorization/credentials/process-tree supervision (synthetic slice).
// Windows OS isolation (ACL/Job Object/firewall) and a real STS are NOT_RUN; these tests prove the
// wiring and fail-closed semantics only.
// ---------------------------------------------------------------------------------------------------

const D15_PATCH_TEXT = '- id: model-route\n  config:\n    model: synthetic\n';
const sha256Text = (text: string): string => createHash('sha256').update(text).digest('hex');
const FAKE_CREDENTIAL = 'synthetic-cred-9f3a2b';
const D15_CRED_ENV = 'D15_FAKE_CREDENTIAL';

const sealedEnvelope = (patchDigest: string) => buildReleaseEnvelope({
  source: {
    engine: { checkout: 'synthetic-engine', commit: 'a'.repeat(40), package: '@deepseek-ai/dsh-root', version: '0.2.2-rc.5' },
    packages: [],
    generator: { script: 'scripts/workbench-deployment.cjs', inputs: { managed: true } },
  },
  effective: {
    profile: 'synthetic', runtimeBundleDigest: 'b'.repeat(64), bundles: ['@deepseek-ai/dsh-base'],
    patches: [{ id: 'model-route', digest: patchDigest }], overlays: [],
    sdk: { client: '@deepseek-ai/dsh-sdk-client', version: '0.2.2-rc.5' },
    dependencies: { lock: null }, plugins: [],
    model: {
      defaultSelectionId: 'model.synthetic',
      routes: [{ provider: 'synthetic', model: 'synthetic', baseURL: 'https://example.invalid', apiKeyEnv: 'SYNTHETIC_API_KEY', adapter: 'synthetic', adapterVersion: '1' }],
    },
  },
});

const waitForState = async (service: PlatformControlService, runId: string): Promise<string> => {
  for (let attempt = 0; attempt < 600; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return service.getRun(runId, operator).snapshot.state;
};

// A runner that reports credential/env/job observations without ever echoing the secret value.
const credentialRunner = `import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const raw = await readFile(process.argv[2], 'utf8');
const job = JSON.parse(raw);
const cred = process.env.${D15_CRED_ENV};
const mode = process.env.D15_CRED_MODE ?? 'success';
if (mode === 'leak') {
  process.stderr.write('upstream rejected: Authorization: ' + (cred ?? 'MISSING') + '\\n');
  process.exit(3);
}
const observation = {
  credentialPresent: Object.hasOwn(process.env, '${D15_CRED_ENV}'),
  credentialNonEmpty: typeof cred === 'string' && cred.length > 0,
  jobContainsCredential: typeof cred === 'string' && cred.length > 0 ? raw.includes(cred) : false,
};
await writeFile(join(job.workspace, 'cred-observation.json'), JSON.stringify(observation));
await writeFile(join(job.workspace, 'platform-result.json'), JSON.stringify({ status: 'succeeded', summary: 'cred ok', artifacts: [{ name: 'cred-observation.json', path: 'cred-observation.json' }] }));
process.stdout.write(JSON.stringify({ type: 'result', result: { sessionId: 's1', finalResponse: 'cred ok', finishReason: 'completed', events: [
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: 'i1', content: [{ type: 'text', text: job.prompt }] }] } },
  { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
] } }) + '\\n');
`;

test('D15: a development double may inherit env and share home, but only when explicitly marked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'd15-devdbl-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  const keys = ['DSH_HOME', 'DP06_DENIED_SYNTHETIC'];
  const saved = keys.map((key) => process.env[key]);
  try {
    process.env.DSH_HOME = join(root, 'parent-not-worker');
    process.env.DP06_DENIED_SYNTHETIC = 'synthetic';
    const home = join(root, 'home');
    const workspace = join(root, 'work');
    await mkdir(home);
    await writeFile(join(home, 'parent-synthetic-marker'), 'synthetic-only');
    await mkdir(join(home, 'profiles', base().profile), { recursive: true });
    await writeFile(join(home, 'profiles', base().profile, 'package.json'), JSON.stringify({ name: 'synthetic-profile' }));
    await mkdir(workspace);
    const runnerPath = join(root, 'runner.mjs');
    await writeFile(runnerPath, runner);
    service.setExecutor(new ChildProcessWorkerExecutor({
      ...base(), dshHome: home, workspace, runnerPath, mode: 'child-process',
      developmentDouble: true, timeoutMs: 10_000, verifyTreeStopped: syntheticProof,
    } as ChildWorkerConfig));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(await waitForState(service, run.runId), 'SUCCEEDED', service.getRun(run.runId, operator).snapshot.reason ?? '');
    const observation = JSON.parse(await readFile(join(workspace, run.runId, 'observation.json'), 'utf8'));
    assert.deepEqual(observation, {
      homeMatches: true, isolated: false, allowedPresent: false, sentinelPresent: true,
      homeKeyCount: 1, parentMarkerCopied: true, profileVisible: true,
    });
  } finally {
    keys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('D15: the worker entrance re-verifies the release envelope; a byte divergence is WORKER_ENVELOPE_MISMATCH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'd15-envelope-'));
  try {
    const patch = join(root, 'model-route.patch.yml');
    await writeFile(patch, D15_PATCH_TEXT);
    const envelopePath = join(root, 'release-envelope.json');
    await writeFile(envelopePath, JSON.stringify(sealedEnvelope(sha256Text(D15_PATCH_TEXT))));
    const config: WorkerConfig = {
      ...base(), mode: 'child-process', isolateRunHome: true, envAllowlist: [],
      releaseEnvelope: { path: envelopePath, patches: { 'model-route': patch } },
    };
    await assertWorkerReleaseEnvelope(config); // matching bytes verify
    await writeFile(patch, `${D15_PATCH_TEXT}# tampered\n`);
    await assert.rejects(
      () => assertWorkerReleaseEnvelope(config),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_ENVELOPE_MISMATCH',
    );
    // A structural problem keeps its own D08 code instead of being flattened into MISMATCH.
    await writeFile(patch, D15_PATCH_TEXT);
    const undeclared: WorkerConfig = { ...config, releaseEnvelope: { path: envelopePath } };
    await assert.rejects(
      () => assertWorkerReleaseEnvelope(undeclared),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_ENVELOPE_PATCH_UNDECLARED',
    );
    // No envelope configured is a no-op.
    await assertWorkerReleaseEnvelope({ ...base() });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('D15: a managed dispatch refuses a tampered envelope before any launch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'd15-envelope-dispatch-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    const home = join(root, 'home');
    const workspace = join(root, 'work');
    await mkdir(home);
    await mkdir(workspace);
    const patch = join(root, 'model-route.patch.yml');
    await writeFile(patch, D15_PATCH_TEXT);
    const envelopePath = join(root, 'release-envelope.json');
    await writeFile(envelopePath, JSON.stringify(sealedEnvelope(sha256Text(D15_PATCH_TEXT))));
    await writeFile(patch, 'tampered-after-seal'); // diverge from the sealed digest
    const runnerPath = join(root, 'runner.mjs');
    await writeFile(runnerPath, runner);
    const artifactDir = join(root, 'installed', 'plugin-listing', 'lib');
    await mkdir(artifactDir, { recursive: true });
    await writeFile(join(artifactDir, 'index.js'), 'synthetic-managed-artifact');
    const app = draft();
    app.providers[0].artifactDigest = directoryDigest(artifactDir);
    service.setExecutor(new ChildProcessWorkerExecutor({
      ...base(), dshHome: home, workspace, runnerPath, mode: 'child-process', isolateRunHome: true,
      envAllowlist: [], timeoutMs: 5000,
      pluginArtifactPaths: { 'plugin-listing': artifactDir },
      releaseEnvelope: { path: envelopePath, patches: { 'model-route': patch } },
    } as WorkerConfig));
    service.registerApp(app, operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await assert.rejects(
      service.dispatchRun(run.runId, run.snapshot.revision, supervisor),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_ENVELOPE_MISMATCH',
    );
    assert.equal(service.attempts(run.runId, operator)[0].state, 'FAILED');
    const settled = service.getRun(run.runId, operator).snapshot;
    assert.equal(settled.state, 'FAILED');
    assert.match(settled.reason ?? '', /WORKER_LAUNCH_NOT_STARTED:WORKER_ENVELOPE_MISMATCH/);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('D15: per-Run credentials enter only through the env allowlist and never the job file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'd15-cred-ok-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    const home = join(root, 'home');
    const workspace = join(root, 'work');
    await mkdir(home);
    await mkdir(workspace);
    const runnerPath = join(root, 'runner.mjs');
    await writeFile(runnerPath, credentialRunner);
    process.env.D15_CRED_MODE = 'success';
    service.setExecutor(new ChildProcessWorkerExecutor({
      ...base(), dshHome: home, workspace, runnerPath, mode: 'child-process',
      envAllowlist: [D15_CRED_ENV], developmentDouble: true, timeoutMs: 10_000,
      verifyTreeStopped: syntheticProof,
      credentialSource: { resolve: () => ({ values: { [D15_CRED_ENV]: FAKE_CREDENTIAL }, expiresAt: Date.now() + 60_000 }) },
    } as ChildWorkerConfig));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(await waitForState(service, run.runId), 'SUCCEEDED', service.getRun(run.runId, operator).snapshot.reason ?? '');
    const observation = JSON.parse(await readFile(join(workspace, run.runId, 'cred-observation.json'), 'utf8'));
    assert.deepEqual(observation, { credentialPresent: true, credentialNonEmpty: true, jobContainsCredential: false });
  } finally {
    delete process.env.D15_CRED_MODE;
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('D15: a credential echoed back on stderr is redacted from the settled error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'd15-cred-leak-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    const home = join(root, 'home');
    const workspace = join(root, 'work');
    await mkdir(home);
    await mkdir(workspace);
    const runnerPath = join(root, 'runner.mjs');
    await writeFile(runnerPath, credentialRunner);
    process.env.D15_CRED_MODE = 'leak';
    service.setExecutor(new ChildProcessWorkerExecutor({
      ...base(), dshHome: home, workspace, runnerPath, mode: 'child-process',
      envAllowlist: [D15_CRED_ENV, 'D15_CRED_MODE'], developmentDouble: true, timeoutMs: 10_000,
      verifyTreeStopped: syntheticProof,
      credentialSource: { resolve: () => ({ values: { [D15_CRED_ENV]: FAKE_CREDENTIAL }, expiresAt: Date.now() + 60_000 }) },
    } as ChildWorkerConfig));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(await waitForState(service, run.runId), 'FAILED');
    const reason = service.getRun(run.runId, operator).snapshot.reason ?? '';
    assert.match(reason, /WORKER_EXIT_3/);
    assert.match(reason, /\[REDACTED\]/);
    assert.equal(reason.includes(FAKE_CREDENTIAL), false);
    // The value is also absent from every persisted launch-attempt record.
    assert.equal(JSON.stringify(service.attempts(run.runId, operator)).includes(FAKE_CREDENTIAL), false);
  } finally {
    delete process.env.D15_CRED_MODE;
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('D15: a credential for an undeclared env name is refused before spawn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'd15-cred-denied-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    const home = join(root, 'home');
    const workspace = join(root, 'work');
    await mkdir(home);
    await mkdir(workspace);
    const runnerPath = join(root, 'runner.mjs');
    await writeFile(runnerPath, credentialRunner);
    service.setExecutor(new ChildProcessWorkerExecutor({
      ...base(), dshHome: home, workspace, runnerPath, mode: 'child-process',
      envAllowlist: [], developmentDouble: true, timeoutMs: 5000,
      credentialSource: { resolve: () => ({ values: { [D15_CRED_ENV]: FAKE_CREDENTIAL } }) },
    } as WorkerConfig));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await assert.rejects(
      service.dispatchRun(run.runId, run.snapshot.revision, supervisor),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_CREDENTIAL_NOT_ALLOWLISTED',
    );
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'FAILED');
    assert.match(
      service.getRun(run.runId, operator).snapshot.reason ?? '',
      /WORKER_LAUNCH_NOT_STARTED:WORKER_CREDENTIAL_NOT_ALLOWLISTED/,
    );
    assert.equal(service.attempts(run.runId, operator)[0].state, 'FAILED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('D15: an expired credential lease is refused before spawn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'd15-cred-expired-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    const home = join(root, 'home');
    const workspace = join(root, 'work');
    await mkdir(home);
    await mkdir(workspace);
    const runnerPath = join(root, 'runner.mjs');
    await writeFile(runnerPath, credentialRunner);
    service.setExecutor(new ChildProcessWorkerExecutor({
      ...base(), dshHome: home, workspace, runnerPath, mode: 'child-process',
      envAllowlist: [D15_CRED_ENV], developmentDouble: true, timeoutMs: 5000,
      credentialSource: { resolve: () => ({ values: { [D15_CRED_ENV]: FAKE_CREDENTIAL }, expiresAt: Date.now() - 1000 }) },
    } as WorkerConfig));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await assert.rejects(
      service.dispatchRun(run.runId, run.snapshot.revision, supervisor),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORKER_CREDENTIAL_EXPIRED',
    );
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'FAILED');
    assert.match(
      service.getRun(run.runId, operator).snapshot.reason ?? '',
      /WORKER_LAUNCH_NOT_STARTED:WORKER_CREDENTIAL_EXPIRED/,
    );
    assert.equal(service.attempts(run.runId, operator)[0].state, 'FAILED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('D15: a detected leftover process for the run yields UNKNOWN and refuses the new launch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'd15-residual-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: true });
  try {
    const home = join(root, 'home');
    const workspace = join(root, 'work');
    await mkdir(home);
    await mkdir(workspace);
    const runnerPath = join(root, 'runner.mjs');
    await writeFile(runnerPath, runner);
    const probed: string[] = [];
    service.setExecutor(new ChildProcessWorkerExecutor({
      ...base(), dshHome: home, workspace, runnerPath, mode: 'child-process', isolateRunHome: true,
      envAllowlist: [], developmentDouble: true, timeoutMs: 5000,
      residualProbe: (runId: string) => { probed.push(runId); return { active: true, launchId: 'prev-launch-xyz', pids: [424242] }; },
    } as WorkerConfig));
    service.registerApp(draft(), operator);
    const run = service.createRun('listing', '1.0.0', {}, operator);
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    assert.equal(await waitForState(service, run.runId), 'UNKNOWN');
    const reason = service.getRun(run.runId, operator).snapshot.reason ?? '';
    assert.match(reason, /WORKER_PROCESS_TREE_RESIDUAL/);
    assert.match(reason, /prev-launch-xyz/);
    assert.deepEqual(probed, [run.runId]);
    // No child was spawned: the success runner never wrote its workspace marker.
    assert.equal(await readFile(join(workspace, run.runId, 'out.txt'), 'utf8').then(() => true, () => false), false);
    assert.equal(service.attempts(run.runId, operator)[0].state, 'UNKNOWN');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

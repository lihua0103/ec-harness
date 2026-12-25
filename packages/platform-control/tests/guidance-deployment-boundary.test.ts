/** EL-07/J4：边界反例——计划分叉详细比对、执行器只认权威 deploymentPath 加载外置路径、
 *  坏声明/越界/读失败明确诊断（严格拒、关态留痕）、失败不破坏上一版引用。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecutionPlan } from '@ec-clinical/platform-runtime';
import { readDeployment } from '../src/deployment.js';
import { PlatformError, diffClinicalRoleSnapshots } from '../src/registry.js';
import { buildAppReleaseDraft, buildClinicalRoleSnapshotDeclaration, readClinicalRoleManifests } from '../src/release-manifest.js';
import { loadWorkerGuidanceEvidence, workerPrompt, type WorkerConfig } from '../src/worker.js';

const REAL_MANIFEST = JSON.parse(
  readFileSync(new URL('../../platform-knowledge/knowledge/manifest.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;
const DM_GUIDANCE = 'DM 角色指引：核对 CRF 缺失项与逻辑校验（合成）。';
const QC_GUIDANCE = 'QC 角色指引（合成）。';
const ROLE_MANIFEST = {
  ...REAL_MANIFEST,
  pluginId: 'test-role-provider',
  clinicalRoles: [
    { id: 'clinical.dm', version: '2.0.0', topics: ['review'], capabilities: [], priority: 100, guidance: DM_GUIDANCE },
    { id: 'clinical.qc', version: '2.0.0', topics: ['review'], capabilities: [], priority: 100, guidance: QC_GUIDANCE },
  ],
};
delete (ROLE_MANIFEST as Record<string, unknown>).clinicalRoleRequirements;
const RUNTIME_DIGEST = 'b'.repeat(64);

const withStrictEnv = async <T>(strict: boolean, fn: () => Promise<T> | T): Promise<T> => {
  const previous = process.env.GUIDANCE_DIGEST_STRICT;
  process.env.GUIDANCE_DIGEST_STRICT = strict ? '1' : '0';
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.GUIDANCE_DIGEST_STRICT;
    else process.env.GUIDANCE_DIGEST_STRICT = previous;
  }
};

const buildGeneration = (dir: string, gen: string) => {
  const genDir = join(dir, 'releases', gen);
  mkdirSync(genDir, { recursive: true });
  const draft = buildAppReleaseDraft({
    application: {
      appId: 'ec.listing', displayName: 'Listing', description: '合成',
      capabilityId: 'ec.listing.develop', capabilityVersion: '3.0.0', knowledgePluginId: 'test-role-provider',
    },
    manifest: { name: '@ec-clinical/test-plugin', version: '0.2.0' },
    pluginId: 'test-plugin',
    artifactDigest: 'a'.repeat(64),
    runtimeBundleDigest: RUNTIME_DIGEST,
    clinicalRoleManifests: readClinicalRoleManifests([join(dir, 'trusted')]),
  }).draft;
  const releasePath = join(genDir, 'release-app.json');
  writeFileSync(releasePath, JSON.stringify(draft, null, 2));
  const declaration = buildClinicalRoleSnapshotDeclaration([join(dir, 'trusted')]);
  writeFileSync(join(genDir, 'clinical-role-snapshot.json'), JSON.stringify(declaration, null, 2));
  return { genDir, draft, declaration, releasePath };
};

const writeDeployment = (dir: string, name: string, gen: string) => {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify({
    clinicalRoleSnapshot: `releases/${gen}/clinical-role-snapshot.json`,
    config: {
      storePath: join(dir, 'control.sqlite'),
      requireArtifacts: false,
      worker: {
        profile: 'worker', dshHome: join(dir, 'home'), workspace: join(dir, 'runs'),
        patches: [join(dir, 'unused.patch.yml')], runtimeBundleDigest: RUNTIME_DIGEST,
        osDomainPolicy: 'development-double',
      },
    },
    applications: [`releases/${gen}/release-app.json`],
    catalog: {
      catalogId: 'local.test', runtimeBundleDigest: RUNTIME_DIGEST, defaultSelectionId: 'model.test',
      entries: [{
        selectionId: 'model.test', provider: 'test', model: 'test', displayName: 'Test', description: '测试路由',
        adapter: 'pi-ai', adapterVersion: '1.0.0', enabled: true, verification: 'provider-declared',
        capabilities: { contextWindow: 1000, modalities: ['text'] }, parameters: { maxTokens: true },
      }],
    },
  }, null, 2));
  return file;
};

const buildDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-boundary-'));
  const trusted = join(dir, 'trusted');
  mkdirSync(join(trusted, 'knowledge'), { recursive: true });
  writeFileSync(join(trusted, 'package.json'), JSON.stringify({ name: '@ec-clinical/test-role-provider', version: '0.1.0' }));
  writeFileSync(join(trusted, 'knowledge', 'manifest.json'), JSON.stringify(ROLE_MANIFEST));
  return dir;
};

const asPlan = (draft: ReturnType<typeof buildGeneration>['draft']): ExecutionPlan => ({
  appId: draft.descriptor.appId,
  appVersion: draft.descriptor.version,
  runtimeBundleDigest: RUNTIME_DIGEST,
  requirements: [],
  capabilities: [{
    capabilityId: 'ec.listing.develop', version: '3.0.0', pluginId: 'test-plugin', pluginVersion: '0.2.0',
    artifactDigest: 'a'.repeat(64), protocolVersion: '1', inputSchemaVersion: '1', outputSchemaVersion: '1', dependencies: [],
  }],
  planDigest: 'p'.repeat(64),
  ...(draft.clinicalRoles !== undefined ? { clinicalRoles: draft.clinicalRoles } : {}),
} as ExecutionPlan);

const runOf = (draft: ReturnType<typeof buildGeneration>['draft']) => ({
  runId: 'run-boundary-1', appId: draft.descriptor.appId, appVersion: draft.descriptor.version,
  input: { clinicalRoleSelection: { roles: [{ id: 'clinical.dm', version: '2.0.0' }, { id: 'clinical.qc', version: '2.0.0' }] } },
}) as Parameters<typeof workerPrompt>[0];

const auditOf = (prompt: string): Record<string, any> => {
  const line = prompt.split('\n').find((entry) => entry.startsWith('临床角色指引快照校验: '));
  assert.ok(line);
  return JSON.parse(line.slice('临床角色指引快照校验: '.length)) as Record<string, any>;
};

test('CR01 计划分叉：直接比对 release 与 plan 详细快照（角色字段与 requirements）', () => {
  const dir = buildDir();
  try {
    const { draft } = buildGeneration(dir, 'gen-a');
    const releaseSnapshot = draft.clinicalRoles;
    assert.ok(releaseSnapshot);
    const same = JSON.parse(JSON.stringify(releaseSnapshot));
    assert.equal(diffClinicalRoleSnapshots(releaseSnapshot, same as ExecutionPlan['clinicalRoles']), undefined);
    const changedRole = JSON.parse(JSON.stringify(releaseSnapshot));
    changedRole.roles[0].guidance = '分叉指引';
    assert.match(diffClinicalRoleSnapshots(releaseSnapshot, changedRole) ?? '', /ROLE_CHANGED clinical\.\w+@/);
    const changedRequirements = JSON.parse(JSON.stringify(releaseSnapshot));
    changedRequirements.requirements.push({ pluginId: 'test-role-provider', id: 'clinical.dm', version: '2.0.0' });
    assert.match(diffClinicalRoleSnapshots(releaseSnapshot, changedRequirements) ?? '', /requirements\/摘要/);
    assert.equal(diffClinicalRoleSnapshots(releaseSnapshot, undefined), '快照缺失');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('真实执行器加载外置权威 deploymentPath：readDeployment 注入绝对路径，worker 严格模式全跳 verified', async () => {
  const dir = buildDir();
  try {
    const { draft, genDir } = buildGeneration(dir, 'gen-a');
    const deploymentFile = writeDeployment(dir, 'deployment.json', 'gen-a');
    const loaded = await withStrictEnv(true, () => readDeployment(deploymentFile));
    const config = loaded.config.worker as WorkerConfig;
    assert.equal(config.deploymentPath, deploymentFile);
    assert.notEqual(genDir, join(config.workspace, '..'));
    const evidence = await loadWorkerGuidanceEvidence(asPlan(draft), config);
    assert.equal(evidence.issues, undefined);
    assert.ok(evidence.declaration !== undefined && evidence.release !== undefined);
    await withStrictEnv(true, () => {
      const prompt = workerPrompt(runOf(draft), asPlan(draft), config.workspace, [], evidence);
      assert.equal(auditOf(prompt).status, 'verified');
    });
    // 无 deploymentPath 时不猜 workspace/patch，明确报缺证据
    const missingPath = await loadWorkerGuidanceEvidence(asPlan(draft), { ...config, deploymentPath: undefined });
    assert.match(String(missingPath.issues?.[0]?.message ?? ''), /权威 deploymentPath/);
    await withStrictEnv(true, () => {
      assert.throws(() => workerPrompt(runOf(draft), asPlan(draft), config.workspace, [], missingPath), (error: unknown) =>
        error instanceof PlatformError && error.code === 'GUIDANCE_SNAPSHOT_MISMATCH');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('坏声明（路径越界/JSON 损坏）：明确诊断，严格拒、关态留痕且不报 verified', async () => {
  const dir = buildDir();
  try {
    const { draft } = buildGeneration(dir, 'gen-a');
    const deploymentFile = writeDeployment(dir, 'deployment.json', 'gen-a');
    const loaded = await withStrictEnv(true, () => readDeployment(deploymentFile));
    const config = loaded.config.worker as WorkerConfig;
    // 越界声明
    const raw = JSON.parse(readFileSync(deploymentFile, 'utf8')) as Record<string, unknown>;
    writeFileSync(deploymentFile, JSON.stringify({ ...raw, clinicalRoleSnapshot: '../escape.json' }));
    const escaped = await loadWorkerGuidanceEvidence(asPlan(draft), config);
    assert.ok(escaped.issues?.some((issue) => /越界/.test(issue.message)));
    await withStrictEnv(true, () => {
      assert.throws(() => workerPrompt(runOf(draft), asPlan(draft), config.workspace, [], escaped), (error: unknown) =>
        error instanceof PlatformError && error.code === 'GUIDANCE_SNAPSHOT_MISMATCH' && /越界/.test(error.message));
    });
    await withStrictEnv(false, () => {
      const audit = auditOf(workerPrompt(runOf(draft), asPlan(draft), config.workspace, [], escaped));
      assert.equal(audit.status, 'drift');
      assert.equal(audit.digest, undefined);
      assert.ok((audit.differences as { message: string }[]).some((item) => /越界/.test(item.message)));
    });
    // 损坏 JSON 声明（先恢复合法部署声明路径）
    writeFileSync(deploymentFile, JSON.stringify(raw));
    writeFileSync(join(dir, 'releases', 'gen-a', 'clinical-role-snapshot.json'), '{broken');
    const broken = await loadWorkerGuidanceEvidence(asPlan(draft), config);
    assert.ok(broken.issues?.some((issue) => /读取失败/.test(issue.message)));
    assert.equal(
      createHash('sha256').update(JSON.stringify(escaped.issues ?? [])).digest('hex').length,
      64,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('失败保留上一版：新一代 release 被篡改时只拒新部署，旧 deployment.json 及其引用仍可用', async () => {
  const dir = buildDir();
  try {
    const oldGen = buildGeneration(dir, 'gen-old');
    const newGen = buildGeneration(dir, 'gen-new');
    const oldFile = writeDeployment(dir, 'deployment-old.json', 'gen-old');
    const newFile = writeDeployment(dir, 'deployment-new.json', 'gen-new');
    const tampered = JSON.parse(readFileSync(newGen.releasePath, 'utf8')) as Record<string, any>;
    tampered.clinicalRoles.roles[0].guidance = '篡改的新代指引';
    writeFileSync(newGen.releasePath, JSON.stringify(tampered));
    await withStrictEnv(true, async () => {
      await assert.rejects(() => readDeployment(newFile), (error: unknown) =>
        error instanceof PlatformError && error.code === 'GUIDANCE_SNAPSHOT_MISMATCH');
    });
    const oldLoaded = await withStrictEnv(true, () => readDeployment(oldFile));
    assert.equal(oldLoaded.clinicalRoleSnapshot.verification.verified, true);
    assert.deepEqual(oldLoaded.clinicalRoleSnapshot.verification.differences, []);
    assert.equal(oldGen.declaration.guidanceDigest, newGen.declaration.guidanceDigest);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

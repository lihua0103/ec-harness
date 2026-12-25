/** EL-07/J3：生产入口真组装（受信包磁盘 manifest → 部署声明/实际 release 文件 → readDeployment）
 *  与逐跳漂移/缺跳反例。信任根只取受信包 manifest 磁盘字节，不取待验 release 文件自报摘要。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDeployment } from '../src/deployment.js';
import { PlatformError } from '../src/registry.js';
import {
  buildAppReleaseDraft,
  buildClinicalRoleSnapshotDeclaration,
  readClinicalRoleManifests,
  verifyClinicalGuidanceProduction,
} from '../src/release-manifest.js';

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
const application = {
  appId: 'ec.listing',
  displayName: 'Listing 开发与复跑',
  description: 'Synthetic business declaration for guidance chain tests.',
  capabilityId: 'ec.listing.develop',
  capabilityVersion: '3.0.0',
  knowledgePluginId: 'test-role-provider',
};
const pluginManifest = { name: '@ec-clinical/test-plugin', version: '0.2.0' };
const RUNTIME_DIGEST = 'b'.repeat(64);

const withStrictEnv = async <T>(strict: boolean, fn: () => Promise<T>): Promise<T> => {
  const previous = process.env.GUIDANCE_DIGEST_STRICT;
  process.env.GUIDANCE_DIGEST_STRICT = strict ? '1' : '0';
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.GUIDANCE_DIGEST_STRICT;
    else process.env.GUIDANCE_DIGEST_STRICT = previous;
  }
};

const buildFixture = () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-prod-'));
  const root = join(dir, 'trusted-package');
  mkdirSync(join(root, 'knowledge'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@ec-clinical/test-role-provider', version: '0.1.0' }));
  const manifestPath = join(root, 'knowledge', 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(ROLE_MANIFEST));
  const declaration = buildClinicalRoleSnapshotDeclaration([root]);
  const draft = buildAppReleaseDraft({
    application,
    manifest: pluginManifest,
    pluginId: 'test-plugin',
    artifactDigest: 'a'.repeat(64),
    runtimeBundleDigest: RUNTIME_DIGEST,
    clinicalRoleManifests: readClinicalRoleManifests([root]),
  }).draft;
  const releasePath = join(dir, 'release-app.json');
  writeFileSync(releasePath, JSON.stringify(draft, null, 2));
  const declarationPath = join(dir, 'clinical-role-snapshot.json');
  writeFileSync(declarationPath, JSON.stringify(declaration, null, 2));
  const deploymentPath = join(dir, 'deployment.json');
  writeFileSync(deploymentPath, JSON.stringify({
    clinicalRoleSnapshot: 'clinical-role-snapshot.json',
    config: {
      storePath: join(dir, 'control.sqlite'),
      requireArtifacts: false,
      scheduler: { intervalMs: 1000 },
      worker: {
        profile: 'worker',
        dshHome: join(dir, 'home'),
        workspace: join(dir, 'runs'),
        patches: [join(dir, 'model-route.patch.yml')],
        runtimeBundleDigest: RUNTIME_DIGEST,
        osDomainPolicy: 'development-double',
      },
    },
    applications: ['release-app.json'],
    catalog: {
      catalogId: 'local.test',
      runtimeBundleDigest: RUNTIME_DIGEST,
      defaultSelectionId: 'model.test',
      entries: [{
        selectionId: 'model.test', provider: 'test', model: 'test', displayName: 'Test', description: '测试路由',
        adapter: 'pi-ai', adapterVersion: '1.0.0', enabled: true, verification: 'provider-declared',
        capabilities: { contextWindow: 1000, modalities: ['text'] }, parameters: { maxTokens: true },
      }],
    },
  }, null, 2));
  return {
    dir, root, manifestPath, declarationPath, releasePath, deploymentPath, draft, declaration,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
};

const expectGuidanceBlocked = (error: unknown, pattern?: RegExp): boolean =>
  error instanceof PlatformError && error.code === 'GUIDANCE_SNAPSHOT_MISMATCH'
  && (pattern === undefined || pattern.test(error.message));

test('生产入口真组装：受信包 manifest 独立读盘重算 → 部署声明 → 实际 release 文件 全部一致才 verified', async () => {
  const fixture = buildFixture();
  try {
    assert.notEqual(fixture.declaration.sources[0].manifestSha256, '');
    assert.equal(fixture.draft.clinicalRoles?.digest, fixture.declaration.snapshotDigest);
    const strict = await withStrictEnv(true, () => readDeployment(fixture.deploymentPath));
    assert.equal(strict.clinicalRoleSnapshot.declared, 'clinical-role-snapshot.json');
    assert.equal(strict.clinicalRoleSnapshot.verification.verified, true);
    assert.equal(strict.clinicalRoleSnapshot.verification.strict, true);
    assert.deepEqual(strict.clinicalRoleSnapshot.verification.differences, []);
    assert.equal(strict.clinicalRoleSnapshot.verification.digest, fixture.declaration.guidanceDigest);
    const relaxed = await withStrictEnv(false, () => readDeployment(fixture.deploymentPath));
    assert.equal(relaxed.clinicalRoleSnapshot.verification.verified, true);
    assert.equal(relaxed.clinicalRoleSnapshot.verification.strict, false);
  } finally {
    fixture.cleanup();
  }
});

test('篡改受信包 manifest 磁盘字节：严格模式在启动前拒绝，默认关记录差异且不报 verified', async () => {
  const fixture = buildFixture();
  try {
    const tampered = { ...ROLE_MANIFEST, clinicalRoles: [
      { id: 'clinical.dm', version: '2.0.0', topics: ['review'], capabilities: [], priority: 100, guidance: '被篡改的 DM 指引' },
      { id: 'clinical.qc', version: '2.0.0', topics: ['review'], capabilities: [], priority: 100, guidance: QC_GUIDANCE },
    ] };
    writeFileSync(fixture.manifestPath, JSON.stringify(tampered));
    await withStrictEnv(true, async () => {
      await assert.rejects(
        () => readDeployment(fixture.deploymentPath),
        (error: unknown) => expectGuidanceBlocked(error),
      );
    });
    const relaxed = await withStrictEnv(false, () => readDeployment(fixture.deploymentPath));
    assert.equal(relaxed.clinicalRoleSnapshot.verification.verified, false);
    assert.ok(relaxed.clinicalRoleSnapshot.verification.differences.some((item) => item.atHop === 'manifest' || item.atHop === 'releaseRoles'));
  } finally {
    fixture.cleanup();
  }
});

test('实际 release 文件省略角色或版本错配：严格模式阻断 GUIDANCE_SNAPSHOT_MISMATCH', async () => {
  const fixture = buildFixture();
  try {
    const release = JSON.parse(readFileSync(fixture.releasePath, 'utf8')) as Record<string, any>;
    const omitted = {
      ...release,
      clinicalRoles: { ...release.clinicalRoles, roles: [release.clinicalRoles.roles[0]] },
    };
    writeFileSync(fixture.releasePath, JSON.stringify(omitted));
    await withStrictEnv(true, async () => {
      await assert.rejects(() => readDeployment(fixture.deploymentPath), (error: unknown) => expectGuidanceBlocked(error));
    });
    const relaxed = await withStrictEnv(false, () => readDeployment(fixture.deploymentPath));
    assert.equal(relaxed.clinicalRoleSnapshot.verification.verified, false);
    assert.ok(relaxed.clinicalRoleSnapshot.verification.differences.some((item) => item.atHop === 'releaseRoles'));

    const mismatched = {
      ...release,
      clinicalRoles: {
        ...release.clinicalRoles,
        roles: release.clinicalRoles.roles.map((role: { id: string; version: string }) =>
          role.id === 'clinical.dm' ? { ...role, version: '2.1.0' } : role),
      },
    };
    writeFileSync(fixture.releasePath, JSON.stringify(mismatched));
    await withStrictEnv(true, async () => {
      await assert.rejects(() => readDeployment(fixture.deploymentPath), (error: unknown) => expectGuidanceBlocked(error));
    });
  } finally {
    fixture.cleanup();
  }
});

test('缺跳（无部署声明 / 受信包 manifest 缺失）：不报 verified，严格模式拒绝', async () => {
  const fixture = buildFixture();
  try {
    rmSync(fixture.declarationPath);
    await withStrictEnv(true, async () => {
      await assert.rejects(() => readDeployment(fixture.deploymentPath), (error: unknown) => expectGuidanceBlocked(error));
    });
    const relaxed = await withStrictEnv(false, () => readDeployment(fixture.deploymentPath));
    assert.equal(relaxed.clinicalRoleSnapshot.verification.verified, false);
    assert.ok(relaxed.clinicalRoleSnapshot.verification.differences.some((item) => item.reason === 'HOP_MISSING'));

    const second = buildFixture();
    try {
      rmSync(second.manifestPath);
      await withStrictEnv(true, async () => {
        await assert.rejects(() => readDeployment(second.deploymentPath), (error: unknown) => expectGuidanceBlocked(error));
      });
      const relaxedMissingManifest = await withStrictEnv(false, () => readDeployment(second.deploymentPath));
      assert.equal(relaxedMissingManifest.clinicalRoleSnapshot.verification.verified, false);
      assert.ok(relaxedMissingManifest.clinicalRoleSnapshot.verification.differences.some((item) => item.atHop === 'manifest'));
    } finally {
      second.cleanup();
    }
  } finally {
    fixture.cleanup();
  }
});

test('要求角色未实际出场（计划→实际注入）：非严格记录 REQUIRED_ROLE_NOT_ACTUAL，严格判 GUIDANCE_SNAPSHOT_MISMATCH', () => {
  const fixture = buildFixture();
  try {
    const snapshot = fixture.draft.clinicalRoles;
    assert.ok(snapshot);
    const input = {
      declaration: fixture.declaration,
      release: fixture.draft,
      plan: { clinicalRoles: snapshot },
      worker: [{ roleId: 'clinical.dm', version: '2.0.0', guidance: DM_GUIDANCE }],
      requiredRoles: [{ roleId: 'clinical.dm', version: '2.0.0' }, { roleId: 'clinical.qc', version: '2.0.0' }],
      actualRoles: [{ roleId: 'clinical.dm', version: '2.0.0' }],
      hops: ['manifest', 'deploymentRoles', 'releaseRoles', 'planRoles', 'workerRoles', 'requiredVsActual'] as const,
      env: {},
    };
    const relaxed = verifyClinicalGuidanceProduction({ ...input, env: {} });
    assert.equal(relaxed.ok, true);
    assert.equal(relaxed.verified, false);
    assert.ok(relaxed.differences.some((item) => item.reason === 'REQUIRED_ROLE_NOT_ACTUAL' && item.roleId === 'clinical.qc'));
    const strict = verifyClinicalGuidanceProduction({ ...input, env: { GUIDANCE_DIGEST_STRICT: '1' } });
    assert.equal(strict.ok, false);
    assert.equal(strict.code, 'GUIDANCE_SNAPSHOT_MISMATCH');
    assert.ok(strict.differences.some((item) => item.reason === 'REQUIRED_ROLE_NOT_ACTUAL' && item.roleId === 'clinical.qc'));
  } finally {
    fixture.cleanup();
  }
});

test('实际注入指导语漂移/缺指导语：生产校验逐个角色比对且不信任 release 自报摘要', () => {
  const fixture = buildFixture();
  try {
    const drifted = verifyClinicalGuidanceProduction({
      declaration: fixture.declaration,
      release: { ...fixture.draft, clinicalRoles: { ...fixture.draft.clinicalRoles, digest: 'f'.repeat(64) } },
      plan: { clinicalRoles: fixture.draft.clinicalRoles },
      worker: [
        { roleId: 'clinical.dm', version: '2.0.0', guidance: DM_GUIDANCE },
        { roleId: 'clinical.qc', version: '2.0.0', guidance: '  ' },
      ],
      hops: ['manifest', 'deploymentRoles', 'releaseRoles', 'planRoles', 'workerRoles'],
      env: { GUIDANCE_DIGEST_STRICT: '1' },
    });
    assert.equal(drifted.ok, false);
    assert.equal(drifted.code, 'GUIDANCE_SNAPSHOT_MISMATCH');
    assert.ok(drifted.differences.some((item) => item.reason === 'DECLARED_DIGEST_MISMATCH' && item.atHop === 'releaseRoles'));
    assert.ok(drifted.differences.some((item) => item.reason === 'MISSING_GUIDANCE' && item.atHop === 'workerRoles'));
    assert.notEqual(
      createHash('sha256').update(JSON.stringify({ version: '1', roles: [], requirements: [] })).digest('hex'),
      fixture.declaration.guidanceDigest,
    );
  } finally {
    fixture.cleanup();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveExecutionPlan } from '@ec-clinical/platform-runtime';
import type { ClinicalRoleManifestInput } from '@ec-clinical/platform-knowledge';
import { PlatformError, releaseOf } from '../src/registry.js';
import type { RunRecord } from '../src/store.js';
import { workerPrompt } from '../src/worker.js';
import { assertClinicalRolesAssembled, buildAppReleaseDraft, directoryDigest, pluginIdFrom, verificationBundleDigest } from '../src/release-manifest.js';

const application = {
  appId: 'ec.listing',
  displayName: 'Listing 开发与复跑',
  description: 'Synthetic business declaration for conversion tests.',
  listingTypes: ['Manual', 'Medical', 'PK', 'Report'],
  materialRoles: ['需求说明', 'ALS / 数据结构'],
  capabilityId: 'ec.listing.develop',
  capabilityVersion: '3.0.0',
  knowledgePluginId: 'dm-listing',
};
const manifest = { name: '@ec-clinical/dm-listing', version: '0.2.0' };

test('synthetic published roles reach the registry plan and worker without changing material roles or capabilities', () => {
  const input = { application, manifest, pluginId: 'fake-plugin', artifactDigest: 'a'.repeat(64), runtimeBundleDigest: 'b'.repeat(64) };
  const sources: ClinicalRoleManifestInput[] = [{
    pluginVersion: '2.0.0',
    manifest: {
      pluginId: 'fake-role-provider',
      agent: { version: '3.0.0' },
      clinicalRoles: [
        { id: 'fake-match', version: '1', topics: ['fake-topic'], capabilities: [application.capabilityId], priority: 1, guidance: 'fake matched guidance' },
        { id: 'fake-other', version: '1', topics: ['fake-topic'], capabilities: ['fake-other-capability'], priority: 1, guidance: 'fake unrelated guidance' },
      ],
    } as ClinicalRoleManifestInput['manifest'],
  }];
  const bare = resolveExecutionPlan(releaseOf(buildAppReleaseDraft(input).draft));
  const { draft } = buildAppReleaseDraft({ ...input, clinicalRoleManifests: sources });
  const plan = resolveExecutionPlan(releaseOf(draft));
  assert.ok(draft.clinicalRoles);
  assert.deepEqual(plan.clinicalRoles, draft.clinicalRoles);
  assert.notEqual(plan.planDigest, bare.planDigest);
  assert.deepEqual(plan.roles, bare.roles);
  assert.deepEqual(plan.capabilities, bare.capabilities);
  assert.equal(Object.hasOwn(bare, 'clinicalRoles'), false);
  // 目标 §3：无声明需求且无选角条件 → 不选角、不注入、不产生 ROLE_NO_MATCH 伪诊断
  // （旧的 capabilityId 兜底跨命名空间永不命中，属伪诊断噪音，已移除）。
  const run = { appId: plan.appId, appVersion: plan.appVersion, runId: 'fake-run', input: {} } as RunRecord;
  const noCriteriaPrompt = workerPrompt(run, plan, '/fake-workspace');
  assert.doesNotMatch(noCriteriaPrompt, /fake (matched|unrelated) guidance/);
  assert.doesNotMatch(noCriteriaPrompt, /临床角色诊断/);
  assert.doesNotMatch(workerPrompt(run, bare, '/fake-workspace'), /fake matched guidance/);
  const explicit = { ...run, input: { clinicalRoleSelection: { topics: ['fake-topic'], roles: [{ id: 'fake-other', version: '1' }] } } };
  assert.match(workerPrompt(explicit, plan, '/fake-workspace'), /fake unrelated guidance/);
  const unavailable = { ...run, input: { clinicalRoleSelection: { roles: [{ id: 'fake-other', version: '9' }] } } };
  assert.doesNotMatch(workerPrompt(unavailable, plan, '/fake-workspace'), /fake (matched|unrelated) guidance/);
});

test('task topics dynamically extend declared requirements, and the structured judgment protocol is announced', () => {
  // 需求归属声明的知识插件（fake-role-provider），与提供角色的插件一致。
  const providerApplication = { ...application, knowledgePluginId: 'fake-role-provider' };
  const input = { application: providerApplication, manifest, pluginId: 'fake-plugin', artifactDigest: 'a'.repeat(64), runtimeBundleDigest: 'b'.repeat(64) };
  const sources: ClinicalRoleManifestInput[] = [{
    pluginVersion: '2.0.0',
    manifest: {
      pluginId: 'fake-role-provider',
      agent: { version: '3.0.0' },
      clinicalRoles: [
        { id: 'fake-match', version: '1', topics: ['fake-topic'], capabilities: ['fake-match-capability'], priority: 1, guidance: 'fake matched guidance' },
        { id: 'fake-other', version: '1', topics: ['fake-topic'], capabilities: ['fake-other-capability'], priority: 1, guidance: 'fake unrelated guidance' },
      ],
      // 应用声明的角色需求（fake-role-provider = application.knowledgePluginId）→ 选角下限。
      clinicalRoleRequirements: [{ pluginId: 'fake-role-provider', id: 'fake-other', version: '1' }],
    } as unknown as ClinicalRoleManifestInput['manifest'],
  }];
  const plan = resolveExecutionPlan(releaseOf(buildAppReleaseDraft({ ...input, clinicalRoleManifests: sources }).draft));
  const run = { appId: plan.appId, appVersion: plan.appVersion, runId: 'fake-run', input: {} } as RunRecord;
  // 无条件：声明的需求（fake-other）作为选角下限无条件注入——"声明了就一定在"。
  const floorPrompt = workerPrompt(run, plan, '/fake-workspace');
  assert.match(floorPrompt, /fake unrelated guidance/);
  assert.doesNotMatch(floorPrompt, /fake matched guidance/);
  assert.doesNotMatch(floorPrompt, /临床角色诊断/);
  // 任务主题动态扩展：需求下限（fake-other）+ 主题命中（fake-match）同时注入，
  // 且宣布结构化输出契约（clinical-role-judgment/1）。
  const topicsRun = { ...run, input: { clinicalRoleSelection: { topics: ['fake-topic'] } } } as RunRecord;
  const extendedPrompt = workerPrompt(topicsRun, plan, '/fake-workspace');
  assert.match(extendedPrompt, /fake unrelated guidance/, 'declared requirement stays in the composition');
  assert.match(extendedPrompt, /fake matched guidance/, 'task topics dynamically extend the composition');
  assert.match(extendedPrompt, /clinical-role-judgment\/1/);
  assert.doesNotMatch(extendedPrompt, /clinical-role-judgments\/1/);
  assert.match(extendedPrompt, /每角色 claims 最多 64 条/);
  assert.match(extendedPrompt, /suggestedActions/);
});

test('deployment assembly must carry the clinical role snapshot the verification gate sees', () => {
  const input = { application, manifest, pluginId: 'fake-plugin', artifactDigest: 'a'.repeat(64), runtimeBundleDigest: 'b'.repeat(64) };
  const bare = buildAppReleaseDraft(input).draft;
  const sources: ClinicalRoleManifestInput[] = [{
    pluginVersion: '2.0.0',
    manifest: {
      pluginId: 'fake-role-provider',
      agent: { version: '3.0.0' },
      clinicalRoles: [
        { id: 'fake-match', version: '1', topics: ['fake-topic'], capabilities: [application.capabilityId], priority: 1, guidance: 'fake matched guidance' },
      ],
    } as ClinicalRoleManifestInput['manifest'],
  }];
  const withRoles = buildAppReleaseDraft({ ...input, clinicalRoleManifests: sources }).draft;
  assert.doesNotThrow(() => assertClinicalRolesAssembled([withRoles], sources));
  assert.doesNotThrow(() => assertClinicalRolesAssembled([bare], []));
  assert.throws(
    () => assertClinicalRolesAssembled([bare, withRoles], sources),
    (error: unknown) => error instanceof PlatformError && error.code === 'DEPLOYMENT_CLINICAL_ROLES_MISSING',
  );
});

test('malformed clinical role criteria are diagnosed, never silently dropped', () => {
  const input = { application, manifest, pluginId: 'fake-plugin', artifactDigest: 'a'.repeat(64), runtimeBundleDigest: 'b'.repeat(64) };
  const sources: ClinicalRoleManifestInput[] = [{
    pluginVersion: '2.0.0',
    manifest: {
      pluginId: 'fake-role-provider',
      agent: { version: '3.0.0' },
      clinicalRoles: [
        { id: 'fake-match', version: '1', topics: ['fake-topic'], capabilities: [application.capabilityId], priority: 1, guidance: 'fake matched guidance' },
        { id: 'fake-other', version: '1', topics: ['fake-topic'], capabilities: ['fake-other-capability'], priority: 1, guidance: 'fake unrelated guidance' },
      ],
    } as ClinicalRoleManifestInput['manifest'],
  }];
  const plan = resolveExecutionPlan(releaseOf(buildAppReleaseDraft({ ...input, clinicalRoleManifests: sources }).draft));
  const run = { appId: plan.appId, appVersion: plan.appVersion, runId: 'fake-run', input: {
    clinicalRoleSelection: { topics: ['fake-topic', 7], roles: [{ id: 'fake-other', version: '1' }, 'junk'] },
  } } as RunRecord;
  const prompt = workerPrompt(run, plan, '/fake-workspace');
  assert.match(prompt, /ROLE_CRITERIA_INVALID/);
  assert.match(prompt, /fake unrelated guidance/, 'valid criteria entries still select roles');
  const nonObject = { appId: plan.appId, appVersion: plan.appVersion, runId: 'fake-run', input: { clinicalRoleSelection: 'nonsense' } } as RunRecord;
  assert.match(workerPrompt(nonObject, plan, '/fake-workspace'), /ROLE_CRITERIA_INVALID/);
});

test('the shared conversion maps declared fields once and keeps the three version axes independent', () => {
  const { draft, versions } = buildAppReleaseDraft({
    application,
    manifest,
    pluginId: 'ec-clinical-dm-listing',
    artifactDigest: 'a'.repeat(64),
    runtimeBundleDigest: 'b'.repeat(64),
  });
  assert.equal(draft.descriptor.appId, 'ec.listing');
  assert.equal(draft.descriptor.version, manifest.version);
  assert.equal(draft.descriptor.knowledgePluginId, 'dm-listing');
  assert.deepEqual(draft.descriptor.listingTypes, ['Manual', 'Medical', 'PK', 'Report']);
  // Capability version comes from the application declaration, package versions from package.json.
  assert.deepEqual(draft.requiredCapabilities, [{ capabilityId: 'ec.listing.develop', version: '3.0.0' }]);
  assert.equal(draft.providers[0]?.version, '3.0.0');
  assert.equal(draft.providers[0]?.pluginVersion, '0.2.0');
  assert.deepEqual(versions, {
    appId: 'ec.listing',
    appVersion: '0.2.0',
    capabilityId: 'ec.listing.develop',
    capabilityVersion: '3.0.0',
    pluginId: 'ec-clinical-dm-listing',
    pluginVersion: '0.2.0',
    artifactDigest: 'a'.repeat(64),
  });
  assert.notEqual(versions.appVersion, versions.capabilityVersion);
  assert.notEqual(versions.capabilityVersion, versions.pluginVersion);
});

test('the conversion refuses undeclared capability versions and propagates input schema declarations', () => {
  const missing = { ...application, capabilityVersion: undefined };
  delete (missing as Record<string, unknown>).capabilityVersion;
  assert.throws(
    () => buildAppReleaseDraft({ application: missing, manifest, pluginId: 'x', artifactDigest: 'a'.repeat(64), runtimeBundleDigest: 'b'.repeat(64) }),
    (error: unknown) => error instanceof PlatformError && error.code === 'APP_DESCRIPTOR_INVALID',
  );
  const declared = buildAppReleaseDraft({
    application: { ...application, inputSchema: { type: 'object', required: ['batch'] }, inputSchemaVersion: '2' },
    manifest,
    pluginId: 'x',
    artifactDigest: 'a'.repeat(64),
    runtimeBundleDigest: 'b'.repeat(64),
  });
  assert.deepEqual(declared.draft.descriptor.inputSchema, { type: 'object', required: ['batch'] });
  assert.equal(declared.draft.descriptor.inputSchemaVersion, '2');
});

test('declared result views survive the shared conversion into the view-identity digest (W6/R1)', () => {
  const resultViews = [
    {
      viewId: 'issues-table',
      title: '问题清单',
      kind: 'table' as const,
      findingKind: 'issue',
      columns: [{ field: 'subject', label: '对象' }],
    },
  ];
  const input = {
    application: { ...application, resultViews },
    manifest,
    pluginId: 'x',
    artifactDigest: 'a'.repeat(64),
    runtimeBundleDigest: 'b'.repeat(64),
  };
  const { draft } = buildAppReleaseDraft(input);
  // The conversion must not drop the declaration: registry validation and releaseOf's view
  // identity both read this field, and the workbench renders the declared views from it.
  assert.deepEqual(draft.descriptor.resultViews, resultViews);
  const view = releaseOf(draft).identity?.view;
  assert.ok(view, 'a declared view must reach the plan identity');
  assert.equal(view?.version, '1');
  assert.match(view?.digest ?? '', /^[a-f0-9]{64}$/);
  // Any controlled view change moves the identity digest — the old approval cannot be reused.
  const changed = buildAppReleaseDraft({
    ...input,
    application: { ...application, resultViews: [{ ...resultViews[0], title: '问题清单（改）' }] },
  });
  assert.notEqual(releaseOf(changed.draft).identity?.view?.digest, view?.digest);
  // Undeclared means absent, never an empty digest.
  const none = buildAppReleaseDraft({ ...input, application });
  assert.equal(none.draft.descriptor.resultViews, undefined);
  assert.equal(releaseOf(none.draft).identity?.view, undefined);
});

test('pluginIdFrom prefers the cordis registration id over the npm name', () => {
  assert.equal(pluginIdFrom(manifest, '- insert:\n    - id: ec-clinical-dm-listing\n      name: x\n'), 'ec-clinical-dm-listing');
  assert.equal(pluginIdFrom(manifest), 'dm-listing');
});

test('directoryDigest is order-stable, content-sensitive and empty-set defined', async () => {
  const root = await mkdtemp(join(tmpdir(), 'release-manifest-'));
  try {
    await mkdir(join(root, 'lib', 'chunks'), { recursive: true });
    await writeFile(join(root, 'lib', 'index.js'), 'export const a = 1;\n');
    await writeFile(join(root, 'lib', 'chunks', 'b.js'), 'export const b = 2;\n');
    const first = directoryDigest(join(root, 'lib'));
    const second = directoryDigest(join(root, 'lib'));
    assert.equal(first, second);
    await writeFile(join(root, 'lib', 'chunks', 'b.js'), 'export const b = 3;\n');
    assert.notEqual(directoryDigest(join(root, 'lib')), first, 'any executor byte change moves the artifact digest');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  assert.equal(directoryDigest(join(root, 'does-not-exist')), directoryDigest(join(root, 'also-missing')));
});

test('verificationBundleDigest is deterministic and input-sensitive', () => {
  const base = verificationBundleDigest({ appId: 'ec.listing', version: '0.2.0', artifactDigest: 'a'.repeat(64) });
  assert.equal(base, verificationBundleDigest({ appId: 'ec.listing', version: '0.2.0', artifactDigest: 'a'.repeat(64) }));
  assert.notEqual(base, verificationBundleDigest({ appId: 'ec.listing', version: '0.2.0', artifactDigest: 'c'.repeat(64) }));
  assert.match(base, /^[a-f0-9]{64}$/);
});

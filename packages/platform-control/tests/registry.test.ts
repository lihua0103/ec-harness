import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveExecutionPlan } from '@ec-clinical/platform-runtime';
import { createClinicalRoleSnapshot, type ClinicalRoleManifestInput } from '@ec-clinical/platform-knowledge';
import { PlatformStore } from '../src/store.js';
import { ApplicationRegistry, PlatformError, releaseDigestOf, releaseOf } from '../src/registry.js';
import { draft, provider } from './helpers.js';

const open = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-registry-'));
  const store = new PlatformStore(join(root, 'control.sqlite'));
  return { root, store, registry: new ApplicationRegistry(store) };
};

test('application releases register, stay deterministic across restart, and reject conflicting content', async () => {
  const { root, store, registry } = await open();
  try {
    const registered = registry.register(draft(), 'operator:test');
    assert.equal(registered.state, 'ACTIVE');
    assert.equal(registered.plan.planDigest, registry.register(draft(), 'operator:test').plan.planDigest);
    assert.equal(registry.list('ACTIVE').length, 1);
    // v3: the environment digest is metadata, not approval identity — re-declaring the same
    // content under another runtime bundle is idempotent at the same version, not a conflict.
    const redeclared = registry.register({ ...draft(), runtimeBundleDigest: 'c'.repeat(64) }, 'operator:test');
    assert.equal(redeclared.releaseDigest, registered.releaseDigest);
    assert.equal(registry.list('ACTIVE').length, 1);
    // Content change at an unchanged version stays a hard conflict (内容变更必须升版本).
    assert.throws(
      () =>
        registry.register(
          { ...draft(), descriptor: { ...draft().descriptor, displayName: 'Listing (rewritten)' } },
          'operator:test',
        ),
      (error: unknown) => error instanceof PlatformError && error.code === 'APP_RELEASE_CONFLICT',
    );
    assert.throws(
      () => registry.register({ ...draft(), providers: [] }, 'operator:test'),
      (error: unknown) => error instanceof PlatformError && error.code === 'APP_RELEASE_PROVIDERS_REQUIRED',
    );
    store.close();

    const reopenedStore = new PlatformStore(join(root, 'control.sqlite'));
    try {
      const reopened = new ApplicationRegistry(reopenedStore);
      assert.equal(reopened.get('listing', '1.0.0').plan.planDigest, registered.plan.planDigest);
      assert.equal(reopened.list().length, 1);
    } finally {
      reopenedStore.close();
    }
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('revocation is recorded and keeps existing release facts intact', async () => {
  const { root, store, registry } = await open();
  try {
    registry.register(draft(), 'operator:test');
    const revoked = registry.revoke('listing', '1.0.0', 'superseded by 2.0.0', 'operator:test');
    assert.equal(revoked.state, 'REVOKED');
    assert.equal(revoked.revokeReason, 'superseded by 2.0.0');
    assert.throws(
      () => registry.active('listing', '1.0.0'),
      (error: unknown) => error instanceof PlatformError && error.code === 'APP_RELEASE_NOT_ACTIVE',
    );
    assert.throws(
      () => registry.register(draft(), 'operator:test'),
      (error: unknown) => error instanceof PlatformError && error.code === 'APP_RELEASE_REVOKED',
    );
    assert.equal(registry.list('REVOKED').length, 1);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('new registrations store plan contract v3 and re-verify through the envelope', async () => {
  const { root, store, registry } = await open();
  try {
    const record = registry.register(draft(), 'operator:test');
    assert.equal(record.plan.planContractVersion, '3');
    assert.equal(record.plan.descriptorDigest?.length, 64);
    assert.equal(record.plan.view, null, 'no declared view is recorded as explicit null');
    // v3 keeps the bundle digest as required, shape-validated metadata on the plan.
    assert.match(record.plan.runtimeBundleDigest, /^[a-f0-9]{64}$/);
    // Re-reading re-runs the envelope verification and does not change identity.
    const readBack = registry.get('listing', '1.0.0');
    assert.equal(readBack.releaseDigest, record.releaseDigest);
    assert.equal(readBack.plan.planDigest, record.plan.planDigest);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('v2 records migrate to v3 in place when the approval content is unchanged', async () => {
  const { root, store, registry } = await open();
  try {
    // A record registered under contract v2 (environment digest inside planDigest).
    const base = draft();
    const v2Plan = resolveExecutionPlan(releaseOf(base, '2'));
    assert.equal(v2Plan.planContractVersion, '2');
    store.appInsert({
      draft: base,
      plan: v2Plan,
      releaseDigest: releaseDigestOf(base, v2Plan.planDigest),
      appId: 'listing',
      appVersion: '1.0.0',
      state: 'ACTIVE' as const,
      createdAt: new Date().toISOString(),
    });
    const before = registry.get('listing', '1.0.0');
    assert.equal(before.plan.planContractVersion, '2');
    // Re-declaring the same content (new deployment generation) migrates v2 → v3 in place.
    const migrated = registry.register({ ...base, runtimeBundleDigest: 'c'.repeat(64) }, 'operator:test');
    assert.equal(migrated.plan.planContractVersion, '3');
    assert.equal(migrated.appId, 'listing');
    assert.equal(registry.list('ACTIVE').length, 1);
    // The migrated record re-verifies in its NEW contract and keeps the version (no bump).
    const readBack = registry.get('listing', '1.0.0');
    assert.equal(readBack.plan.planContractVersion, '3');
    assert.equal(readBack.releaseDigest, migrated.releaseDigest);
    // A content change at the same version is still a conflict after migration.
    assert.throws(
      () =>
        registry.register(
          { ...base, descriptor: { ...base.descriptor, displayName: 'Listing (rewritten)' } },
          'operator:test',
        ),
      (error: unknown) => error instanceof PlatformError && error.code === 'APP_RELEASE_CONFLICT',
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('legacy-format records re-verify in their original format and detect tampering', async () => {
  const legacyRecord = () => {
    // A record registered before contract v2: v1 plan body (no marker), original digest formula.
    const base = draft();
    const legacyPlan = resolveExecutionPlan(releaseOf(base, '1'));
    assert.equal(legacyPlan.planContractVersion, undefined);
    return {
      draft: base,
      plan: legacyPlan,
      releaseDigest: releaseDigestOf(base, legacyPlan.planDigest),
      appId: 'listing',
      appVersion: '1.0.0',
      state: 'ACTIVE' as const,
      createdAt: new Date().toISOString(),
    };
  };

  const clean = await open();
  try {
    clean.store.appInsert(legacyRecord());
    const readBack = clean.registry.get('listing', '1.0.0');
    assert.equal(readBack.plan.planContractVersion, undefined, 'legacy record is read as v1, not rewritten');
    assert.equal(readBack.releaseDigest, legacyRecord().releaseDigest, 'legacy record verifies in its original format');
  } finally {
    clean.store.close();
    await rm(clean.root, { recursive: true, force: true });
  }

  const tamperedCase = await open();
  try {
    const record = legacyRecord();
    const tamperedDraft = { ...record.draft, descriptor: { ...record.draft.descriptor, description: 'rewritten after approval' } };
    tamperedCase.store.appInsert({ ...record, draft: tamperedDraft });
    assert.throws(
      () => tamperedCase.registry.get('listing', '1.0.0'),
      (error: unknown) => error instanceof PlatformError && error.code === 'APP_RECORD_CHANGED',
    );
  } finally {
    tamperedCase.store.close();
    await rm(tamperedCase.root, { recursive: true, force: true });
  }
});

test('changing a published role guide conflicts at the same release version', async () => {
  const { root, store, registry } = await open();
  try {
    const base = draft();
    const role = {
      id: 'fake-role', version: '1', topics: ['fake-topic'], capabilities: ['listing'], priority: 1,
      guidance: 'fake original guidance',
      provider: { pluginId: 'fake-provider', pluginVersion: '1', agentVersion: '1', manifestDigest: 'a'.repeat(64) },
    };
    const snapshotFor = (guidance: string) => createClinicalRoleSnapshot([{
      pluginVersion: '1',
      manifest: {
        pluginId: 'fake-provider', agent: { version: '1' },
        clinicalRoles: [{ ...role, guidance }],
      } as unknown as ClinicalRoleManifestInput['manifest'],
    }]);
    const registered = registry.register({ ...base, clinicalRoles: snapshotFor('fake original guidance') }, 'fake-actor');
    assert.deepEqual(
      registry.get(registered.appId, registered.appVersion).plan.clinicalRoles,
      snapshotFor('fake original guidance'),
    );
    assert.throws(
      () => registry.register({ ...base, clinicalRoles: snapshotFor('fake changed guidance') }, 'fake-actor'),
      { code: 'APP_RELEASE_CONFLICT' },
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('malformed clinical role snapshots are rejected at registration, never deferred to dispatch', async () => {
  const { root, store, registry } = await open();
  try {
    const base = draft();
    const malformed: Array<[string, Record<string, unknown>]> = [
      ['roles-not-array', { version: '1', digest: 'b'.repeat(64), roles: 'x', requirements: [] }],
      ['digest-mismatch', { version: '1', digest: 'b'.repeat(64), roles: [], requirements: [] }],
      ['unknown-field', { version: '1', digest: 'b'.repeat(64), roles: [], requirements: [], extra: true }],
      ['bad-role-entry', { version: '1', digest: 'b'.repeat(64), roles: [{ id: 'r' }], requirements: [] }],
      ['bad-requirement-entry', { version: '1', digest: 'b'.repeat(64), roles: [], requirements: [{ pluginId: 'p', id: 'r' }] }],
    ];
    for (const [label, snapshot] of malformed) {
      assert.throws(
        () => registry.register({ ...base, clinicalRoles: snapshot } as unknown as typeof base, 'fake-actor'),
        (error: unknown) => error instanceof PlatformError && error.code === 'APP_RELEASE_CLINICAL_ROLES_INVALID',
        `expected APP_RELEASE_CLINICAL_ROLES_INVALID for ${label}`,
      );
    }
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('any controlled declaration change moves releaseDigest, voiding the old approval', async () => {
  const { root, store, registry } = await open();
  try {
    const base = draft();
    const baseDigest = releaseDigestOf(base, resolveExecutionPlan(releaseOf(base)).planDigest);
    const mutants: Array<[string, typeof base]> = [
      ['inputSchema', { ...base, descriptor: { ...base.descriptor, inputSchema: { type: 'object', required: ['batch'] }, inputSchemaVersion: '2' } }],
      ['materialRoles', { ...base, descriptor: { ...base.descriptor, materialRoles: ['需求说明', 'ALS'] } }],
      ['resultViews', {
        ...base,
        descriptor: {
          ...base.descriptor,
          resultViews: [{ viewId: 'checks', title: '检查', kind: 'table' as const, findingKind: 'check', columns: [{ field: 'id', label: 'ID' }] }],
        },
      }],
      ['capability mapping', { ...base, requiredCapabilities: [{ capabilityId: 'listing', version: '2.0.0' }], providers: [provider('listing', '2.0.0')] }],
      ['plugin artifact', { ...base, providers: [{ ...provider('listing', '1.0.0'), artifactDigest: 'c'.repeat(64) }] }],
      ['provenance', { ...base, provenance: { builder: 'builder-b' } }],
    ];
    for (const [what, mutant] of mutants) {
      const mutantDigest = releaseDigestOf(mutant, resolveExecutionPlan(releaseOf(mutant)).planDigest);
      assert.notEqual(mutantDigest, baseDigest, `${what} must move releaseDigest`);
    }
    // The old approval row binds baseDigest only: changed bytes are not covered by it.
    const approval = {
      approvalId: 'approval-1',
      appId: 'listing',
      appVersion: '1.0.0',
      releaseDigest: baseDigest,
      state: 'ACTIVE' as const,
      approvedBy: 'operator:test',
      approvedAt: new Date().toISOString(),
      revision: 1,
    };
    store.approvalPut(approval);
    const [, mutant] = mutants[0];
    const mutantDigest = releaseDigestOf(mutant, resolveExecutionPlan(releaseOf(mutant)).planDigest);
    assert.notEqual(store.approvalGet('listing', '1.0.0')?.releaseDigest, mutantDigest);
    // And the mutated bytes cannot silently replace the approved release under the same identity.
    registry.register(base, 'operator:test');
    assert.throws(
      () => registry.register(mutant, 'operator:test'),
      (error: unknown) => error instanceof PlatformError && error.code === 'APP_RELEASE_CONFLICT',
    );
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

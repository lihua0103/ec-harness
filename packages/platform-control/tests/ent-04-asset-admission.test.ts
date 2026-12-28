import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { assetCatalogApprove, assetCatalogRegister } from '../src/enterprise/asset-catalog.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:asset-admission', kind: 'operator' };
const NOW = '2026-12-11T00:00:00.000Z';
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const entry = {
  selectionId: 'model.flash',
  provider: 'deepseek-official',
  model: 'deepseek-flash',
  displayName: 'DeepSeek-Flash',
  adapter: 'dsh-llm-deepseek',
  enabled: true,
  verification: 'provider-declared',
  parameters: { maxTokens: true },
  // I18-02/K-12：驻留判定两侧区域都必须显式声明，否则 fail-closed 拒绝；本例是「同区」资产。
  region: 'cn-north',
};
const catalogDraft = () => ({
  catalogId: 'deployment.default',
  runtimeBundleDigest: 'b'.repeat(64),
  defaultSelectionId: 'model.flash',
  entries: [entry],
});

/** Service with a registered app + catalog whose default selection resolves on every run. */
const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-asset-admission-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
    assetAdmission: { region: 'cn-north', allowedProviders: ['deepseek-official'] },
  });
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  service.registerModelCatalog(catalogDraft(), operator);
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '资产准入工作' },
    operator,
  );
  return { root, service, work, conn: service.getStorePort().db as unknown as PgConnection };
};

const registerAsset = (conn: PgConnection, overrides: { region?: string; provider?: string } = {}) => {
  const input = {
    assetId: 'model.flash', assetType: 'MODEL' as const, version: '1.0.0', digest: 'b'.repeat(64),
    owner: 'owner:platform', purpose: 'run-model', source: 'vendor', region: 'cn-north',
    provider: 'deepseek-official', dependencies: '[]', evaluation: '{}', impact: '[]', ...overrides,
  };
  assetCatalogRegister(conn, input, NOW);
  assetCatalogApprove(conn, input.assetId, 'approver', NOW);
};

test('an APPROVED, in-region, allowed-provider model asset is admitted', async () => {
  const { root, service, work, conn } = await setup();
  try {
    registerAsset(conn);
    const run = service.createWorkRun(work.workId, { goal: '已批准资产' }, operator);
    assert.equal(run.snapshot.state, 'QUEUED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an unapproved asset is refused with ASSET_NOT_APPROVED', async () => {
  const { root, service, work, conn } = await setup();
  try {
    assetCatalogRegister(conn, {
      assetId: 'model.flash', assetType: 'MODEL', version: '1.0.0', digest: 'b'.repeat(64),
      owner: 'owner:platform', purpose: 'run-model', source: 'vendor', region: 'cn-north',
      provider: 'deepseek-official', dependencies: '[]', evaluation: '{}', impact: '[]',
    }, NOW);
    assert.throws(
      () => service.createWorkRun(work.workId, { goal: '未批准' }, operator),
      isPlatformError('ASSET_NOT_APPROVED'),
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an asset in another region is refused with ASSET_REGION_MISMATCH', async () => {
  const { root, service, work, conn } = await setup();
  try {
    registerAsset(conn, { region: 'eu-west' });
    assert.throws(
      () => service.createWorkRun(work.workId, { goal: '区域不符' }, operator),
      isPlatformError('ASSET_REGION_MISMATCH'),
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an asset from a disallowed provider is refused with ASSET_PROVIDER_NOT_ALLOWED', async () => {
  const { root, service, work, conn } = await setup();
  try {
    registerAsset(conn, { provider: 'vendor-y' });
    assert.throws(
      () => service.createWorkRun(work.workId, { goal: '供应方不允许' }, operator),
      isPlatformError('ASSET_PROVIDER_NOT_ALLOWED'),
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an unregistered asset is refused with ASSET_CATALOG_NOT_FOUND', async () => {
  const { root, service, work } = await setup();
  try {
    assert.throws(
      () => service.createWorkRun(work.workId, { goal: '未登记' }, operator),
      isPlatformError('ASSET_CATALOG_NOT_FOUND'),
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('without assetAdmission the resolved route keeps prior behavior (admit all)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-asset-admission-off-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
  });
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    service.registerModelCatalog(catalogDraft(), operator);
    const work = service.createWork(
      { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '未启用准入' },
      operator,
    );
    const run = service.createWorkRun(work.workId, { goal: '默认放行' }, operator);
    assert.equal(run.snapshot.state, 'QUEUED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

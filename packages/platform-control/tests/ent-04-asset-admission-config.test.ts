import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { validateConfig } from '../src/config.js';
import type { Principal } from '../src/policy.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { assetCatalogRegister } from '../src/enterprise/asset-catalog.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:asset-admission-config', kind: 'operator' };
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
};
const catalogDraft = () => ({
  catalogId: 'deployment.default',
  runtimeBundleDigest: 'b'.repeat(64),
  defaultSelectionId: 'model.flash',
  entries: [entry],
});

/** Service assembled the way the entries do it: config → ServiceOptions.assetAdmission. */
const setup = async (rawConfig: unknown) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-asset-admission-config-'));
  const config = validateConfig(rawConfig);
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, {
    requireArtifacts: false,
    ...(config.assetAdmission !== undefined ? { assetAdmission: config.assetAdmission } : {}),
  });
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  service.registerModelCatalog(catalogDraft(), operator);
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '配置准入工作' },
    operator,
  );
  return { root, service, work, conn: service.getStorePort().db as unknown as PgConnection };
};

test('config.assetAdmission reaches the service and refuses an unapproved asset', async () => {
  const { root, service, work, conn } = await setup({
    assetAdmission: { region: 'cn-north', allowedProviders: ['deepseek-official'] },
  });
  try {
    assetCatalogRegister(conn, {
      assetId: 'model.flash', assetType: 'MODEL', version: '1.0.0', digest: 'b'.repeat(64),
      owner: 'owner:platform', purpose: 'run-model', source: 'vendor', region: 'cn-north',
      provider: 'deepseek-official', dependencies: '[]', evaluation: '{}', impact: '[]',
    }, NOW);
    assert.throws(
      () => service.createWorkRun(work.workId, { goal: '未批准资产' }, operator),
      isPlatformError('ASSET_NOT_APPROVED'),
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('without config.assetAdmission the service keeps prior behavior (admit all)', async () => {
  const { root, service, work } = await setup({});
  try {
    const run = service.createWorkRun(work.workId, { goal: '默认放行' }, operator);
    assert.equal(run.snapshot.state, 'QUEUED');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

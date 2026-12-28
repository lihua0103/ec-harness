/** 生产模型准入。合成目录和内存存储，运行真实的审批、探测登记与服务端选模逻辑。 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { healthyForUse, productionHealthWindow } from '../src/model-use-policy.js';
import { PlatformControlService } from '../src/service.js';
import type { ModelCatalogRecord } from '../src/models.js';
import type { ModelApprovalRecord, ModelHealthRecord, PlatformStorePort } from '../src/store.js';

const selectionId = 'model.synthetic';
const runtimeBundleDigest = 'b'.repeat(64);
const operator = { kind: 'operator', actorId: 'user:operator', role: 'admin' } as const;
const now = Date.parse('2026-12-15T00:00:00Z');
const stamp = (delta: number) => new Date(now + delta).toISOString();

test('生产探测窗口有界且不接受未来、临界过期、非数值和错版记录', () => {
  const env = { NODE_ENV: 'production' };
  const read = (raw: string) => productionHealthWindow({ ...env, EC_CLINICAL_MODEL_HEALTH_MAX_AGE_MS: raw });
  assert.equal(productionHealthWindow(env), 300_000);
  assert.equal(productionHealthWindow({ NODE_ENV: 'test' }), undefined);
  assert.equal(read('60000'), 60_000);
  for (const value of ['', '-1', '0', '99.5', '1e3', ' 1', 'NaN', '86400001']) {
    assert.throws(() => read(value), { code: 'PLATFORM_CONFIG_INVALID' });
  }
  const check = (checkedAt: string) => healthyForUse({
    selectionId, state: 'healthy', catalogDigest: 'current', checkedAt, revision: 1,
  }, selectionId, 'current', 60_000, now);
  assert.equal(check(stamp(0)), true);
  assert.equal(check(stamp(-59_999)), true);
  for (const value of [stamp(-60_000), stamp(-60_001), stamp(1), 'bad-date']) assert.equal(check(value), false);
});

test('生产实际选模强制审批与健康，显式关闭也无效，没有模型的任务不受影响', t => {
  const root = mkdtempSync(join(tmpdir(), 'model-admission-'));
  const old = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => {
    if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old;
    rmSync(root, { recursive: true, force: true });
  });
  let catalog: ModelCatalogRecord | undefined;
  let approval: ModelApprovalRecord | undefined;
  let health: ModelHealthRecord | undefined;
  let guards = 0;
  const store = {
    modelCatalogGet: () => catalog ?? null,
    modelCatalogPut: (value: ModelCatalogRecord) => { catalog = value; },
    modelPreferenceGet: () => undefined,
    modelApprovalGet: () => { guards++; return approval; },
    modelApprovalPut: (value: ModelApprovalRecord) => { approval = value; },
    modelHealthGet: () => { guards++; return health; },
    modelHealthPut: (value: ModelHealthRecord) => { health = value; },
    emergencyBanAuthorityReader: () => ({ banFactOf: () => undefined, banFacts: () => [] }),
    emergencyBanBlockedAudit: () => true,
    transaction: (fn: () => unknown) => fn(), audit: () => undefined, close: () => undefined,
  } as unknown as PlatformStorePort;
  const service = new PlatformControlService(join(root, 'store'), null, undefined,
    { store, requireModelApproval: false, requireModelHealth: false });
  t.after(() => service.close());
  const resolve = (options = {}) => service['resolveRunModel'](runtimeBundleDigest, operator, options);
  assert.equal(resolve(), null);
  assert.equal(guards, 0);
  const active = service.registerModelCatalog({
    catalogId: 'synthetic', runtimeBundleDigest, defaultSelectionId: selectionId,
    entries: [{
      selectionId, provider: 'local', model: 'example', displayName: 'Synthetic',
      adapter: 'test', enabled: true, verification: 'provider-declared',
    }],
  }, operator);
  const unhealthy = { code: 'MODEL_HEALTH_UNAVAILABLE' };
  const unapproved = { code: 'MODEL_APPROVAL_REQUIRED' };
  assert.throws(() => resolve(), unhealthy);
  const fact = service.recordModelHealth({ selectionId, state: 'healthy' }, operator);
  assert.throws(() => resolve({ modelSelectionId: selectionId }), unapproved);
  const grant = service.approveModel({ selectionId }, operator);
  assert.equal(grant.catalogDigest, active.catalogDigest);
  assert.equal(resolve()?.selectionId, selectionId);
  for (const state of ['unknown', 'degraded', 'unavailable'] as const) {
    health = { ...fact, state, reason: 'internal-probe-detail' };
    assert.throws(() => resolve(), unhealthy);
  }
  health = { ...fact, catalogDigest: 'other' };
  assert.throws(() => resolve(), unhealthy);
  health = fact;
  for (const invalid of [{ catalogDigest: undefined }, { catalogDigest: 'other' }, { state: 'REVOKED' as const },
    { approvedAt: 'invalid' }, { approvedAt: '2999-01-01T00:00:00Z' }]) {
    approval = { ...grant, ...invalid };
    assert.throws(() => resolve(), unapproved);
  }
  for (const expiresAt of ['bad', '2020-01-01T00:00:00Z']) {
    approval = { ...grant, expiresAt };
    assert.throws(() => resolve(), { code: 'MODEL_APPROVAL_EXPIRED' });
  }
});

test('排队后撤销或过期必须在派发取凭据和执行前终止', async t => {
  const old = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; });
  const app = { appId: 'test', appVersion: '1', releaseDigest: 'a'.repeat(64), state: 'ACTIVE' };
  const run = { ...app, runId: 'run', snapshot: { state: 'QUEUED', revision: 1 } };
  let checked = 0;
  let launched = 0;
  for (const [state, code] of [['REVOKED', 'APP_RELEASE_NOT_APPROVED'], ['ACTIVE', 'APP_RELEASE_APPROVAL_EXPIRED']]) {
    let passedKnowledge = false;
    const service = Object.assign(Object.create(PlatformControlService.prototype), {
      requireReleaseApproval: true, productionHealthMaxAgeMs: 300_000,
      policy: { authorize: () => undefined }, runs: { get: () => run },
      emergencyBans: { verdict: () => 'ALLOWED', blocked: () => false }, registry: { get: () => app },
      assertWorkBaselineDispatchable: () => undefined, recheckDispatchAuthorization: () => undefined,
      resolveExecutor: () => ({ executor: { kind: 'synthetic', dispatch: () => { launched++; } } }),
      pendingPackageOf: () => null,
      assertDispatchKnowledge: async () => { passedKnowledge = true; },
      store: {
        db: { prepare: () => ({ get: () => undefined, all: () => [] }) },
        recoveryFenceRead: () => undefined, globalStopGet: () => ({ active: false, epoch: 0 }),
        emergencyBanBlockedAudit: () => true,
        approvalGet: () => {
          assert.equal(passedKnowledge, true);
          checked++;
          return { ...app, state, expiresAt: '2020-01-01T00:00:00Z' };
        },
      },
    }) as PlatformControlService;
    await assert.rejects(service.dispatchRun(run.runId, 1, { kind: 'service', actorId: 'scheduler' }), { code });
    assert.equal(run.snapshot.state, 'QUEUED');
  }
  assert.equal(checked, 2);
  assert.equal(launched, 0);
});

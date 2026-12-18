import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { ChildProcessWorkerExecutor } from '../src/child-worker.js';
import { DshProfileExecutor, sdkHarnessFactory } from '../src/worker.js';
import { workerModelSnapshot } from '../src/model-use-policy.js';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import type { ModelConfigSnapshot } from '../src/models.js';

const runtimeBundleDigest = 'b'.repeat(64);
const fixed: ModelConfigSnapshot = {
  selectionId: 'approved', provider: 'synthetic', model: 'bound', adapter: 'test',
  runtimeBundleDigest, catalogId: 'synthetic', catalogDigest: 'c'.repeat(64),
  verification: 'provider-declared', options: {}, selectionSource: 'explicit', selectedAt: '2026-01-01T00:00:00Z',
};
const config = {
  profile: 'synthetic', workspace: tmpdir(), dshHome: tmpdir(), runtimeBundleDigest,
  provider: 'unmanaged', model: 'must-never-run',
};

test('生产两个模型执行器在拉起前拒绝历史空快照、临时替换或残缺路由，无模型任务保留', async t => {
  const old = process.env.NODE_ENV;
  t.after(() => { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; });
  process.env.NODE_ENV = 'production';
  let calls = 0;
  const workers = [
    new DshProfileExecutor(config, { async create() { calls++; throw Error('unexpected launch'); } }),
    new ChildProcessWorkerExecutor(config),
  ];
  const service = Object.assign(Object.create(PlatformControlService.prototype), {
    productionHealthMaxAgeMs: 300_000,
    store: { modelCatalogGet: () => null, modelPreferenceGet: () => undefined },
  }) as PlatformControlService;
  const resolve = () => service['resolveRunModel'](runtimeBundleDigest, { actorId: 'synthetic', kind: 'operator' }, {});
  const dispatch = (worker: RunExecutor, bound: ModelConfigSnapshot | null, model: ModelConfigSnapshot | null) =>
    worker.dispatch({
      run: { runId: 'historical', model: bound }, plan: { runtimeBundleDigest: 'different' }, model,
    } as Parameters<RunExecutor['dispatch']>[0]);
  for (const worker of workers) {
    service.setExecutor(worker);
    assert.throws(resolve, { code: 'MODEL_CATALOG_UNAVAILABLE' });
    const missing = { code: 'MODEL_SELECTION_REQUIRED', notStarted: true };
    await assert.rejects(dispatch(worker, null, null), missing);
    await assert.rejects(dispatch(worker, null, fixed), missing);
    await assert.rejects(dispatch(worker, fixed, null), missing);
    const mismatch = { code: 'WORKER_MODEL_ROUTE_MISMATCH', notStarted: true };
    await assert.rejects(dispatch(worker, fixed, { ...fixed, model: 'other' }), mismatch);
    const incomplete = { ...fixed, provider: '' };
    await assert.rejects(dispatch(worker, incomplete, incomplete), mismatch);
    // 合法快照继续到下一道运行时摘要检查。故意用不匹配计划，确保绝不拉起模型。
    await assert.rejects(dispatch(worker, fixed, structuredClone(fixed)), { code: 'WORKER_RUNTIME_MISMATCH', notStarted: true });
  }
  await assert.rejects(sdkHarnessFactory.create(config, 'synthetic', null), { code: 'MODEL_SELECTION_REQUIRED' });
  service.setExecutor({ kind: 'local-compute', async dispatch() { throw Error('unexpected'); }, async cancel() { return false; } });
  assert.equal(resolve(), null);
  assert.equal(calls, 0);
});

test('开发兼容空选择，生产绑定防止异步期间修改原快照', () => {
  assert.equal(workerModelSnapshot(null, undefined, false), null);
  const source = structuredClone(fixed);
  const pinned = workerModelSnapshot(source, source, true);
  source.provider = 'changed';
  assert.equal(pinned?.provider, fixed.provider);
});

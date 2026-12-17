import test from 'node:test';
import assert from 'node:assert/strict';
import { collectLivePackages } from '../src/delivery/recall-service.js';
import type { DeliveryPackageRecord, DeliveryPackageState } from '../src/store.js';

/** 纯内存分页合同：只覆盖 collectLivePackages 的分页读全行为，
 *  用合成记录对象，不建服务、不连 PG。 */
const makeRecord = (index: number): DeliveryPackageRecord =>
  ({
    packageId: `pkg-${String(index).padStart(4, '0')}`,
    workId: 'work-1',
    runId: 'run-1',
    appId: 'app-1',
    state: 'DELIVERED',
    manifest: { test: index },
    packageDigest: `digest-${index}`,
  }) as unknown as DeliveryPackageRecord;

/** 合成 provider：按 (states, offset, limit) 从全量里切片，并记录每次调用参数。 */
const makeProvider = (all: readonly DeliveryPackageRecord[]) => {
  const calls: { states: DeliveryPackageState[]; offset: number; limit: number }[] = [];
  return {
    calls,
    packagesByStates: (states: DeliveryPackageState[], offset = 0, limit = 200): readonly DeliveryPackageRecord[] => {
      calls.push({ states: [...states], offset, limit });
      return all.slice(offset, offset + limit);
    },
  };
};

test('collectLivePackages：pageSize=1 跨 101+ 条逐条取全，无 100 条截断', () => {
  const all = Array.from({ length: 117 }, (_, i) => makeRecord(i));
  const { calls, packagesByStates } = makeProvider(all);
  const collected = collectLivePackages(packagesByStates, ['SEALED', 'DELIVERED', 'RECEIVED'], 1);
  assert.equal(collected.length, 117);
  assert.deepEqual(
    collected.map((r) => r.packageId),
    all.map((r) => r.packageId),
  );
  // offset 严格递增、每次 limit=1；117 条恰好满页后再读一次空页（offset=117）确认到底。
  assert.deepEqual(
    calls.map((c) => c.offset),
    Array.from({ length: 118 }, (_, i) => i),
  );
  assert.ok(calls.every((c) => c.limit === 1));
});

test('collectLivePackages：短页即到底，不再多读一页', () => {
  const all = Array.from({ length: 23 }, (_, i) => makeRecord(i));
  const { calls, packagesByStates } = makeProvider(all);
  const collected = collectLivePackages(packagesByStates, ['DELIVERED'], 10);
  assert.equal(collected.length, 23);
  // 页序 offset 0/10/20，末页 3 条 < 10 即终止，无 offset=30 的调用。
  assert.deepEqual(
    calls.map((c) => c.offset),
    [0, 10, 20],
  );
  assert.ok(calls.every((c) => c.limit === 10));
});

test('collectLivePackages：空 states 不访问 provider，直接返回空数组', () => {
  const { calls, packagesByStates } = makeProvider([makeRecord(0)]);
  const collected = collectLivePackages(packagesByStates, []);
  assert.deepEqual(collected, []);
  assert.equal(calls.length, 0);
});

test('collectLivePackages：pageSize 非正整数（0/负数/浮点/NaN）回退 200', () => {
  const all = Array.from({ length: 200 }, (_, i) => makeRecord(i));
  for (const pageSize of [0, -5, 1.5, Number.NaN]) {
    const { calls, packagesByStates } = makeProvider(all);
    const collected = collectLivePackages(packagesByStates, ['SEALED'], pageSize);
    assert.equal(collected.length, 200);
    // 200 条恰好一整满页，需再读一次空页（offset=200）才终止。
    assert.deepEqual(
      calls.map((c) => c.offset),
      [0, 200],
    );
    assert.ok(calls.every((c) => c.limit === 200));
  }
});

test('collectLivePackages：不改变传入的 states，provider 收到的是副本', () => {
  const states: DeliveryPackageState[] = ['SEALED', 'DELIVERED', 'RECEIVED'];
  const snapshot = [...states];
  const { calls, packagesByStates } = makeProvider([makeRecord(0)]);
  collectLivePackages(packagesByStates, states, 5);
  assert.deepEqual(states, snapshot);
  assert.ok(calls.length > 0);
  assert.ok(calls.every((c) => c.states !== states));
  assert.deepEqual(calls[0].states, snapshot);
});

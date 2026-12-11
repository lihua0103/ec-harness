/** 召回接线层用例：合成交付包上验证分页取包 + 事实映射 + 召回查询接成一次调用。
 *  覆盖：命中缺陷引用的包进 impacted、受影响但无接收对象的包进 unaddressed、
 *  缺引用的包进 unknown；没有交付包时返回空结论而非编造；缺陷无任何引用抛既有
 *  RECALL_DEFECT_REFERENCE_REQUIRED；分页按 pageSize 逐页读完。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { DeliveryPackageRecord, DeliveryPackageState } from '../src/store.js';
import { createRecallWiring, type RecallWiring } from '../src/wiring/recall-wiring.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 一条合成交付包：只给召回需要的列，其余按最小合法值补齐。 */
const packageOf = (patch: {
  packageId: string;
  state?: DeliveryPackageState;
  recipients?: string[];
  references?: { programRef?: string; ruleRefs?: string[]; environmentVersion?: string };
}): DeliveryPackageRecord => ({
  packageId: patch.packageId,
  workId: 'work-1',
  runId: `run-${patch.packageId}`,
  appId: 'app.clinical',
  state: patch.state ?? 'DELIVERED',
  manifest: {
    runId: `run-${patch.packageId}`,
    appId: 'app.clinical',
    appVersion: '1.2.0',
    artifacts: [],
    review: null,
    ...(patch.references !== undefined ? { references: patch.references } : {}),
  },
  packageDigest: `sha256:${patch.packageId}`,
  ...(patch.recipients !== undefined ? { recipients: patch.recipients } : {}),
  sealedBy: 'qc-lead',
  revision: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

/** 假的分页取包：按状态过滤后切片；记录每次调用以便断言分页确实发生。 */
function fixture(packages: readonly DeliveryPackageRecord[], pageSize?: number): {
  wiring: RecallWiring;
  calls: Array<{ states: readonly string[]; offset: number; limit: number }>;
} {
  const calls: Array<{ states: readonly string[]; offset: number; limit: number }> = [];
  const wiring = createRecallWiring({
    packagesByStates: (states, offset = 0, limit = 200) => {
      calls.push({ states, offset, limit });
      return packages.filter((record) => states.includes(record.state)).slice(offset, offset + limit);
    },
    ...(pageSize !== undefined ? { pageSize } : {}),
  });
  return { wiring, calls };
}

test('一次召回查询命中受影响包，缺接收对象与缺引用分别归入 unaddressed 与 unknown', () => {
  const packages = [
    packageOf({ packageId: 'pkg-hit', recipients: ['site-a'], references: { programRef: 'prog-1' } }),
    packageOf({ packageId: 'pkg-hit-nobody', references: { programRef: 'prog-1' } }),
    packageOf({ packageId: 'pkg-other', recipients: ['site-b'], references: { programRef: 'prog-2' } }),
    packageOf({ packageId: 'pkg-missing-refs', recipients: ['site-c'] }),
    // 撤回与取代的包不在存活集合里，不参与影响面。
    packageOf({ packageId: 'pkg-withdrawn', state: 'WITHDRAWN', references: { programRef: 'prog-1' } }),
  ];
  const { wiring, calls } = fixture(packages);
  const result = wiring.recallImpact({ programRef: 'prog-1' });

  assert.deepEqual(result.impacted.map((entry) => entry.deliveryId).sort(), ['pkg-hit', 'pkg-hit-nobody']);
  assert.deepEqual(result.unaddressed, ['pkg-hit-nobody']);
  assert.deepEqual([...result.unknown].sort(), ['pkg-hit-nobody', 'pkg-missing-refs']);
  assert.deepEqual([...result.recipients].sort(), ['site-a']);
  assert.deepEqual([...result.impactedRuns].sort(), ['run-pkg-hit', 'run-pkg-hit-nobody']);
  // 只取存活三类状态，撤回的包不读。
  assert.deepEqual(calls[0]?.states, ['SEALED', 'DELIVERED', 'RECEIVED']);
});

test('没有任何交付包时返回空结论，不编造影响面', () => {
  const { wiring } = fixture([]);
  const result = wiring.recallImpact({ programRef: 'prog-1' });
  assert.deepEqual(result.impacted, []);
  assert.deepEqual(result.impactedRuns, []);
  assert.deepEqual(result.recipients, []);
  assert.deepEqual(result.unknown, []);
  assert.deepEqual(result.unaddressed, []);
});

test('缺陷未给出任何引用时抛既有 RECALL_DEFECT_REFERENCE_REQUIRED', () => {
  const { wiring } = fixture([packageOf({ packageId: 'pkg-1', references: { programRef: 'prog-1' } })]);
  assert.throws(() => wiring.recallImpact({}), isPlatformError('RECALL_DEFECT_REFERENCE_REQUIRED'));
  assert.throws(() => wiring.recallImpact({ ruleRefs: [] }), isPlatformError('RECALL_DEFECT_REFERENCE_REQUIRED'));
});

test('分页按 pageSize 逐页读完全部存活包', () => {
  const packages = [
    packageOf({ packageId: 'pkg-1', references: { programRef: 'prog-1' } }),
    packageOf({ packageId: 'pkg-2', references: { programRef: 'prog-1' } }),
    packageOf({ packageId: 'pkg-3', references: { programRef: 'prog-1' } }),
  ];
  const { wiring, calls } = fixture(packages, 2);
  const result = wiring.recallImpact({ programRef: 'prog-1' });
  assert.equal(result.impacted.length, 3);
  assert.deepEqual(calls.map((call) => call.offset), [0, 2]);
  assert.deepEqual(calls.map((call) => call.limit), [2, 2]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { DeliveryManifest, DeliveryPackageRecord, DeliveryPackageState } from '../src/store.js';
import {
  assertDeliveryManifest,
  deliveryNameOf,
  downloadVerdict,
  planSeal,
  toKernelPackage,
} from '../src/delivery/versioned-delivery-adapter.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 交付清单：工件名决定交付名，摘要与字节数只做搬运，其余段与版本化无关。 */
const manifestOf = (names: readonly string[]): DeliveryManifest => ({
  runId: 'run-1',
  appId: 'app-1',
  appVersion: '1.0.0',
  artifacts: names.map((name, index) => ({ name, digest: `abcdef0${index}`, bytes: 100 + index })),
  review: null,
});

/** 交付包记录：默认封存态、版本 1、未交付；用例只覆盖需要改动的字段。 */
const recordOf = (
  packageId: string,
  names: readonly string[],
  patch: Partial<DeliveryPackageRecord> = {},
): DeliveryPackageRecord => ({
  packageId,
  workId: 'work-1',
  runId: 'run-1',
  appId: 'app-1',
  state: 'SEALED' as DeliveryPackageState,
  manifest: manifestOf(names),
  packageDigest: `digest-${packageId}`,
  sealedBy: 'alice',
  revision: 1,
  createdAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
  ...patch,
});

const sealInput = { packageId: 'pkg-next', now: '2026-12-10T01:00:00.000Z', actor: 'alice' };

test('交付名只看工件名集合：顺序无关，名字不同则不同名', () => {
  assert.equal(deliveryNameOf(manifestOf(['b.txt', 'a.txt'])), deliveryNameOf(manifestOf(['a.txt', 'b.txt'])));
  assert.notEqual(deliveryNameOf(manifestOf(['a.txt'])), deliveryNameOf(manifestOf(['a.txt', 'b.txt'])));
});

test('首次封存：版本 1，无被替代包', () => {
  const plan = planSeal([], manifestOf(['a.txt']), sealInput);
  assert.deepEqual(plan, { version: 1, supersedes: null, superseded: null });
});

test('同工作同名第二次封存：版本 2 并指向旧包，旧包迁移结果随计划返回', () => {
  const plan = planSeal([recordOf('pkg-1', ['a.txt'])], manifestOf(['a.txt']), sealInput);
  assert.equal(plan.version, 2);
  assert.equal(plan.supersedes, 'pkg-1');
  // 旧包 revision +1、转 SUPERSEDED 并指向新包，调用方拿得到可落库的修订号。
  assert.deepEqual(plan.superseded, {
    packageId: 'pkg-1',
    revision: 2,
    state: 'SUPERSEDED',
    supersededBy: 'pkg-next',
  });
});

test('工件名不同不算同名：仍落版本 1', () => {
  const plan = planSeal([recordOf('pkg-1', ['a.txt'])], manifestOf(['a.txt', 'b.txt']), sealInput);
  assert.deepEqual(plan, { version: 1, supersedes: null, superseded: null });
});

test('旧包已被替代时不再匹配：落版本 1', () => {
  const superseded = recordOf('pkg-1', ['a.txt'], { state: 'SUPERSEDED', supersededBy: 'pkg-2' });
  const plan = planSeal([superseded], manifestOf(['a.txt']), sealInput);
  assert.deepEqual(plan, { version: 1, supersedes: null, superseded: null });
});

test('已撤回的终态包不作前驱：同名交付仍可重新封存且落版本 1', () => {
  const withdrawn = recordOf('pkg-1', ['a.txt'], { state: 'WITHDRAWN', withdrawReason: '错版' });
  const plan = planSeal([withdrawn], manifestOf(['a.txt']), sealInput);
  assert.deepEqual(plan, { version: 1, supersedes: null, superseded: null });
});

test('终态包与存活包混在一起时只取存活包当前驱', () => {
  const withdrawn = recordOf('pkg-1', ['a.txt'], { state: 'WITHDRAWN', version: 9 });
  const live = recordOf('pkg-2', ['a.txt'], { version: 2 });
  const plan = planSeal([withdrawn, live], manifestOf(['a.txt']), sealInput);
  assert.equal(plan.supersedes, 'pkg-2');
  assert.equal(plan.superseded?.revision, 2);
});

test('多个同名存活包时取版本号最大的作为被替代包', () => {
  const older = recordOf('pkg-1', ['a.txt'], { version: 1 });
  const newer = recordOf('pkg-3', ['a.txt'], { version: 3 });
  const plan = planSeal([older, newer], manifestOf(['a.txt']), sealInput);
  assert.equal(plan.version, 4);
  assert.equal(plan.supersedes, 'pkg-3');
});

test('下载判定：SEALED 可下且非历史，SUPERSEDED 可下且为历史', () => {
  assert.deepEqual(downloadVerdict(recordOf('pkg-1', ['a.txt']), true), { historical: false });
  assert.deepEqual(
    downloadVerdict(recordOf('pkg-1', ['a.txt'], { state: 'SUPERSEDED', supersededBy: 'pkg-2' }), true),
    { historical: true },
  );
});

test('下载判定：WITHDRAWN 拒 DELIVERY_WITHDRAWN，未授权拒 DOWNLOAD_NOT_AUTHORIZED', () => {
  assert.throws(
    () => downloadVerdict(recordOf('pkg-1', ['a.txt'], { state: 'WITHDRAWN', withdrawReason: '错版' }), true),
    isPlatformError('DELIVERY_WITHDRAWN'),
  );
  assert.throws(
    () => downloadVerdict(recordOf('pkg-1', ['a.txt']), false),
    isPlatformError('DOWNLOAD_NOT_AUTHORIZED'),
  );
});

test('清单不完整被拒：空清单与非法摘要都映射成 DELIVERY_MANIFEST_INVALID', () => {
  assert.throws(() => assertDeliveryManifest(manifestOf([])), isPlatformError('DELIVERY_MANIFEST_INVALID'));
  const badDigest: DeliveryManifest = {
    ...manifestOf(['a.txt']),
    artifacts: [{ name: 'a.txt', digest: 'not-hex', bytes: 1 }],
  };
  assert.throws(() => assertDeliveryManifest(badDigest), isPlatformError('DELIVERY_MANIFEST_INVALID'));
  assert.throws(() => planSeal([], manifestOf([]), sealInput), isPlatformError('DELIVERY_MANIFEST_INVALID'));
  assert.doesNotThrow(() => assertDeliveryManifest(manifestOf(['a.txt'])));
});

test('清单依据引用：已知键合法通过，未知键或类型不对被拒', () => {
  const withReferences = (references: unknown): DeliveryManifest =>
    ({ ...manifestOf(['a.txt']), references } as DeliveryManifest);
  // 合法：三个已知键都给，类型正确。
  assert.doesNotThrow(() =>
    assertDeliveryManifest(withReferences({
      programRef: 'program:ec-1',
      ruleRefs: ['rule:a', 'rule:b'],
      environmentVersion: 'env-3',
    })),
  );
  // 未知键。
  assert.throws(
    () => assertDeliveryManifest(withReferences({ programRef: 'program:ec-1', unknownRef: 'x' })),
    isPlatformError('DELIVERY_MANIFEST_INVALID'),
  );
  // programRef 非字符串 / 空串。
  assert.throws(() => assertDeliveryManifest(withReferences({ programRef: 7 })), isPlatformError('DELIVERY_MANIFEST_INVALID'));
  assert.throws(() => assertDeliveryManifest(withReferences({ programRef: '' })), isPlatformError('DELIVERY_MANIFEST_INVALID'));
  // ruleRefs 非数组、空数组、含非字符串。
  assert.throws(() => assertDeliveryManifest(withReferences({ ruleRefs: 'rule:a' })), isPlatformError('DELIVERY_MANIFEST_INVALID'));
  assert.throws(() => assertDeliveryManifest(withReferences({ ruleRefs: [] })), isPlatformError('DELIVERY_MANIFEST_INVALID'));
  assert.throws(
    () => assertDeliveryManifest(withReferences({ ruleRefs: ['rule:a', 3] })),
    isPlatformError('DELIVERY_MANIFEST_INVALID'),
  );
  // 封存计划同样拦下非法引用。
  assert.throws(
    () => planSeal([], withReferences({ unknownRef: 'x' }), sealInput),
    isPlatformError('DELIVERY_MANIFEST_INVALID'),
  );
});

test('记录映射：工件名作路径、字节数作 size，version 缺省为 1', () => {
  const kernel = toKernelPackage(recordOf('pkg-1', ['a.txt', 'b.txt']));
  assert.equal(kernel.packageId, 'pkg-1');
  assert.equal(kernel.version, 1);
  assert.deepEqual(kernel.manifest, [
    { path: 'a.txt', digest: 'abcdef00', size: 100 },
    { path: 'b.txt', digest: 'abcdef01', size: 101 },
  ]);
  assert.equal(kernel.createdBy, 'alice');
  assert.equal(toKernelPackage(recordOf('pkg-1', ['a.txt'], { version: 5 })).version, 5);
});

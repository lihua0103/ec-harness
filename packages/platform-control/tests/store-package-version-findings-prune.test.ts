/** 控制面存储两处补强：发现项整批替换时清掉已不存在 key 的回答；交付包记录持久化版本号。
 *  全部用真实临时库，不接触任何既有库文件。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { RunFinding } from '../src/service.js';
import { PlatformStore, type DeliveryPackageRecord } from '../src/store.js';
import { answersForRun, appendAnswer } from '../src/api-data/issue-answer-store.js';

const T0 = '2026-01-01T00:00:10.000Z';
const T1 = '2026-01-01T00:00:20.000Z';

/** 临时控制面库：store 建到最新级；用例自己负责关闭与清理。 */
function freshStore(): { dir: string; path: string; store: PlatformStore } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-store-package-version-'));
  const path = join(dir, 'control.sqlite');
  return { dir, path, store: new PlatformStore(path) };
}

const answer = (store: PlatformStore, findingKey: string, expectedRevision: number, text: string): number =>
  appendAnswer(store.db, {
    runId: 'run-1', findingKey, expectedRevision, answer: text, answeredBy: 'user:jia', answeredAt: T0,
  });

const finding = (key: string): RunFinding => ({ key, kind: 'business-review', severity: 'error' });

const packageRecord = (
  packageId: string, patch: Partial<DeliveryPackageRecord> = {},
): DeliveryPackageRecord => ({
  packageId,
  workId: 'work-1',
  runId: 'run-1',
  appId: 'listing',
  state: 'SEALED',
  manifest: {
    runId: 'run-1',
    appId: 'listing',
    appVersion: '1.0.0',
    artifacts: [{ name: 'listing.xlsx', digest: 'a'.repeat(64), bytes: 12 }],
    review: null,
  },
  packageDigest: 'd'.repeat(64),
  sealedBy: 'operator:test',
  revision: 1,
  createdAt: T0,
  updatedAt: T0,
  ...patch,
});

test('整批替换后已删 key 的回答消失，保留 key 的回答仍在且修订号接着涨', () => {
  const { dir, store } = freshStore();
  try {
    store.findingsReplace('run-1', [finding('k-1'), finding('k-2')]);
    assert.equal(answer(store, 'k-1', 0, '第一答'), 1);
    assert.equal(answer(store, 'k-2', 0, '将被删'), 1);

    store.findingsReplace('run-1', [finding('k-1')]);
    const grouped = answersForRun(store.db, 'run-1');
    assert.deepEqual(Object.keys(grouped), ['k-1']);
    assert.equal(grouped['k-1']?.length, 1);

    // 修订号是最大 sequence，旧回答留着就接着涨，不会回到 0。
    assert.equal(answer(store, 'k-1', 1, '第二答'), 2);
    assert.deepEqual(answersForRun(store.db, 'run-1')['k-1']?.map((row) => row.answer), ['第一答', '第二答']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同 key 删除后再上报，旧回答不会复活', () => {
  const { dir, store } = freshStore();
  try {
    store.findingsReplace('run-1', [finding('k-1')]);
    answer(store, 'k-1', 0, '旧答');
    store.findingsReplace('run-1', [finding('k-2')]);
    assert.deepEqual(answersForRun(store.db, 'run-1'), {});
    store.findingsReplace('run-1', [finding('k-1')]);
    assert.deepEqual(answersForRun(store.db, 'run-1'), {});
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('库中没有 finding_answers 表时 findingsReplace 不报错', () => {
  const { dir, store } = freshStore();
  try {
    store.db.exec('DROP TABLE finding_answers');
    store.findingsReplace('run-1', [finding('k-1')]);
    assert.deepEqual(store.findings('run-1').map((row) => row.key), ['k-1']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('packageInsert 带 version 后 packageGet 读到同一值，不带 version 读到 undefined', () => {
  const { dir, store } = freshStore();
  try {
    store.packageInsert(packageRecord('pkg-v', { version: 4 }));
    assert.equal(store.packageGet('pkg-v')?.version, 4);
    store.packageInsert(packageRecord('pkg-plain'));
    const plain = store.packageGet('pkg-plain');
    assert.equal(plain?.version, undefined);
    assert.equal('version' in (plain as DeliveryPackageRecord), false);
    assert.deepEqual(store.packagesForWork('work-1').map((row) => row.packageId).sort(), ['pkg-plain', 'pkg-v']);
    assert.equal(store.packagesByState('SEALED').find((row) => row.packageId === 'pkg-v')?.version, 4);
    assert.equal(store.packagesByStates(['SEALED']).find((row) => row.packageId === 'pkg-v')?.version, 4);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('packageUpdate 后 version 更新，未带 version 时落回 undefined', () => {
  const { dir, store } = freshStore();
  try {
    store.packageInsert(packageRecord('pkg-1', { version: 1 }));
    const current = store.packageGet('pkg-1') as DeliveryPackageRecord;
    const delivered: DeliveryPackageRecord = { ...current, state: 'DELIVERED', version: 2, revision: 2, updatedAt: T1 };
    assert.equal(store.packageUpdate(delivered, 1), true);
    const afterDeliver = store.packageGet('pkg-1') as DeliveryPackageRecord;
    assert.equal(afterDeliver.version, 2);
    const cleared: DeliveryPackageRecord = { ...afterDeliver, state: 'RECEIVED', revision: 3, updatedAt: T1 };
    delete cleared.version;
    assert.equal(store.packageUpdate(cleared, 2), true);
    assert.equal(store.packageGet('pkg-1')?.version, undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧库缺 version 列时首次写入自动补列，旧行读作 undefined', () => {
  const { dir, path, store } = freshStore();
  store.packageInsert(packageRecord('pkg-old'));
  store.close();
  const bare = new DatabaseSync(path);
  try {
    bare.exec('ALTER TABLE delivery_packages DROP COLUMN version');
    const columns = bare.prepare('PRAGMA table_info(delivery_packages)').all() as Array<{ name: string }>;
    assert.equal(columns.some((column) => column.name === 'version'), false);
  } finally {
    bare.close();
  }
  const reopened = new PlatformStore(path);
  try {
    assert.equal(reopened.packageGet('pkg-old')?.version, undefined);
    reopened.packageInsert(packageRecord('pkg-new', { version: 7 }));
    assert.equal(reopened.packageGet('pkg-new')?.version, 7);
    const columns = reopened.db.prepare('PRAGMA table_info(delivery_packages)').all() as Array<{ name: string }>;
    assert.equal(columns.some((column) => column.name === 'version'), true);
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

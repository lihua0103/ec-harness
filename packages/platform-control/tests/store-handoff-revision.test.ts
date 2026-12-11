import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformError } from '../src/registry.js';
import { PlatformStore } from '../src/store.js';
import type { HandoffRow } from '../src/delivery/handoff-store.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 一行的合成夹具；record 只放最小 JSON，版本与时间由各用例覆盖。 */
const handoffRow = (handoffId: string, patch: Partial<HandoffRow> = {}): HandoffRow => ({
  handoffId,
  workId: 'work-1',
  counterpart: 'hospital-a',
  artifactDigest: 'sha256:artifact',
  stage: 'GENERATED' as HandoffRow['stage'],
  record: '{"handoffId":"handoff-1","stages":{}}',
  revision: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...patch,
});

/** 临时目录里的全新库：由 PlatformStore 构造时建表，用例结束后整目录删除。 */
const withStore = (run: (store: PlatformStore) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-store-handoff-revision-'));
  try {
    const store = new PlatformStore(join(dir, 'control.sqlite'));
    try {
      run(store);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('版本号匹配时经 store 包装更新成功并推进版本', () => {
  withStore((store) => {
    store.handoffUpsert(handoffRow('handoff-1'));
    assert.equal(store.handoffGet('handoff-1')!.revision, 0);

    store.handoffUpsert(
      handoffRow('handoff-1', {
        record: '{"handoffId":"handoff-1","stages":{"GENERATED":{}}}',
        revision: 1,
        updatedAt: '2026-01-01T00:01:00.000Z',
      }),
      0,
    );
    const updated = store.handoffGet('handoff-1')!;
    assert.equal(updated.revision, 1);
    assert.equal(updated.record, '{"handoffId":"handoff-1","stages":{"GENERATED":{}}}');
  });
});

test('版本号不匹配时抛底层 HANDOFF_REVISION_STALE 且不写入', () => {
  withStore((store) => {
    store.handoffUpsert(handoffRow('handoff-1'));
    const before = store.handoffGet('handoff-1')!;

    assert.throws(
      () => store.handoffUpsert(handoffRow('handoff-1', { record: '{"tampered":true}', revision: 5 }), 3),
      isPlatformError('HANDOFF_REVISION_STALE'),
    );
    assert.deepEqual(store.handoffGet('handoff-1'), before);
  });
});

test('省略版本号保持旧行为：新建成功，已存在的行抛 HANDOFF_REVISION_REQUIRED', () => {
  withStore((store) => {
    store.handoffUpsert(handoffRow('handoff-1'));
    const before = store.handoffGet('handoff-1')!;

    assert.throws(
      () => store.handoffUpsert(handoffRow('handoff-1', { record: '{"tampered":true}' })),
      isPlatformError('HANDOFF_REVISION_REQUIRED'),
    );
    assert.deepEqual(store.handoffGet('handoff-1'), before);
  });
});

test('expectedRevision 为 null 表示新建：已存在的行抛 HANDOFF_REVISION_STALE', () => {
  withStore((store) => {
    store.handoffUpsert(handoffRow('handoff-1'));
    assert.throws(
      () => store.handoffUpsert(handoffRow('handoff-1'), null),
      isPlatformError('HANDOFF_REVISION_STALE'),
    );
  });
});

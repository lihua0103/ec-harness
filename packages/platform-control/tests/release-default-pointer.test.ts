// REL-02 默认发布指针：门禁全过才置指针（A2），有未过则拒绝并给未过清单，范围外保持人工（A1）；
// 指针按 scope_id 覆盖写，门禁摘要随行落库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  applyDefaultPointerSchema,
  DEFAULT_POINTER_SCHEMA_ID,
} from '../src/release/default-pointer-schema.js';
import {
  applyDefaultPointer,
  gateDigestOf,
  promoteDefaultPointer,
  readDefaultPointer,
  type GateResult,
} from '../src/release/default-pointer.js';

const passing: GateResult[] = [
  { gateId: 'artifact-verify', ok: true },
  { gateId: 'release-admission', ok: true },
  { gateId: 'qc-signoff', ok: true },
];

test('门禁全过时自动置指针（A2），摘要稳定', (t) => {
  const outcome = promoteDefaultPointer({ gateResults: passing, releaseId: 'release-2', currentPointer: 'release-1', promotedAt: '2026-12-11T00:00:00.000Z' });
  assert.equal(outcome.promoted, true);
  assert.equal(outcome.mode, 'A2');
  assert.deepEqual(outcome.refusedGates, []);
  assert.equal(outcome.pointer?.releaseId, 'release-2');
  assert.equal(outcome.pointer?.scopeId, 'default');
  assert.match(outcome.pointer?.gateDigest ?? '', /^[0-9a-f]{64}$/);
  assert.equal(gateDigestOf(passing), gateDigestOf([...passing].reverse()), '摘要与门禁顺序无关');
});

test('有未过门禁则拒绝并给出未过清单', (t) => {
  const outcome = promoteDefaultPointer({
    gateResults: [{ gateId: 'artifact-verify', ok: true }, { gateId: 'qc-signoff', ok: false, detail: '缺签字' }],
    releaseId: 'release-2',
    currentPointer: null,
  });
  assert.equal(outcome.promoted, false);
  assert.deepEqual(outcome.refusedGates, ['qc-signoff']);
  assert.equal(outcome.refusal, 'RELEASE_POINTER_GATES_FAILED');
  assert.equal(outcome.pointer, undefined);
});

test('范围外保持人工（A1），空门禁按无证据拒绝，已是指针不重复写', (t) => {
  const outOfScope = promoteDefaultPointer({ gateResults: passing, releaseId: 'release-2', currentPointer: null, scopeApproved: false });
  assert.equal(outOfScope.promoted, false);
  assert.equal(outOfScope.mode, 'A1');
  assert.equal(outOfScope.refusal, 'RELEASE_POINTER_SCOPE_NOT_APPROVED');
  const noGates = promoteDefaultPointer({ gateResults: [], releaseId: 'release-2', currentPointer: null });
  assert.equal(noGates.promoted, false);
  assert.equal(noGates.refusal, 'RELEASE_POINTER_GATES_MISSING');
  const already = promoteDefaultPointer({ gateResults: passing, releaseId: 'release-2', currentPointer: 'release-2' });
  assert.equal(already.promoted, false);
  assert.equal(already.refusal, 'RELEASE_POINTER_ALREADY_CURRENT');
});

test('指针落库：建表可重复执行，按 scope 覆盖写；未置指针拒绝写入', (t) => {
  const db = openFixtureDb(t);
  applyDefaultPointerSchema(db);
  applyDefaultPointerSchema(db);
  assert.equal(DEFAULT_POINTER_SCHEMA_ID, 'dsh.release-default-pointer/1');
  assert.equal(readDefaultPointer(db, 'default'), null);
  const first = promoteDefaultPointer({ gateResults: passing, releaseId: 'release-2', currentPointer: 'release-1', promotedAt: '2026-12-11T00:00:00.000Z' });
  applyDefaultPointer(db, first);
  assert.equal(readDefaultPointer(db, 'default')?.releaseId, 'release-2');
  const second = promoteDefaultPointer({ gateResults: passing, releaseId: 'release-3', currentPointer: 'release-2', scopeId: 'tenant-a', promotedAt: '2026-12-12T00:00:00.000Z' });
  applyDefaultPointer(db, second);
  assert.equal(readDefaultPointer(db, 'tenant-a')?.releaseId, 'release-3');
  assert.equal(readDefaultPointer(db, 'default')?.releaseId, 'release-2', '不同 scope 互不影响');
  const refused = promoteDefaultPointer({ gateResults: [{ gateId: 'qc-signoff', ok: false }], releaseId: 'release-9', currentPointer: 'release-2' });
  assert.throws(
    () => applyDefaultPointer(db, refused),
    (error: unknown) => error instanceof PlatformError && error.code === 'RELEASE_POINTER_NOT_PROMOTED',
  );
  assert.equal(readDefaultPointer(db, 'default')?.releaseId, 'release-2', '拒绝时不改指针');
});

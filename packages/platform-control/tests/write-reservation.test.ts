import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  InMemoryWriteReservationStore,
  revisionIsolatedArtifactPath,
  revisionIsolatedBaseDir,
  type ReserveWriteInput,
  type WriteDigest,
} from '../src/collaboration/write-reservation.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const DIGEST_A: WriteDigest = { sha256: 'a'.repeat(64), sizeBytes: 1024 };
const DIGEST_B: WriteDigest = { sha256: 'b'.repeat(64), sizeBytes: 1024 };

let sequence = 0;
const storeOf = (): InMemoryWriteReservationStore => new InMemoryWriteReservationStore({
  now: () => '2026-12-22T00:00:00.000Z',
  uuid: () => `res-${++sequence}`,
});

const inputOf = (overrides: Partial<ReserveWriteInput> = {}): ReserveWriteInput => ({
  idempotencyKey: 'reserve-key-1',
  relativePath: 'workspace/run-1/revisions/1/dvp.xlsx',
  owner: 'owner-1',
  attemptId: 'attempt-1',
  revision: 1,
  expectedDigest: DIGEST_A,
  ...overrides,
});

test('同一目标并发仅一个预留成功，第二写者抛 WRITE_RESERVED；同键重放返回原预留', () => {
  const store = storeOf();
  const first = store.reserve(inputOf());
  assert.equal(first.state, 'RESERVED');
  assert.equal(first.fenceEpoch, 1);
  assert.ok(first.fenceToken.length > 0);
  // 同幂等键同载荷重放：原预留原样返回。
  const replay = store.reserve(inputOf());
  assert.equal(replay.reservationId, first.reservationId);
  // 第二写者（不同幂等键、同目标路径）拒绝。
  assert.throws(
    () => store.reserve(inputOf({ idempotencyKey: 'reserve-key-2', owner: 'owner-2', attemptId: 'attempt-2' })),
    isPlatformError('WRITE_RESERVED'),
  );
  // 同键不同载荷拒绝。
  assert.throws(
    () => store.reserve(inputOf({ owner: 'owner-x' })),
    isPlatformError('IDEMPOTENCY_KEY_REUSED'),
  );
  assert.equal(store.listForTargetKey(first.targetKey).length, 1);
});

test('写入状态流转 RESERVED→WRITING→WRITTEN→COMMITTED→DELIVERED，摘要不符拒绝', () => {
  const store = storeOf();
  const reserved = store.reserve(inputOf());
  const writing = store.beginWrite(reserved.reservationId, reserved.fenceToken);
  assert.equal(writing.state, 'WRITING');
  assert.throws(
    () => store.markWritten(reserved.reservationId, reserved.fenceToken, DIGEST_B),
    isPlatformError('ARTIFACT_DIGEST_MISMATCH'),
  );
  const written = store.markWritten(reserved.reservationId, reserved.fenceToken, DIGEST_A);
  assert.equal(written.state, 'WRITTEN');
  assert.equal(written.actualDigest?.sha256, DIGEST_A.sha256);
  const committed = store.commit(reserved.reservationId, reserved.fenceToken);
  assert.equal(committed.state, 'COMMITTED');
  const delivered = store.deliver(reserved.reservationId);
  assert.equal(delivered.state, 'DELIVERED');
  // 已交付路径不得被第二写者覆盖（新修订必须换路径）。
  assert.throws(
    () => store.reserve(inputOf({ idempotencyKey: 'another-writer', owner: 'owner-2' })),
    isPlatformError('WRITE_RESERVED'),
  );
});

test('旧 fenceToken 写者一律抛 FENCE_STALE_WRITE_REJECTED', () => {
  const store = storeOf();
  const oldReservation = store.reserve(inputOf());
  store.markTerminal(oldReservation.reservationId, 'REVOKED', 'controlled-takeover');
  const newReservation = store.reserve(inputOf({ idempotencyKey: 'reserve-key-new', owner: 'owner-2', attemptId: 'attempt-2' }));
  assert.equal(newReservation.fenceEpoch, 2);
  assert.notEqual(newReservation.fenceToken, oldReservation.fenceToken);
  // 旧 fenceToken 的旧写者被拒。
  assert.throws(
    () => store.beginWrite(oldReservation.reservationId, oldReservation.fenceToken),
    isPlatformError('FENCE_STALE_WRITE_REJECTED'),
  );
  // 旧写者拿旧 token 操作新预留同样被拒。
  assert.throws(
    () => store.beginWrite(newReservation.reservationId, oldReservation.fenceToken),
    isPlatformError('FENCE_STALE_WRITE_REJECTED'),
  );
  // 新写者正常进入写入，且用旧 token 提交被拒。
  const writing = store.beginWrite(newReservation.reservationId, newReservation.fenceToken);
  assert.equal(writing.state, 'WRITING');
  assert.throws(
    () => store.commit(newReservation.reservationId, oldReservation.fenceToken),
    isPlatformError('FENCE_STALE_WRITE_REJECTED'),
  );
});

test('崩溃对账：同摘要仅补记写账事实（不补签），幂等不重复', () => {
  const store = storeOf();
  const reserved = store.reserve(inputOf());
  store.beginWrite(reserved.reservationId, reserved.fenceToken);
  // 模拟落盘后、记账前崩溃：预留仍停 WRITING，对账读取目标摘要。
  const outcome = store.reconcile(reserved.reservationId, { ...DIGEST_A });
  assert.equal(outcome.status, 'RECONCILED_AFTER_CRASH');
  assert.equal(outcome.receiptIssued, false);
  assert.equal(outcome.targetOverwritten, false);
  assert.equal(outcome.reservation.state, 'RECONCILED_AFTER_CRASH');
  assert.ok(outcome.fact);
  assert.equal(outcome.fact?.status, 'RECONCILED_AFTER_CRASH');
  assert.equal(outcome.fact?.receiptIssued, false);
  assert.equal(outcome.fact?.fenceToken, reserved.fenceToken);
  assert.equal(store.writeFacts().length, 1);
  // 重复对账幂等，不产生第二份写账事实。
  const again = store.reconcile(reserved.reservationId, { ...DIGEST_A });
  assert.equal(again.status, 'RECONCILED_AFTER_CRASH');
  assert.equal(store.writeFacts().length, 1);
  // 补记写事实后目标路径已占用，不自动重写。
  assert.throws(
    () => store.reserve(inputOf({ idempotencyKey: 'retry-same-path', owner: 'owner-2' })),
    isPlatformError('WRITE_RESERVED'),
  );
});

test('崩溃对账：目标不存在置 FAILED；摘要不一致/状态不明隔离 WRITE_RECONCILE_UNCERTAIN 且不覆盖不重试', () => {
  const store = storeOf();
  const missing = store.reserve(inputOf());
  store.beginWrite(missing.reservationId, missing.fenceToken);
  const failed = store.reconcile(missing.reservationId, null);
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.reasonCode, 'DISK_TARGET_MISSING');
  assert.equal(failed.reservation.state, 'FAILED');
  assert.equal(failed.receiptIssued, false);
  assert.equal(store.writeFacts().length, 0);

  const mismatch = store.reserve(inputOf({ idempotencyKey: 'reserve-mismatch', relativePath: 'workspace/run-1/revisions/2/dvp.xlsx' }));
  store.beginWrite(mismatch.reservationId, mismatch.fenceToken);
  const uncertain = store.reconcile(mismatch.reservationId, { sha256: DIGEST_B.sha256, sizeBytes: DIGEST_B.sizeBytes });
  assert.equal(uncertain.status, 'WRITE_RECONCILE_UNCERTAIN');
  assert.equal(uncertain.reasonCode, 'DIGEST_MISMATCH');
  assert.equal(uncertain.reservation.state, 'WRITE_RECONCILE_UNCERTAIN');
  assert.equal(uncertain.targetOverwritten, false);
  assert.equal(uncertain.uncertainty?.targetOverwritten, false);
  assert.equal(store.uncertainties().length, 1);
  // 不确定隔离后同一路径不再允许预留/自动重试。
  assert.throws(
    () => store.reserve(inputOf({
      idempotencyKey: 'reserve-retry-mismatch',
      relativePath: 'workspace/run-1/revisions/2/dvp.xlsx',
    })),
    isPlatformError('WRITE_RECONCILE_UNCERTAIN'),
  );

  const unknown = store.reserve(inputOf({ idempotencyKey: 'reserve-unknown', relativePath: 'workspace/run-1/revisions/3/dvp.xlsx' }));
  store.beginWrite(unknown.reservationId, unknown.fenceToken);
  // 未传 diskDigest 且未注入 reader：状态不明，同样隔离。
  const uncertainUnknown = store.reconcile(unknown.reservationId);
  assert.equal(uncertainUnknown.status, 'WRITE_RECONCILE_UNCERTAIN');
  assert.equal(uncertainUnknown.reasonCode, 'STATE_UNKNOWN');
  assert.equal(store.uncertainties().length, 2);
});

test('离线写一律拒绝 OFFLINE_WRITE_REJECTED', () => {
  const store = storeOf();
  store.setOnline(false);
  assert.throws(() => store.reserve(inputOf()), isPlatformError('OFFLINE_WRITE_REJECTED'));
  store.setOnline(true);
  const reserved = store.reserve(inputOf());
  store.setOnline(false);
  assert.throws(
    () => store.beginWrite(reserved.reservationId, reserved.fenceToken),
    isPlatformError('OFFLINE_WRITE_REJECTED'),
  );
  assert.equal(store.get(reserved.reservationId)?.state, 'RESERVED');
});

test('正式模式修订隔离路径生成：workspace/<runId>/revisions/<rev>/，拒绝非法段与越界', () => {
  assert.equal(revisionIsolatedBaseDir({ runId: 'run-1', revision: 2 }), 'workspace/run-1/revisions/2');
  assert.equal(
    revisionIsolatedArtifactPath({ runId: 'run-1', revision: 2, fileName: 'dvp.xlsx' }),
    'workspace/run-1/revisions/2/dvp.xlsx',
  );
  assert.throws(() => revisionIsolatedBaseDir({ runId: '../escape', revision: 1 }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => revisionIsolatedBaseDir({ runId: 'run-1', revision: 0 }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(
    () => revisionIsolatedArtifactPath({ runId: 'run-1', revision: 1, fileName: '../escape.xlsx' }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  // 不同修订落在互不相同的隔离目录。
  assert.notEqual(
    revisionIsolatedBaseDir({ runId: 'run-1', revision: 1 }),
    revisionIsolatedBaseDir({ runId: 'run-1', revision: 2 }),
  );
});

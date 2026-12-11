import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RecoveryFence, RecoveryFenceError, beginRecovery, checkPermit, confirmWriterFenced, createRecoveryFence,
  recordExternalCheck, redispatchDecision, resumeServing, assertBackupRestorable,
} from '../src/operations/index.js';

/** 从 SERVING 走完一轮完整恢复：停发 → 全部写入口确认栅栏 → 外部核对无未知 → 恢复服务。
 *  返回的栅栏代次为初始代次加一，处于 SERVING。 */
const cycledFence = (epoch = 5, writers = ['w1', 'w2']): RecoveryFence => {
  const fence = createRecoveryFence({ epoch, writers });
  beginRecovery(fence, 0);
  for (const writer of writers) confirmWriterFenced(fence, writer);
  recordExternalCheck(fence, { checked: true, unknownCount: 0 });
  resumeServing(fence);
  return fence;
};

test('代次只增不减：每轮完整恢复推进一代，非 SERVING 不可再次开始', () => {
  const fence = cycledFence(5);
  assert.equal(fence.epoch, 6);
  beginRecovery(fence, 10);
  assert.equal(fence.epoch, 7);
  assert.equal(fence.phase, 'DRAINING');
  assert.throws(() => beginRecovery(fence, 11), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_FENCE_INCOMPLETE');
});

test('代次必须为非负整数', () => {
  assert.throws(() => createRecoveryFence({ epoch: -1, writers: ['w1'] }), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_EPOCH_INVALID');
  assert.throws(() => createRecoveryFence({ epoch: 1.5, writers: ['w1'] }), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_EPOCH_INVALID');
});

test('未全部确认栅栏不能恢复服务；未知写入口被拒', () => {
  const fence = createRecoveryFence({ epoch: 5, writers: ['w1', 'w2'] });
  beginRecovery(fence, 0);
  assert.equal(fence.epoch, 6);
  assert.throws(() => confirmWriterFenced(fence, 'w9'), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_WRITER_UNKNOWN');
  confirmWriterFenced(fence, 'w1');
  recordExternalCheck(fence, { checked: true, unknownCount: 0 });
  assert.throws(() => resumeServing(fence), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_FENCE_INCOMPLETE');
  assert.equal(fence.phase, 'DRAINING');
  confirmWriterFenced(fence, 'w2');
  assert.equal(fence.phase, 'RECOVERING');
  resumeServing(fence);
  assert.equal(fence.phase, 'SERVING');
});

test('外部结果未知不能恢复服务，核对完成且未知事项为零才恢复', () => {
  const fence = createRecoveryFence({ epoch: 3, writers: ['w1'] });
  beginRecovery(fence, 0);
  confirmWriterFenced(fence, 'w1');
  recordExternalCheck(fence, { checked: true, unknownCount: 2 });
  assert.throws(() => resumeServing(fence), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_FENCE_INCOMPLETE');
  recordExternalCheck(fence, { checked: false, unknownCount: 0 });
  assert.throws(() => resumeServing(fence), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_FENCE_INCOMPLETE');
  recordExternalCheck(fence, { checked: true, unknownCount: 0 });
  resumeServing(fence);
  assert.equal(fence.phase, 'SERVING');
});

test('旧代次回执只供对账，其余旧代次许可被拒', () => {
  const fence = cycledFence(5, ['w1']);
  assert.equal(checkPermit(fence, { epoch: 5, kind: 'receipt' }), 'RECONCILE_ONLY');
  assert.equal(checkPermit(fence, { epoch: 5, kind: 'write' }), 'REJECTED');
  assert.equal(checkPermit(fence, { epoch: 5, kind: 'claim' }), 'REJECTED');
  assert.equal(checkPermit(fence, { epoch: 5, kind: 'outbound' }), 'REJECTED');
});

test('当前代次许可仅在 SERVING 放行，恢复中一律拒绝', () => {
  const fence = createRecoveryFence({ epoch: 5, writers: ['w1'] });
  beginRecovery(fence, 0);
  assert.equal(checkPermit(fence, { epoch: 6, kind: 'claim' }), 'REJECTED');
  confirmWriterFenced(fence, 'w1');
  assert.equal(checkPermit(fence, { epoch: 6, kind: 'claim' }), 'REJECTED');
  recordExternalCheck(fence, { checked: true, unknownCount: 0 });
  resumeServing(fence);
  assert.equal(checkPermit(fence, { epoch: 6, kind: 'claim' }), 'ALLOWED');
  assert.equal(checkPermit(fence, { epoch: 7, kind: 'claim' }), 'REJECTED');
});

test('旧备份不能覆盖新事实（NFR-04）', () => {
  const fence = cycledFence(5, ['w1']);
  assert.doesNotThrow(() => assertBackupRestorable(fence, { epoch: 5, newestFactEpoch: 5 }));
  assert.throws(() => assertBackupRestorable(fence, { epoch: 5, newestFactEpoch: 6 }), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'BACKUP_STALE_OVER_NEW_FACTS');
});

test('外部结果未知不重派；旧代次与恢复中不重派，验权完成才准重派', () => {
  const fence = createRecoveryFence({ epoch: 5, writers: ['w1'] });
  beginRecovery(fence, 0);
  confirmWriterFenced(fence, 'w1');
  assert.equal(redispatchDecision(fence, { epoch: 6, externalEffect: 'unknown' }), 'UNKNOWN');
  assert.equal(redispatchDecision(fence, { epoch: 6, externalEffect: 'proven' }), 'REJECTED');
  assert.equal(redispatchDecision(fence, { epoch: 5, externalEffect: 'proven' }), 'REJECTED');
  recordExternalCheck(fence, { checked: true, unknownCount: 0 });
  resumeServing(fence);
  assert.equal(redispatchDecision(fence, { epoch: 6, externalEffect: 'unknown' }), 'UNKNOWN');
  assert.equal(redispatchDecision(fence, { epoch: 6, externalEffect: 'proven' }), 'ALLOWED');
  assert.equal(redispatchDecision(fence, { epoch: 5, externalEffect: 'proven' }), 'REJECTED');
});

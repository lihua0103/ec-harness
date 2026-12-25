import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RecoveryFence, RecoveryFenceError, beginRecovery, checkPermit, confirmWriterFenced, createRecoveryFence,
  recordExternalCheck, redispatchDecision, resumeServing, assertBackupRestorable,
} from '../src/operations/index.js';

/** 从 SERVING 走完一轮完整恢复：停发 → 全部写入口确认栅栏 → 外部核对无未知 → 恢复服务。
 *  返回的栅栏代次为初始代次加一，处于 SERVING。栅栏推进函数均返回新冻结对象，逐段接力。 */
const cycledFence = (epoch = 5, writers = ['w1', 'w2']): RecoveryFence => {
  let fence = createRecoveryFence({ epoch, writers });
  fence = beginRecovery(fence, 0);
  for (const writer of writers) fence = confirmWriterFenced(fence, writer);
  fence = recordExternalCheck(fence, { checked: true, unknownCount: 0 });
  fence = resumeServing(fence);
  return fence;
};

test('代次只增不减：每轮完整恢复推进一代，非 SERVING 不可再次开始', () => {
  let fence = cycledFence(5);
  assert.equal(fence.epoch, 6);
  fence = beginRecovery(fence, 10);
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

test('未全部确认栅栏不能恢复服务；未知写入口被拒；DRAINING 不可核对、不可恢复', () => {
  let fence = createRecoveryFence({ epoch: 5, writers: ['w1', 'w2'] });
  fence = beginRecovery(fence, 0);
  assert.equal(fence.epoch, 6);
  assert.throws(() => confirmWriterFenced(fence, 'w9'), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_WRITER_UNKNOWN');
  fence = confirmWriterFenced(fence, 'w1');
  assert.throws(() => recordExternalCheck(fence, { checked: true, unknownCount: 0 }), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_FENCE_INCOMPLETE');
  assert.throws(() => resumeServing(fence), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_FENCE_INCOMPLETE');
  assert.equal(fence.phase, 'DRAINING');
  fence = confirmWriterFenced(fence, 'w2');
  assert.equal(fence.phase, 'RECOVERING');
  fence = recordExternalCheck(fence, { checked: true, unknownCount: 0 });
  fence = resumeServing(fence);
  assert.equal(fence.phase, 'SERVING');
});

test('外部结果未知不能恢复服务，核对完成且未知事项为零才恢复', () => {
  let fence = createRecoveryFence({ epoch: 3, writers: ['w1'] });
  fence = beginRecovery(fence, 0);
  fence = confirmWriterFenced(fence, 'w1');
  fence = recordExternalCheck(fence, { checked: true, unknownCount: 2 });
  assert.throws(() => resumeServing(fence), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_FENCE_INCOMPLETE');
  fence = recordExternalCheck(fence, { checked: false, unknownCount: 0 });
  assert.throws(() => resumeServing(fence), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_FENCE_INCOMPLETE');
  fence = recordExternalCheck(fence, { checked: true, unknownCount: 0 });
  fence = resumeServing(fence);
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
  let fence = createRecoveryFence({ epoch: 5, writers: ['w1'] });
  fence = beginRecovery(fence, 0);
  assert.equal(checkPermit(fence, { epoch: 6, kind: 'claim' }), 'REJECTED');
  fence = confirmWriterFenced(fence, 'w1');
  assert.equal(checkPermit(fence, { epoch: 6, kind: 'claim' }), 'REJECTED');
  fence = recordExternalCheck(fence, { checked: true, unknownCount: 0 });
  fence = resumeServing(fence);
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
  let fence = createRecoveryFence({ epoch: 5, writers: ['w1'] });
  fence = beginRecovery(fence, 0);
  fence = confirmWriterFenced(fence, 'w1');
  assert.equal(redispatchDecision(fence, { epoch: 6, externalEffect: 'unknown' }), 'UNKNOWN');
  assert.equal(redispatchDecision(fence, { epoch: 6, externalEffect: 'proven' }), 'REJECTED');
  assert.equal(redispatchDecision(fence, { epoch: 5, externalEffect: 'proven' }), 'REJECTED');
  fence = recordExternalCheck(fence, { checked: true, unknownCount: 0 });
  fence = resumeServing(fence);
  assert.equal(redispatchDecision(fence, { epoch: 6, externalEffect: 'unknown' }), 'UNKNOWN');
  assert.equal(redispatchDecision(fence, { epoch: 6, externalEffect: 'proven' }), 'ALLOWED');
  assert.equal(redispatchDecision(fence, { epoch: 5, externalEffect: 'proven' }), 'REJECTED');
});

test('阶段前置校验：SERVING 不可确认栅栏或记录核对，RECOVERING 不可再确认', () => {
  const serving = createRecoveryFence({ epoch: 1, writers: ['w1'] });
  assert.throws(() => confirmWriterFenced(serving, 'w1'), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_FENCE_INCOMPLETE');
  assert.throws(() => recordExternalCheck(serving, { checked: true, unknownCount: 0 }), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_FENCE_INCOMPLETE');
  let fence = beginRecovery(serving, 0);
  fence = confirmWriterFenced(fence, 'w1');
  assert.equal(fence.phase, 'RECOVERING');
  assert.throws(() => confirmWriterFenced(fence, 'w1'), (error: unknown) =>
    error instanceof RecoveryFenceError && error.code === 'RECOVERY_FENCE_INCOMPLETE');
});

test('恢复推进返回新冻结对象，不原地修改入参', () => {
  const original = createRecoveryFence({ epoch: 5, writers: ['w1'] });
  const draining = beginRecovery(original, 0);
  assert.equal(original.epoch, 5);
  assert.equal(original.phase, 'SERVING');
  assert.notEqual(original, draining);
  assert.equal(Object.isFrozen(draining), true);
  const fenced = confirmWriterFenced(draining, 'w1');
  assert.equal(draining.fencedWriters.size, 0);
  assert.equal(fenced.fencedWriters.size, 1);
  assert.equal(Object.isFrozen(fenced), true);
  const checked = recordExternalCheck(fenced, { checked: true, unknownCount: 0 });
  assert.equal(fenced.externalChecked, false);
  assert.equal(checked.unknownCount, 0);
  const resumed = resumeServing(checked);
  assert.equal(checked.phase, 'RECOVERING');
  assert.equal(resumed.phase, 'SERVING');
  assert.equal(Object.isFrozen(resumed), true);
});

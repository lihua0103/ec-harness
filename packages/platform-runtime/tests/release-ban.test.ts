import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ReleaseActionEffect, settleBannedStep, decideRequest, releaseActionEffect,
} from '../src/operations/index.js';

const kinds = (effect: ReleaseActionEffect): string[] => [...effect.blocked].sort();

test('三类动作效力不同：回退与迁移回退不阻断，普通与安全封禁阻断面不同', () => {
  const pointer = releaseActionEffect({ kind: 'pointer-rollback' });
  assert.deepEqual(kinds(pointer), []);
  assert.equal(pointer.safetyCancellation, false);
  const migration = releaseActionEffect({ kind: 'data-migration-rollback' });
  assert.deepEqual(kinds(migration), []);
  const normal = releaseActionEffect({ kind: 'emergency-ban', level: 'normal' });
  assert.deepEqual(kinds(normal), ['dispatch', 'download', 'read', 'release']);
  assert.equal(normal.safetyCancellation, false);
  const safety = releaseActionEffect({ kind: 'emergency-ban', level: 'safety' });
  assert.deepEqual(kinds(safety), ['answer', 'dispatch', 'download', 'input', 'read', 'release']);
  assert.equal(safety.safetyCancellation, true);
  assert.deepEqual(kinds(releaseActionEffect({ kind: 'emergency-ban' })), ['dispatch', 'download', 'read', 'release']);
});

test('指针回滚不影响在途 Work：受影响的派发与放行仍放行（只改变新 Work 默认解析）', () => {
  const effect = releaseActionEffect({ kind: 'pointer-rollback' });
  assert.equal(decideRequest(effect, { kind: 'dispatch', affected: true }), 'ALLOWED');
  assert.equal(decideRequest(effect, { kind: 'release', affected: true }), 'ALLOWED');
  assert.equal(decideRequest(effect, { kind: 'read', affected: true }), 'ALLOWED');
});

test('普通封禁阻断读取派发放行下载，不波及输入与回答', () => {
  const effect = releaseActionEffect({ kind: 'emergency-ban', level: 'normal' });
  assert.equal(decideRequest(effect, { kind: 'read', affected: true }), 'BLOCKED_FROZEN_FOR_AUDIT');
  assert.equal(decideRequest(effect, { kind: 'dispatch', affected: true }), 'BLOCKED_FROZEN_FOR_AUDIT');
  assert.equal(decideRequest(effect, { kind: 'release', affected: true }), 'BLOCKED_FROZEN_FOR_AUDIT');
  assert.equal(decideRequest(effect, { kind: 'download', affected: true }), 'BLOCKED_FROZEN_FOR_AUDIT');
  assert.equal(decideRequest(effect, { kind: 'input', affected: true }), 'ALLOWED');
  assert.equal(decideRequest(effect, { kind: 'answer', affected: true }), 'ALLOWED');
});

test('安全封禁再拒绝新增输入与交互回答；不受影响的请求放行', () => {
  const effect = releaseActionEffect({ kind: 'emergency-ban', level: 'safety' });
  assert.equal(decideRequest(effect, { kind: 'input', affected: true }), 'BLOCKED_FROZEN_FOR_AUDIT');
  assert.equal(decideRequest(effect, { kind: 'answer', affected: true }), 'BLOCKED_FROZEN_FOR_AUDIT');
  assert.equal(decideRequest(effect, { kind: 'read', affected: true }), 'BLOCKED_FROZEN_FOR_AUDIT');
  assert.equal(decideRequest(effect, { kind: 'read', affected: false }), 'ALLOWED');
});

test('证据缺失记 UNKNOWN（禁止重派），null 先于 false 判定', () => {
  assert.equal(settleBannedStep({ oldTreeStopped: null, sideEffectsProven: true, dependenciesChecked: true }), 'UNKNOWN');
  assert.equal(settleBannedStep({ oldTreeStopped: false, sideEffectsProven: null, dependenciesChecked: true }), 'UNKNOWN');
});

test('三项全真才允许受控重试，任一为假继续扣住', () => {
  assert.equal(settleBannedStep({ oldTreeStopped: true, sideEffectsProven: true, dependenciesChecked: true }), 'CONTROLLED_RETRY_ALLOWED');
  assert.equal(settleBannedStep({ oldTreeStopped: true, sideEffectsProven: true, dependenciesChecked: false }), 'HELD');
  assert.equal(settleBannedStep({ oldTreeStopped: false, sideEffectsProven: true, dependenciesChecked: true }), 'HELD');
  assert.equal(settleBannedStep({ oldTreeStopped: true, sideEffectsProven: false, dependenciesChecked: true }), 'HELD');
});

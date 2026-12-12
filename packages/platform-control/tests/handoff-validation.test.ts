import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  invalidateStaleReview,
  isSourceRevisionStale,
  validateHandoffSchema,
} from '../src/delivery/handoff-validation.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

test('schema 版本相符时放行，不抛错', () => {
  assert.doesNotThrow(() => validateHandoffSchema({ schemaVersion: 3, sourceRevision: 2 }, 3));
});

test('schema 版本不符时抛 HANDOFF_SCHEMA_MISMATCH，消息带两侧版本', () => {
  assert.throws(
    () => validateHandoffSchema({ schemaVersion: 2, sourceRevision: 2 }, 3),
    (error: unknown) => isPlatformError('HANDOFF_SCHEMA_MISMATCH')(error)
      && (error as PlatformError).message.includes('3')
      && (error as PlatformError).message.includes('2'),
  );
});

test('期望版本不是正整数时抛 HANDOFF_INPUT_INVALID', () => {
  assert.throws(
    () => validateHandoffSchema({ schemaVersion: 1, sourceRevision: 1 }, 0),
    isPlatformError('HANDOFF_INPUT_INVALID'),
  );
});

test('来源修订小于当前修订即过期', () => {
  assert.equal(isSourceRevisionStale({ schemaVersion: 1, sourceRevision: 1 }, 2), true);
});

test('来源修订等于当前修订不算过期', () => {
  assert.equal(isSourceRevisionStale({ schemaVersion: 1, sourceRevision: 2 }, 2), false);
});

test('来源修订比当前修订新不算过期（只有更旧才拒收）', () => {
  assert.equal(isSourceRevisionStale({ schemaVersion: 1, sourceRevision: 4 }, 2), false);
});

test('来源修订不可比时抛 HANDOFF_INPUT_INVALID，不把不可比当未过期', () => {
  assert.throws(
    () => isSourceRevisionStale({ schemaVersion: 1, sourceRevision: '2' }, 2),
    isPlatformError('HANDOFF_INPUT_INVALID'),
  );
  assert.throws(
    () => isSourceRevisionStale({ schemaVersion: 1, sourceRevision: 2 }, 0),
    isPlatformError('HANDOFF_INPUT_INVALID'),
  );
});

test('复核结论对应的修订等于当前修订时有效', () => {
  assert.deepEqual(invalidateStaleReview({ sourceRevision: 3 }, 3), { valid: true });
});

test('复核结论对应更旧修订时作废，要求重跑', () => {
  assert.deepEqual(
    invalidateStaleReview({ sourceRevision: 2 }, 3),
    { valid: false, reason: 'REVIEW_CONCLUSION_STALE' },
  );
});

test('复核结论对应更新修订时同样作废（任何漂移都作废）', () => {
  assert.deepEqual(
    invalidateStaleReview({ sourceRevision: 4 }, 3),
    { valid: false, reason: 'REVIEW_CONCLUSION_STALE' },
  );
});

test('复核结论修订不可比时抛 HANDOFF_INPUT_INVALID', () => {
  assert.throws(
    () => invalidateStaleReview({ sourceRevision: 0 }, 3),
    isPlatformError('HANDOFF_INPUT_INVALID'),
  );
});

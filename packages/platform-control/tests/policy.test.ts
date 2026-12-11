import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AuthorizationError,
  LocalOperatorPolicy,
  devPrincipal,
  type PlatformAction,
} from '../src/index.js';

const policy = new LocalOperatorPolicy();
const denied = (run: () => void) =>
  assert.throws(
    run,
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
    '必须以 PLATFORM_AUTHORIZATION_DENIED 拒绝',
  );

test('employee 主体：抽检只读放行，裁决拒绝', () => {
  const employee = devPrincipal('dev:employee');
  policy.authorize(employee, 'spot-check.read');
  denied(() => policy.authorize(employee, 'spot-check.verdict'));
});

test('admin 主体：抽检只读与裁决都放行', () => {
  const admin = devPrincipal();
  policy.authorize(admin, 'spot-check.read');
  policy.authorize(admin, 'spot-check.verdict');
});

test('未知动作仍然拒绝', () => {
  const admin = devPrincipal();
  denied(() => policy.authorize(admin, 'spot-check.unknown' as PlatformAction));
});

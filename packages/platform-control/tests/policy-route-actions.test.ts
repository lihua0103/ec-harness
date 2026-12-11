import assert from 'node:assert/strict';
import test from 'node:test';
import { AuthorizationError, LocalOperatorPolicy, devPrincipal, type Principal } from '../src/index.js';

const policy = new LocalOperatorPolicy();
const denied = (run: () => void) =>
  assert.throws(
    run,
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
    '必须以 PLATFORM_AUTHORIZATION_DENIED 拒绝',
  );

const readActions = ['training.read', 'delivery.facts.read', 'spot-check.read'] as const;
const workActions = ['work.edit', 'work.assign', 'work.comment'] as const;
const operatorOnlyWrites = ['training.manage', 'delivery.facts.record', 'spot-check.verdict'] as const;

test('admin 主体放行九个路由动作', () => {
  const admin = devPrincipal();
  for (const action of [...workActions, ...readActions, ...operatorOnlyWrites]) {
    policy.authorize(admin, action);
  }
});

test('employee 主体：工作协作写动作与读动作放行，治理写入拒绝', () => {
  const employee = devPrincipal('dev:employee');
  for (const action of [...workActions, ...readActions]) {
    policy.authorize(employee, action);
  }
  for (const action of operatorOnlyWrites) {
    denied(() => policy.authorize(employee, action));
  }
});

test('qa 主体：读动作放行，抽检裁决拒绝', () => {
  const qa = devPrincipal('dev:qa');
  for (const action of readActions) {
    policy.authorize(qa, action);
  }
  denied(() => policy.authorize(qa, 'spot-check.verdict'));
});

test('服务主体拒绝九个路由动作', () => {
  const service: Principal = { actorId: 'svc:test', kind: 'service' };
  for (const action of [...workActions, ...readActions, ...operatorOnlyWrites]) {
    denied(() => policy.authorize(service, action));
  }
});

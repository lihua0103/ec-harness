import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AuthorizationError,
  LocalOperatorPolicy,
  type PlatformRole,
  type Principal,
} from '../src/index.js';

const policy = new LocalOperatorPolicy();
const principal = (role: string): Principal => ({
  actorId: `dev:${role}`,
  kind: 'operator',
  role: role as PlatformRole,
});
const denied = (run: () => void) =>
  assert.throws(
    run,
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
    '必须以 PLATFORM_AUTHORIZATION_DENIED 拒绝',
  );

test('ops 主体：死信重放等运维动作放行', () => {
  const ops = principal('ops');
  policy.authorize(ops, 'run.reconcile');
  policy.authorize(ops, 'audit.read');
  policy.authorize(ops, 'metrics.read');
});

test('ops 主体：业务发布与签署动作拒绝', () => {
  const ops = principal('ops');
  denied(() => policy.authorize(ops, 'knowledge.release.publish'));
  denied(() => policy.authorize(ops, 'submission.record'));
  denied(() => policy.authorize(ops, 'work.edit'));
});

test('非运维岗位：死信重放拒绝', () => {
  denied(() => policy.authorize(principal('publisher'), 'run.reconcile'));
  denied(() => policy.authorize(principal('employee'), 'run.reconcile'));
});

test('admin 主体：运维动作与业务动作都放行', () => {
  const admin = principal('admin');
  policy.authorize(admin, 'run.reconcile');
  policy.authorize(admin, 'knowledge.release.publish');
  policy.authorize(admin, 'submission.record');
});

test('未知角色：任何动作拒绝', () => {
  const unknown = principal('unknown');
  denied(() => policy.authorize(unknown, 'run.reconcile'));
  denied(() => policy.authorize(unknown, 'run.read'));
});

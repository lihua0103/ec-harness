import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AuthorizationError,
  DEV_ACCOUNTS,
  DEFAULT_DEV_ACCOUNT,
  LocalOperatorPolicy,
  devPrincipal,
  type PlatformRole,
  type Principal,
} from '../src/index.js';

const policy = new LocalOperatorPolicy();
const denied = (run: () => void) =>
  assert.throws(
    run,
    (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_AUTHORIZATION_DENIED',
    '必须以 PLATFORM_AUTHORIZATION_DENIED 拒绝',
  );

test('开发默认角色账号：默认 admin，账号互不重复', () => {
  assert.equal(DEFAULT_DEV_ACCOUNT.actorId, 'dev:admin');
  assert.equal(DEFAULT_DEV_ACCOUNT.role, 'admin');
  assert.equal(devPrincipal().role, 'admin');
  const ids = DEV_ACCOUNTS.map((account) => account.actorId);
  assert.equal(new Set(ids).size, ids.length, '默认角色账号标识必须唯一');
  for (const role of ['publisher', 'reviewer', 'qa', 'qc', 'pilot', 'employee'] as PlatformRole[]) {
    assert.ok(DEV_ACCOUNTS.some((account) => account.role === role), `缺少角色账号：${role}`);
  }
});

test('职责分离：审核、发布、QA 不能互相代做', () => {
  const reviewer = devPrincipal('dev:reviewer');
  const publisher = devPrincipal('dev:publisher');
  const qa = devPrincipal('dev:qa');

  policy.authorize(reviewer, 'knowledge.review.accept');
  denied(() => policy.authorize(reviewer, 'knowledge.release.publish'));
  denied(() => policy.authorize(reviewer, 'model.default.set'));

  policy.authorize(publisher, 'knowledge.release.publish');
  policy.authorize(publisher, 'knowledge.release.withdraw');
  denied(() => policy.authorize(publisher, 'knowledge.review.accept'));

  policy.authorize(qa, 'audit.read');
  denied(() => policy.authorize(qa, 'knowledge.release.publish'));
  denied(() => policy.authorize(qa, 'knowledge.review.accept'));
});

test('admin 角色拥有全量治理动作；旧 operator（无 role）保持兼容', () => {
  const admin = devPrincipal();
  for (const action of ['knowledge.release.publish', 'knowledge.review.accept', 'model.default.set', 'app.revoke'] as const) {
    policy.authorize(admin, action);
  }
  const legacy: Principal = { actorId: 'legacy:operator', kind: 'operator' };
  policy.authorize(legacy, 'knowledge.release.publish');
  const service: Principal = { actorId: 'svc', kind: 'service' };
  denied(() => policy.authorize(service, 'knowledge.release.publish'));
});

test('未知角色在运行时被拒绝（不因拼写错误放行）', () => {
  const forged = { actorId: 'dev:forged', kind: 'operator', role: 'root' } as unknown as Principal;
  denied(() => policy.authorize(forged, 'knowledge.release.publish'));
});

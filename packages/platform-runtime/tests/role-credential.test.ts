import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LaunchPermitError,
  RoleCredentialError,
  assertDataVisible,
  assertToolAllowed,
  consumeLaunchPermit,
  createLaunchPermitRegistry,
  credentialOrigins,
  grantLaunchPermit,
  issueRoleCredential,
  revokeLaunchPermit,
  verifyRoleCredential,
} from '../src/credential/index.js';
import type {
  RegisteredLaunch,
  RoleCredential,
  RoleCredentialPayload,
  RoleCredentialRequest,
} from '../src/credential/index.js';

const T0 = '2026-12-09T08:00:00.000Z';

const codeOf = (fn: () => unknown, expected: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof RoleCredentialError && error.code === expected);
};

const permitCodeOf = (fn: () => unknown, expected: string): void => {
  assert.throws(fn, (error: unknown) => error instanceof LaunchPermitError && error.code === expected);
};

const request = (): RoleCredentialRequest => ({
  version: 1,
  issuer: 'control-plane',
  audience: 'tool-gateway',
  subjectService: 'clinical-dsh',
  orgId: 'org-1',
  region: 'cn-north-1',
  projectId: 'proj-1',
  issuedAt: T0,
  expiresAt: '2026-12-09T08:05:00.000Z',
  runEndsAt: '2026-12-09T09:00:00.000Z',
  maxTtlMs: 10 * 60 * 1000,
  grantRef: 'grant-1',
  credentialId: 'cred-1',
  initiator: { id: 'dr-house', grants: ['db:read', 'db:write', 'im:send'] },
  role: { ref: 'role-attending', toolSurface: ['db:read', 'im:send'], dataVisibility: ['ward:patients', 'lab:reports'] },
  runId: 'run-1',
  leaseEpoch: 3,
  launchRef: { launchId: 'launch-1', fencingToken: 3 },
});

const requestWith = (overrides: Partial<RoleCredentialRequest>): RoleCredentialRequest => ({ ...request(), ...overrides });

/** 测试用签名器：签名即对载荷的稳定序列化，任何字段被改都会验签失败。 */
const sign = (payload: RoleCredentialPayload): string => JSON.stringify(payload);

const verifySignature = (credential: RoleCredential): boolean => {
  const { signature, ...payload } = credential;
  return signature === JSON.stringify(payload);
};

const launch = (): RegisteredLaunch => ({ runId: 'run-1', launchId: 'launch-1', fencingToken: 3, leaseEpoch: 3 });

const issued = (): RoleCredential => issueRoleCredential(request(), sign);

const verifyOptions = {
  now: T0,
  verifySignature,
  expectedAudience: 'tool-gateway',
  launch: launch(),
};

test('凭据 actions 是发起人授权与角色工具面的交集', () => {
  const credential = issued();
  assert.deepEqual([...credential.actions], ['db:read', 'im:send']);
  assert.deepEqual([...credential.dataVisibility], ['ward:patients', 'lab:reports']);
  assert.ok(Object.isFrozen(credential));
  assert.ok(Object.isFrozen(credential.actions));
  assert.deepEqual(verifyRoleCredential(credential, verifyOptions), { ok: true });
  assert.doesNotThrow(() => assertToolAllowed(credential, 'db:read'));
  assert.doesNotThrow(() => assertDataVisible(credential, 'ward:patients'));
});

test('发起人没有的工具权限：角色卡列了也不进凭据，调用被拒', () => {
  const credential = issueRoleCredential(
    requestWith({
      initiator: { id: 'dr-house', grants: ['db:read', 'im:send'] },
      role: { ref: 'role-attending', toolSurface: ['db:read', 'im:send', 'db:write'], dataVisibility: ['ward:patients'] },
    }),
    sign,
  );
  assert.deepEqual([...credential.actions], ['db:read', 'im:send']);
  codeOf(() => assertToolAllowed(credential, 'db:write'), 'TOOL_NOT_GRANTED');
});

test('角色卡没有的工具：发起人有也不行（交集语义）', () => {
  const credential = issueRoleCredential(
    requestWith({ initiator: { id: 'dr-house', grants: ['db:read', 'audit:export'] } }),
    sign,
  );
  assert.deepEqual([...credential.actions], ['db:read']);
  codeOf(() => assertToolAllowed(credential, 'audit:export'), 'TOOL_NOT_GRANTED');
});

test('交集为空时凭据不含任何工具', () => {
  const credential = issueRoleCredential(
    requestWith({ initiator: { id: 'dr-house', grants: ['db:write'] }, role: { ref: 'role-attending', toolSurface: ['db:read'], dataVisibility: [] } }),
    sign,
  );
  assert.deepEqual([...credential.actions], []);
  codeOf(() => assertToolAllowed(credential, 'db:read'), 'TOOL_NOT_GRANTED');
  codeOf(() => assertToolAllowed(credential, 'db:write'), 'TOOL_NOT_GRANTED');
});

test('凭据可查发起人与角色两方来源', () => {
  const credential = issued();
  assert.deepEqual(credentialOrigins(credential), { initiatorId: 'dr-house', roleRef: 'role-attending' });
});

test('凭据签发后不可改，事后声明与篡改都改变不了有效凭据', () => {
  const input = request();
  const credential = issueRoleCredential(input, sign);
  assert.throws(() => Object.assign(credential, { actions: ['admin:*'] }), TypeError);
  // 签发后输入侧的声明（提示词、计划）不改变凭据。
  Object.assign(input.role, { toolSurface: ['admin:*'] });
  Object.assign(input.initiator, { grants: ['admin:*'] });
  assert.deepEqual([...credential.actions], ['db:read', 'im:send']);
  const tampered = { ...credential, actions: ['admin:*'] };
  assert.deepEqual(verifyRoleCredential(tampered, verifyOptions), { ok: false, code: 'ROLE_CREDENTIAL_SIGNATURE_INVALID' });
});

test('凭据时效不能超过 Run 生命周期（runEndsAt）', () => {
  const input = requestWith({ expiresAt: '2026-12-09T09:30:00.000Z' });
  codeOf(() => issueRoleCredential(input, sign), 'ROLE_CREDENTIAL_TTL_EXCEEDS_RUN');
});

test('凭据时效不能超过 maxTtlMs', () => {
  const input = requestWith({ maxTtlMs: 60 * 1000 });
  codeOf(() => issueRoleCredential(input, sign), 'ROLE_CREDENTIAL_TTL_TOO_LONG');
});

test('leaseEpoch 小于 1 或 runId/roleRef 缺失时签发无效', () => {
  codeOf(() => issueRoleCredential(requestWith({ leaseEpoch: 0 }), sign), 'ROLE_CREDENTIAL_INVALID');
  codeOf(() => issueRoleCredential(requestWith({ runId: '' }), sign), 'ROLE_CREDENTIAL_INVALID');
  codeOf(
    () => issueRoleCredential(requestWith({ role: { ref: '', toolSurface: ['db:read'], dataVisibility: [] } }), sign),
    'ROLE_CREDENTIAL_INVALID',
  );
});

test('当前时间已过期的凭据校验失败', () => {
  const credential = issued();
  assert.deepEqual(
    verifyRoleCredential(credential, { ...verifyOptions, now: '2026-12-09T08:10:00.000Z' }),
    { ok: false, code: 'ROLE_CREDENTIAL_EXPIRED' },
  );
});

test('受众、runId、fencingToken、epoch、签名各自独立拒绝', () => {
  const credential = issued();
  const wrongAudience = verifyRoleCredential(credential, { ...verifyOptions, expectedAudience: 'other-gateway' });
  assert.deepEqual(wrongAudience, { ok: false, code: 'ROLE_CREDENTIAL_AUDIENCE_MISMATCH' });
  const wrongRun = verifyRoleCredential(credential, { ...verifyOptions, launch: { ...launch(), runId: 'run-2' } });
  assert.deepEqual(wrongRun, { ok: false, code: 'ROLE_CREDENTIAL_LAUNCH_MISMATCH' });
  const wrongFence = verifyRoleCredential(credential, { ...verifyOptions, launch: { ...launch(), fencingToken: 4 } });
  assert.deepEqual(wrongFence, { ok: false, code: 'ROLE_CREDENTIAL_LAUNCH_MISMATCH' });
  const staleEpoch = verifyRoleCredential(credential, { ...verifyOptions, launch: { ...launch(), leaseEpoch: 4 } });
  assert.deepEqual(staleEpoch, { ok: false, code: 'ROLE_CREDENTIAL_EPOCH_STALE' });
  const badSignature = verifyRoleCredential(credential, { ...verifyOptions, verifySignature: () => false });
  assert.deepEqual(badSignature, { ok: false, code: 'ROLE_CREDENTIAL_SIGNATURE_INVALID' });
});

test('数据可见面之外的范围读取被拒', () => {
  const credential = issued();
  codeOf(() => assertDataVisible(credential, 'finance:salaries'), 'DATA_SCOPE_NOT_VISIBLE');
});

test('同一 (runId, epoch) 的启动许可只能消费一次', () => {
  const registry = createLaunchPermitRegistry();
  grantLaunchPermit(registry, { runId: 'run-1', epoch: 2 });
  const first = consumeLaunchPermit(registry, { runId: 'run-1', epoch: 2 });
  assert.ok(first.ok);
  assert.equal(first.record.state, 'consumed');
  assert.deepEqual(consumeLaunchPermit(registry, { runId: 'run-1', epoch: 2 }), {
    ok: false,
    code: 'LAUNCH_PERMIT_ALREADY_CONSUMED',
  });
});

test('epoch 落后与已撤销的许可都被拒', () => {
  const registry = createLaunchPermitRegistry();
  grantLaunchPermit(registry, { runId: 'run-1', epoch: 1 });
  grantLaunchPermit(registry, { runId: 'run-1', epoch: 2 });
  assert.deepEqual(consumeLaunchPermit(registry, { runId: 'run-1', epoch: 1 }), {
    ok: false,
    code: 'LAUNCH_PERMIT_EPOCH_STALE',
  });
  const revoked = createLaunchPermitRegistry();
  grantLaunchPermit(revoked, { runId: 'run-2', epoch: 5 });
  revokeLaunchPermit(revoked, { runId: 'run-2', epoch: 5 });
  assert.deepEqual(consumeLaunchPermit(revoked, { runId: 'run-2', epoch: 5 }), {
    ok: false,
    code: 'LAUNCH_PERMIT_REVOKED',
  });
});

test('许可登记的输入校验与未登记查询', () => {
  const registry = createLaunchPermitRegistry();
  permitCodeOf(() => grantLaunchPermit(registry, { runId: 'run-1', epoch: 0 }), 'LAUNCH_PERMIT_INVALID');
  permitCodeOf(() => grantLaunchPermit(registry, { runId: '', epoch: 1 }), 'LAUNCH_PERMIT_INVALID');
  assert.deepEqual(consumeLaunchPermit(registry, { runId: 'run-9', epoch: 1 }), {
    ok: false,
    code: 'LAUNCH_PERMIT_NOT_FOUND',
  });
  permitCodeOf(() => revokeLaunchPermit(registry, { runId: 'run-9', epoch: 1 }), 'LAUNCH_PERMIT_NOT_FOUND');
});

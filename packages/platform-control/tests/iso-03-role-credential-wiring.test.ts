// ISO-03 接线层：签发→校验、过期拒绝、跨 Run 拒绝、工具面/数据面越权拒绝，以及派发路径只落
// 凭据引用（不含签名）的审计证据。全部合成数据与临时目录，不使用真实凭据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RoleCredentialError,
  type RoleCredential,
  type RoleCredentialPayload,
} from '@ec-clinical/platform-runtime';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import type { PlatformPolicy, Principal } from '../src/policy.js';
import {
  RoleCredentialWiring,
  type IssueRoleCredentialInput,
} from '../src/identity/role-credential-wiring.js';
import { draft } from './helpers.js';

const KEY = 'synthetic-test-key';
const sign = (payload: RoleCredentialPayload): string =>
  createHmac('sha256', KEY).update(JSON.stringify(payload)).digest('hex');
const verifySignature = (credential: RoleCredential): boolean => {
  const { signature, ...payload } = credential;
  return signature === sign(payload);
};
const wiring = (): RoleCredentialWiring => new RoleCredentialWiring({ signer: sign, verifySignature });

const T0 = '2026-12-09T08:00:00.000Z';
const RUN_ENDS = '2026-12-09T08:30:00.000Z';
const launch = { runId: 'run-1', launchId: 'launch-1', fencingToken: 3, leaseEpoch: 3 };

const input = (overrides: Partial<IssueRoleCredentialInput> = {}): IssueRoleCredentialInput => ({
  runId: 'run-1',
  roleRef: 'role-attending',
  toolSurface: ['db:read', 'im:send'],
  dataVisibility: ['ward:patients', 'lab:reports'],
  initiator: { id: 'dr-house', grants: ['db:read', 'db:write', 'im:send'] },
  tenant: { orgId: 'org-1', region: 'cn-north-1', projectId: 'proj-1' },
  launch: { launchId: 'launch-1', fencingToken: 3, leaseEpoch: 3 },
  grantRef: 'grant:dr-house',
  runEndsAt: RUN_ENDS,
  now: T0,
  ...overrides,
});

const rejectionCode = (result: { ok: boolean; code?: string }): string | undefined =>
  result.ok ? undefined : result.code;

test('签发成功且校验通过：引用不含签名，actions 为授权∩工具面', () => {
  const target = wiring();
  const ref = target.issue(input());
  assert.equal(ref.runId, 'run-1');
  assert.equal(ref.roleRef, 'role-attending');
  assert.deepEqual(ref.actions, ['db:read', 'im:send']);
  assert.deepEqual(ref.dataVisibility, ['ward:patients', 'lab:reports']);
  assert.ok(!('signature' in ref), '引用不得携带签名');
  assert.ok(Date.parse(ref.expiresAt) <= Date.parse(RUN_ENDS));
  assert.deepEqual(target.verify(ref.credentialId, { now: T0, launch }), { ok: true });
});

test('过期后校验拒绝：ROLE_CREDENTIAL_EXPIRED', () => {
  const target = wiring();
  const ref = target.issue(input());
  const verdict = target.verify(ref.credentialId, { now: '2026-12-09T08:05:00.001Z', launch });
  assert.equal(rejectionCode(verdict), 'ROLE_CREDENTIAL_EXPIRED');
});

test('跨 Run 使用拒绝：ROLE_CREDENTIAL_LAUNCH_MISMATCH', () => {
  const target = wiring();
  const ref = target.issue(input());
  const verdict = target.verify(ref.credentialId, {
    now: T0,
    launch: { ...launch, runId: 'run-2', launchId: 'launch-2' },
  });
  assert.equal(rejectionCode(verdict), 'ROLE_CREDENTIAL_LAUNCH_MISMATCH');
});

test('工具面越权拒绝 TOOL_NOT_GRANTED；数据面越权拒绝 DATA_SCOPE_NOT_VISIBLE', () => {
  const target = wiring();
  const ref = target.issue(input());
  assert.throws(() => target.assertTool(ref.credentialId, 'db:write'), (error: unknown) =>
    error instanceof RoleCredentialError && error.code === 'TOOL_NOT_GRANTED');
  assert.throws(() => target.assertData(ref.credentialId, 'finance:ledger'), (error: unknown) =>
    error instanceof RoleCredentialError && error.code === 'DATA_SCOPE_NOT_VISIBLE');
});

test('时效被 Run 生命周期截断；超过单张上限即拒', () => {
  const target = wiring();
  const clamped = target.issue(input({ runEndsAt: '2026-12-09T08:02:00.000Z', ttlMs: 5 * 60 * 1000 }));
  assert.equal(clamped.expiresAt, '2026-12-09T08:02:00.000Z');
  assert.throws(() => target.issue(input({ ttlMs: 16 * 60 * 1000 })), (error: unknown) =>
    error instanceof RoleCredentialError && error.code === 'ROLE_CREDENTIAL_TTL_TOO_LONG');
});

const operator: Principal = { actorId: 'dev:credential-operator', kind: 'operator' };

/** 本文件只测凭据接线，不测授权矩阵：派发与建 Run 一律放行。 */
const allowAllPolicy: PlatformPolicy = { authorize() {} };

class IdleExecutor implements RunExecutor {
  readonly kind = 'idle';
  launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    const launchId = input.launchId ?? `launch-idle-${this.launches.length + 1}`;
    this.launches.push(launchId);
    return { launchId, fencingToken: input.fencingToken ?? this.launches.length };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

test('派发路径签发凭据并只落引用证据（不含签名）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-role-credential-'));
  const executor = new IdleExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor, allowAllPolicy, {
    requireArtifacts: false,
  });
  try {
    service.registerApp(draft('credential-app'), operator);
    const run = service.createRun('credential-app', '1.0.0', { goal: '凭据派发证据' }, operator);
    const dispatched = await service.dispatchRun(run.runId, run.snapshot.revision, operator);
    assert.equal(dispatched.snapshot.state, 'STARTING');
    const issued = service.audit(0, 100, operator).items.find((entry) => entry.action === 'RUN_ROLE_CREDENTIAL_ISSUED');
    assert.ok(issued, '派发应写一条凭据签发审计');
    assert.equal(issued.target, run.runId);
    const details = issued.details as Record<string, unknown>;
    assert.ok(!('signature' in details), '审计证据不得含签名');
    assert.equal(details.runId, run.runId);
    assert.equal(typeof details.credentialId, 'string');
    assert.ok(Array.isArray(details.actions));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

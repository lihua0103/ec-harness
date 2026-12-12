// NFR-05 / IDN-06 越权负测与服务身份轮换：错受众、过期/未生效、用途不匹配、绑定撤权、
// 委托主体不可信一律被拒；轮换在交叠窗口内新旧并存，交叠点后旧凭据过期。全部合成数据，
// 不连真实目录、数据库或凭据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  RoleCredentialError,
  issueRoleCredential,
  verifyRoleCredential,
  type RoleCredential,
  type RoleCredentialPayload,
  type RoleCredentialRequest,
} from '@ec-clinical/platform-runtime';
import { verifyServicePresentation, type ServicePresentation } from '@ec-clinical/platform-identity/enterprise';
import { PlatformError } from '../src/registry.js';
import { InMemoryMembershipChannel, assertMembershipActive } from '../src/identity/tenant-channel.js';
import {
  ROLE_CREDENTIAL_AUDIENCE,
  ROLE_CREDENTIAL_ISSUER,
  ROLE_CREDENTIAL_SUBJECT_SERVICE,
  RoleCredentialWiring,
  rotateRoleCredential,
  type IssueRoleCredentialInput,
} from '../src/identity/role-credential-wiring.js';
import { BIND_PURPOSE, createBindKnowledgeHandlerPorts } from '../src/run-command/bind-knowledge-wiring.js';

const KEY = 'synthetic-rotation-key';
const sign = (payload: RoleCredentialPayload): string =>
  createHmac('sha256', KEY).update(JSON.stringify(payload)).digest('hex');
const verifySignature = (credential: RoleCredential): boolean => {
  const { signature, ...payload } = credential;
  return signature === sign(payload);
};
const wiring = (): RoleCredentialWiring => new RoleCredentialWiring({ signer: sign, verifySignature });

const T0 = '2026-12-09T08:00:00.000Z';
const T0_2M = '2026-12-09T08:02:00.000Z';
const T0_5M = '2026-12-09T08:05:00.000Z';
const RUN_ENDS = '2026-12-09T08:30:00.000Z';
const launch = { runId: 'run-1', launchId: 'launch-1', fencingToken: 3, leaseEpoch: 3 };

const requestOf = (overrides: Partial<RoleCredentialRequest> = {}): RoleCredentialRequest => ({
  version: 1,
  issuer: ROLE_CREDENTIAL_ISSUER,
  audience: ROLE_CREDENTIAL_AUDIENCE,
  subjectService: ROLE_CREDENTIAL_SUBJECT_SERVICE,
  orgId: 'org-1',
  region: 'cn-north-1',
  projectId: 'proj-1',
  issuedAt: T0,
  expiresAt: T0_5M,
  runEndsAt: RUN_ENDS,
  maxTtlMs: 15 * 60 * 1000,
  grantRef: 'grant:dr-house',
  credentialId: 'rolecred-run-1-a',
  initiator: { id: 'dr-house', grants: ['db:read', 'db:write'] },
  role: { ref: 'role-attending', toolSurface: ['db:read'], dataVisibility: ['proj-1', 'org-1'] },
  runId: 'run-1',
  leaseEpoch: 3,
  launchRef: { launchId: 'launch-1', fencingToken: 3 },
  ...overrides,
});

const input = (overrides: Partial<IssueRoleCredentialInput> = {}): IssueRoleCredentialInput => ({
  runId: 'run-1',
  roleRef: 'role-attending',
  toolSurface: ['db:read'],
  dataVisibility: ['proj-1', 'org-1'],
  initiator: { id: 'dr-house', grants: ['db:read', 'db:write'] },
  tenant: { orgId: 'org-1', region: 'cn-north-1', projectId: 'proj-1' },
  launch: { launchId: 'launch-1', fencingToken: 3, leaseEpoch: 3 },
  grantRef: 'grant:dr-house',
  runEndsAt: RUN_ENDS,
  now: T0,
  ...overrides,
});

const rejectionCode = (result: { ok: boolean; code?: string }): string | undefined =>
  result.ok ? undefined : result.code;

/** 绑定服务的认证器/信任端口：用途默认只有 knowledge.bind，委托给合成操作员。 */
const bindPorts = (overrides: { purposes?: string[]; acceptedPurposes?: string[]; notBefore?: string; delegation?: { subject: string; kind: 'operator' | 'service' } | null } = {}) =>
  createBindKnowledgeHandlerPorts({
    bind: () => {
      throw new Error('负测不触达绑定服务');
    },
    apply: () => 'APPLIED',
    failRun: () => {},
    audit: () => {},
    serviceIdentity: {
      subjectService: ROLE_CREDENTIAL_SUBJECT_SERVICE,
      audience: 'knowledge-service',
      keyId: 'key-2026-12',
      ...overrides,
      delegation: overrides.delegation === null ? undefined : (overrides.delegation ?? { subject: 'op-1', kind: 'operator' }),
    },
    backoffMs: () => 0,
    now: () => T0,
  });

const accepted = (presentation: ServicePresentation): void => {
  assert.equal(verifyServicePresentation({
    presentation,
    trust: bindPorts().trust(),
    request: { purpose: BIND_PURPOSE, at: T0 },
  }).accepted, true, '基线配置必须受理，负测才说明问题');
};

test('NFR-05 错受众被拒：凭据受众与服务信任受众不一致', () => {
  const credential = issueRoleCredential(requestOf(), sign);
  const verdict = verifyRoleCredential(credential, {
    now: T0,
    verifySignature,
    expectedAudience: 'knowledge-service',
    launch,
  });
  assert.equal(rejectionCode(verdict), 'ROLE_CREDENTIAL_AUDIENCE_MISMATCH');

  const presentation = bindPorts().presentation();
  assert.ok(presentation);
  accepted(presentation);
  const serviceVerdict = verifyServicePresentation({
    presentation: { ...presentation, audience: 'tool-gateway' },
    trust: bindPorts().trust(),
    request: { purpose: BIND_PURPOSE, at: T0 },
  });
  assert.deepEqual(serviceVerdict, { accepted: false, code: 'SERVICE_AUDIENCE_MISMATCH' });
});

test('NFR-05 过期与未生效被拒', () => {
  const target = wiring();
  const ref = target.issue(input());
  assert.equal(rejectionCode(target.verify(ref.credentialId, { now: T0_5M, launch })), undefined);
  assert.equal(
    rejectionCode(target.verify(ref.credentialId, { now: '2026-12-09T08:05:00.001Z', launch })),
    'ROLE_CREDENTIAL_EXPIRED',
  );

  const notYet = bindPorts({ notBefore: '2026-12-09T08:10:00.000Z' }).presentation();
  assert.ok(notYet);
  const verdict = verifyServicePresentation({
    presentation: notYet,
    trust: bindPorts().trust(),
    request: { purpose: BIND_PURPOSE, at: T0 },
  });
  assert.deepEqual(verdict, { accepted: false, code: 'SERVICE_TIME_INVALID' });
});

test('NFR-05 用途不匹配被拒：凭据未授予 / 入口不接受', () => {
  const presentation = bindPorts().presentation();
  assert.ok(presentation);
  const notGranted = verifyServicePresentation({
    presentation,
    trust: bindPorts().trust(),
    request: { purpose: 'knowledge.write', at: T0 },
  });
  assert.deepEqual(notGranted, { accepted: false, code: 'SERVICE_PURPOSE_NOT_GRANTED' });

  const grantedButNotAccepted = verifyServicePresentation({
    presentation: { ...presentation, purposes: ['knowledge.write'] },
    trust: bindPorts({ acceptedPurposes: [BIND_PURPOSE] }).trust(),
    request: { purpose: 'knowledge.write', at: T0 },
  });
  assert.deepEqual(grantedButNotAccepted, { accepted: false, code: 'SERVICE_PURPOSE_NOT_ACCEPTED' });
});

test('NFR-05 绑定撤权后数据面与成员资格均被拒', () => {
  const channel = new InMemoryMembershipChannel();
  channel.publish({
    eventId: 'ev-grant', kind: 'granted', projectId: 'proj-1', subjectId: 'dr-house',
    effectiveAt: Date.parse(T0) - 1000, source: 'corp-directory',
  });
  channel.publish({
    eventId: 'ev-revoke', kind: 'revoked', projectId: 'proj-1', subjectId: 'dr-house',
    effectiveAt: Date.parse(T0), source: 'corp-directory',
  });
  assert.throws(
    () => assertMembershipActive(channel, { projectId: 'proj-1', subjectId: 'dr-house', now: Date.parse(T0) }),
    (error: unknown) => error instanceof PlatformError && error.code === 'ACCESS_REVOKED',
  );

  const target = wiring();
  const ref = target.issue(input());
  assert.throws(() => target.assertData(ref.credentialId, 'proj-2'), (error: unknown) =>
    error instanceof RoleCredentialError && error.code === 'DATA_SCOPE_NOT_VISIBLE');
  assert.doesNotThrow(() => target.assertData(ref.credentialId, 'proj-1'));
});

test('IDN-06 委托主体不可信 / 缺失被拒', () => {
  const presentation = bindPorts().presentation();
  assert.ok(presentation);
  const untrusted = verifyServicePresentation({
    presentation: { ...presentation, subjectService: 'rogue-service' },
    trust: bindPorts().trust(),
    request: { purpose: BIND_PURPOSE, at: T0 },
  });
  assert.deepEqual(untrusted, { accepted: false, code: 'SERVICE_SUBJECT_UNTRUSTED' });

  for (const delegation of [null, { subject: '   ', kind: 'operator' as const }]) {
    const verdict = verifyServicePresentation({
      presentation: { ...presentation, delegation },
      trust: bindPorts().trust(),
      request: { purpose: BIND_PURPOSE, at: T0 },
    });
    assert.deepEqual(verdict, { accepted: false, code: 'SERVICE_DELEGATION_SUBJECT_MISSING' });
  }
});

test('IDN-06 轮换：交叠点前新旧均可校验，交叠点后旧凭据过期', () => {
  const previous = issueRoleCredential(requestOf(), sign);
  const next = issueRoleCredential(requestOf({
    credentialId: 'rolecred-run-1-b',
    issuedAt: T0_2M,
    expiresAt: '2026-12-09T08:07:00.000Z',
  }), sign);
  const rotation = rotateRoleCredential(previous, next, { now: '2026-12-09T08:01:00.000Z', sign });

  assert.equal(rotation.previous.credentialId, previous.credentialId);
  assert.equal(rotation.previousValidUntil, T0_2M);
  assert.equal(rotation.previous.expiresAt, T0_2M);
  assert.equal(rotation.current.credentialId, 'rolecred-run-1-b');

  const verifyAt = (credential: RoleCredential, now: string) =>
    rejectionCode(verifyRoleCredential(credential, { now, verifySignature, expectedAudience: ROLE_CREDENTIAL_AUDIENCE, launch }));
  assert.equal(verifyAt(rotation.previous, '2026-12-09T08:01:59.999Z'), undefined);
  assert.equal(verifyAt(rotation.previous, '2026-12-09T08:02:00.001Z'), 'ROLE_CREDENTIAL_EXPIRED');
  assert.equal(verifyAt(rotation.current, T0_2M), undefined);
});

test('IDN-06 轮换拒绝：角色/受众不一致或新凭据不在交叠窗口', () => {
  const previous = issueRoleCredential(requestOf(), sign);
  const otherRole = issueRoleCredential(requestOf({ role: { ref: 'role-reviewer', toolSurface: ['db:read'], dataVisibility: ['proj-1'] } }), sign);
  assert.throws(() => rotateRoleCredential(previous, otherRole, { now: T0, sign }), (error: unknown) =>
    error instanceof RoleCredentialError && error.code === 'ROLE_CREDENTIAL_ROTATION_MISMATCH');

  const late = issueRoleCredential(requestOf({ credentialId: 'rolecred-run-1-c', issuedAt: T0_5M, expiresAt: '2026-12-09T08:08:00.000Z' }), sign);
  assert.throws(() => rotateRoleCredential(previous, late, { now: T0, sign }), (error: unknown) =>
    error instanceof RoleCredentialError && error.code === 'ROLE_CREDENTIAL_ROTATION_WINDOW');
});

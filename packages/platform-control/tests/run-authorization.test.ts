/** DEC1C3RA1：run-authorization 纯核心无库测试。
 *  覆盖：正/反签发、重核撤回与过期、跨域、版本替换、防串用、禁止重签、错误分类与不泄露。
 *  夹具全部为合成标识，不含患者个人信息或真实业务数据。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RunAuthorizationError,
  createRunAuthorizer,
  type AuthorizationPrincipal,
  type DirectoryClinicalGrant,
  type IssueRunAuthorizationInput,
  type RunAuthorizationSnapshot,
  type RunAuthorizerDeps,
} from '../src/identity/run-authorization.js';

const NOW = '2026-01-15T00:00:00.000Z';

const baseGrant = (over: Partial<DirectoryClinicalGrant> = {}): DirectoryClinicalGrant => ({
  subjectId: 'op-1',
  orgId: 'org-a',
  region: 'cn-north',
  projectId: 'proj-1',
  clinicalRoles: ['crc-lead', 'dm-lead'],
  source: 'directory://test/grant',
  capturedAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-02-01T00:00:00.000Z',
  ...over,
});

const principal = (over: Partial<AuthorizationPrincipal> = {}): AuthorizationPrincipal => ({
  actorId: 'op-1',
  kind: 'operator',
  orgId: 'org-a',
  region: 'cn-north',
  ...over,
});

const deps = (over: Partial<RunAuthorizerDeps> = {}): RunAuthorizerDeps => ({
  now: () => NOW,
  grantOf: () => baseGrant(),
  roleVersionOf: (role: string) => (role === 'crc-lead' ? 'v2' : undefined),
  ...over,
});

const input = (over: Partial<IssueRunAuthorizationInput> = {}): IssueRunAuthorizationInput => ({
  runId: 'run-1',
  projectId: 'proj-1',
  orgId: 'org-a',
  region: 'cn-north',
  clinicalRoleSelection: { roles: [{ id: 'crc-lead', version: 'v2' }] },
  ...over,
});

const denialOf = (fn: () => unknown): [string, string] => {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof RunAuthorizationError);
    return [error.code, error.denial ?? ''];
  }
  throw new Error('expected RunAuthorizationError');
};

test('issue: unique frozen selection freezes nine fields with generated evidence', () => {
  const snapshot = createRunAuthorizer(deps()).issue(input(), principal());
  assert.equal(snapshot.kind, 'operator');
  assert.equal(snapshot.runId, 'run-1');
  assert.equal(snapshot.actorId, 'op-1');
  assert.equal(snapshot.projectId, 'proj-1');
  assert.equal(snapshot.role, 'crc-lead');
  assert.equal(snapshot.roleVersion, 'v2');
  assert.equal(snapshot.orgId, 'org-a');
  assert.equal(snapshot.region, 'cn-north');
  assert.ok(snapshot.evidenceRef.startsWith('runauth:'));
  assert.equal(snapshot.issuedAt, NOW);
  assert.equal(snapshot.source, 'directory://test/grant');
  assert.equal(snapshot.validUntil, '2026-02-01T00:00:00.000Z');
  assert.ok(Object.isFrozen(snapshot));
});

test('issue: explicit formation role wins without any selection', () => {
  const authorizer = createRunAuthorizer(deps({ roleVersionOf: (role) => (role === 'dm-lead' ? 'v7' : undefined) }));
  const snapshot = authorizer.issue(
    input({ clinicalRoleSelection: undefined, formationRoleId: 'dm-lead' }),
    principal(),
  );
  assert.equal(snapshot.role, 'dm-lead');
  assert.equal(snapshot.roleVersion, 'v7');
});

test('issue: multi-role selection is ambiguous; empty selection is missing', () => {
  const authorizer = createRunAuthorizer(deps());
  assert.deepEqual(
    denialOf(() => authorizer.issue(
      input({ clinicalRoleSelection: { roles: [{ id: 'crc-lead' }, { id: 'dm-lead' }] } }),
      principal(),
    )),
    ['NO_QUALIFICATION', 'role-ambiguous'],
  );
  assert.deepEqual(
    denialOf(() => authorizer.issue(input({ clinicalRoleSelection: { roles: [] } }), principal())),
    ['NO_QUALIFICATION', 'role-selection-missing'],
  );
});

test('issue: blank placeholders are rejected, including blank formation role', () => {
  const authorizer = createRunAuthorizer(deps());
  assert.deepEqual(denialOf(() => authorizer.issue(input({ runId: '  ' }), principal())), ['NO_QUALIFICATION', 'blank-input']);
  assert.deepEqual(denialOf(() => authorizer.issue(input({ projectId: '' }), principal())), ['NO_QUALIFICATION', 'blank-input']);
  assert.deepEqual(denialOf(() => authorizer.issue(input({ formationRoleId: ' ' }), principal())), ['NO_QUALIFICATION', 'blank-input']);
  assert.deepEqual(denialOf(() => authorizer.issue(input(), principal({ actorId: ' ' }))), ['NO_QUALIFICATION', 'blank-input']);
});

test('issue: role version only comes from the trusted reader, never defaulted', () => {
  const authorizer = createRunAuthorizer(deps({ roleVersionOf: () => undefined }));
  assert.deepEqual(denialOf(() => authorizer.issue(input(), principal())), ['NO_QUALIFICATION', 'version-missing']);
  const conflicting = createRunAuthorizer(deps());
  assert.deepEqual(
    denialOf(() => conflicting.issue(
      input({ clinicalRoleSelection: { roles: [{ id: 'crc-lead', version: 'v1' }] } }),
      principal(),
    )),
    ['NO_QUALIFICATION', 'version-conflict'],
  );
});

test('issue: only the operator himself; service principals and proxies are denied', () => {
  const authorizer = createRunAuthorizer(deps());
  assert.deepEqual(denialOf(() => authorizer.issue(input(), principal({ kind: 'service' }))), ['NO_QUALIFICATION', 'proxy']);
});

test('issue: cross-domain org/region mismatches are denied', () => {
  const authorizer = createRunAuthorizer(deps({ grantOf: () => baseGrant({ orgId: 'org-b' }) }));
  assert.deepEqual(denialOf(() => authorizer.issue(input(), principal())), ['NO_QUALIFICATION', 'domain-mismatch']);
  const otherRegion = createRunAuthorizer(deps({ grantOf: () => baseGrant({ region: 'cn-south' }) }));
  assert.deepEqual(denialOf(() => otherRegion.issue(input(), principal())), ['NO_QUALIFICATION', 'domain-mismatch']);
  const runScope = createRunAuthorizer(deps());
  assert.deepEqual(denialOf(() => runScope.issue(input({ orgId: 'org-b' }), principal())), ['NO_QUALIFICATION', 'domain-mismatch']);
  assert.deepEqual(denialOf(() => runScope.issue(input({ projectId: 'proj-2' }), principal())), ['NO_QUALIFICATION', 'domain-mismatch']);
});

test('issue: missing, incomplete, expired or role-foreign grants are denied', () => {
  const missing = createRunAuthorizer(deps({ grantOf: () => undefined }));
  assert.deepEqual(denialOf(() => missing.issue(input(), principal())), ['NO_QUALIFICATION', 'grant-missing']);
  const incomplete = createRunAuthorizer(deps({ grantOf: () => baseGrant({ source: '  ' }) }));
  assert.deepEqual(denialOf(() => incomplete.issue(input(), principal())), ['NO_QUALIFICATION', 'grant-incomplete']);
  const expired = createRunAuthorizer(deps({ grantOf: () => baseGrant({ capturedAt: '2026-02-02T00:00:00.000Z', expiresAt: '2026-03-01T00:00:00.000Z' }) }));
  assert.deepEqual(denialOf(() => expired.issue(input(), principal())), ['NO_QUALIFICATION', 'grant-expired']);
  const foreign = createRunAuthorizer(deps({ grantOf: () => baseGrant({ clinicalRoles: ['dm-lead'] }) }));
  assert.deepEqual(denialOf(() => foreign.issue(input(), principal())), ['NO_QUALIFICATION', 'not-in-grant-role']);
});

test('issue: an existing snapshot forbids re-issuing or backfilling', () => {
  const authorizer = createRunAuthorizer(deps());
  const snapshot = authorizer.issue(input(), principal());
  assert.deepEqual(
    denialOf(() => authorizer.issue(input({ existing: snapshot }), principal())),
    ['NO_QUALIFICATION', 'already-issued'],
  );
});

test('recheck: returns the same snapshot without re-signing', () => {
  const authorizer = createRunAuthorizer(deps());
  const snapshot = authorizer.issue(input(), principal());
  const again = authorizer.recheck({ snapshot, principal: principal() });
  assert.equal(again, snapshot);
  assert.equal(again.evidenceRef, snapshot.evidenceRef);
  assert.equal(again.issuedAt, snapshot.issuedAt);
});

test('recheck: revoked or missing grant denies even though a snapshot exists', () => {
  const authorizer = createRunAuthorizer(deps());
  const snapshot = authorizer.issue(input(), principal());
  const revoked = createRunAuthorizer(deps({ grantOf: () => undefined }));
  assert.deepEqual(denialOf(() => revoked.recheck({ snapshot, principal: principal() })), ['NO_QUALIFICATION', 'grant-missing']);
});

test('recheck: expired snapshot window denies by the trusted clock', () => {
  const authorizer = createRunAuthorizer(deps());
  const snapshot = authorizer.issue(input(), principal());
  const later = createRunAuthorizer(deps({ now: () => '2026-02-15T00:00:00.000Z' }));
  assert.deepEqual(denialOf(() => later.recheck({ snapshot, principal: principal() })), ['NO_QUALIFICATION', 'grant-expired']);
});

test('recheck: replaced trusted role version denies with version-conflict', () => {
  const authorizer = createRunAuthorizer(deps());
  const snapshot = authorizer.issue(input(), principal());
  const replaced = createRunAuthorizer(deps({ roleVersionOf: () => 'v3' }));
  assert.deepEqual(denialOf(() => replaced.recheck({ snapshot, principal: principal() })), ['NO_QUALIFICATION', 'version-conflict']);
});

test('recheck: cross-principal and cross-run usage is denied (anti-mixing)', () => {
  const authorizer = createRunAuthorizer(deps());
  const snapshot = authorizer.issue(input(), principal());
  assert.deepEqual(
    denialOf(() => authorizer.recheck({ snapshot, principal: principal({ actorId: 'op-2' }) })),
    ['NO_QUALIFICATION', 'proxy'],
  );
  assert.deepEqual(
    denialOf(() => authorizer.recheck({ snapshot, principal: principal(), run: { runId: 'run-2', projectId: 'proj-1' } })),
    ['NO_QUALIFICATION', 'snapshot-mismatch'],
  );
  assert.deepEqual(
    denialOf(() => authorizer.recheck({ snapshot, principal: principal(), run: { runId: 'run-1', projectId: 'proj-9' } })),
    ['NO_QUALIFICATION', 'snapshot-mismatch'],
  );
});

test('recheck: tampered snapshot shape is denied', () => {
  const authorizer = createRunAuthorizer(deps());
  const snapshot = authorizer.issue(input(), principal());
  const tampered = { ...snapshot, kind: 'service' } as unknown as RunAuthorizationSnapshot;
  assert.deepEqual(denialOf(() => authorizer.recheck({ snapshot: tampered, principal: principal() })), ['NO_QUALIFICATION', 'snapshot-mismatch']);
});

test('errors: reader failures are UNAVAILABLE and messages never leak grant details', () => {
  const broken = createRunAuthorizer(deps({
    grantOf: () => {
      throw new Error('directory://test/grant secret detail for op-1');
    },
  }));
  let raised: unknown;
  try {
    broken.issue(input(), principal());
  } catch (error) {
    raised = error;
  }
  assert.ok(raised instanceof RunAuthorizationError);
  assert.equal(raised.code, 'UNAVAILABLE');
  assert.equal(raised.denial, undefined);
  assert.ok(!raised.message.includes('directory://'));
  assert.ok(!raised.message.includes('op-1'));
});

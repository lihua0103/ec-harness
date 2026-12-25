import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TrustedRoleError,
  authorizeAndNarrow,
  resolveTrustedRole,
  trustedRoleGateEnabled,
  type ExclusionReason,
  type ResolveTrustedRoleInput,
  type RetrievalCandidateEntry,
  type TrustedRoleContext,
} from '../src/retrieval/trusted-role.ts';

const gateOn = { TRUSTED_ROLE_GATE: '1' };
const now = '2026-12-22T00:00:00.000Z';

const trustedInput = (
  roleId: string,
  overrides: Partial<ResolveTrustedRoleInput> = {},
): ResolveTrustedRoleInput => ({
  principal: { actorId: 'actor-1', orgId: 'org-a', regionId: 'region-1', roleIds: [roleId] },
  frozenPlan: {
    orgId: 'org-a',
    regionId: 'region-1',
    projectId: 'proj-1',
    sceneId: 'dvp.produce',
    edcRevisions: ['edc-1:2'],
    roleId,
    roleVersion: '2.0.0',
    pluginId: 'dm-dvp',
  },
  binding: {
    orgId: 'org-a',
    region: 'region-1',
    projectId: 'proj-1',
    scenario: 'dvp.produce',
    edcRevisions: ['edc-1:2'],
  },
  request: {},
  ...overrides,
});

const resolveContext = (roleId: string, request: Record<string, unknown> = {}): TrustedRoleContext =>
  resolveTrustedRole(trustedInput(roleId, { request })).context;

const entry = (
  overrides: Partial<RetrievalCandidateEntry> & { knowledgeId: string },
): RetrievalCandidateEntry => ({
  revision: 1,
  state: 'ACTIVE',
  shared: false,
  orgId: 'org-a',
  region: 'region-1',
  projectId: 'proj-1',
  pluginId: 'dm-dvp',
  roles: ['clinical.dm'],
  roleVersion: '2.0.0',
  ...overrides,
});

const reasonsById = (excluded: ReadonlyArray<{ knowledgeId: string | null; reason: ExclusionReason }>) =>
  Object.fromEntries(excluded.map((item) => [item.knowledgeId, item.reason]));

test('受信 DM 与管理角色各自返回本岗位范围，显式共用可被授权角色命中', () => {
  const entries: RetrievalCandidateEntry[] = [
    entry({ knowledgeId: 'dm-1', roles: ['clinical.dm'] }),
    entry({ knowledgeId: 'admin-1', roles: ['clinical.admin'] }),
    entry({ knowledgeId: 'shared-both', shared: true, roles: ['clinical.dm', 'clinical.admin'], projectId: undefined, pluginId: undefined }),
    entry({ knowledgeId: 'shared-admin-only', shared: true, roles: ['clinical.admin'], projectId: undefined, pluginId: undefined }),
    entry({ knowledgeId: 'other-project', projectId: 'proj-2', roles: ['clinical.dm'] }),
  ];

  const dm = authorizeAndNarrow({ context: resolveContext('clinical.dm'), candidateEntries: entries, env: gateOn, now });
  assert.deepEqual(dm.entries.map((item) => item.knowledgeId), ['dm-1', 'shared-both']);
  const dmExcluded = reasonsById(dm.excluded);
  assert.equal(dmExcluded['admin-1'], 'ROLE_NOT_AUTHORIZED');
  assert.equal(dmExcluded['shared-admin-only'], 'ROLE_NOT_AUTHORIZED');
  assert.equal(dmExcluded['other-project'], 'CROSS_PROJECT');

  const admin = authorizeAndNarrow({ context: resolveContext('clinical.admin'), candidateEntries: entries, env: gateOn, now });
  assert.deepEqual(admin.entries.map((item) => item.knowledgeId), ['admin-1', 'shared-both', 'shared-admin-only']);
  const adminExcluded = reasonsById(admin.excluded);
  assert.equal(adminExcluded['dm-1'], 'ROLE_NOT_AUTHORIZED');
  assert.equal(adminExcluded['other-project'], 'CROSS_PROJECT');
});

test('伪造更高岗位/跨机构/跨项目不改变结果并留审计', () => {
  const forgedRole = trustedInput('clinical.dm', { request: { roleId: 'clinical.admin' } });
  assert.throws(() => resolveTrustedRole(forgedRole), (error: unknown) => {
    assert.ok(error instanceof TrustedRoleError);
    assert.equal(error.message, 'TRUSTED_ROLE_MISMATCH');
    assert.equal(error.code, 'TRUSTED_ROLE_MISMATCH');
    assert.equal(error.audit.decision, 'REJECTED');
    assert.ok(error.audit.ignoredSelfReportedFields.includes('roleId'));
    assert.deepEqual(error.audit.conflicts, [
      { field: 'roleId', trusted: 'clinical.dm', reported: 'clinical.admin' },
    ]);
    return true;
  });

  const forgedTenant = trustedInput('clinical.dm', { request: { orgId: 'org-b', projectId: 'proj-2' } });
  assert.throws(() => resolveTrustedRole(forgedTenant), (error: unknown) => {
    assert.ok(error instanceof TrustedRoleError);
    assert.equal(error.message, 'TRUSTED_ROLE_MISMATCH');
    assert.deepEqual(error.audit.conflicts.map((item) => item.field).sort(), ['orgId', 'projectId']);
    return true;
  });

  // 自报与受信一致也只记录并忽略，授权依据仍是受信值
  const sameValue = resolveTrustedRole(trustedInput('clinical.dm', { request: { roleId: 'clinical.dm' } }));
  assert.equal(sameValue.context.roleId, 'clinical.dm');
  assert.deepEqual(sameValue.audit.ignoredSelfReportedFields, ['roleId']);
  assert.equal(sameValue.audit.conflicts.length, 0);

  // 受信 roleId 缺失时，请求自报岗位不能补成授权依据
  assert.throws(
    () =>
      resolveTrustedRole({
        principal: { actorId: 'actor-1', orgId: 'org-a', regionId: 'region-1', roleIds: ['clinical.dm'] },
        frozenPlan: { orgId: 'org-a', projectId: 'proj-1' },
        request: { roleId: 'clinical.admin' },
      }),
    (error: unknown) => {
      assert.ok(error instanceof TrustedRoleError);
      assert.equal(error.message, 'TRUSTED_ROLE_MISMATCH');
      assert.ok(error.audit.missingTrustedFields.includes('roleId'));
      assert.ok(error.audit.conflicts.some((item) => item.field === 'roleId' && item.trusted === undefined));
      return true;
    },
  );

  // 篡改不改变受信 DM 的检索结果
  const context = resolveContext('clinical.dm');
  const entries: RetrievalCandidateEntry[] = [
    entry({ knowledgeId: 'dm-1', roles: ['clinical.dm'] }),
    entry({ knowledgeId: 'admin-1', roles: ['clinical.admin'] }),
  ];
  const result = authorizeAndNarrow({ context, candidateEntries: entries, env: gateOn, now });
  assert.deepEqual(result.entries.map((item) => item.knowledgeId), ['dm-1']);
  assert.equal(result.audit.roleId, 'clinical.dm');
});

test('未授权、已撤回、过期、版本不符条目不得返回', () => {
  const entries: RetrievalCandidateEntry[] = [
    entry({ knowledgeId: 'ok' }),
    entry({ knowledgeId: 'future-ok', expiresAt: '2026-12-23T00:00:00.000Z' }),
    entry({ knowledgeId: 'withdrawn', withdrawn: true }),
    entry({ knowledgeId: 'revoked', state: 'REVOKED' }),
    entry({ knowledgeId: 'inactive', state: 'CANDIDATE' }),
    entry({ knowledgeId: 'expired', expiresAt: '2026-12-21T23:59:59.000Z' }),
    entry({ knowledgeId: 'version-mismatch', roleVersion: '1.0.0' }),
    entry({ knowledgeId: 'other-role', roles: ['clinical.admin'] }),
    entry({ knowledgeId: 'other-org', orgId: 'org-b' }),
    entry({ knowledgeId: 'other-region', region: 'region-9' }),
    entry({ knowledgeId: 'other-plugin', projectId: undefined, pluginId: 'dm-viz' }),
    entry({ knowledgeId: 'shared-other-org', shared: true, orgId: 'org-b', projectId: undefined, pluginId: undefined }),
  ];
  const result = authorizeAndNarrow({ context: resolveContext('clinical.dm'), candidateEntries: entries, env: gateOn, now });
  assert.deepEqual(result.entries.map((item) => item.knowledgeId), ['ok', 'future-ok']);
  const excluded = reasonsById(result.excluded);
  assert.equal(excluded.withdrawn, 'WITHDRAWN');
  assert.equal(excluded.revoked, 'WITHDRAWN');
  assert.equal(excluded.inactive, 'NON_ACTIVE');
  assert.equal(excluded.expired, 'EXPIRED');
  assert.equal(excluded['version-mismatch'], 'VERSION_MISMATCH');
  assert.equal(excluded['other-role'], 'ROLE_NOT_AUTHORIZED');
  assert.equal(excluded['other-org'], 'CROSS_ORG');
  assert.equal(excluded['other-region'], 'CROSS_REGION');
  assert.equal(excluded['other-plugin'], 'CROSS_PLUGIN');
  assert.equal(excluded['shared-other-org'], 'CROSS_ORG');
});

test('未标注旧条目不视为共用；旧条目按兼容只读返回并标注 legacy 版本', () => {
  const legacyWithoutLocation = entry({
    knowledgeId: 'legacy-no-location',
    shared: undefined,
    orgId: undefined,
    region: undefined,
    projectId: undefined,
    pluginId: undefined,
    roles: undefined,
    roleVersion: undefined,
  });
  const legacyProject = entry({
    knowledgeId: 'legacy-project',
    shared: undefined,
    orgId: undefined,
    region: undefined,
    roles: undefined,
    roleVersion: undefined,
  });
  const modern = entry({ knowledgeId: 'modern' });
  const result = authorizeAndNarrow({
    context: resolveContext('clinical.dm'),
    candidateEntries: [legacyWithoutLocation, legacyProject, modern],
    env: gateOn,
    now,
  });
  assert.deepEqual(result.entries.map((item) => item.knowledgeId), ['legacy-project', 'modern']);
  const excluded = reasonsById(result.excluded);
  assert.equal(excluded['legacy-no-location'], 'SCOPE_UNVERIFIED');
  assert.equal(result.entries.find((item) => item.knowledgeId === 'legacy-project')?.legacyVersion, 'legacy');
  assert.equal(result.entries.find((item) => item.knowledgeId === 'modern')?.legacyVersion, undefined);
  assert.equal(result.audit.legacyReturned, 1);
  assert.equal(result.gate, 'ON');
});

test('开关默认关；关闭时鉴权与范围校验仍最先执行且不触碰候选条目', () => {
  assert.equal(trustedRoleGateEnabled({}), false);
  assert.equal(trustedRoleGateEnabled({ TRUSTED_ROLE_GATE: '0' }), false);
  assert.equal(trustedRoleGateEnabled({ TRUSTED_ROLE_GATE: '1' }), true);
  assert.equal(trustedRoleGateEnabled({ TRUSTED_ROLE_GATE: 'true' }), true);

  let touched = false;
  const trapEntries = [{
    get knowledgeId(): string {
      touched = true;
      throw new Error('ENTRIES_TOUCHED');
    },
  }] as unknown as RetrievalCandidateEntry[];
  const unauthorizedContext: TrustedRoleContext = { ...resolveContext('clinical.dm'), authorized: false };
  assert.throws(
    () => authorizeAndNarrow({ context: unauthorizedContext, candidateEntries: trapEntries, env: {}, now }),
    /KNOWLEDGE_AUTH_REQUIRED/,
  );
  assert.equal(touched, false);

  // 鉴权主体未被授予受信岗位：上下文明确 authorized=false，收窄直接拒绝且不泄露命中
  const notGranted = resolveTrustedRole(
    trustedInput('clinical.dm', {
      principal: { actorId: 'actor-1', orgId: 'org-a', regionId: 'region-1', roleIds: ['clinical.admin'] },
    }),
  );
  assert.equal(notGranted.context.authorized, false);
  assert.equal(notGranted.context.roleId, 'clinical.dm');
  assert.throws(
    () =>
      authorizeAndNarrow({
        context: notGranted.context,
        candidateEntries: [entry({ knowledgeId: 'dm-1' })],
        env: gateOn,
        now,
      }),
    /KNOWLEDGE_AUTH_REQUIRED/,
  );

  // 关闭时退回旧收窄口径：不标注 legacyVersion，但范围校验仍生效
  const legacyEntry = entry({ knowledgeId: 'legacy', shared: undefined, roles: undefined });
  const offResult = authorizeAndNarrow({
    context: resolveContext('clinical.dm'),
    candidateEntries: [legacyEntry, entry({ knowledgeId: 'other-org', orgId: 'org-b' })],
    env: {},
    now,
  });
  assert.equal(offResult.gate, 'OFF');
  assert.deepEqual(offResult.entries.map((item) => item.knowledgeId), ['legacy']);
  assert.equal(offResult.entries[0].legacyVersion, undefined);
  assert.equal(reasonsById(offResult.excluded)['other-org'], 'CROSS_ORG');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GUIDANCE_SNAPSHOT_MISMATCH,
  compareRequiredVsActual,
  computeGuidanceDigest,
  guidanceStrictEnabled,
  verifyGuidanceChain,
  type GuidanceVerificationResult,
} from '../src/knowledge/guidance-snapshot.js';

const strictEnv = { GUIDANCE_DIGEST_STRICT: '1' };

const manifestRoles = (): Array<Record<string, unknown>> => [
  { id: 'clinical.dm', version: '2.0.0', guidance: 'DM 角色指引', topics: ['review'], priority: 100 },
  { id: 'clinical.qc', version: '2.0.0', guidance: 'QC 角色指引', topics: ['quality-assurance'], priority: 100 },
  { id: 'clinical.stats', version: '2.0.0', guidance: 'Stats 角色指引', topics: ['analysis'], priority: 100 },
];

const digest = computeGuidanceDigest(manifestRoles());

const chain = (overrides: Record<string, unknown> = {}) => ({
  manifest: { clinicalRoles: manifestRoles() },
  deploymentRoles: { roles: manifestRoles(), guidanceDigest: digest },
  releaseRoles: { version: '1', digest: 'release-snapshot-digest', guidanceDigest: digest, roles: manifestRoles(), requirements: [] },
  planRoles: {
    clinicalRoles: {
      version: '1',
      digest: 'plan-snapshot-digest',
      guidanceDigest: digest,
      roles: manifestRoles(),
      requirements: [],
    },
  },
  workerRoles: { roles: manifestRoles(), guidanceDigest: digest },
  ...overrides,
});

const expectBlocked = (result: GuidanceVerificationResult, atHop: string, reason?: string): void => {
  if (result.ok) assert.fail(`期望阻断，实际通过：${JSON.stringify(result)}`);
  assert.equal(result.code, GUIDANCE_SNAPSHOT_MISMATCH);
  assert.equal(result.atHop, atHop);
  if (reason !== undefined) assert.equal(result.details.reason, reason);
};

test('五跳夹具一致通过，摘要与角色清单逐项一致', () => {
  const result = verifyGuidanceChain({
    ...chain(),
    requiredRoles: [{ id: 'clinical.dm', version: '2.0.0' }, { id: 'clinical.qc', version: '2.0.0' }],
    actualRoles: [
      { id: 'clinical.dm', version: '2.0.0' },
      { id: 'clinical.qc', version: '2.0.0' },
      { id: 'clinical.stats', version: '2.0.0' },
    ],
    env: strictEnv,
  });
  assert.equal(result.ok, true);
  assert.equal(result.strict, true);
  assert.equal(result.digest, digest);
  assert.deepEqual(result.differences, []);
  // 排序无关：同一角色清单不同顺序摘要一致
  assert.equal(computeGuidanceDigest([...manifestRoles()].reverse()), digest);
});

test('篡改 manifest 阻断且不回退默认指导语', () => {
  const tampered = manifestRoles().map((role) =>
    role.id === 'clinical.dm' ? { ...role, guidance: '被篡改的 DM 指引' } : role,
  );
  const result = verifyGuidanceChain({
    ...chain({ manifest: { clinicalRoles: tampered } }),
    env: strictEnv,
  });
  expectBlocked(result, 'deploymentRoles');
  if (!result.ok) {
    assert.equal(result.details.reason, 'ROLE_CHANGED');
    const digestDiff = result.differences.find((item) => item.reason === 'DIGEST_MISMATCH');
    assert.ok(digestDiff);
    assert.notEqual(digestDiff.expectedDigest, digestDiff.actualDigest);
  }
});

test('部署清单省略某角色阻断', () => {
  const omitted = manifestRoles().filter((role) => role.id !== 'clinical.stats');
  const result = verifyGuidanceChain({
    ...chain({ deploymentRoles: { roles: omitted, guidanceDigest: digest } }),
    env: strictEnv,
  });
  expectBlocked(result, 'deploymentRoles', 'ROLE_MISSING');
  if (!result.ok) assert.equal(result.details.roleId, 'clinical.stats');
});

test('发布清单与知识包版本错配阻断', () => {
  const mismatched = manifestRoles().map((role) =>
    role.id === 'clinical.dm' ? { ...role, version: '2.1.0' } : role,
  );
  const result = verifyGuidanceChain({
    ...chain({
      releaseRoles: { version: '1', guidanceDigest: digest, roles: mismatched, requirements: [] },
    }),
    env: strictEnv,
  });
  expectBlocked(result, 'releaseRoles', 'ROLE_MISSING');
  if (!result.ok) assert.equal(result.details.version, '2.0.0');
});

test('要求角色未实际出场阻断，且 requiredRoles 与 actualRoles 分开可见', () => {
  const result = verifyGuidanceChain({
    ...chain(),
    requiredRoles: [{ id: 'clinical.dm', version: '2.0.0' }, { id: 'clinical.stats', version: '2.0.0' }],
    actualRoles: [{ id: 'clinical.dm', version: '2.0.0' }],
    env: strictEnv,
  });
  expectBlocked(result, 'requiredVsActual', 'REQUIRED_ROLE_NOT_ACTUAL');
  if (!result.ok) assert.equal(result.details.roleId, 'clinical.stats');
});

test('出场角色缺指导语阻断', () => {
  const worker = manifestRoles().map((role) =>
    role.id === 'clinical.qc' ? { ...role, guidance: '  ' } : role,
  );
  const result = verifyGuidanceChain({ ...chain({ workerRoles: worker }), env: strictEnv });
  expectBlocked(result, 'workerRoles', 'MISSING_GUIDANCE');
  if (!result.ok) assert.equal(result.details.roleId, 'clinical.qc');
});

test('compareRequiredVsActual 分字段记录要求与实际出场', () => {
  const comparison = compareRequiredVsActual({
    requiredRoles: [
      { pluginId: 'dm-dvp', id: 'clinical.dm', version: '2.0.0' },
      { pluginId: 'dm-dvp', id: 'clinical.qc', version: '2.0.0' },
    ],
    actualRoles: [
      { id: 'clinical.dm', version: '2.0.0' },
      { id: 'clinical.qc', version: '2.0.0' },
      { id: 'clinical.stats', version: '2.0.0' },
    ],
  });
  assert.equal(comparison.ok, true);
  assert.deepEqual(comparison.requiredRoles, [
    { roleId: 'clinical.dm', version: '2.0.0' },
    { roleId: 'clinical.qc', version: '2.0.0' },
  ]);
  assert.deepEqual(comparison.actualRoles, [
    { roleId: 'clinical.dm', version: '2.0.0' },
    { roleId: 'clinical.qc', version: '2.0.0' },
    { roleId: 'clinical.stats', version: '2.0.0' },
  ]);
  assert.deepEqual(comparison.missingActual, []);
  assert.deepEqual(comparison.extraActual, [{ roleId: 'clinical.stats', version: '2.0.0' }]);

  const missing = compareRequiredVsActual({
    requiredRoles: [{ id: 'clinical.stats', version: '2.0.0' }],
    actualRoles: [{ id: 'clinical.dm', version: '2.0.0' }],
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.requiredRoles.length, 1);
  assert.equal(missing.actualRoles.length, 1);
  assert.deepEqual(missing.missingActual, [{ roleId: 'clinical.stats', version: '2.0.0' }]);

  const versioned = compareRequiredVsActual({
    requiredRoles: [{ id: 'clinical.dm', version: '2.0.0' }],
    actualRoles: [{ id: 'clinical.dm', version: '2.1.0' }],
  });
  assert.equal(versioned.ok, false);
  assert.deepEqual(versioned.versionMismatch, [
    { roleId: 'clinical.dm', requiredVersion: '2.0.0', actualVersion: '2.1.0' },
  ]);
});

test('开关关闭只记录差异不阻断，默认关', () => {
  assert.equal(guidanceStrictEnabled({}), false);
  assert.equal(guidanceStrictEnabled({ GUIDANCE_DIGEST_STRICT: '0' }), false);
  assert.equal(guidanceStrictEnabled({ GUIDANCE_DIGEST_STRICT: '1' }), true);
  assert.equal(guidanceStrictEnabled({ GUIDANCE_DIGEST_STRICT: 'true' }), true);

  const omitted = manifestRoles().filter((role) => role.id !== 'clinical.stats');
  const result = verifyGuidanceChain({
    ...chain({ deploymentRoles: { roles: omitted, guidanceDigest: digest } }),
    env: {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.strict, false);
  assert.ok(result.differences.length > 0);
  assert.ok(result.differences.some((item) => item.atHop === 'deploymentRoles' && item.reason === 'ROLE_MISSING'));
});

test('computeGuidanceDigest 拒绝缺指导语与空清单', () => {
  assert.throws(() => computeGuidanceDigest([]), /GUIDANCE_SNAPSHOT_MISMATCH/);
  assert.throws(
    () => computeGuidanceDigest([{ id: 'clinical.dm', version: '2.0.0', guidance: '  ' }]),
    /GUIDANCE_SNAPSHOT_MISMATCH/,
  );
  assert.notEqual(
    computeGuidanceDigest([{ id: 'clinical.dm', version: '2.0.0', guidance: 'A' }]),
    computeGuidanceDigest([{ id: 'clinical.dm', version: '2.0.0', guidance: 'B' }]),
  );
});

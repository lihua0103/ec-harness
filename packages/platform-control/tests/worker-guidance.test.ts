/** EL-07/J3：worker 派发前逐跳真值校验（manifest 从受信包磁盘独立重算 → 部署声明 → release 文件 →
 *  计划 → 实际注入 → requiredVsActual）。严格模式缺证据/漂移在派发前抛 GUIDANCE_SNAPSHOT_MISMATCH；
 *  默认关只记录差异且不把缺证据记成 verified。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeGuidanceDigest, type GuidanceDifference } from '@ec-clinical/platform-runtime';
import { buildClinicalRoleSnapshotDeclaration } from '../src/release-manifest.js';
import { workerPrompt } from '../src/worker.js';
import { PlatformError } from '../src/registry.js';

type RunArg = Parameters<typeof workerPrompt>[0];
type PlanArg = Parameters<typeof workerPrompt>[1];

const DM_GUIDANCE = 'DM 角色指引：核对 CRF 缺失项与逻辑校验（合成）。';
const QC_GUIDANCE = 'QC 角色指引（合成）。';
const KE_FALLBACK_MARK = 'platform_knowledge_capture_safe';
const REAL_MANIFEST = JSON.parse(
  readFileSync(new URL('../../platform-knowledge/knowledge/manifest.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

const snapshotRole = (id: string, version: string, guidance: string) => ({
  id,
  version,
  topics: ['review'],
  capabilities: [],
  priority: 100,
  guidance,
  provider: { pluginId: 'dm-listing', pluginVersion: '1.0.0', agentVersion: '1.0.0', manifestDigest: 'c'.repeat(64) },
});

const guidanceSnapshot = (overrides: {
  roles?: ReturnType<typeof snapshotRole>[];
  requirements?: { pluginId: string; id: string; version: string }[];
  digest?: string;
} = {}) => {
  const snapshot = {
    version: '1' as const,
    digest: overrides.digest ?? '',
    roles: overrides.roles ?? [
      snapshotRole('clinical.dm', '2.0.0', DM_GUIDANCE),
      snapshotRole('clinical.qc', '2.0.0', QC_GUIDANCE),
    ],
    requirements: overrides.requirements ?? [
      { pluginId: 'dm-listing', id: 'clinical.dm', version: '2.0.0' },
      { pluginId: 'dm-listing', id: 'clinical.qc', version: '2.0.0' },
    ],
  };
  const body = {
    version: snapshot.version,
    roles: snapshot.roles,
    requirements: snapshot.requirements,
  };
  // 与 platform-knowledge createClinicalRoleSnapshot 同公式（规范化 JSON 键排序后 sha256）。
  const canonicalJson = (value: unknown): string => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
    if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  };
  const contentDigest = createHash('sha256').update(canonicalJson(body)).digest('hex');
  snapshot.digest = overrides.digest ?? contentDigest;
  return snapshot;
};

/** 真受信包根（package.json + knowledge/manifest.json）：worker 侧只按磁盘字节重算，不取测试内存值。 */
const trustedRoot = (roles: { id: string; version: string; guidance: string }[]): { declaration: unknown; cleanup: () => void } => {
  const root = mkdtempSync(join(tmpdir(), 'guidance-worker-'));
  mkdirSync(join(root, 'knowledge'), { recursive: true });
  const manifest = {
    ...REAL_MANIFEST,
    pluginId: 'test-role-provider',
    clinicalRoles: roles.map((role) => ({
      id: role.id, version: role.version, topics: ['review'], capabilities: [], priority: 100, guidance: role.guidance,
    })),
  };
  delete (manifest as Record<string, unknown>).clinicalRoleRequirements;
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@ec-clinical/test-role-provider', version: '1.0.0' }));
  writeFileSync(join(root, 'knowledge', 'manifest.json'), JSON.stringify(manifest));
  const declaration = buildClinicalRoleSnapshotDeclaration([root]);
  return { declaration, cleanup: () => rmSync(root, { recursive: true, force: true }) };
};

const planWith = (clinicalRoles: ReturnType<typeof guidanceSnapshot> | undefined): PlanArg =>
  ({
    appId: 'listing',
    appVersion: '1.0.0',
    runtimeBundleDigest: 'b'.repeat(64),
    requirements: [],
    capabilities: [{
      capabilityId: 'ec.listing.develop', version: '1.0.0', pluginId: 'dm-listing', pluginVersion: '1.0.0',
      artifactDigest: 'a'.repeat(64), protocolVersion: '1', inputSchemaVersion: '1', outputSchemaVersion: '1',
      dependencies: [],
    }],
    planDigest: 'p'.repeat(64),
    ...(clinicalRoles !== undefined ? { clinicalRoles } : {}),
  }) as PlanArg;

const runWith = (selection: unknown, input: unknown = { goal: '合成目标' }): RunArg =>
  ({
    runId: 'run-guidance-1',
    appId: 'listing',
    appVersion: '1.0.0',
    input,
    ...(selection !== undefined ? { clinicalRoleSelection: selection } : {}),
  }) as RunArg;

const selectionOf = (roles: { id: string; version: string }[]) => ({ roles });

const withStrict = (strict: boolean, fn: () => void): void => {
  const previous = process.env.GUIDANCE_DIGEST_STRICT;
  process.env.GUIDANCE_DIGEST_STRICT = strict ? '1' : '0';
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env.GUIDANCE_DIGEST_STRICT;
    else process.env.GUIDANCE_DIGEST_STRICT = previous;
  }
};

const auditLineOf = (prompt: string): Record<string, unknown> => {
  const line = prompt.split('\n').find((entry) => entry.startsWith('临床角色指引快照校验: '));
  assert.ok(line, '派发文本必须保留快照校验记录行');
  return JSON.parse(line.slice('临床角色指引快照校验: '.length)) as Record<string, unknown>;
};

test('正常注入：受信包磁盘重算与各跳一致才 verified，requiredRoles/actualRoles 分字段可见', () => {
  const snapshot = guidanceSnapshot();
  const trusted = trustedRoot([
    { id: 'clinical.dm', version: '2.0.0', guidance: DM_GUIDANCE },
    { id: 'clinical.qc', version: '2.0.0', guidance: QC_GUIDANCE },
  ]);
  try {
    const evidence = { declaration: trusted.declaration, release: { descriptor: { appId: 'listing', version: '1.0.0' }, clinicalRoles: snapshot } };
    const expectedDigest = computeGuidanceDigest([
      { roleId: 'clinical.dm', version: '2.0.0', guidance: DM_GUIDANCE },
      { roleId: 'clinical.qc', version: '2.0.0', guidance: QC_GUIDANCE },
    ]);
    for (const strict of [false, true]) {
      withStrict(strict, () => {
        const prompt = workerPrompt(runWith(selectionOf([
          { id: 'clinical.dm', version: '2.0.0' },
          { id: 'clinical.qc', version: '2.0.0' },
        ])), planWith(snapshot), 'workspace', [], evidence);
        assert.ok(prompt.includes(`角色 id=clinical.dm version=2.0.0 (provider=dm-listing@1.0.0): ${DM_GUIDANCE}`));
        assert.ok(prompt.includes('角色 id=clinical.qc version=2.0.0'));
        const audit = auditLineOf(prompt);
        assert.equal(audit.status, 'verified');
        assert.equal(audit.strict, strict);
        assert.equal(audit.digest, expectedDigest);
        assert.deepEqual(audit.requiredRoles, [
          { id: 'clinical.dm', version: '2.0.0' },
          { id: 'clinical.qc', version: '2.0.0' },
        ]);
        assert.deepEqual(audit.actualRoles, [
          { id: 'clinical.dm', version: '2.0.0' },
          { id: 'clinical.qc', version: '2.0.0' },
        ]);
        assert.deepEqual(audit.notVerifiedHops, []);
        assert.equal(audit.differences, undefined);
      });
    }
  } finally {
    trusted.cleanup();
  }
});

test('缺证据（无部署声明/release）：默认关不报 verified 且列 notVerifiedHops；严格模式执行前拒绝', () => {
  const snapshot = guidanceSnapshot();
  const run = runWith(selectionOf([{ id: 'clinical.dm', version: '2.0.0' }, { id: 'clinical.qc', version: '2.0.0' }]));
  withStrict(false, () => {
    const audit = auditLineOf(workerPrompt(run, planWith(snapshot), 'workspace'));
    assert.equal(audit.status, 'drift');
    assert.equal(audit.digest, undefined);
    assert.deepEqual(audit.notVerifiedHops, ['manifest', 'deploymentRoles', 'releaseRoles']);
    const differences = audit.differences as GuidanceDifference[];
    assert.ok(differences.some((item) => item.reason === 'HOP_MISSING'));
  });
  withStrict(true, () => {
    assert.throws(() => workerPrompt(run, planWith(snapshot), 'workspace'), (error: unknown) =>
      error instanceof PlatformError && error.code === 'GUIDANCE_SNAPSHOT_MISMATCH');
  });
});

test('要求角色未实际出场：默认关记 REQUIRED_ROLE_NOT_ACTUAL 不阻断；严格模式抛 GUIDANCE_SNAPSHOT_MISMATCH', () => {
  const snapshot = guidanceSnapshot({
    roles: [snapshotRole('clinical.dm', '2.0.0', DM_GUIDANCE)],
    requirements: [
      { pluginId: 'dm-listing', id: 'clinical.dm', version: '2.0.0' },
      { pluginId: 'dm-listing', id: 'clinical.qc', version: '2.0.0' },
    ],
  });
  const trusted = trustedRoot([{ id: 'clinical.dm', version: '2.0.0', guidance: DM_GUIDANCE }]);
  try {
    const evidence = { declaration: trusted.declaration, release: { clinicalRoles: snapshot } };
    const run = runWith(selectionOf([{ id: 'clinical.dm', version: '2.0.0' }]));
    const plan = planWith(snapshot);
    withStrict(false, () => {
      const audit = auditLineOf(workerPrompt(run, plan, 'workspace', [], evidence));
      assert.equal(audit.status, 'drift');
      assert.equal(audit.strict, false);
      assert.equal(audit.digest, undefined);
      const differences = audit.differences as { reason: string; roleId?: string }[];
      assert.ok(differences.some((item) => item.reason === 'REQUIRED_ROLE_NOT_ACTUAL' && item.roleId === 'clinical.qc'));
    });
    withStrict(true, () => {
      assert.throws(() => workerPrompt(run, plan, 'workspace', [], evidence), (error: unknown) =>
        error instanceof PlatformError && error.code === 'GUIDANCE_SNAPSHOT_MISMATCH'
        && /REQUIRED_ROLE_NOT_ACTUAL/.test(error.message));
    });
  } finally {
    trusted.cleanup();
  }
});

test('错版本：要求 platform.knowledge-engineer@3.0.0 实际兜底出场 2.0.0 记 REQUIRED_VERSION_MISMATCH，严格阻断', () => {
  const snapshot = guidanceSnapshot({
    roles: [snapshotRole('clinical.dm', '2.0.0', DM_GUIDANCE)],
    requirements: [
      { pluginId: 'dm-listing', id: 'clinical.dm', version: '2.0.0' },
      { pluginId: 'dm-listing', id: 'platform.knowledge-engineer', version: '3.0.0' },
    ],
  });
  const trusted = trustedRoot([{ id: 'clinical.dm', version: '2.0.0', guidance: DM_GUIDANCE }]);
  try {
    const evidence = { declaration: trusted.declaration, release: { clinicalRoles: snapshot } };
    const run = runWith(
      selectionOf([{ id: 'platform.knowledge-engineer', version: '3.0.0' }]),
      { goal: 'curation', kind: 'knowledge-curation', launchId: 'kcurate:case-1:1' },
    );
    const plan = planWith(snapshot);
    withStrict(false, () => {
      const prompt = workerPrompt(run, plan, 'workspace', [], evidence);
      assert.equal(prompt.includes(KE_FALLBACK_MARK), false);
      const audit = auditLineOf(prompt);
      assert.equal(audit.status, 'drift');
      const differences = audit.differences as { reason: string; roleId?: string }[];
      assert.ok(differences.some((item) => item.roleId === 'platform.knowledge-engineer'));
    });
    withStrict(true, () => {
      assert.throws(() => workerPrompt(run, plan, 'workspace', [], evidence), (error: unknown) =>
        error instanceof PlatformError && error.code === 'GUIDANCE_SNAPSHOT_MISMATCH');
    });
  } finally {
    trusted.cleanup();
  }
});

test('快照角色缺指导语：默认关记录 MISSING_GUIDANCE；严格模式阻断且不回退默认指导语', () => {
  const snapshot = guidanceSnapshot({
    roles: [snapshotRole('clinical.dm', '2.0.0', '  '), snapshotRole('clinical.qc', '2.0.0', QC_GUIDANCE)],
    requirements: [{ pluginId: 'dm-listing', id: 'clinical.dm', version: '2.0.0' }],
  });
  const trusted = trustedRoot([
    { id: 'clinical.dm', version: '2.0.0', guidance: DM_GUIDANCE },
    { id: 'clinical.qc', version: '2.0.0', guidance: QC_GUIDANCE },
  ]);
  try {
    const evidence = { declaration: trusted.declaration, release: { clinicalRoles: snapshot } };
    const run = runWith(selectionOf([{ id: 'clinical.dm', version: '2.0.0' }]));
    const plan = planWith(snapshot);
    withStrict(false, () => {
      const audit = auditLineOf(workerPrompt(run, plan, 'workspace', [], evidence));
      const differences = audit.differences as { reason: string; roleId?: string }[];
      assert.ok(differences.some((item) => item.reason === 'MISSING_GUIDANCE' && item.roleId === 'clinical.dm'));
    });
    withStrict(true, () => {
      assert.throws(() => workerPrompt(run, plan, 'workspace', [], evidence), (error: unknown) =>
        error instanceof PlatformError && error.code === 'GUIDANCE_SNAPSHOT_MISMATCH');
    });
  } finally {
    trusted.cleanup();
  }
});

test('篡改快照声明 digest：默认关记 planRoles DECLARED_DIGEST_MISMATCH；严格模式阻断', () => {
  const snapshot = guidanceSnapshot({ digest: 'd'.repeat(64) });
  const trusted = trustedRoot([
    { id: 'clinical.dm', version: '2.0.0', guidance: DM_GUIDANCE },
    { id: 'clinical.qc', version: '2.0.0', guidance: QC_GUIDANCE },
  ]);
  try {
    const evidence = { declaration: trusted.declaration, release: { clinicalRoles: snapshot } };
    const run = runWith(selectionOf([{ id: 'clinical.dm', version: '2.0.0' }]));
    const plan = planWith(snapshot);
    withStrict(false, () => {
      const audit = auditLineOf(workerPrompt(run, plan, 'workspace', [], evidence));
      assert.equal(audit.status, 'drift');
      const differences = audit.differences as { reason: string; atHop: string }[];
      assert.ok(differences.some((item) => item.reason === 'DECLARED_DIGEST_MISMATCH' && item.atHop === 'planRoles'));
    });
    withStrict(true, () => {
      assert.throws(() => workerPrompt(run, plan, 'workspace', [], evidence), (error: unknown) =>
        error instanceof PlatformError && error.code === 'GUIDANCE_SNAPSHOT_MISMATCH'
        && /DECLARED_DIGEST_MISMATCH/.test(error.message));
    });
  } finally {
    trusted.cleanup();
  }
});

test('剥离快照（无 clinicalRoles）：默认关如实记 status=notVerified 留痕不阻断；严格模式缺证拒发', () => {
  const plan = planWith(undefined);
  const run = runWith(undefined);
  withStrict(false, () => {
    const prompt = workerPrompt(run, plan, 'workspace');
    const audit = auditLineOf(prompt);
    assert.equal(audit.status, 'notVerified');
    assert.equal(audit.strict, false);
    assert.equal(audit.digest, undefined);
    assert.equal(audit.notVerifiedHops, undefined);
    assert.deepEqual(audit.requiredRoles, []);
    assert.deepEqual(audit.actualRoles, []);
    assert.equal(audit.differences, undefined);
  });
  withStrict(true, () => {
    assert.throws(() => workerPrompt(run, plan, 'workspace'), (error: unknown) =>
      error instanceof PlatformError && error.code === 'GUIDANCE_SNAPSHOT_MISMATCH'
      && /SNAPSHOT_MISSING/.test(error.message));
  });
});

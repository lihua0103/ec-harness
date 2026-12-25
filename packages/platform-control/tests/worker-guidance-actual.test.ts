import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { GUIDANCE_DIGEST_STRICT_ENV, GUIDANCE_SNAPSHOT_MISMATCH } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../src/registry.js';
import * as releaseManifest from '../src/release-manifest.js';
import { workerPrompt } from '../src/worker.js';
import {
  KNOWLEDGE_ENGINEER_FALLBACK_GUIDANCE,
  KNOWLEDGE_ENGINEER_ROLE_ID,
  KNOWLEDGE_ENGINEER_ROLE_VERSION,
} from '../src/scenarios/knowledge-curation.js';

type Run = Parameters<typeof workerPrompt>[0];
type Plan = Parameters<typeof workerPrompt>[1];
type Guidance = Parameters<typeof workerPrompt>[4];

const ROLE_SELECTION = [{ id: KNOWLEDGE_ENGINEER_ROLE_ID, version: KNOWLEDGE_ENGINEER_ROLE_VERSION }];
const publishedRole = (version: string) => ({
  id: KNOWLEDGE_ENGINEER_ROLE_ID,
  version,
  topics: [],
  capabilities: [],
  priority: 1,
  guidance: 'PUBLISHED_KNOWLEDGE_ENGINEER_GUIDANCE',
  provider: { pluginId: 'ec.clinical', pluginVersion: '1.0.0' },
});
const curationRun = (roles: { id: string; version: string }[] = ROLE_SELECTION) => ({
  runId: 'run-1',
  appId: 'ec.platform.knowledge-curation',
  appVersion: '1.0.0',
  input: { goal: 'synthetic', kind: 'knowledge-curation', launchId: 'kcurate:case-1:1' },
  clinicalRoleSelection: { roles },
}) as unknown as Run;
const plainRun = (roles: { id: string; version: string }[] = []) => ({
  runId: 'run-2',
  appId: 'app',
  appVersion: '1.0.0',
  input: { goal: 'synthetic' },
  ...(roles.length ? { clinicalRoleSelection: { roles } } : {}),
}) as unknown as Run;
const planWithSnapshot = (roles: unknown[], requirements: unknown[] = []) => ({
  planDigest: 'p'.repeat(64),
  capabilities: [{ id: 'cap' }],
  clinicalRoles: { version: '1', digest: 'd'.repeat(64), roles, requirements },
}) as unknown as Plan;
const missingRoleDiffs = (status: Record<string, unknown>) =>
  ((status.differences ?? []) as { atHop?: string; reason?: string; roleId?: string }[]).filter((item) =>
    item.atHop === 'requiredVsActual' && item.reason === 'REQUIRED_ROLE_NOT_ACTUAL'
    && item.roleId === KNOWLEDGE_ENGINEER_ROLE_ID);
const planWithoutSnapshot = () => ({
  planDigest: 'p'.repeat(64),
  capabilities: [{ id: 'cap' }],
}) as unknown as Plan;
const statusOf = (output: string): Record<string, unknown> => {
  const prefix = '临床角色指引快照校验: ';
  const line = output.split('\n').find((item) => item.startsWith(prefix));
  assert.ok(line, 'missing guidance status line');
  return JSON.parse(line.slice(prefix.length)) as Record<string, unknown>;
};
const withStrict = <T>(on: boolean, body: () => T): T => {
  const previous = process.env[GUIDANCE_DIGEST_STRICT_ENV];
  if (on) process.env[GUIDANCE_DIGEST_STRICT_ENV] = '1';
  else delete process.env[GUIDANCE_DIGEST_STRICT_ENV];
  try {
    return body();
  } finally {
    if (previous === undefined) delete process.env[GUIDANCE_DIGEST_STRICT_ENV];
    else process.env[GUIDANCE_DIGEST_STRICT_ENV] = previous;
  }
};
const publishedSnapshot = (): { snapshot: unknown; declaration: unknown } => {
  const root = fileURLToPath(new URL('../../platform-knowledge', import.meta.url));
  const declaration = releaseManifest.buildClinicalRoleSnapshotDeclaration([root]);
  return { snapshot: declaration.clinicalRoles, declaration };
};

test('curation run with published role injected uses real match, never built-in fallback', () => {
  withStrict(false, () => {
    const output = workerPrompt(
      curationRun(),
      planWithSnapshot([publishedRole(KNOWLEDGE_ENGINEER_ROLE_VERSION)]),
      'workspace',
    );
    assert.match(output, /角色 id=platform\.knowledge-engineer version=2\.0\.0 \(provider=ec\.clinical@1\.0\.0\): PUBLISHED_KNOWLEDGE_ENGINEER_GUIDANCE/);
    assert.equal(output.includes(KNOWLEDGE_ENGINEER_FALLBACK_GUIDANCE), false);
    const status = statusOf(output);
    assert.deepEqual(status.actualRoles, ROLE_SELECTION);
    assert.equal('missingRequiredRoles' in status, false);
  });
});

test('curation run missing required role records gap, reports differences without fallback in default mode', () => {
  withStrict(false, () => {
    const output = workerPrompt(
      curationRun(),
      planWithSnapshot([publishedRole('1.0.0')]),
      'workspace',
    );
    assert.equal(output.includes(KNOWLEDGE_ENGINEER_FALLBACK_GUIDANCE), false);
    assert.equal(output.includes('provider=fallback'), false);
    const status = statusOf(output);
    assert.notEqual(status.status, 'verified');
    assert.deepEqual(status.actualRoles, []);
    assert.deepEqual(status.missingRequiredRoles, ROLE_SELECTION);
    assert.ok(Array.isArray(status.differences) && status.differences.length > 0);
  });
});

test('curation run missing required role blocks with GUIDANCE_SNAPSHOT_MISMATCH in strict mode', () => {
  withStrict(true, () => {
    assert.throws(
      () => workerPrompt(curationRun(), planWithSnapshot([publishedRole('1.0.0')]), 'workspace'),
      (error: unknown) => error instanceof PlatformError
        && error.code === GUIDANCE_SNAPSHOT_MISMATCH
        && error.message.includes(KNOWLEDGE_ENGINEER_ROLE_ID),
    );
  });
});

test('curation run without role snapshot stays notVerified and records gap in default mode', () => {
  withStrict(false, () => {
    const output = workerPrompt(curationRun(), planWithoutSnapshot(), 'workspace');
    assert.equal(output.includes(KNOWLEDGE_ENGINEER_FALLBACK_GUIDANCE), false);
    assert.equal(output.includes('provider=fallback'), false);
    const status = statusOf(output);
    assert.equal(status.status, 'notVerified');
    assert.deepEqual(status.actualRoles, []);
    assert.deepEqual(status.missingRequiredRoles, ROLE_SELECTION);
  });
});

test('curation run without role snapshot blocks with GUIDANCE_SNAPSHOT_MISMATCH in strict mode', () => {
  withStrict(true, () => {
    assert.throws(
      () => workerPrompt(curationRun(), planWithoutSnapshot(), 'workspace'),
      (error: unknown) => error instanceof PlatformError && error.code === GUIDANCE_SNAPSHOT_MISMATCH,
    );
  });
});

test('non-curation run never gets curation missing-role injection or fallback', () => {
  withStrict(false, () => {
    const missing = workerPrompt(plainRun(ROLE_SELECTION), planWithSnapshot([publishedRole('1.0.0')]), 'workspace');
    assert.equal(missing.includes(KNOWLEDGE_ENGINEER_FALLBACK_GUIDANCE), false);
    assert.equal('missingRequiredRoles' in statusOf(missing), false);
    const matched = workerPrompt(
      plainRun(ROLE_SELECTION),
      planWithSnapshot([publishedRole(KNOWLEDGE_ENGINEER_ROLE_VERSION)]),
      'workspace',
    );
    assert.match(matched, /PUBLISHED_KNOWLEDGE_ENGINEER_GUIDANCE/);
    assert.equal(matched.includes(KNOWLEDGE_ENGINEER_FALLBACK_GUIDANCE), false);
    const none = workerPrompt(plainRun(), planWithoutSnapshot(), 'workspace');
    assert.equal(none.includes('missingRequiredRoles'), false);
    assert.equal(none.includes(KNOWLEDGE_ENGINEER_FALLBACK_GUIDANCE), false);
  });
});

test('published guidance differs from built-in fallback text so assertions are meaningful', () => {
  assert.notEqual('PUBLISHED_KNOWLEDGE_ENGINEER_GUIDANCE', KNOWLEDGE_ENGINEER_FALLBACK_GUIDANCE);
});

test('real published snapshot verifies across all five hops with genuine digest', () => {
  const { snapshot, declaration } = publishedSnapshot();
  const plan = { planDigest: 'p'.repeat(64), capabilities: [{ id: 'cap' }], clinicalRoles: snapshot } as unknown as Plan;
  const guidance = { declaration, release: snapshot } as unknown as Guidance;
  const roles = (snapshot as { roles: { id: string; version: string }[] }).roles
    .map(({ id, version }) => ({ id, version }));
  const run = curationRun(roles);
  for (const strict of [false, true]) {
    withStrict(strict, () => {
      const output = workerPrompt(run, plan, 'workspace', [], guidance);
      const status = statusOf(output);
      assert.equal(status.status, 'verified');
      assert.equal(status.strict, strict);
      assert.deepEqual(status.differences ?? [], []);
    });
  }
});

test('curation missing role dedups against declared requirement and strict blocks in both requirement branches', () => {
  const { snapshot, declaration } = publishedSnapshot();
  const guidance = { declaration, release: snapshot } as unknown as Guidance;
  const base = snapshot as { version: unknown; roles: unknown; requirements: unknown };
  const digestDiffs = (status: Record<string, unknown>) =>
    ((status.differences ?? []) as { reason?: string }[]).filter((item) =>
      item.reason === 'DIGEST_MISMATCH' || item.reason === 'DECLARED_DIGEST_MISMATCH');
  const missingRun = curationRun();
  const branches: { name: string; requirements: unknown[] }[] = [
    { name: 'declared', requirements: ROLE_SELECTION },
    { name: 'absent', requirements: [] },
  ];
  for (const branch of branches) {
    const clinicalRoles = {
      ...base,
      roles: [],
      requirements: branch.requirements,
      digest: releaseManifest.snapshotContentDigest({
        version: base.version,
        roles: [],
        requirements: branch.requirements,
      }),
    };
    const plan = {
      planDigest: 'p'.repeat(64),
      capabilities: [{ id: 'cap' }],
      clinicalRoles,
    } as unknown as Plan;
    withStrict(false, () => {
      const output = workerPrompt(missingRun, plan, 'workspace', [], guidance);
      const status = statusOf(output);
      assert.equal(status.status, 'drift', branch.name);
      assert.deepEqual(status.actualRoles, []);
      assert.deepEqual(status.missingRequiredRoles, ROLE_SELECTION);
      assert.equal(missingRoleDiffs(status).length, 1, branch.name);
      assert.equal(digestDiffs(status).length, 0, branch.name);
      assert.ok((status.differences as unknown[]).length >= 1, branch.name);
    });
    withStrict(true, () => {
      assert.throws(
        () => workerPrompt(missingRun, plan, 'workspace', [], guidance),
        (error: unknown) => error instanceof PlatformError && error.code === GUIDANCE_SNAPSHOT_MISMATCH,
        branch.name,
      );
    });
  }
});

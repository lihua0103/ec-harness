import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  validateFindings,
  type RunExecutor,
  type RunFinding,
  type RunOutcome,
} from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { ESCALATION_LADDER } from '../src/formation-executor/escalation-ladder.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:run-findings-escalation-level', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:run-findings-escalation-level', kind: 'service' };
const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const waitFor = async (service: PlatformControlService, runId: string): Promise<string> => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = service.getRun(runId, operator).snapshot.state;
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'].includes(state)) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('run did not reach a terminal state');
};

const artifactFor = async (dir: string, name: string, content: string) => {
  const sourcePath = join(dir, name);
  await writeFile(sourcePath, content);
  return {
    name,
    digest: createHash('sha256').update(content).digest('hex'),
    bytes: Buffer.byteLength(content),
    sourcePath,
  };
};

/** A service whose every run succeeds with the given findings; artifacts come from real files. */
const setup = async (findingsFor: (goal: string) => RunFinding[] = () => []) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-run-findings-escalation-level-'));
  const filesDir = join(root, 'worker-out');
  await mkdir(filesDir, { recursive: true });
  let next = 0;
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    {
      kind: 'outcome',
      async dispatch(input: { launchId?: string; fencingToken?: number }) {
        const index = next++;
        const outcome: RunOutcome = {
          status: 'succeeded',
          exitProven: true,
          cleanedUp: true,
          finishReason: 'completed',
          descendantsDone: true,
          consumedThrough: 1,
          artifacts: [await artifactFor(filesDir, `out-${index}.csv`, 'k,v\n1,2')],
          findings: findingsFor(`run-${index}`),
        };
        return {
          launchId: input.launchId ?? `launch-${index}`,
          fencingToken: input.fencingToken ?? 1,
          outcome: Promise.resolve(outcome),
        };
      },
      async cancel(): Promise<boolean> {
        return true;
      },
    } as unknown as RunExecutor,
    undefined,
    { requireArtifacts: true },
  );
  const app = draft();
  service.registerApp(app, operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '发现级别工作' },
    operator,
  );
  return { root, service, work };
};

const runOnce = async (service: PlatformControlService, workId: string, goal: string): Promise<string> => {
  const run = service.createWorkRun(workId, { goal }, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  await waitFor(service, run.runId);
  return run.runId;
};

const withLevel = (level: string): RunFinding => ({
  key: 'AE.S01',
  kind: 'issue',
  severity: 'warning',
  summary: '受试者 01 年龄越界',
  escalationLevel: level as RunFinding['escalationLevel'],
});

test('a finding with a legal escalation level round-trips through persistence', async () => {
  const { root, service, work } = await setup(() => [withLevel('blocking')]);
  try {
    const runId = await runOnce(service, work.workId, 'run-0');
    const findings = service.findings(runId, operator);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].escalationLevel, 'blocking');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a finding without an escalation level reads back with the key absent', async () => {
  const { root, service, work } = await setup(() => [{ key: 'AE.S01', kind: 'issue', severity: 'warning' }]);
  try {
    const runId = await runOnce(service, work.workId, 'run-0');
    const findings = service.findings(runId, operator);
    assert.equal(findings.length, 1);
    assert.equal('escalationLevel' in findings[0], false);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('unknown escalation levels are refused with RUN_FINDING_INVALID', () => {
  for (const level of ['lead', 'critical', 'BLOCKING']) {
    assert.throws(
      () => validateFindings([{ key: 'K1', kind: 'issue', escalationLevel: level }]),
      isPlatformError('RUN_FINDING_INVALID'),
      `level ${level} should be refused`,
    );
  }
});

test('blank escalation levels count as not provided', () => {
  for (const level of ['', '   ']) {
    const [finding] = validateFindings([{ key: 'K1', kind: 'issue', escalationLevel: level }]);
    assert.equal('escalationLevel' in finding, false);
  }
});

test('every level of the escalation ladder passes validation', () => {
  for (const rule of ESCALATION_LADDER) {
    const [finding] = validateFindings([{ key: `K-${rule.level}`, kind: 'issue', escalationLevel: rule.level }]);
    assert.equal(finding.escalationLevel, rule.level);
  }
});

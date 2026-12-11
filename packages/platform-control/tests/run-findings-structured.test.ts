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
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:run-findings-structured', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:run-findings-structured', kind: 'service' };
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
  const root = await mkdtemp(join(tmpdir(), 'platform-run-findings-structured-'));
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
    { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '结构化发现项工作' },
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

const structured = (patch: Partial<RunFinding> = {}): RunFinding => ({
  key: 'AE.S01',
  kind: 'issue',
  severity: 'warning',
  summary: '受试者 01 年龄越界',
  fields: { subject: '01', domain: 'AE' },
  location: 'data/ae.xlsx#sheet1!C12',
  evidenceRefs: ['e-1', 'e-2'],
  recommendation: '复核年龄字段的录入单位',
  boundCandidateRevision: 'rev-7',
  ...patch,
});

test('structured finding fields round-trip through persistence', async () => {
  const { root, service, work } = await setup(() => [structured()]);
  try {
    const runId = await runOnce(service, work.workId, 'run-0');
    const findings = service.findings(runId, operator);
    assert.equal(findings.length, 1);
    const finding = findings[0];
    assert.equal(finding.location, 'data/ae.xlsx#sheet1!C12');
    assert.deepEqual(finding.evidenceRefs, ['e-1', 'e-2']);
    assert.equal(finding.recommendation, '复核年龄字段的录入单位');
    assert.equal(finding.boundCandidateRevision, 'rev-7');
    assert.deepEqual(finding.fields, { subject: '01', domain: 'AE' });
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('evidenceRefs are trimmed and deduplicated while keeping first-seen order', () => {
  const [finding] = validateFindings([
    { key: 'K1', kind: 'issue', evidenceRefs: ['  b  ', 'a', 'b', 'a', 'c'] },
  ]);
  assert.deepEqual(finding.evidenceRefs, ['b', 'a', 'c']);
});

test('an over-long location is refused with RUN_FINDING_INVALID', () => {
  assert.throws(
    () => validateFindings([{ key: 'K1', kind: 'issue', location: 'x'.repeat(513) }]),
    isPlatformError('RUN_FINDING_INVALID'),
  );
});

test('more than 32 evidenceRefs is refused with RUN_FINDING_INVALID', () => {
  assert.throws(
    () => validateFindings([
      { key: 'K1', kind: 'issue', evidenceRefs: Array.from({ length: 33 }, (_, index) => `e-${index}`) },
    ]),
    isPlatformError('RUN_FINDING_INVALID'),
  );
});

test('an over-long boundCandidateRevision is refused with RUN_FINDING_INVALID', () => {
  assert.throws(
    () => validateFindings([{ key: 'K1', kind: 'issue', boundCandidateRevision: 'r'.repeat(129) }]),
    isPlatformError('RUN_FINDING_INVALID'),
  );
});

test('changing only the location makes the diff report the finding as changed', async () => {
  const batches = new Map<string, RunFinding[]>();
  const { root, service, work } = await setup((goal) => batches.get(goal) ?? []);
  try {
    batches.set('run-0', [structured({ location: 'data/ae.xlsx#sheet1!C12' })]);
    batches.set('run-1', [structured({ location: 'data/ae.xlsx#sheet1!C13' })]);
    const first = await runOnce(service, work.workId, 'run-0');
    const second = await runOnce(service, work.workId, 'run-1');

    const diff = service.diffRunFindings(first, second, operator);
    assert.equal(diff.comparable, true);
    const issueDiff = diff.kinds.find((kind) => kind.kind === 'issue')!;
    assert.deepEqual(issueDiff.items.map((item) => `${item.key}:${item.state}`), ['AE.S01:changed']);
    assert.equal(issueDiff.items[0].after?.location, 'data/ae.xlsx#sheet1!C13');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

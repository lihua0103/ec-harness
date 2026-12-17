/** QCP-03 候选修订注入用例：证明「未注入时跳过校验、注入后不存在的修订被拒」在真实收口路径上成立。
 *  覆盖：revisionsForRun 按 runId 取全部登记修订（未登记返回空对象）；未注入时候选修订不存在的发现
 *  仍落库且 Run 成功；注入后绑定已登记修订成功落库；注入后绑定不存在的修订使 Run 以 RUN_FINDING_INVALID 失败。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  type RunExecutor,
  type RunFinding,
  type RunOutcome,
} from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { openCandidateProvenanceStore } from '../src/delivery/candidate-provenance-store.js';
import type { ProvenanceRecord } from '../src/delivery/candidate-provenance-model.js';
import { draft } from './helpers.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';

const operator: Principal = { actorId: 'session:candidate-revisions', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:candidate-revisions', kind: 'service' };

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

/** 本用例只关心登记出来的修订号；来源记录内容不参与判定，用最小合法形态即可。 */
const recordFor = (runId: string, artifactName: string): ProvenanceRecord => {
  const minimal = { runId, artifactName, segments: {}, completeness: { present: 0, total: 8, missing: [] } };
  return minimal as unknown as ProvenanceRecord;
};

/** 每次 Run 都以给定发现项成功的服务；工件来自真实临时文件。 */
const setup = async (findingsFor: (goal: string) => RunFinding[] = () => []) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-candidate-revisions-'));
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
    { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '候选修订注入工作' },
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

const bound = (revision: string): RunFinding => ({
  key: 'AE.S01',
  kind: 'issue',
  severity: 'warning',
  summary: '受试者 01 年龄越界',
  boundCandidateRevision: revision,
});

test('revisionsForRun 按 runId 返回全部登记工件，未登记的 runId 返回空对象', (t) => {
  const db = openFixtureDb(t);
  try {
    const store = openCandidateProvenanceStore(db);
    store.register('run-1', 'candidate-b.json', recordFor('run-1', 'candidate-b.json'), 'system', '2026-01-01T00:00:00.000Z');
    store.register('run-1', 'candidate-a.json', recordFor('run-1', 'candidate-a.json'), 'system', '2026-01-01T00:00:00.000Z');

    assert.deepEqual(store.revisionsForRun('run-1'), { 'candidate-a.json': '1', 'candidate-b.json': '1' });
    assert.deepEqual(store.revisionsForRun('run-2'), {});
    // 返回对象冻结：调用方不能顺手改坏它。
    assert.equal(Object.isFrozen(store.revisionsForRun('run-1')), true);
  } finally {
    closeFixtureDb(db);
  }
});

test('未注入候选修订来源时，绑定不存在的修订仍成功落库', async (t) => {
  const { root, service, work } = await setup(() => [bound('rev-absent')]);
  try {
    const runId = await runOnce(service, work.workId, 'run-0');
    assert.equal(service.getRun(runId, operator).snapshot.state, 'SUCCEEDED');
    const findings = service.findings(runId, operator);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].boundCandidateRevision, 'rev-absent');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('注入后绑定已登记修订的发现通过校验并落库', async (t) => {
  const { root, service, work } = await setup(() => [bound('1')]);
  try {
    const store = openCandidateProvenanceStore(service.database);
    service.setCandidateProvenanceStore(store);
    const run = service.createWorkRun(work.workId, { goal: 'run-0' }, operator);
    store.register(run.runId, 'candidate.json', recordFor(run.runId, 'candidate.json'), 'system', '2026-01-01T00:00:00.000Z');
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    await waitFor(service, run.runId);

    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'SUCCEEDED');
    const findings = service.findings(run.runId, operator);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].boundCandidateRevision, '1');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('注入后绑定不存在的修订使 Run 以 RUN_FINDING_INVALID 失败且不落库', async (t) => {
  const { root, service, work } = await setup(() => [bound('rev-absent')]);
  try {
    const store = openCandidateProvenanceStore(service.database);
    service.setCandidateProvenanceStore(store);
    const run = service.createWorkRun(work.workId, { goal: 'run-0' }, operator);
    store.register(run.runId, 'candidate.json', recordFor(run.runId, 'candidate.json'), 'system', '2026-01-01T00:00:00.000Z');
    await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
    await waitFor(service, run.runId);

    const snapshot = service.getRun(run.runId, operator).snapshot;
    assert.equal(snapshot.state, 'FAILED');
    assert.match(snapshot.reason ?? '', /RUN_FINDING_INVALID/);
    assert.equal(service.findings(run.runId, operator).length, 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

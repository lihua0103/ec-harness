/** QCP-07 引用存在性接线用例：证明「发现的 evidenceRefs 必须命中本次 Run 的知识绑定」在真实收口路径上成立。
 *  覆盖：全部命中 → 成功落库；有未命中 → Run 以 RUN_FINDING_INVALID 失败且不落库；无知识绑定 → 如实跳过；
 *  发现未声明 evidenceRefs → 不报错。全部合成数据/临时目录。 */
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
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:reference-existence', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:reference-existence', kind: 'service' };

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

/** 知识绑定快照：records 是本次 Run 可引用的实际修订集合。 */
const knowledgeWith = (knowledgeIds: readonly string[]) => ({
  snapshotDigest: 'c'.repeat(64),
  total: knowledgeIds.length,
  pluginId: 'kb-plugin',
  projectId: 'SYN-REF-001',
  boundAt: '2026-12-10T00:00:00.000Z',
  records: knowledgeIds.map((knowledgeId) => ({ knowledgeId, revision: 1, contentDigest: 'a'.repeat(64) })),
});

/** 每次 Run 都以给定发现项成功的服务；工件来自真实临时文件。 */
const setup = async (
  findingsFor: (goal: string) => RunFinding[] = () => [],
  knowledgeFor?: (goal: string) => ReturnType<typeof knowledgeWith> | undefined,
) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-reference-existence-'));
  const filesDir = join(root, 'worker-out');
  await mkdir(filesDir, { recursive: true });
  let next = 0;
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    {
      kind: 'outcome',
      async dispatch(input: { launchId?: string; fencingToken?: number }) {
        const index = next++;
        const goal = `run-${index}`;
        const outcome: RunOutcome = {
          status: 'succeeded',
          exitProven: true,
          cleanedUp: true,
          finishReason: 'completed',
          descendantsDone: true,
          consumedThrough: 1,
          artifacts: [await artifactFor(filesDir, `out-${index}.csv`, 'k,v\n1,2')],
          findings: findingsFor(goal),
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
  const app = draft('listing');
  app.descriptor.knowledgePluginId = 'kb-plugin';
  service.registerApp(app, operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  if (knowledgeFor) {
    service.setKnowledgeSnapshotSource((_app, projectId) => ({
      ...(knowledgeFor(projectId) ?? { snapshotDigest: '', total: 0, pluginId: 'kb-plugin', boundAt: '', records: [] }),
      projectId,
    }));
  }
  const work = service.createWork(
    { projectId: 'SYN-REF-001', appId: 'listing', appVersion: '1.0.0', title: '引用存在性工作' },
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

const citing = (...refs: string[]): RunFinding => ({
  key: 'AE.S01',
  kind: 'issue',
  severity: 'warning',
  summary: '年龄越界',
  evidenceRefs: refs,
});

const plain = (): RunFinding => ({ key: 'AE.S02', kind: 'issue', severity: 'info', summary: '无引用' });

test('evidenceRefs 全部命中知识绑定 → Run 成功且发现落库', async () => {
  const { root, service, work } = await setup(
    () => [citing('kb.age.rule')],
    () => knowledgeWith(['kb.age.rule', 'kb.visit.rule']),
  );
  try {
    const runId = await runOnce(service, work.workId, 'run-0');
    assert.equal(service.getRun(runId, operator).snapshot.state, 'SUCCEEDED');
    const findings = service.findings(runId, operator);
    assert.equal(findings.length, 1);
    assert.deepEqual(findings[0].evidenceRefs, ['kb.age.rule']);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('evidenceRefs 有一条不在知识绑定内 → Run 失败且不落库', async () => {
  const { root, service, work } = await setup(
    () => [citing('kb.age.rule', 'kb.absent.rule')],
    () => knowledgeWith(['kb.age.rule']),
  );
  try {
    const runId = await runOnce(service, work.workId, 'run-0');
    const snapshot = service.getRun(runId, operator).snapshot;
    assert.equal(snapshot.state, 'FAILED');
    assert.match(snapshot.reason ?? '', /WORKER_FINDINGS_INVALID/);
    assert.match(snapshot.reason ?? '', /RUN_FINDING_INVALID:evidenceRefs/);
    assert.equal(service.findings(runId, operator).length, 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Run 无知识绑定 → 引用校验跳过，Run 成功', async () => {
  const { root, service, work } = await setup(() => [citing('kb.absent.rule')]);
  try {
    const runId = await runOnce(service, work.workId, 'run-0');
    assert.equal(service.getRun(runId, operator).snapshot.state, 'SUCCEEDED');
    assert.equal(service.findings(runId, operator).length, 1);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('发现未声明 evidenceRefs → 不报错', async () => {
  const { root, service, work } = await setup(
    () => [plain()],
    () => knowledgeWith(['kb.age.rule']),
  );
  try {
    const runId = await runOnce(service, work.workId, 'run-0');
    assert.equal(service.getRun(runId, operator).snapshot.state, 'SUCCEEDED');
    assert.equal(service.findings(runId, operator).length, 1);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

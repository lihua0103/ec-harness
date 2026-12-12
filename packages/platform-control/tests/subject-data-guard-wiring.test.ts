/** FAL-11 受试者级数据拦截接线用例：证明 worker 结果里的受试者级数据形态一旦命中，Run 以
 *  SUBJECT_DATA_BLOCKED 失败，且失败发生在最终回复落库与产物封存之前；干净文本行为与改前一致；
 *  审计只记命中规则名与条数，不落被命中的原文片段。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  type RunExecutor,
  type RunOutcome,
} from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:subject-data-guard', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:subject-data-guard', kind: 'service' };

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

/** 每次 Run 都以给定最终回复成功的服务；工件来自真实临时文件。 */
const setup = async (finalResponseFor: (goal: string) => string | undefined) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-subject-data-guard-'));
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
        const finalResponse = finalResponseFor(goal);
        const outcome: RunOutcome = {
          status: 'succeeded',
          exitProven: true,
          cleanedUp: true,
          finishReason: 'completed',
          descendantsDone: true,
          consumedThrough: 1,
          ...(finalResponse === undefined ? {} : { finalResponse }),
          artifacts: [await artifactFor(filesDir, `out-${index}.csv`, 'k,v\n1,2')],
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
  return { root, service };
};

const runOnce = async (service: PlatformControlService, goal: string): Promise<string> => {
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '受试者数据拦截工作' },
    operator,
  );
  const run = service.createWorkRun(work.workId, { goal }, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  await waitFor(service, run.runId);
  return run.runId;
};

test('最终回复含合成受试者编号：Run 失败、产物不落库', async () => {
  const { root, service } = await setup(() => '本次入组编号 SUBJ-00123 已登记，请复核。');
  try {
    const runId = await runOnce(service, 'run-0');
    const record = service.getRun(runId, operator);
    assert.equal(record.snapshot.state, 'FAILED');
    assert.match(record.snapshot.reason ?? '', /^SUBJECT_DATA_BLOCKED:/);
    assert.equal(service.artifacts(runId, operator).length, 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('最终回复含日期与受试者特征组合：Run 失败、产物不落库', async () => {
  const { root, service } = await setup(() => '2026-01-05 45岁 男，随访记录已补齐。');
  try {
    const runId = await runOnce(service, 'run-0');
    const record = service.getRun(runId, operator);
    assert.equal(record.snapshot.state, 'FAILED');
    assert.match(record.snapshot.reason ?? '', /^SUBJECT_DATA_BLOCKED:/);
    assert.equal(service.artifacts(runId, operator).length, 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('干净文本：Run 成功且产物照常落地', async () => {
  const { root, service } = await setup(() => '数据锁定于 3 月完成，进度正常，无需告警。');
  try {
    const runId = await runOnce(service, 'run-0');
    assert.equal(service.getRun(runId, operator).snapshot.state, 'SUCCEEDED');
    assert.equal(service.artifacts(runId, operator).length, 1);
    assert.equal(
      service.audit(0, 100, operator).items.some((entry) => entry.action === 'SUBJECT_DATA_BLOCKED'),
      false,
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('命中后审计落一条 SUBJECT_DATA_BLOCKED，且详情不含被命中的原文片段', async () => {
  const fragment = 'SUBJ-00123';
  const { root, service } = await setup(() => `本次入组编号 ${fragment} 已登记，请复核。`);
  try {
    const runId = await runOnce(service, 'run-0');
    const blocked = service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'SUBJECT_DATA_BLOCKED');
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].actor, 'service:subject-data-guard');
    assert.equal(blocked[0].target, runId);
    const details = blocked[0].details as { runId?: string; hitCount?: number; patterns?: string[] };
    assert.equal(details.runId, runId);
    assert.equal(details.hitCount, 1);
    assert.deepEqual(details.patterns, ['SUBJECT_ID_2']);
    const serialized = JSON.stringify(blocked[0].details);
    assert.equal(serialized.includes(fragment), false);
    assert.equal(serialized.includes('受试者'), false);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('命中后向数据保护负责人告警：落一条可检索的 SUBJECT_DATA_DPO_ALERT，且不含原文片段', async () => {
  const fragment = 'SUBJ-00123';
  const { root, service } = await setup(() => `本次入组编号 ${fragment} 已登记，请复核。`);
  try {
    const runId = await runOnce(service, 'run-0');
    const alerts = service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'SUBJECT_DATA_DPO_ALERT');
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].actor, 'service:subject-data-guard');
    assert.equal(alerts[0].target, runId);
    const details = alerts[0].details as {
      kind?: string; alertTo?: string; autonomyLevel?: string; runId?: string;
      hitCount?: number; patterns?: string[];
    };
    assert.equal(details.kind, 'SUBJECT_DATA_DPO_ALERT');
    assert.equal(details.alertTo, 'data-protection-owner');
    assert.equal(details.autonomyLevel, 'A0');
    assert.equal(details.runId, runId);
    assert.equal(details.hitCount, 1);
    assert.deepEqual(details.patterns, ['SUBJECT_ID_2']);
    const serialized = JSON.stringify(alerts[0].details);
    assert.equal(serialized.includes(fragment), false);
    assert.equal(serialized.includes('受试者'), false);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

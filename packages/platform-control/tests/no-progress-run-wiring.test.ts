/** FAL-03 无进展熔断接线用例：同一 Run 内连续相同的 tool-call 活动第三次即熔断，Run 以
 *  NO_PROGRESS: 前缀失败并留审计；两次重复、夹入不同参数、重复的 tool-result 都不触发。
 *  活动由假执行器经 onActivity 推送，不落真 worker，也不产生真实工具输出。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunActivity, type RunExecutor } from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:no-progress-run', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:no-progress-run', kind: 'service' };

/** 同一条 tool-call 活动；seq 递增以避免活动去重把重复调用吞掉。 */
const toolCall = (detail: string, seq: number): RunActivity => ({
  kind: 'tool-call',
  text: 'read_file',
  detail,
  sessionId: 'session-1',
  seq,
  createdAt: new Date().toISOString(),
});

const toolResult = (seq: number): RunActivity => ({
  kind: 'tool-result',
  text: 'read_file 完成',
  detail: '{"ok":true}',
  sessionId: 'session-1',
  seq,
  createdAt: new Date().toISOString(),
});

/** 执行器按脚本在 dispatch 内同步推送活动，不返回结果 Promise，Run 停留在进行中或熔断态。 */
const setup = async (activities: RunActivity[]) => {
  const root = await mkdtemp(join(tmpdir(), 'platform-no-progress-run-'));
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    {
      kind: 'activity',
      async dispatch(input: {
        launchId?: string;
        fencingToken?: number;
        onStarted?: () => void;
        onActivity?: (activity: RunActivity) => void;
      }) {
        input.onStarted?.();
        for (const activity of activities) input.onActivity?.(activity);
        return { launchId: input.launchId ?? 'launch-activity', fencingToken: input.fencingToken ?? 1 };
      },
      async cancel(): Promise<boolean> {
        return true;
      },
    } as unknown as RunExecutor,
    undefined,
    {},
  );
  service.registerApp(draft(), operator);
  service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
  return { root, service };
};

const runOnce = async (service: PlatformControlService): Promise<string> => {
  const work = service.createWork(
    { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '无进展熔断工作' },
    operator,
  );
  const run = service.createWorkRun(work.workId, { goal: '重复读取同一文件' }, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  return run.runId;
};

test('连续三次相同工具同参数：Run 失败、原因带 NO_PROGRESS 前缀、审计留痕', async () => {
  const activities = [toolCall('{"path":"a.csv"}', 1), toolCall('{"path":"a.csv"}', 2), toolCall('{"path":"a.csv"}', 3)];
  const { root, service } = await setup(activities);
  try {
    const runId = await runOnce(service);
    const record = service.getRun(runId, operator);
    assert.equal(record.snapshot.state, 'FAILED');
    assert.match(record.snapshot.reason ?? '', /^NO_PROGRESS:/);
    const actions = service.audit(0, 100, operator).items.map((entry) => entry.action);
    assert.ok(actions.includes('RUN_NO_PROGRESS_STOPPED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('连续两次相同工具同参数：不熔断，Run 仍在运行', async () => {
  const activities = [toolCall('{"path":"a.csv"}', 1), toolCall('{"path":"a.csv"}', 2)];
  const { root, service } = await setup(activities);
  try {
    const runId = await runOnce(service);
    const record = service.getRun(runId, operator);
    assert.equal(record.snapshot.state, 'RUNNING');
    const actions = service.audit(0, 100, operator).items.map((entry) => entry.action);
    assert.ok(!actions.includes('RUN_NO_PROGRESS_STOPPED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('中间夹一条不同参数：重复计数被打断，不熔断', async () => {
  const activities = [
    toolCall('{"path":"a.csv"}', 1),
    toolCall('{"path":"a.csv"}', 2),
    toolCall('{"path":"b.csv"}', 3),
    toolCall('{"path":"a.csv"}', 4),
    toolCall('{"path":"a.csv"}', 5),
  ];
  const { root, service } = await setup(activities);
  try {
    const runId = await runOnce(service);
    const record = service.getRun(runId, operator);
    assert.equal(record.snapshot.state, 'RUNNING');
    const actions = service.audit(0, 100, operator).items.map((entry) => entry.action);
    assert.ok(!actions.includes('RUN_NO_PROGRESS_STOPPED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('重复的 tool-result 五次：不参与计数，不熔断', async () => {
  const activities = [toolResult(1), toolResult(2), toolResult(3), toolResult(4), toolResult(5)];
  const { root, service } = await setup(activities);
  try {
    const runId = await runOnce(service);
    const record = service.getRun(runId, operator);
    assert.equal(record.snapshot.state, 'RUNNING');
    const actions = service.audit(0, 100, operator).items.map((entry) => entry.action);
    assert.ok(!actions.includes('RUN_NO_PROGRESS_STOPPED'));
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

/** WP-C：学习个案自动复盘任务编排合同。stub 端口镜像 run-binding-delivery 模式——
 *  不连真库、不调真模型，派发经注入端口捕获，验证去重/重试退避/死信/组织预算/递归护栏
 *  与 per-run patch（reviewTools=true）形状。全部合成夹具。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createKnowledgeReviewJob,
  reviewCaseArtifact,
  reviewLaunchIdsOf,
  type KnowledgeReviewDispatchPort,
  type KnowledgeReviewJobConfig,
  type ReviewCaseRef,
  type ReviewCaseStatus,
  type ReviewDispatchHandle,
  type ReviewDispatchRequest,
  type ReviewRestoredRun,
} from '../src/learning/review-job.js';
import type { RunState } from '@ec-clinical/platform-runtime';
import type { RunRecord } from '../src/store.js';

const caseRef = (caseId: string, over: Partial<ReviewCaseRef> = {}): ReviewCaseRef => ({
  caseId,
  pluginId: 'dm-dvp',
  orgId: 'org-a',
  region: 'test',
  projectId: 'proj-1',
  sourceEvent: { eventId: `${caseId}:terminal`, kind: 'run.failed', runId: `run-src-${caseId}` },
  ...over,
});

interface Harness {
  job: ReturnType<typeof createKnowledgeReviewJob>;
  requests: ReviewDispatchRequest[];
  /** 按调用次序推入结局句柄；未推入的派发不追踪结局。 */
  outcomes: Array<ReviewDispatchHandle | Error>;
  now: () => number;
  setTime: (t: number) => void;
  dispatchCalls: () => number;
}

/** 重建结算回归的额外端口（全 fake，不连真库）：restoredRun 回查 / runState 权威状态 /
 *  caseStatus 个案终态。缺席键 = 端口未接线（覆盖保守退化路径）。 */
const harness = (
  config: KnowledgeReviewJobConfig,
  pending: ReviewCaseRef[] = [],
  extra: {
    runState?: (runId: string) => RunState | undefined;
    caseStatus?: (caseId: string, caseRef: ReviewCaseRef) => Promise<ReviewCaseStatus | undefined>;
    restoredRun?: (launchId: string) => ReviewRestoredRun | undefined;
  } = {},
): Harness => {
  let time = 1_000_000;
  const requests: ReviewDispatchRequest[] = [];
  const outcomes: Array<ReviewDispatchHandle | Error> = [];
  const dispatchRun: KnowledgeReviewDispatchPort = async (request) => {
    requests.push(request);
    const next = outcomes.shift();
    if (next instanceof Error) throw next;
    return next ?? {};
  };
  const job = createKnowledgeReviewJob({
    access: { pendingCases: async (limit) => pending.slice(0, limit) },
    dispatchRun,
    ...extra,
    now: () => time,
    config,
  });
  return { job, requests, outcomes, now: () => time, setTime: (t) => { time = t; }, dispatchCalls: () => requests.length };
};

const settled = async () => { await new Promise((resolve) => setImmediate(resolve)); await new Promise((resolve) => setImmediate(resolve)); };

test('个案开启事件→恰好一次派发，patch 含 reviewTools=true 且指向知识 bundle；上下文文件落盘封闭形状', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kreview-job-'));
  try {
    const h = harness({ enabled: true, contextDirectory: root });
    const result = await h.job.handleCaseOpened(caseRef('case-1'));
    assert.deepEqual(result, { dispatched: 1 });
    await settled();
    assert.equal(h.dispatchCalls(), 1, '恰好一次派发');
    const request = h.requests[0];
    assert.equal(request.launchId, 'kreview:case-1:1', 'launchId 约定 kreview:<caseId>:<attempt>');
    assert.ok(request.patchYaml.includes('- id: ec-platform-knowledge'), 'patch 指向 worker profile 中真实存在的知识 bundle');
    assert.ok(request.patchYaml.includes('reviewTools: true'), 'patch 开复盘工具面');
    assert.ok(!request.patchYaml.includes('caseContextFile'), 'bundle 配置键封闭，路径不进 patch');
    assert.equal(request.contextFile.caseId, 'case-1');
    assert.equal(request.contextFile.schemaVersion, 1);
    assert.equal(request.contextFile.sourceEvent?.runId, 'run-src-case-1');
    const persisted = JSON.parse(await readFile(request.contextPath, 'utf8'));
    assert.equal(persisted.caseId, 'case-1', '上下文文件按 contextDirectory 落盘');
    const stats = h.job.stats();
    assert.equal(stats.dispatched, 1);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('同 caseId 重复事件→不重复派发；不同个案照常派发', async () => {
  const h = harness({ enabled: true });
  await h.job.handleCaseOpened(caseRef('case-1'));
  const repeat = await h.job.handleCaseOpened(caseRef('case-1'));
  assert.deepEqual(repeat, { dispatched: 0 }, '重复事件零派发');
  await h.job.handleCaseOpened(caseRef('case-2'));
  await settled();
  assert.equal(h.dispatchCalls(), 2, '每个 caseId 恰好一次');
  assert.equal(h.job.stats().deduped, 1);
});

test('派发失败→按 retryBaseMs 指数退避重试，超 maxAttemptsPerCase 转死信', async () => {
  const h = harness({ enabled: true, maxAttemptsPerCase: 2, retryBaseMs: 100 });
  h.outcomes.push(new Error('runner down'), new Error('runner down'));
  await h.job.handleCaseOpened(caseRef('case-1'));
  assert.equal(h.dispatchCalls(), 1, '首次派发失败');
  assert.equal(h.job.stats().retry_scheduled, 1);
  // 退避期内 poll 不重试（now 未到 nextAttemptAt）。
  const early = await h.job.poll();
  assert.equal(early.dispatched, 0);
  assert.equal(h.dispatchCalls(), 1);
  // 推进过退避窗口后 poll 重试；第二次失败即达上限转死信。
  h.setTime(h.now() + 150);
  const pumped = await h.job.poll();
  assert.equal(pumped.dispatched, 0);
  assert.equal(h.dispatchCalls(), 2, '退避到期后重试一次');
  assert.equal(h.job.stats().dead_lettered, 1);
  // 死信后不再派发（终态占用去重键）。
  const after = await h.job.poll();
  assert.equal(after.dispatched, 0);
  assert.equal(h.dispatchCalls(), 2);
});

test('递归护栏：复盘运行自身的失败来源（按派发 runId 识别）不再触发新复盘', async () => {
  const h = harness({ enabled: true });
  const outcome = Promise.resolve({ ok: false });
  h.outcomes.push({ runId: 'run-kreview-1', outcome });
  await h.job.handleCaseOpened(caseRef('case-1'));
  await outcome;
  await settled();
  // 复盘运行失败 → 投影开出新个案，sourceEvent.runId 指向复盘运行本身。
  const recursion = await h.job.handleCaseOpened(
    caseRef('case-2', { sourceEvent: { eventId: 'run-kreview-1:terminal', kind: 'run.failed', runId: 'run-kreview-1' } }),
  );
  assert.deepEqual(recursion, { dispatched: 0 }, '递归个案零派发');
  assert.equal(h.dispatchCalls(), 1);
  assert.equal(h.job.stats().recursion_blocked, 1);
});

test('组织预算：同 org 在飞达上限时暂存不派发，结局结算释放预算后补派', async () => {
  const h = harness({ enabled: true, maxConcurrentPerOrg: 1 });
  // 结局手动结算：预算释放前第二个个案必须保持暂存（立即可解析的结局会抢先释放预算）。
  let resolveOutcome!: (value: { ok: boolean }) => void;
  const outcome = new Promise<{ ok: boolean }>((resolve) => { resolveOutcome = resolve; });
  h.outcomes.push({ runId: 'run-kreview-1', outcome });
  await h.job.handleCaseOpened(caseRef('case-1'));
  assert.equal(h.dispatchCalls(), 1);
  await h.job.handleCaseOpened(caseRef('case-2'));
  await settled();
  assert.equal(h.dispatchCalls(), 1, '预算占满：第二个暂存不派发');
  assert.equal(h.job.stats().budget_deferred >= 1, true);
  // 结局结算释放预算，poll 补派暂存个案。
  resolveOutcome({ ok: true });
  await outcome;
  await settled();
  const pumped = await h.job.poll();
  assert.equal(pumped.dispatched, 1);
  assert.equal(h.dispatchCalls(), 2);
  assert.equal(h.requests[1].launchId, 'kreview:case-2:1');
});

test('enabled=false 完全不派发；poll 拉取失败记账不外抛；restoreLaunches 按标记重建去重', async () => {
  const off = harness({ enabled: false }, [caseRef('case-1')]);
  assert.deepEqual(await off.job.handleCaseOpened(caseRef('case-1')), { dispatched: 0 });
  assert.deepEqual(await off.job.poll(), { scanned: 0, dispatched: 0 });
  assert.equal(off.dispatchCalls(), 0, '关闭态零派发');
  assert.equal(off.job.stats().skipped_disabled, 2);

  // 轮询来源读取失败：记账返回零扫描，不外抛（拍内失败按既有方式不阻断调度）。
  const failing = createKnowledgeReviewJob({
    access: { pendingCases: async () => { throw new Error('knowledge service unavailable'); } },
    dispatchRun: async () => ({}),
    config: { enabled: true },
  });
  assert.deepEqual(await failing.poll(), { scanned: 0, dispatched: 0 });
  assert.equal(failing.stats().poll_failed, 1);

  // 启动重建：按既有派发标记恢复 registry，同个案事件不再派发；形状不符的标记如实跳过。
  const h = harness({ enabled: true });
  h.job.restoreLaunches(['kreview:case-9:2', 'not-a-review-mark']);
  const repeat = await h.job.handleCaseOpened(caseRef('case-9'));
  assert.deepEqual(repeat, { dispatched: 0 }, '重建后的个案不再派发');
  await h.job.handleCaseOpened(caseRef('case-10'));
  assert.equal(h.dispatchCalls(), 1, '标记外的个案照常派发');
});

test('启动重建保存权威 runId：SUCCEEDED 且 caseStatus 确认才 done；确认后 done 仍占去重键', async () => {
  const h = harness({ enabled: true }, [], {
    restoredRun: (launchId) => (launchId === 'kreview:case-1:2' ? { runId: 'run-r1', caseRef: caseRef('case-1') } : undefined),
    runState: (runId) => (runId === 'run-r1' ? 'SUCCEEDED' : undefined),
    caseStatus: async () => 'PROPOSED',
  });
  h.job.restoreLaunches(['kreview:case-1:2']);
  assert.equal(h.job.stats().restored, 1);
  assert.equal(h.job.stats().restore_backlog, 1, '结算前按 watching 计积压');
  const settledPoll = await h.job.poll();
  assert.equal(settledPoll.dispatched, 0, '结算拍不派发（不盲重派）');
  assert.equal(h.job.stats().restore_completed, 1, '个案确认后承认 done');
  assert.equal(h.job.stats().restore_backlog, 0, '结算后清积压');
  assert.equal((await h.job.handleCaseOpened(caseRef('case-1'))).dispatched, 0, 'done 终态继续占去重键');
  // 权威 runId 已登记递归护栏：来源指向重建运行的新个案不再续派。
  const recursion = await h.job.handleCaseOpened(
    caseRef('case-2', { sourceEvent: { eventId: 'run-r1:terminal', kind: 'run.failed', runId: 'run-r1' } }),
  );
  assert.deepEqual(recursion, { dispatched: 0 });
  assert.equal(h.job.stats().recursion_blocked, 1);
});

test('SUCCEEDED 但个案仍 PENDING / 查无 / 查询失败 / 确认端口缺席 → 不 done，按未确认落 failed', async () => {
  const scenarios: Array<[string, ((caseId: string) => Promise<ReviewCaseStatus | undefined>)?]> = [
    ['still_pending', async () => 'PENDING'],
    ['not_found', async () => undefined],
    ['query_failed', async () => { throw new Error('knowledge down'); }],
    ['port_absent'],
  ];
  for (const [name, caseStatus] of scenarios) {
    const h = harness({ enabled: true }, [], {
      restoredRun: () => ({ runId: 'run-r2', caseRef: caseRef('case-1') }),
      runState: () => 'SUCCEEDED',
      ...(caseStatus !== undefined ? { caseStatus } : {}),
    });
    h.job.restoreLaunches(['kreview:case-1:2']);
    await h.job.poll();
    assert.equal(h.job.stats().restore_completed, undefined, `${name}: 不宣称成功`);
    assert.equal(h.job.stats().restore_unconfirmed, 1, `${name}: 按未确认结算`);
    assert.equal(h.job.stats().restore_backlog, 0, `${name}: 已离开积压`);
    assert.equal(h.dispatchCalls(), 0, `${name}: 未确认不重派`);
    assert.equal((await h.job.handleCaseOpened(caseRef('case-1'))).dispatched, 0, `${name}: failed 占去重键`);
  }
});

test('权威 FAILED/CANCELLED 沿现有限次退避重试：到期重派 attempt+1，超限转死信', async () => {
  const h = harness({ enabled: true, maxAttemptsPerCase: 3, retryBaseMs: 100 }, [], {
    restoredRun: () => ({ runId: 'run-r3', caseRef: caseRef('case-1') }),
    runState: () => 'FAILED',
  });
  h.job.restoreLaunches(['kreview:case-1:2']);
  await h.job.poll();
  assert.equal(h.job.stats().restore_retry_scheduled, 1);
  assert.equal(h.dispatchCalls(), 0, '退避期内不重派');
  h.setTime(h.now() + 250); // 退避 = retryBaseMs * 2^(attempt-1) = 100 * 2^1 = 200ms
  const pumped = await h.job.poll();
  assert.equal(pumped.dispatched, 1, '退避到期重派');
  assert.equal(h.requests[0].launchId, 'kreview:case-1:3', 'attempt 沿派发标记递增');
  // 超限：重建标记已是第 3 次（上限 3）→ 权威终态失败直接死信，不再派发。
  const h2 = harness({ enabled: true, maxAttemptsPerCase: 3, retryBaseMs: 100 }, [], {
    restoredRun: () => ({ runId: 'run-r4', caseRef: caseRef('case-9') }),
    runState: () => 'CANCELLED',
  });
  h2.job.restoreLaunches(['kreview:case-9:3']);
  await h2.job.poll();
  assert.equal(h2.job.stats().restore_dead_lettered, 1);
  assert.equal(h2.dispatchCalls(), 0, '超限不重派');
  assert.equal(h2.job.stats().restore_backlog, 0);
  const after = await h2.job.poll();
  assert.equal(after.dispatched, 0, '死信终态持续占去重键');
});

test('UNKNOWN/在飞/权威证据缺失保守等待：不重派、不结算、持续计积压', async () => {
  for (const state of ['UNKNOWN', 'RUNNING', 'QUEUED'] as const) {
    const h = harness({ enabled: true }, [], {
      restoredRun: () => ({ runId: 'run-r5', caseRef: caseRef('case-1') }),
      runState: () => state,
    });
    h.job.restoreLaunches(['kreview:case-1:2']);
    await h.job.poll();
    await h.job.poll();
    assert.equal(h.job.stats().restore_backlog, 1, `${state}: 持续计积压`);
    assert.equal(h.dispatchCalls(), 0, `${state}: 在飞绝不重派`);
    assert.equal(h.job.stats().restore_completed, undefined);
    assert.equal(h.job.stats().restore_unconfirmed, undefined);
    assert.equal(h.job.stats().restore_retry_scheduled, undefined);
  }
  // 权威状态读取抛错：同样保守等待，只记账。
  const h = harness({ enabled: true }, [], {
    restoredRun: () => ({ runId: 'run-r6', caseRef: caseRef('case-1') }),
    runState: () => { throw new Error('store unavailable'); },
  });
  h.job.restoreLaunches(['kreview:case-1:2']);
  await h.job.poll();
  assert.equal(h.job.stats().restore_probe_failed, 1);
  assert.equal(h.job.stats().restore_backlog, 1);
  assert.equal(h.dispatchCalls(), 0);
  // 回查接线缺席：维持既有 failed 占位（只防重派），不计积压。
  const legacy = harness({ enabled: true });
  legacy.job.restoreLaunches(['kreview:case-3:1']);
  assert.equal(legacy.job.stats().restore_backlog, 0);
  assert.equal(legacy.job.stats().restored, 1);
  assert.equal((await legacy.job.handleCaseOpened(caseRef('case-3'))).dispatched, 0, '占位仍防重派');
});

test('reviewCaseArtifact：封闭形状工件 + patch 目标固定；未声明 region/project 的个案如实省略字段', () => {
  const artifact = reviewCaseArtifact(caseRef('case-1'), '2026-12-13T00:00:00.000Z');
  assert.equal(artifact.file.pluginId, 'dm-dvp');
  assert.equal(artifact.file.orgId, 'org-a');
  assert.equal(artifact.patchYaml, '- id: ec-platform-knowledge\n  config:\n    reviewTools: true\n');
  const minimal = reviewCaseArtifact({ caseId: 'c2', pluginId: 'p', orgId: '' }, 't');
  assert.equal('region' in minimal.file, false);
  assert.equal('projectId' in minimal.file, false);
  assert.equal('sourceEvent' in minimal.file, false);
});

test('reviewLaunchIdsOf：只收在飞复盘 Run 的派发标记；终态/非复盘 kind/形状不符如实跳过', () => {
  // 最小 RunRecord 桩：reviewLaunchIdsOf 只读 snapshot.state / snapshot.launchId / input。
  const runOf = (state: string, input: unknown, snapshotLaunchId?: string): RunRecord =>
    ({
      runId: 'run-x',
      workId: null,
      appId: 'kn-review',
      appVersion: '1.0.0',
      releaseDigest: 'd'.repeat(64),
      planDigest: 'd'.repeat(64),
      inputDigest: 'd'.repeat(64),
      input,
      model: null,
      dispatchedThrough: null,
      result: null,
      snapshot: {
        runId: 'run-x',
        state,
        revision: 1,
        cancelRequested: false,
        fencingToken: 1,
        ...(snapshotLaunchId !== undefined ? { launchId: snapshotLaunchId } : {}),
      },
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:00.000Z',
    }) as unknown as RunRecord;
  const launches = reviewLaunchIdsOf([
    runOf('QUEUED', { kind: 'knowledge-review', schemaVersion: 1, launchId: 'kreview:case-1:1' }),
    runOf('RUNNING', { kind: 'knowledge-review', launchId: 'kreview:case-1:1' }, 'ignored'), // 同标记去重
    runOf('STARTING', { kind: 'knowledge-review' }, 'kreview:case-2:2'), // input 缺 launchId 回落 snapshot
    runOf('UNKNOWN', { kind: 'knowledge-review', launchId: 'kreview:case-3:1' }), // 证据缺失按在飞保守回灌
    runOf('SUCCEEDED', { kind: 'knowledge-review', launchId: 'kreview:case-4:1' }), // 终态不占去重键
    runOf('FAILED', { kind: 'knowledge-review', launchId: 'kreview:case-5:1' }),
    runOf('CANCELLED', { kind: 'knowledge-review', launchId: 'kreview:case-6:1' }),
    runOf('QUEUED', { kind: 'other', launchId: 'kreview:case-7:1' }), // 非本编排派出的 Run
    runOf('QUEUED', { kind: 'knowledge-review', launchId: 'not-a-mark' }), // 形状不符如实跳过
    runOf('QUEUED', { kind: 'knowledge-review', launchId: 'kreview:a:b:c' }),
    runOf('QUEUED', { kind: 'knowledge-review', launchId: '' }), // 空串回落 snapshot（无）→ 跳过
  ]);
  assert.deepEqual(launches.sort(), ['kreview:case-1:1', 'kreview:case-2:2', 'kreview:case-3:1']);
});

/** 系统 AI 知识库经验自动沉淀（knowledge.curate）任务编排合同。stub 端口镜像
 *  knowledge-review-job 模式——不连真库、不调真模型，派发经注入端口捕获，验证去重/重试退避/
 *  死信/组织预算/递归护栏、launchId/context 文件形状与 patch 契约串。全部合成夹具。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createKnowledgeCurationJob,
  curationCaseArtifact,
  curationLaunchIdsOf,
  type CurationCaseRef,
  type CurationCaseStatus,
  type CurationDispatchHandle,
  type CurationDispatchRequest,
  type CurationRestoredRun,
  type KnowledgeCurationDispatchPort,
  type KnowledgeCurationJobConfig,
} from '../src/learning/knowledge-curation-job.js';
import {
  KNOWLEDGE_CURATION_PATCH_YAML,
  KNOWLEDGE_CURATION_SCENARIO,
  KNOWLEDGE_CURATION_SCENARIO_ID,
} from '../src/scenarios/knowledge-curation.js';
import { KNOWLEDGE_REVIEW_PATCH_YAML } from '../src/scenarios/knowledge-review.js';
import type { RunState } from '@ec-clinical/platform-runtime';
import type { RunRecord } from '../src/store.js';

const caseRef = (caseId: string, over: Partial<CurationCaseRef> = {}): CurationCaseRef => ({
  caseId,
  pluginId: 'dm-dvp',
  orgId: 'org-a',
  region: 'test',
  projectId: 'proj-1',
  sourceEvent: { eventId: `${caseId}:terminal`, kind: 'run.failed', runId: `run-src-${caseId}` },
  ...over,
});

const harness = (
  config: KnowledgeCurationJobConfig,
  pending: CurationCaseRef[] = [],
  extra: {
    runState?: (runId: string) => RunState | undefined;
    caseStatus?: (caseId: string, caseRef: CurationCaseRef) => Promise<CurationCaseStatus | undefined>;
    restoredRun?: (launchId: string) => CurationRestoredRun | undefined;
  } = {},
) => {
  let time = 1_000_000;
  const requests: CurationDispatchRequest[] = [];
  const outcomes: Array<CurationDispatchHandle | Error> = [];
  const dispatchRun: KnowledgeCurationDispatchPort = async (request) => {
    requests.push(request);
    const next = outcomes.shift();
    if (next instanceof Error) throw next;
    return next ?? {};
  };
  const job = createKnowledgeCurationJob({
    access: { pendingCases: async (limit) => pending.slice(0, limit) },
    dispatchRun,
    ...extra,
    now: () => time,
    config,
  });
  return { job, requests, outcomes, now: () => time, setTime: (t: number) => { time = t; } };
};

const settled = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

test('场景资产：knowledge.curate 声明单直达队形与 platform.knowledge-engineer；patch 与 review 逐字同形', () => {
  assert.equal(KNOWLEDGE_CURATION_SCENARIO.id, KNOWLEDGE_CURATION_SCENARIO_ID);
  assert.equal(KNOWLEDGE_CURATION_SCENARIO.id, 'knowledge.curate');
  assert.deepEqual(KNOWLEDGE_CURATION_SCENARIO.apps, ['ec.platform.knowledge-curation']);
  assert.deepEqual(KNOWLEDGE_CURATION_SCENARIO.inputArtifacts, []);
  assert.deepEqual(KNOWLEDGE_CURATION_SCENARIO.deliverables, ['knowledge.curation.conclusion']);
  assert.equal(KNOWLEDGE_CURATION_SCENARIO.defaultFormation, 'single-direct');
  assert.deepEqual(KNOWLEDGE_CURATION_SCENARIO.requiredRoles, ['platform.knowledge-engineer']);
  assert.deepEqual(KNOWLEDGE_CURATION_SCENARIO.allowedRoles, ['platform.knowledge-engineer']);
  assert.equal(KNOWLEDGE_CURATION_SCENARIO.riskLevel, 'standard');
  assert.equal(KNOWLEDGE_CURATION_SCENARIO.defaultAutonomy, 'A1');
  assert.equal(KNOWLEDGE_CURATION_SCENARIO.verification.status, 'pending');
  assert.equal(KNOWLEDGE_CURATION_PATCH_YAML, KNOWLEDGE_REVIEW_PATCH_YAML, 'patch 契约串与 review 逐字一致');
  const ref = caseRef('case-x');
  assert.equal(curationCaseArtifact(ref, '2026-12-21T00:00:00.000Z').patchYaml, KNOWLEDGE_CURATION_PATCH_YAML);
});

test('个案开启事件→恰好一次派发，launchId kcurate:<caseId>:<attempt>，上下文文件 kcurate-case-<caseId>.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kcurate-job-'));
  try {
    const h = harness({ enabled: true, contextDirectory: root });
    const result = await h.job.handleCaseOpened(caseRef('case-1'));
    assert.deepEqual(result, { dispatched: 1 });
    await settled();
    assert.equal(h.requests.length, 1, '恰好一次派发');
    const request = h.requests[0];
    assert.equal(request.launchId, 'kcurate:case-1:1', 'launchId 约定 kcurate:<caseId>:<attempt>');
    assert.equal(request.patchYaml, KNOWLEDGE_CURATION_PATCH_YAML, 'patch 为封闭 reviewTools=true 契约串');
    assert.ok(request.patchYaml.includes('- id: ec-platform-knowledge'));
    assert.ok(request.patchYaml.includes('reviewTools: true'));
    assert.ok(!request.patchYaml.includes('caseContextFile'), 'bundle 配置键封闭，路径不进 patch');
    assert.equal(request.contextFile.caseId, 'case-1');
    assert.equal(request.contextFile.schemaVersion, 1);
    assert.equal(request.contextFile.sourceEvent?.runId, 'run-src-case-1');
    assert.ok(request.contextPath.endsWith(`kcurate-case-case-1.json`), `上下文文件名按约定：${request.contextPath}`);
    const persisted = JSON.parse(await readFile(request.contextPath, 'utf8'));
    assert.equal(persisted.caseId, 'case-1', '上下文文件按 contextDirectory 落盘');
    assert.equal(h.job.stats().dispatched, 1);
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
  assert.equal(h.requests.length, 2, '每个 caseId 恰好一次');
  assert.equal(h.job.stats().deduped, 1);
});

test('派发失败→按 retryBaseMs 指数退避重试，超 maxAttemptsPerCase 转死信', async () => {
  const h = harness({ enabled: true, maxAttemptsPerCase: 2, retryBaseMs: 100 });
  h.outcomes.push(new Error('runner down'), new Error('runner down'));
  await h.job.handleCaseOpened(caseRef('case-1'));
  assert.equal(h.requests.length, 1, '首次派发失败');
  assert.equal(h.job.stats().retry_scheduled, 1);
  const early = await h.job.poll();
  assert.equal(early.dispatched, 0);
  assert.equal(h.requests.length, 1, '退避期内 poll 不重试');
  h.setTime(h.now() + 150);
  const pumped = await h.job.poll();
  assert.equal(pumped.dispatched, 0);
  assert.equal(h.requests.length, 2, '退避到期后重试一次');
  assert.equal(h.requests[1].launchId, 'kcurate:case-1:2', 'attempt 递增');
  assert.equal(h.job.stats().dead_lettered, 1);
  const after = await h.job.poll();
  assert.equal(after.dispatched, 0);
  assert.equal(h.requests.length, 2, '死信后不再派发');
});

test('递归护栏：curation 运行自身的失败来源（按派发 runId 识别）不再触发新 curation', async () => {
  const h = harness({ enabled: true });
  const outcome = Promise.resolve({ ok: false });
  h.outcomes.push({ runId: 'run-kcurate-1', outcome });
  await h.job.handleCaseOpened(caseRef('case-1'));
  await outcome;
  await settled();
  const recursion = await h.job.handleCaseOpened(
    caseRef('case-derived', { sourceEvent: { eventId: 'derived', kind: 'run.failed', runId: 'run-kcurate-1' } }),
  );
  assert.deepEqual(recursion, { dispatched: 0 });
  assert.equal(h.job.stats().recursion_blocked, 1);
  assert.equal(h.requests.length, 1);
});

test('组织预算：同 org 在飞达上限时暂存不派发，释放后 poll 续派', async () => {
  const h = harness({ enabled: true, maxConcurrentPerOrg: 1 });
  let release!: (value: { ok: boolean }) => void;
  const outcome = new Promise<{ ok: boolean }>((resolve) => { release = resolve; });
  h.outcomes.push({ runId: 'run-kcurate-budget-1', outcome });
  await h.job.handleCaseOpened(caseRef('case-1'));
  const deferred = await h.job.handleCaseOpened(caseRef('case-2'));
  assert.deepEqual(deferred, { dispatched: 0 }, '组织预算占满暂存');
  assert.equal(h.job.stats().budget_deferred, 1);
  release({ ok: true });
  await settled();
  assert.equal(h.job.stats().completed, 1);
  const pumped = await h.job.poll();
  assert.equal(pumped.dispatched, 1, '预算释放后 poll 续派暂存个案');
  assert.equal(h.requests[1].launchId, 'kcurate:case-2:1');
});

test('默认关闭：handleCaseOpened 与 poll 均如实零派发', async () => {
  const h = harness({ enabled: false });
  assert.deepEqual(await h.job.handleCaseOpened(caseRef('case-1')), { dispatched: 0 });
  assert.deepEqual(await h.job.poll(), { scanned: 0, dispatched: 0 });
  assert.equal(h.requests.length, 0);
  assert.equal(h.job.stats().skipped_disabled, 2);
});

test('启动重建：restoreLaunches 解析 kcurate 标记，权威回查升级 watching 并按终态结算', async () => {
  let state: RunState | undefined = 'SUCCEEDED';
  let status: CurationCaseStatus | undefined = 'PROPOSED';
  const h = harness({ enabled: true }, [], {
    runState: () => state,
    caseStatus: async () => status,
    restoredRun: (launchId) => launchId === 'kcurate:case-9:2'
      ? { runId: 'run-restored-9', caseRef: caseRef('case-9') }
      : undefined,
  });
  h.job.restoreLaunches(['kcurate:case-9:2', 'kreview:case-x:1', 'not-a-mark']);
  assert.equal(h.job.stats().restored, 1, '只认 kcurate 形状，形状不符跳过');
  assert.equal(h.job.stats().restore_backlog, 1, '权威回查命中升级 watching');
  const polled = await h.job.poll();
  assert.equal(polled.dispatched, 0);
  assert.equal(h.job.stats().restore_completed, 1, 'SUCCEEDED + 个案离开 PENDING → done');
  assert.equal(h.job.stats().restore_backlog, 0);
  // 重复打开同 case 不再派发（终态占用去重键）。
  assert.deepEqual(await h.job.handleCaseOpened(caseRef('case-9')), { dispatched: 0 });
  // 个案仍 PENDING 时不宣称成功。
  status = 'PENDING';
  state = 'SUCCEEDED';
  const h2 = harness({ enabled: true }, [], {
    runState: () => state,
    caseStatus: async () => status,
    restoredRun: () => ({ runId: 'run-restored-10', caseRef: caseRef('case-10') }),
  });
  h2.job.restoreLaunches(['kcurate:case-10:1']);
  await h2.job.poll();
  assert.equal(h2.job.stats().restore_unconfirmed, 1, '个案仍 PENDING 按未确认结算');
});

test('结局失败不再滞留 failed：转退避重试新键，超上限转死信', async () => {
  const h = harness({ enabled: true, maxAttemptsPerCase: 2, retryBaseMs: 100 });
  h.outcomes.push(
    { runId: 'run-kcurate-o1', outcome: Promise.resolve({ ok: false }) },
    { runId: 'run-kcurate-o2', outcome: Promise.resolve({ ok: false }) },
  );
  await h.job.handleCaseOpened(caseRef('case-1'));
  await settled();
  assert.equal(h.job.stats().run_failed, 1);
  assert.equal(h.job.stats().retry_scheduled, 1, '结局失败转退避重试（不滞留 failed）');
  h.setTime(h.now() + 150);
  const pumped = await h.job.poll();
  assert.equal(pumped.dispatched, 1);
  assert.equal(h.requests[1].launchId, 'kcurate:case-1:2', '重试键 attempt+1 新键');
  await settled();
  assert.equal(h.job.stats().dead_lettered, 1, '结局失败超上限转死信');
  const after = await h.job.poll();
  assert.equal(after.dispatched, 0);
  assert.equal(h.requests.length, 2, '死信后不再派发');
});

test('run 终态 FAILED 但个案已处置（PROPOSED）→ 按 done 收口，不重试不死信', async () => {
  const h = harness({ enabled: true, maxAttemptsPerCase: 1, retryBaseMs: 100 }, [], {
    caseStatus: async () => 'PROPOSED',
  });
  h.outcomes.push({ runId: 'run-kcurate-settled-1', outcome: Promise.resolve({ ok: false }) });
  await h.job.handleCaseOpened(caseRef('case-1'));
  await settled();
  assert.equal(h.job.stats().run_failed, 1);
  assert.equal(h.job.stats().outcome_case_settled, 1, '个案离开 PENDING 按 done 收口（终态被误杀不重放）');
  assert.equal(h.job.stats().retry_scheduled, undefined, '不重试');
  assert.equal(h.job.stats().dead_lettered, undefined, '不置死信');
  h.setTime(h.now() + 10_000);
  const after = await h.job.poll();
  assert.equal(after.dispatched, 0, '已收口个案不再重派');
});

test('run 终态 FAILED 且个案仍 PENDING → 按既有退避重试；探查失败也照常退避推进', async () => {
  const pending = harness({ enabled: true, retryBaseMs: 100 }, [], { caseStatus: async () => 'PENDING' });
  pending.outcomes.push({ runId: 'run-kcurate-pending-1', outcome: Promise.resolve({ ok: false }) });
  await pending.job.handleCaseOpened(caseRef('case-1'));
  await settled();
  assert.equal(pending.job.stats().retry_scheduled, 1);
  assert.equal(pending.job.stats().outcome_case_settled, undefined);

  const broken = harness({ enabled: true, retryBaseMs: 100 }, [], {
    caseStatus: async () => { throw new Error('knowledge down'); },
  });
  broken.outcomes.push({ runId: 'run-kcurate-probe-1', outcome: Promise.resolve({ ok: false }) });
  await broken.job.handleCaseOpened(caseRef('case-1'));
  await settled();
  assert.equal(broken.job.stats().outcome_case_probe_failed, 1);
  assert.equal(broken.job.stats().retry_scheduled, 1, '探查失败不吞推进');
});

test('重启撞 SUCCEEDED 未确认占键：冲突退避后以 attempt+1 新键重派，不滞留', async () => {
  const h = harness({ enabled: true, retryBaseMs: 100 });
  // 模拟重启后 attempt 归零重发 :1，撞既有 SUCCEEDED Run 的幂等键（复用分支判未确认不复用）。
  h.outcomes.push(new Error('RUN_IDEMPOTENCY_CONFLICT'), {});
  await h.job.handleCaseOpened(caseRef('case-1'));
  assert.equal(h.job.stats().retry_scheduled, 1, '撞键按冲突退避');
  h.setTime(h.now() + 150);
  await h.job.poll();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].launchId, 'kcurate:case-1:2', '越过占键 attempt，新键重派');
});

test('curationLaunchIdsOf：认 knowledge-curation 且 kcurate 形状的在飞与终态失败 Run；SUCCEEDED 不回灌', () => {
  const base = { snapshot: { state: 'RUNNING' } } as unknown as RunRecord;
  const runs = [
    { ...base, input: { kind: 'knowledge-curation', launchId: 'kcurate:case-1:1' } },
    { ...base, input: { kind: 'knowledge-curation', launchId: 'worker-x' } },
    { ...base, input: { kind: 'knowledge-review', launchId: 'kreview:case-1:1' } },
    { ...base, input: { kind: 'knowledge-curation' }, snapshot: { state: 'RUNNING', launchId: 'kcurate:case-2:2' } },
    { ...base, input: { kind: 'knowledge-curation', launchId: 'kcurate:case-3:1' }, snapshot: { state: 'SUCCEEDED' } },
    { ...base, input: { kind: 'knowledge-curation', launchId: 'kcurate:case-4:3' }, snapshot: { state: 'FAILED' } },
    { ...base, input: { kind: 'knowledge-curation', launchId: 'kcurate:case-5:1' }, snapshot: { state: 'CANCELLED' } },
  ] as unknown as RunRecord[];
  assert.deepEqual(curationLaunchIdsOf(runs), [
    'kcurate:case-1:1',
    'kcurate:case-2:2',
    'kcurate:case-4:3',
    'kcurate:case-5:1',
  ]);
});

test('重启恢复：失败尝试回灌后 attempt 已达上限 → 直接死信，不重派、不撞既有 Run 幂等键', async () => {
  const h = harness({ enabled: true, maxAttemptsPerCase: 3 }, [caseRef('case-1')], {
    runState: () => 'FAILED',
    caseStatus: async () => 'PENDING',
    restoredRun: () => ({ runId: 'run-old-3', caseRef: caseRef('case-1') }),
  });
  h.job.restoreLaunches(['kcurate:case-1:3']);
  assert.equal(h.job.stats().restored, 1);
  const polled = await h.job.poll();
  assert.equal(polled.dispatched, 0, 'attempt 已达上限不再派发');
  assert.equal(h.job.stats().restore_dead_lettered, 1);
  assert.equal(h.requests.length, 0, '绝不重派旧失败尝试（不撞 RUN_IDEMPOTENCY_CONFLICT）');
  // 死信占用去重键：poll 拉到的 PENDING 个案不再重复入队。
  const again = await h.job.poll();
  assert.equal(again.dispatched, 0);
  assert.equal(h.requests.length, 0);
});

test('重启恢复：失败尝试 attempt 未达上限 → 按退避续派新键（attempt+1，不与旧键相撞）', async () => {
  const h = harness({ enabled: true, maxAttemptsPerCase: 3, retryBaseMs: 100 }, [], {
    runState: () => 'FAILED',
    caseStatus: async () => 'PENDING',
    restoredRun: () => ({ runId: 'run-old-1', caseRef: caseRef('case-1') }),
  });
  h.job.restoreLaunches(['kcurate:case-1:1']);
  await h.job.poll();
  assert.equal(h.job.stats().restore_retry_scheduled, 1);
  assert.equal(h.requests.length, 0, '退避期内不派发');
  h.setTime(h.now() + 150);
  await h.job.poll();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].launchId, 'kcurate:case-1:2', '续派用不碰撞的新 attempt 键');
});

test('重启恢复：失败尝试但个案已被处置（离开 PENDING）→ 按已结算收口，不重派', async () => {
  const h = harness({ enabled: true, maxAttemptsPerCase: 3 }, [], {
    runState: () => 'FAILED',
    caseStatus: async () => 'NO_REUSABLE',
    restoredRun: () => ({ runId: 'run-old-1', caseRef: caseRef('case-1') }),
  });
  h.job.restoreLaunches(['kcurate:case-1:1']);
  await h.job.poll();
  assert.equal(h.job.stats().restore_case_settled, 1);
  assert.equal(h.requests.length, 0, '个案已处置不再重派');
  assert.equal(h.job.stats().restore_retry_scheduled, undefined);
});

test('重启恢复：同 case 多个派发标记取最大 attempt，重试键从 max+1 起不回撞', async () => {
  const h = harness({ enabled: true, maxAttemptsPerCase: 5, retryBaseMs: 100 }, [], {
    runState: () => 'FAILED',
    caseStatus: async () => 'PENDING',
    restoredRun: (launchId) => launchId === 'kcurate:case-1:4'
      ? { runId: 'run-old-4', caseRef: caseRef('case-1') }
      : undefined,
  });
  h.job.restoreLaunches(['kcurate:case-1:1', 'kcurate:case-1:2', 'kcurate:case-1:4']);
  assert.equal(h.job.stats().restored, 1, '同 caseId 聚合为一个占位');
  await h.job.poll();
  assert.equal(h.job.stats().restore_retry_scheduled, 1);
  // attempt=4 的指数退避 = retryBaseMs * 2^3 = 800ms，快进越过它。
  h.setTime(h.now() + 900);
  await h.job.poll();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].launchId, 'kcurate:case-1:5', 'attempt 账本从最大值恢复，续派键 max+1');
});

// D26 验收（P 泳道）：outbox 对账（滞留/重复投影、只限授权主体的重放进）、候选冻结输入清单
// （可复算、无密钥）与回滚语义负测（默认指针回滚只影响新 Work，旧 Run 引用不变）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformControlService,
  type RunExecutor,
  type RunLaunch,
} from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import { PlatformStore } from '../src/store.js';
import { AuthorizationError, type Principal } from '../src/policy.js';
import { buildCandidateFreezeManifest, type CandidateFreezeInput } from '../src/workbench-deploy.js';
import { draft } from './helpers.js';
import type { RunRecord } from '../src/store.js';

const operator: Principal = { actorId: 'session:d26-outbox', kind: 'operator' };
const supervisor: Principal = { actorId: 'service:d26-outbox', kind: 'service' };

const code = (expected: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === expected;
const denied = (expected: string) => (error: unknown) =>
  error instanceof AuthorizationError && error.code === expected;

/** 只观察需要断言的冻结事实（制品摘要）；不跨包引用 runtime 内部模块。 */
interface PlanView {
  runtimeBundleDigest: string;
}

class RecordingExecutor implements RunExecutor {
  readonly kind = 'recording';
  readonly received: Array<{ run: RunRecord; plan: PlanView }> = [];
  async dispatch(input: { run: RunRecord; plan: PlanView; launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    this.received.push({ run: input.run, plan: input.plan });
    return { launchId: input.launchId ?? `launch-${this.received.length}`, fencingToken: input.fencingToken ?? this.received.length };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const catalogDraft = {
  catalogId: 'd26.catalog',
  runtimeBundleDigest: 'b'.repeat(64),
  defaultSelectionId: 'model.flash',
  entries: [{
    selectionId: 'model.flash',
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    displayName: 'DeepSeek-V4.1-Flash',
    adapter: 'dsh-llm-deepseek',
    enabled: true,
    verification: 'provider-declared',
  }],
};

test('D26/outbox: 对账列出滞留与死信，重复投影按幂等键报告；重放仅限派发授权主体', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d26-outbox-'));
  const path = join(root, 'control.sqlite');
  const executor = new RecordingExecutor();
  const service = new PlatformControlService(path, executor);
  try {
    service.registerApp(draft(), operator);
    // 滞留：创建即入队，不派发 → PENDING 且到期未派发。
    const queued = service.createRun('listing', '1.0.0', { goal: '滞留运行' }, operator, { idempotencyKey: 'idem-outbox-1' });
    const at = new Date(Date.now() + 1_000);
    const first = service.outboxReconciliation(operator, { now: at });
    assert.equal(first.window.scannedRuns, 1);
    assert.equal(first.window.messagesPerRun, 'latest-only');
    assert.equal(first.dispatch.items.length, 1);
    assert.equal(first.dispatch.items[0].runId, queued.runId);
    assert.equal(first.dispatch.items[0].state, 'PENDING');
    assert.equal(first.dispatch.items[0].overdue, true, '到期未派发被如实标为滞留');
    assert.equal(first.dispatch.overdue, 1);
    assert.equal(first.dispatch.countsScope, 'deployment');
    assert.equal(first.verdict.clean, false);
    assert.equal(first.duplicates.idempotencyKeys.length, 0, '唯一索引下无重复幂等键');
    assert.ok(first.verdict.limits.some((line) => line.includes('知识捕获 outbox 无逐行清单')), '读不到的字段如实标注');

    // 认领租约过期：另一个监督器认领后中断 → 对账可见 staleClaim，而不是假装一切正常。
    const probe = new PlatformStore(path);
    try {
      const claimed = probe.outboxClaim('other-supervisor', at.toISOString(), 1, 60_000);
      assert.equal(claimed.length, 1);
      const stillHeld = service.outboxReconciliation(operator, { now: new Date(at.getTime() + 30_000) });
      assert.equal(stillHeld.dispatch.staleClaims, 0, '租约未过期前不算中断');
      const stale = service.outboxReconciliation(operator, { now: new Date(at.getTime() + 61_000) });
      assert.equal(stale.dispatch.staleClaims, 1);
      assert.equal(stale.dispatch.items[0].claimedBy, 'other-supervisor');
    } finally {
      probe.close();
    }

    // 死信：撤权后派发 → 永久失败进入 DEAD；对账列出死信与原因。
    service.revokeApp('listing', '1.0.0', 'D26 死信演练', operator);
    const tick = await service.dispatchOutbox(supervisor, { limit: 5, now: new Date(at.getTime() + 61_000) });
    assert.equal(tick.dead, 1);
    const deadView = service.outboxReconciliation(operator, { now: new Date(at.getTime() + 62_000) });
    assert.equal(deadView.dispatch.deadLetters.length, 1);
    assert.equal(deadView.dispatch.deadLetters[0].state, 'DEAD');
    assert.match(deadView.dispatch.deadLetters[0].lastError ?? '', /APP_RELEASE_NOT_ACTIVE/);
    assert.ok(deadView.verdict.findings.some((line) => line.includes('派发死信')), '死信进入 findings');

    // 重放：操作者没有 run.dispatch → 403；监督器（服务身份）重放成功并留审计。
    assert.throws(() => service.replayDispatchDeadLetters(operator), denied('PLATFORM_AUTHORIZATION_DENIED'));
    const replayed = service.replayDispatchDeadLetters(supervisor, { limit: 50 });
    assert.deepEqual(replayed.items.map((item) => item.runId), [queued.runId]);
    assert.equal(replayed.replayed, 1);
    const resumed = service.outboxForRun(queued.runId, operator);
    assert.equal(resumed?.state, 'PENDING', '死信回到队列');
    assert.equal(resumed?.attempts, 0, '重放不烧光 attempt 预算');
    assert.ok(
      service.audit(0, 100, operator).items.some((entry) => entry.action === 'RUN_DISPATCH_REPLAYED'),
      '重放留审计',
    );
    // 第二次重放：没有 DEAD 消息可重放，如实返回零。
    assert.equal(service.replayDispatchDeadLetters(supervisor).replayed, 0);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D26/freeze: 候选冻结清单从权威记录生成、可复算、不含密钥；状态变化改变摘要', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d26-freeze-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  try {
    service.registerApp(draft(), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    service.registerModelCatalog(catalogDraft, operator);
    const app = service.getApp('listing', '1.0.0', operator);
    const catalog = service.modelCatalog(operator)!;

    const first = await service.candidateFreezeManifest(operator, { generatedAt: '2026-11-26T00:00:00.000Z' });
    assert.equal(first.schemaVersion, 'candidate-freeze/v1');
    assert.match(first.manifestDigest, /^[a-f0-9]{64}$/);
    assert.equal(first.apps.length, 1);
    assert.equal(first.apps[0].appId, 'listing');
    assert.equal(first.apps[0].releaseDigest, app.releaseDigest);
    assert.equal(first.apps[0].planDigest, app.plan.planDigest);
    assert.equal(first.apps[0].runtimeBundleDigest, 'b'.repeat(64));
    assert.deepEqual(first.defaults, [{ appId: 'listing', appVersion: '1.0.0', revision: 1 }]);
    assert.equal(first.models?.catalogId, 'd26.catalog');
    assert.equal(first.models?.catalogDigest, catalog.catalogDigest);
    assert.equal(first.models?.entries[0].selectionId, 'model.flash');
    assert.equal(first.knowledge.configured, false, '未装配知识服务时如实声明');
    assert.equal(first.excluded.revokedReleases, 0);
    // 复算：同一状态两次生成（不同时间戳）得到同一摘要与同一 canonical 字节。
    const second = await service.candidateFreezeManifest(operator, { generatedAt: '2026-11-26T06:00:00.000Z' });
    assert.equal(second.manifestDigest, first.manifestDigest);
    assert.equal(second.canonicalJson, first.canonicalJson);
    assert.notEqual(second.generatedAt, first.generatedAt, '生成时间戳不参与摘要');
    assert.equal(first.digestCovers.includes('生成时间戳'), true);

    // 状态变化（新版本登记）改变摘要：受控成分一改，候选身份就变。
    service.registerApp(draft('listing', '1.0.1'), operator);
    const third = await service.candidateFreezeManifest(operator);
    assert.notEqual(third.manifestDigest, first.manifestDigest);
    assert.deepEqual(third.apps.map((entry) => entry.appVersion), ['1.0.0', '1.0.1']);

    // 密钥守卫：任何凭据形状的键都必须被拒绝，而不是被静默丢弃。
    const base: CandidateFreezeInput = {
      apps: [], defaults: [], models: null,
      knowledge: { configured: false, pointers: [], absent: [], unavailable: [] },
      excluded: { revokedReleases: 0, note: '' },
    };
    assert.throws(
      () => buildCandidateFreezeManifest({ ...base, credential: { apiToken: 'must-not-ship' } } as never),
      code('CANDIDATE_FREEZE_SECRET_LEAK'),
    );
    assert.equal(JSON.stringify(first).includes('must-not-ship'), false);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('D26/rollback: 默认发布指针回滚只改新 Work 的路由，旧 Run 的冻结引用原样不变', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-d26-rollback-'));
  const executor = new RecordingExecutor();
  const service = new PlatformControlService(join(root, 'control.sqlite'), executor);
  try {
    service.registerApp(draft('listing', '0.9.0'), operator);
    service.registerApp(draft('listing', '1.0.0'), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const v1 = service.getApp('listing', '1.0.0', operator);
    const work = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '回滚前工作' }, operator);
    const run = service.createWorkRun(work.workId, { goal: '回滚前运行', rows: ['r1'] }, operator);
    const baselineBefore = service.inputBaselinesForWork(work.workId, 0, 10, operator).items[0];
    await service.dispatchOutbox(supervisor, { limit: 5 });
    assert.equal(service.getRun(run.runId, operator).snapshot.state, 'STARTING');
    // 冻结事实在派发后取：回滚前后应当逐项相同（快照随派发前进不算变化）。
    const before = service.getRun(run.runId, operator);

    const rolledBack = service.rollbackRelease('listing', '1.0.0', '0.9.0', 'D26 回滚演练', operator);
    assert.equal(rolledBack.current.appVersion, '0.9.0');

    // 旧 Run：发布/计划/输入摘要与快照都不变；工件引用（无封存件时为空）也不被回滚触碰。
    const after = service.getRun(run.runId, operator);
    assert.equal(after.appVersion, '1.0.0');
    assert.equal(after.releaseDigest, v1.releaseDigest);
    assert.equal(after.planDigest, v1.plan.planDigest);
    assert.equal(after.inputDigest, before.inputDigest);
    assert.deepEqual(after.input, before.input);
    assert.equal(after.snapshot.state, before.snapshot.state);
    assert.equal(after.snapshot.revision, before.snapshot.revision);
    assert.deepEqual(service.artifacts(run.runId, operator), [], '回滚不改写已封存成果（此处尚无封存件）');
    const commits = service.inputs(run.runId, 0, 10, operator);
    assert.equal(commits.total, 1);
    assert.equal(commits.items[0].contentDigest, before.inputDigest);
    const baselineAfter = service.inputBaselinesForWork(work.workId, 0, 10, operator).items[0];
    assert.deepEqual([baselineAfter.revision, baselineAfter.digest], [baselineBefore.revision, baselineBefore.digest]);

    // 已派发的旧 Run 仍绑定它自己的冻结制品：回滚后由同一执行器按原 bundle 派发/结算。
    assert.equal(executor.received.at(-1)?.run.runId, run.runId);
    assert.equal(executor.received.at(-1)?.plan.runtimeBundleDigest, 'b'.repeat(64));
    assert.equal(executor.received.at(-1)?.run.releaseDigest, v1.releaseDigest);

    // 新 Work：路由已切到 0.9.0；仍带 1.0.0 的旧表单冲突且零写入。
    const worksBefore = service.listWorks(undefined, 0, 100, operator).total;
    assert.throws(
      () => service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '旧表单' }, operator),
      code('APP_DEFAULT_RELEASE_CONFLICT'),
    );
    assert.equal(service.listWorks(undefined, 0, 100, operator).total, worksBefore);
    const fresh = service.createWork({ projectId: 'SYN-001', appId: 'listing', appVersion: '0.9.0', title: '回滚后工作' }, operator);
    assert.equal(fresh.appVersion, '0.9.0');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
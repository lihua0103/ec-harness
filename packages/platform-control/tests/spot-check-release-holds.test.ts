// A1 包裁决后的抽检挂起解除：用临时目录里的自建库跑通控制面主链——包关联样本的 ACTIVE 挂起
// 在裁决后解除并留一条操作审计，其他样本的挂起不动，未裁决不解除。夹具全部现场合成。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { PlatformStore } from '../src/store.js';
import type { PlatformPolicy, Principal } from '../src/policy.js';
import { spotCheckHoldInsert, spotCheckInsert } from '../src/autonomy/spot-check-store.js';
import { draft } from './helpers.js';

const T0 = '2026-01-01T00:00:00.000Z';
const operator: Principal = { actorId: 'dev:hold-operator', kind: 'operator' };

/** 本文件只测解除挂起接线：操作者全量放行。 */
const wiringPolicy: PlatformPolicy = {
  authorize(principal) {
    if (principal.kind === 'operator') return;
    throw new Error(`unexpected service principal ${principal.actorId}`);
  },
};

interface Ctx {
  root: string;
  service: PlatformControlService;
  store: PlatformStore;
}

const probe = (target: PlatformControlService) =>
  (target as unknown as { store: PlatformStore }).store;

/** 岗位目录：开包与裁决都要有合格处理人，本文件不测路由求解。 */
const directory = [
  { postId: 'post', holders: [operator.actorId], transitional: false },
  { postId: 'project-owner', holders: ['dev:po'], transitional: false },
  { postId: 'platform-owner', holders: ['dev:plat'], transitional: false },
];
const projectMembers = [operator.actorId, 'dev:po', 'dev:plat'];

const setup = async (): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-spot-check-release-'));
  const target = new PlatformControlService(join(root, 'control.sqlite'), null, wiringPolicy, {
    requireArtifacts: false,
  });
  target.setDecisionRouting(() => ({ directory, projectMembers, now: new Date().toISOString() }));
  return { root, service: target, store: probe(target) };
};

const teardown = async (ctx: Ctx): Promise<void> => {
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

/** 一条 PENDING 的抽检样本；默认决定包来源，供按包号找回。 */
const insertSample = (ctx: Ctx, sampleId: string, sourceKind: 'DECISION_PACKAGE' | 'DECISION_AUDIT', sourceRef: string) => {
  spotCheckInsert(ctx.store.db, {
    sampleId,
    sourceKind,
    sourceRef,
    runId: null,
    workId: null,
    action: null,
    level: sourceKind === 'DECISION_PACKAGE' ? 'A1' : 'A2',
    roleId: null,
    scenarioId: null,
    subject: `subject-${sourceRef}`,
    reason: 'RANDOM',
    sampledAt: T0,
    status: 'PENDING',
    verdictBy: null,
    verdictAt: null,
    verdictNote: null,
    planJson: null,
    appliedAt: null,
  });
};

/** 一条 ACTIVE 挂起。 */
const insertHold = (ctx: Ctx, sampleId: string, objectId: string) => {
  spotCheckHoldInsert(ctx.store.db, {
    holdId: `${sampleId}:RUN:${objectId}`,
    sampleId,
    objectKind: 'RUN',
    objectId,
    status: 'ACTIVE',
    createdAt: T0,
    releasedAt: null,
  });
};

const holdOf = (ctx: Ctx, holdId: string) => ctx.store.db
  .prepare('SELECT status, released_at FROM spot_check_holds WHERE hold_id=?')
  .get(holdId) as { status: string; released_at: string | null } | undefined;

/** 开一个与 Run 绑定、归属该包号的 A1 包。 */
const openPackage = (ctx: Ctx, packageId: string, runId: string): void => {
  ctx.service.openDecisionPackage({
    packageId,
    subject: '确认抽检样本为误判',
    scenarioId: 'default',
    evidence: [{ ref: 'run:run-1/spot-check/evidence' }],
    options: [{ id: 'approve', summary: '确认' }, { id: 'reject', summary: '撤回' }],
    recommendation: 'approve',
    counterEvidence: [{ ref: 'run:run-1/spot-check/root-cause', label: '误判根因' }],
    validUntil: new Date(Date.now() + 3_600_000).toISOString(),
    waitPolicy: { levelTimeoutSeconds: [3600, 3600, 3600], onExpiry: 'hold' },
    routing: { postId: 'post' },
    runId,
  }, operator);
};

test('A1 包裁决后解除该包关联样本的挂起，并留一条操作审计', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('hold-app'), operator);
    const run = ctx.service.createRun('hold-app', '1.0.0', { goal: '裁决解除挂起' }, operator);
    openPackage(ctx, 'pkg-hold-1', run.runId);
    insertSample(ctx, 'spot:DECISION_PACKAGE:pkg-hold-1', 'DECISION_PACKAGE', 'pkg-hold-1');
    insertSample(ctx, 'spot:DECISION_AUDIT:9', 'DECISION_AUDIT', '9');
    insertHold(ctx, 'spot:DECISION_PACKAGE:pkg-hold-1', run.runId);
    insertHold(ctx, 'spot:DECISION_AUDIT:9', 'run-other');

    ctx.service.decideDecisionPackage('pkg-hold-1', { outcome: 'approve', note: '确认误判' }, operator);

    const released = holdOf(ctx, `spot:DECISION_PACKAGE:pkg-hold-1:RUN:${run.runId}`);
    assert.equal(released?.status, 'RELEASED');
    assert.ok(released?.released_at !== null, '解除时刻应落库');
    const untouched = holdOf(ctx, 'spot:DECISION_AUDIT:9:RUN:run-other');
    assert.equal(untouched?.status, 'ACTIVE', '只解除该样本的挂起，不批量释放');

    const audits = ctx.service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'SPOT_CHECK_HOLDS_RELEASED');
    assert.equal(audits.length, 1);
    assert.equal(audits[0]!.target, 'spot:DECISION_PACKAGE:pkg-hold-1');
    assert.equal((audits[0]!.details as Record<string, unknown>).released, 1);
    assert.equal((audits[0]!.details as Record<string, unknown>).packageId, 'pkg-hold-1');
  } finally {
    await teardown(ctx);
  }
});

test('包未裁决时挂起保持 ACTIVE，也不写解除审计', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('hold-app'), operator);
    const run = ctx.service.createRun('hold-app', '1.0.0', { goal: '未裁决不解除' }, operator);
    openPackage(ctx, 'pkg-hold-2', run.runId);
    insertSample(ctx, 'spot:DECISION_PACKAGE:pkg-hold-2', 'DECISION_PACKAGE', 'pkg-hold-2');
    insertHold(ctx, 'spot:DECISION_PACKAGE:pkg-hold-2', run.runId);

    const hold = holdOf(ctx, `spot:DECISION_PACKAGE:pkg-hold-2:RUN:${run.runId}`);
    assert.equal(hold?.status, 'ACTIVE');
    assert.equal(hold?.released_at, null);
    const audits = ctx.service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'SPOT_CHECK_HOLDS_RELEASED');
    assert.equal(audits.length, 0);
  } finally {
    await teardown(ctx);
  }
});

test('包没有关联抽检样本时裁决照常成功，不写解除审计', async () => {
  const ctx = await setup();
  try {
    ctx.service.registerApp(draft('hold-app'), operator);
    const run = ctx.service.createRun('hold-app', '1.0.0', { goal: '无关联样本' }, operator);
    openPackage(ctx, 'pkg-hold-3', run.runId);
    insertSample(ctx, 'spot:DECISION_AUDIT:9', 'DECISION_AUDIT', '9');
    insertHold(ctx, 'spot:DECISION_AUDIT:9', 'run-other');

    const view = ctx.service.decideDecisionPackage('pkg-hold-3', { outcome: 'approve', note: '无关包' }, operator);
    assert.equal(view.packageId, 'pkg-hold-3');
    assert.equal(holdOf(ctx, 'spot:DECISION_AUDIT:9:RUN:run-other')?.status, 'ACTIVE');
    const audits = ctx.service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'SPOT_CHECK_HOLDS_RELEASED');
    assert.equal(audits.length, 0);
  } finally {
    await teardown(ctx);
  }
});

/** 批次 2 AUT-05：首次放宽生成待确认的决定包。
 *  只打真实服务入口：规则入 decision_policy、战绩入战绩账，申请放宽 → 包待确认 → 确认 → 再次申请
 *  返回 CONFIRMED；收紧/无战绩/无策略三条负例都如实返回状态且不开包。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import type { Principal } from '../src/policy.js';
import { decisionPolicyRulePut } from '../src/autonomy/decision-policy.js';
import { TrackRecordLedger } from '../src/autonomy/track-record-ledger.js';
import { reviewDeliverableDigest, type RunRecord } from '../src/store.js';

const operator: Principal = { actorId: 'session:aut05', kind: 'operator' };

class NoopExecutor implements RunExecutor {
  readonly kind = 'b2-aut05-noop';
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    return { launchId: input.launchId ?? 'launch-aut05', fencingToken: input.fencingToken ?? 1 };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

const thresholds = { relaxCompleted: 10, relaxCorrectedRate: 0.2, tightenCorrectedRate: 0.2 };

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'b2-aut05-'));
  const service = new PlatformControlService(
    join(root, 'control.sqlite'),
    new NoopExecutor(),
    undefined,
    { requireArtifacts: false },
  );
  // 路由来源：放宽包声明岗位 'post'，现任与项目成员都含操作者（否则内核如实给 NO_QUALIFIED_ROUTE）。
  service.setDecisionRouting(() => ({
    directory: [{ postId: 'post', holders: [operator.actorId], transitional: false }],
    projectMembers: [operator.actorId],
    now: new Date().toISOString(),
  }));
  decisionPolicyRulePut(service.database, {
    policyId: 'p-aut05-other',
    scenarioId: 'scn.aut05',
    roleId: 'role.aut05',
    action: 'other',
    level: 'A2',
    version: 1,
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  decisionPolicyRulePut(service.database, {
    policyId: 'p-aut05-other-a3',
    scenarioId: 'scn.aut05',
    roleId: 'role.aut05.a3',
    action: 'other',
    level: 'A3',
    version: 1,
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  return { root, service };
};

/** 完成数只表示执行成功。正向样本需同时存在本岗成功 Run、已封存交付物、相符独立审批。 */
function approvedSamples(service: PlatformControlService, root: string): void {
  const store = service.getStorePort();
  const ledger = new TrackRecordLedger(join(root, 'track-records.json'));
  const at = '2026-01-02T00:00:00.000Z';
  for (let index = 0; index < 20; index++) {
    const runId = 'approved-' + index;
    const digest = 'a'.repeat(64);
    const file = { name: 'rules.xlsx', bytes: 5, digest };
    store.runInsert({
      runId, workId: null, dispatchedThrough: 0, result: null, appId: 'synthetic', appVersion: '1',
      releaseDigest: digest, planDigest: digest, snapshot: { state: 'SUCCEEDED', revision: 1 },
      inputDigest: digest, input: {}, createdAt: at, updatedAt: at,
      scenario: { id: 'scn.aut05', match: 'declared', formation: 'single-direct' },
      clinicalRoleSelection: { roles: [{ id: 'role.aut05', version: '1' }] },
    } as unknown as RunRecord);
    store.artifactInsert(runId, { ...file, createdAt: at, sealedPath: 'sealed/' + runId, sealedAt: at });
    const manifest = { runId, artifacts: [file] };
    store.reviewInsert({
      reviewId: 'review-' + index, runId, state: 'APPROVED', requestedBy: 'user:author', reviewer: 'user:qc',
      deliverable: { manifestDigest: reviewDeliverableDigest(manifest), manifest },
      revision: 2, createdAt: at, updatedAt: at,
    });
    ledger.record({ roleId: 'role.aut05', scenarioId: 'scn.aut05', kind: 'COMPLETED', source: 'CONTROL_PLANE' },
      'completed:' + runId);
  }
}

test('AUT-05: 首次放宽开待确认决定包，同一对岗位×场景×动作幂等复用', async () => {
  const { root, service } = await setup();
  try {
    approvedSamples(service, root);
    const first = service.requestAutonomyRelaxation({
      roleId: 'role.aut05', scenarioId: 'scn.aut05', action: 'other', tenantCap: 'A3', thresholds,
    }, operator);
    assert.equal(first.state, 'PENDING');
    assert.equal(first.direction, 'RELAXED');
    assert.equal(first.level, 'A3');
    assert.ok(first.packageId);
    assert.ok(service.audit(0, 100, operator).items.some((item) => item.action === 'AUTONOMY_RELAX_PACKAGE_OPENED'));

    const again = service.requestAutonomyRelaxation({
      roleId: 'role.aut05', scenarioId: 'scn.aut05', action: 'other', tenantCap: 'A3', thresholds,
    }, operator);
    assert.equal(again.state, 'PENDING');
    assert.equal(again.packageId, first.packageId);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('AUT-05: 包裁决通过后再次申请返回 CONFIRMED 并留确认审计', async () => {
  const { root, service } = await setup();
  try {
    approvedSamples(service, root);
    const pending = service.requestAutonomyRelaxation({
      roleId: 'role.aut05', scenarioId: 'scn.aut05', action: 'other', tenantCap: 'A3', thresholds,
    }, operator);
    assert.equal(pending.state, 'PENDING');
    assert.ok(pending.packageId);
    service.decideDecisionPackage(pending.packageId, { outcome: 'approve', note: '同意放宽' }, operator);
    assert.ok(service.audit(0, 100, operator).items.some((item) => item.action === 'AUTONOMY_RELAX_CONFIRMED'));
    const after = service.requestAutonomyRelaxation({
      roleId: 'role.aut05', scenarioId: 'scn.aut05', action: 'other', tenantCap: 'A3', thresholds,
    }, operator);
    assert.equal(after.state, 'CONFIRMED');
    assert.equal(after.packageId, pending.packageId);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('AUT-05: 收紧方向、无战绩、无策略都不开包', async () => {
  const { root, service } = await setup();
  try {
    // 无战绩：状态 NO_TRACK_RECORD，不开包。
    const noTrack = service.requestAutonomyRelaxation({
      roleId: 'role.aut05', scenarioId: 'scn.aut05', action: 'other', tenantCap: 'A3', thresholds,
    }, operator);
    assert.equal(noTrack.state, 'NO_TRACK_RECORD');
    assert.equal(noTrack.level, 'A2');
    // 无策略：状态 NO_POLICY。
    const noPolicy = service.requestAutonomyRelaxation({
      roleId: 'role.unknown', scenarioId: 'scn.aut05', action: 'other', tenantCap: 'A3', thresholds,
    }, operator);
    assert.equal(noPolicy.state, 'NO_POLICY');
    // 收紧（真实收紧一档）：A3 的记录被纠正率达到阈值，收紧到 A2（仍在 other 区间内），不开包。
    for (let index = 0; index < 4; index++) {
      service.recordTrackOutcome({
        roleId: 'role.aut05.a3', scenarioId: 'scn.aut05', kind: 'COMPLETED', source: 'CONTROL_PLANE',
      });
      service.recordTrackOutcome({
        roleId: 'role.aut05.a3', scenarioId: 'scn.aut05', kind: 'CORRECTED', source: 'HUMAN_CORRECTION',
      });
    }
    const tightened = service.requestAutonomyRelaxation({
      roleId: 'role.aut05.a3', scenarioId: 'scn.aut05', action: 'other', tenantCap: 'A3', thresholds,
    }, operator);
    assert.equal(tightened.state, 'NOT_RELAXABLE');
    assert.equal(tightened.direction, 'TIGHTENED');
    assert.equal(tightened.level, 'A2');
    assert.equal(tightened.packageId, undefined);
    // A2 已是 other 动作区间下界：同向再收紧只会 UNCHANGED（ACTION_RANGE_LOWER_BOUND），同样不开包。
    for (let index = 0; index < 4; index++) {
      service.recordTrackOutcome({
        roleId: 'role.aut05', scenarioId: 'scn.aut05', kind: 'COMPLETED', source: 'CONTROL_PLANE',
      });
      service.recordTrackOutcome({
        roleId: 'role.aut05', scenarioId: 'scn.aut05', kind: 'CORRECTED', source: 'HUMAN_CORRECTION',
      });
    }
    const atLowerBound = service.requestAutonomyRelaxation({
      roleId: 'role.aut05', scenarioId: 'scn.aut05', action: 'other', tenantCap: 'A3', thresholds,
    }, operator);
    assert.equal(atLowerBound.state, 'NOT_RELAXABLE');
    assert.equal(atLowerBound.direction, 'UNCHANGED');
    assert.equal(atLowerBound.packageId, undefined);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

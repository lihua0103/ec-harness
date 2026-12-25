/** EL-04 生产持久化接线（非 PG 定点）：持久化仓库注入后的真实读写调用、跨重启重放、
 *  同版幂等/新整合新修订、错误修订与 QC 失效反例、受控接管旧围栏拒绝、审计链路。
 *  合成数据，无真实业务数据；不连 PG。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { InMemoryRevisionAllocator } from '../src/delivery/revision-allocator.js';
import type { ReceiptScope } from '../src/delivery/final-receipt.js';
import {
  InMemoryRevisionService,
  type RevisionPlanInput,
  type RevisionPlanRepository,
  type RevisionPlanState,
  type ReviewAttemptRecord,
  type TrustedRoleClaim,
} from '../src/collaboration/revision-service.js';
import {
  createProductionRevisionService,
  deserializeRevisionPlan,
  serializeRevisionPlan,
  type RevisionProductionStore,
} from '../src/collaboration/revision-production.js';

const NOW = '2026-12-22T00:00:00.000Z';
const isCode = (code: string) => (error: unknown) => error instanceof PlatformError && error.code === code;

const SCOPE: ReceiptScope = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', sceneId: 'scene-1', formationVersion: '1.0.0' };
const SNAPSHOT = 'b'.repeat(64);
const DIGESTS = { guidance: 'c'.repeat(64), knowledgeManifest: 'd'.repeat(64), input: 'e'.repeat(64) };
const SHA_DRAFT = 'a'.repeat(64);
const SHA_INTEGRATED = '1'.repeat(64);
const SHA_REV1 = '2'.repeat(64);
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const lead: TrustedRoleClaim = { actorId: 'lead-1', roleId: 'dm-lead', trustedSource: 'server' };
const integrator: TrustedRoleClaim = { actorId: 'integrator-1', roleId: 'dm-integrator', trustedSource: 'server' };
const qc: TrustedRoleClaim = { actorId: 'qc-1', roleId: 'dm-qc', trustedSource: 'server' };
const contributor: TrustedRoleClaim = { actorId: 'dm-1', roleId: 'dm-dm', trustedSource: 'server' };

const planInput = (overrides: Partial<RevisionPlanInput> = {}): RevisionPlanInput => ({
  scope: SCOPE,
  tenantId: 'tenant-1',
  projectId: 'proj-1',
  artifactId: 'artifact-1',
  formationId: 'formation-1',
  reviewAttemptId: 'attempt-1',
  producerRunId: 'run-1',
  modelId: 'model-1',
  roles: {
    leadRoleId: 'dm-lead', integratorRoleId: 'dm-integrator', qcRoleId: 'dm-qc',
    contributorRoleIds: ['dm-dm', 'dm-dbd'], projectOwnerRoleId: 'project-owner',
  },
  snapshotDigest: SNAPSHOT,
  digests: DIGESTS,
  ...overrides,
});

/** 测试用持久化仓库：payload 用生产 serialize/deserialize 真往返，模拟跨重启；记录所有写事件。 */
function createMemoryRepository() {
  const snapshots = new Map<string, string>();
  const events: Array<{ planId: string; type: string; revision: number; path: string; sha: string; attemptId: string }> = [];
  const attempts: ReviewAttemptRecord[] = [];
  const audit: Array<{ action: string; target: string }> = [];
  let failSave = false;
  const repository: RevisionPlanRepository = {
    createAttempt(plan) {
      attempts.push({
        attemptId: plan.reviewAttemptId, planId: plan.planId, formationId: plan.formationId, state: plan.state,
        stagingDir: plan.stagingDir, reservationKey: plan.reservationKey, createdAt: plan.createdAt,
        supersededByAttemptId: null, closedAt: null, closeReason: null,
      });
      audit.push({ action: 'collaboration.review-attempt.create', target: `${plan.artifactId}@${plan.reviewAttemptId}` });
    },
    load(planId) {
      const payload = snapshots.get(planId);
      return payload === undefined ? undefined : deserializeRevisionPlan(payload) ?? undefined;
    },
    save(plan, event) {
      if (failSave) throw new Error('simulated persistence failure');
      snapshots.set(plan.planId, serializeRevisionPlan(plan));
      if (event) {
        events.push({
          planId: plan.planId, type: event.receiptType, revision: event.receipt.identity.revision,
          path: event.relativePath, sha: event.sha256, attemptId: plan.reviewAttemptId,
        });
        audit.push({ action: 'collaboration.revision.append', target: `${plan.artifactId}@${event.receipt.identity.revision}` });
      }
    },
    takeover(previous, next, input) {
      snapshots.set(previous.planId, serializeRevisionPlan(previous));
      snapshots.set(next.planId, serializeRevisionPlan(next));
      const old = attempts.find((item) => item.attemptId === previous.reviewAttemptId);
      if (old) {
        old.supersededByAttemptId = next.reviewAttemptId;
        old.closeReason = input.reasonCode;
        old.closedAt = input.at;
      }
      attempts.push({
        attemptId: next.reviewAttemptId, planId: next.planId, formationId: next.formationId, state: next.state,
        stagingDir: next.stagingDir, reservationKey: next.reservationKey, createdAt: next.createdAt,
        supersededByAttemptId: null, closedAt: null, closeReason: null,
      });
      audit.push({ action: 'collaboration.review-attempt.takeover', target: `${next.artifactId}@${next.reviewAttemptId}` });
    },
    listAttempts(artifactId, tenantId, projectId) {
      return attempts
        .filter((item) => {
          const plan = snapshots.get(item.planId);
          if (!plan) return item.planId !== undefined;
          const parsed = deserializeRevisionPlan(plan);
          if (!parsed || parsed.artifactId !== artifactId) return false;
          if (tenantId !== undefined && parsed.tenantId !== tenantId) return false;
          if (projectId !== undefined && parsed.projectId !== projectId) return false;
          return true;
        })
        .map((item) => ({ ...item }));
    },
  };
  return {
    repository, events, attempts, audit,
    setFailSave(value: boolean) { failSave = value; },
  };
}

const fakeStore = { db: {}, transaction: <T>(fn: () => T): T => fn() } as unknown as RevisionProductionStore;

function harness() {
  const repo = createMemoryRepository();
  const allocator = new InMemoryRevisionAllocator({ now: () => NOW });
  let seq = 0;
  const service = createProductionRevisionService({
    store: fakeStore,
    now: () => NOW,
    uuid: () => `uuid-${++seq}`,
    repository: repo.repository,
    allocator,
  });
  const reloaded = (): InMemoryRevisionService => createProductionRevisionService({
    store: fakeStore,
    now: () => NOW,
    uuid: () => `uuid-reload-${++seq}`,
    repository: repo.repository,
    allocator,
  });
  return { repo, allocator, service, reloaded };
}

function draftAndIntegrate(service: InMemoryRevisionService, planId: string, integrationKey = 'int-1') {
  const draft = service.submitDraft(planId, {
    ...lead, idempotencyKey: 'draft-1', relativePath: 'workspace/run-1/revisions/1/draft.xlsx',
    sha256: SHA_DRAFT, sizeBytes: 10, mediaType: XLSX,
  });
  const c1 = service.addContribution(planId, {
    ...contributor, idempotencyKey: 'c-1', artifactRevision: draft.revision, artifactSha256: SHA_DRAFT,
    reasonCode: 'clarity', comment: '请补充口径',
  });
  const integrated = service.submitIntegration(planId, {
    ...integrator, idempotencyKey: integrationKey,
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: c1.contributionId, decision: 'accept', reasonCode: 'ok' }],
  });
  return { draft, c1, integrated };
}

test('生产接线（持久化仓库）：全链路真实写入、事件行完整、跨重启重放同版幂等', () => {
  const h = harness();
  const plan = h.service.createPlan(planInput({ planId: 'plan-1' }));
  assert.equal(plan.state, 'FROZEN');
  assert.equal(h.repo.attempts.length, 1, 'createPlan 持久化 review_attempts 行');

  const { draft, integrated } = draftAndIntegrate(h.service, 'plan-1');
  assert.equal(draft.revision, 1);
  assert.equal(integrated.revision, 2);
  const materialized = h.service.materialize('plan-1', {
    ...lead, idempotencyKey: 'mat-1',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  h.service.openQc('plan-1', {
    ...qc, targetRevision: materialized.revision, targetSha256: SHA_INTEGRATED, targetReceiptId: materialized.receipt.receiptId,
  });
  const qcResult = h.service.decideQc('plan-1', {
    ...qc, idempotencyKey: 'qc-1', decision: 'approve', reasonCode: 'ok', summary: '通过',
  });
  assert.equal(qcResult.state, 'APPROVED');
  // CR02/03：QC 回执绑定被审制品 sha，报告摘要另存；正式终稿只走 AP，本服务不再二次分配版本。
  assert.equal(qcResult.decision.receipt.artifact.sha256, SHA_INTEGRATED);
  assert.notEqual(qcResult.decision.reportDigest, SHA_INTEGRATED);
  const maxBefore = h.allocator.maxRevision({ tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' });
  assert.throws(() => h.service.issueFinalReceipt('plan-1', { ...lead, idempotencyKey: 'final-1' }), isCode('FINAL_RECEIPT_INVALID'));
  assert.equal(h.allocator.maxRevision({ tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' }), maxBefore);

  assert.deepEqual(h.repo.events.map((e) => e.type), ['draft', 'integrated', 'revision', 'qc']);
  assert.deepEqual(h.repo.events.map((e) => e.revision), [1, 2, 3, 4]);
  assert.deepEqual(h.repo.events.map((e) => e.path), [
    'workspace/run-1/revisions/1/draft.xlsx',
    'workspace/run-1/revisions/2/dvp.xlsx',
    'workspace/run-1/revisions/3/dvp.xlsx',
    'workspace/run-1/revisions/3/dvp.xlsx',
  ]);
  assert.ok(h.repo.audit.some((a) => a.action === 'collaboration.revision.append'));
  assert.ok(h.repo.audit.some((a) => a.action === 'collaboration.review-attempt.create'));
  // payload 真往返可读回完整计划（含提交幂等表与回执链）
  const serialized = JSON.stringify(h.service.getPlan('plan-1'));
  const roundTrip = deserializeRevisionPlan(serializeRevisionPlan(h.repo.repository.load('plan-1') as RevisionPlanState));
  assert.ok(roundTrip !== null);
  assert.equal(roundTrip.planId, 'plan-1');
  assert.equal(roundTrip.finalReceipts.length, 0);
  assert.equal(roundTrip.qcDecisions[0]?.receipt.artifact.sha256, SHA_INTEGRATED);
  assert.notEqual(roundTrip.qcDecisions[0]?.reportDigest, SHA_INTEGRATED);

  // 跨重启：新服务实例不共享 plans 内存，仍能从仓库加载并幂等重放
  const restarted = h.reloaded();
  const replay = restarted.submitDraft('plan-1', {
    ...lead, idempotencyKey: 'draft-1', relativePath: 'workspace/run-1/revisions/1/draft.xlsx',
    sha256: SHA_DRAFT, sizeBytes: 10, mediaType: XLSX,
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 1);
  assert.equal(replay.receipt.receiptId, draft.receipt.receiptId);
  const view = restarted.getPlan('plan-1');
  assert.equal(view.state, 'APPROVED');
  assert.equal(view.qcDecisions[0]?.reportDigest, qcResult.decision.reportDigest);
  assert.ok(serialized.length > 0);
});

test('同版幂等与再修订：同键重放原 revision/原回执；新整合同字节也新 revision/独立路径/新 QC/新回执', () => {
  const h = harness();
  h.service.createPlan(planInput({ planId: 'plan-2' }));
  const first = draftAndIntegrate(h.service, 'plan-2', 'int-1');
  const replay = h.service.submitIntegration('plan-2', {
    ...integrator, idempotencyKey: 'int-1',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: first.c1.contributionId, decision: 'accept', reasonCode: 'ok' }],
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.integrated.revision);
  assert.equal(h.repo.events.filter((e) => e.type === 'integrated').length, 1);

  // 新贡献（引用当前草稿版）后再次整合，内容字节完全相同也分配新 revision 与新路径
  const c2 = h.service.addContribution('plan-2', {
    ...contributor, idempotencyKey: 'c-2', artifactRevision: first.draft.revision, artifactSha256: SHA_DRAFT,
    reasonCode: 'again', comment: '再提一条',
  });
  const second = h.service.submitIntegration('plan-2', {
    ...integrator, idempotencyKey: 'int-2',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: c2.contributionId, decision: 'defer', reasonCode: 'later' }],
  });
  assert.equal(second.replayed, false);
  assert.notEqual(second.revision, first.integrated.revision);
  assert.notEqual(second.relativePath, first.integrated.relativePath);
  assert.ok(second.supersededReceiptIds.includes(first.integrated.receipt.receiptId));
  const mat = h.service.materialize('plan-2', {
    ...lead, idempotencyKey: 'mat-2',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  h.service.openQc('plan-2', {
    ...qc, targetRevision: mat.revision, targetSha256: SHA_INTEGRATED, targetReceiptId: mat.receipt.receiptId,
  });
  const qc2 = h.service.decideQc('plan-2', { ...qc, idempotencyKey: 'qc-2', decision: 'approve', reasonCode: 'ok' });
  assert.throws(() => h.service.issueFinalReceipt('plan-2', { ...lead, idempotencyKey: 'final-2' }), isCode('FINAL_RECEIPT_INVALID'));
  assert.equal(qc2.receipt.receiptType, 'qc');
  assert.equal(qc2.decision.receipt.artifact.sha256, SHA_INTEGRATED);
  assert.notEqual(qc2.decision.reportDigest, SHA_INTEGRATED);
  // 同键不同内容拒绝（复用旧整合键但改决策/内容）
  assert.throws(() => h.service.submitIntegration('plan-2', {
    ...integrator, idempotencyKey: 'int-2',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: c2.contributionId, decision: 'reject', reasonCode: 'changed' }],
  }), (error) => error instanceof PlatformError && (error.code === 'IDEMPOTENCY_KEY_REUSED' || error.code === 'FINAL_RECEIPT_INVALID'));
});

test('错误修订与 QC 失效反例：旧版引用、摘要不符、QC 目标错版/错摘要/错回执、非独立 QC、旧终稿被新整合替代', () => {
  const h = harness();
  h.service.createPlan(planInput({ planId: 'plan-3' }));
  const draft = h.service.submitDraft('plan-3', {
    ...lead, idempotencyKey: 'draft-3', relativePath: 'workspace/run-1/revisions/1/draft.xlsx',
    sha256: SHA_DRAFT, sizeBytes: 10, mediaType: XLSX,
  });
  assert.throws(() => h.service.addContribution('plan-3', {
    ...contributor, artifactRevision: draft.revision + 1, artifactSha256: SHA_DRAFT, reasonCode: 'r', comment: 'c',
  }), isCode('STALE_ARTIFACT'));
  assert.throws(() => h.service.addContribution('plan-3', {
    ...contributor, artifactRevision: draft.revision, artifactSha256: 'f'.repeat(64), reasonCode: 'r', comment: 'c',
  }), isCode('ARTIFACT_DIGEST_MISMATCH'));
  const c1 = h.service.addContribution('plan-3', {
    ...contributor, artifactRevision: draft.revision, artifactSha256: SHA_DRAFT, reasonCode: 'r', comment: 'c',
  });
  assert.throws(() => h.service.submitIntegration('plan-3', {
    ...integrator, idempotencyKey: 'int-3', artifact: { sha256: SHA_INTEGRATED, sizeBytes: 12, mediaType: XLSX },
    decisions: [],
  }), isCode('FINAL_RECEIPT_INVALID'));
  const integrated = h.service.submitIntegration('plan-3', {
    ...integrator, idempotencyKey: 'int-3', artifact: { sha256: SHA_INTEGRATED, sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: c1.contributionId, decision: 'accept', reasonCode: 'ok' }],
  });
  // 首次物化字节必须与整合一致；错误摘要拒绝
  assert.throws(() => h.service.materialize('plan-3', {
    ...lead, idempotencyKey: 'mat-bad',
    artifact: { sha256: SHA_REV1, sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
  }), isCode('ARTIFACT_DIGEST_MISMATCH'));
  const mat = h.service.materialize('plan-3', {
    ...lead, idempotencyKey: 'mat-3',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  assert.throws(() => h.service.openQc('plan-3', {
    ...qc, targetRevision: integrated.revision, targetSha256: SHA_INTEGRATED, targetReceiptId: mat.receipt.receiptId,
  }), isCode('STALE_ARTIFACT'));
  assert.throws(() => h.service.openQc('plan-3', {
    ...qc, targetRevision: mat.revision, targetSha256: SHA_REV1, targetReceiptId: mat.receipt.receiptId,
  }), isCode('ARTIFACT_DIGEST_MISMATCH'));
  assert.throws(() => h.service.openQc('plan-3', {
    ...qc, targetRevision: mat.revision, targetSha256: SHA_INTEGRATED, targetReceiptId: integrated.receipt.receiptId,
  }), isCode('FINAL_RECEIPT_INVALID'));
  assert.throws(() => h.service.openQc('plan-3', {
    ...lead, targetRevision: mat.revision, targetSha256: SHA_INTEGRATED, targetReceiptId: mat.receipt.receiptId,
  }), isCode('TRUSTED_ROLE_MISMATCH'));
  h.service.openQc('plan-3', {
    ...qc, targetRevision: mat.revision, targetSha256: SHA_INTEGRATED, targetReceiptId: mat.receipt.receiptId,
  });
  assert.throws(() => h.service.decideQc('plan-3', {
    ...lead, idempotencyKey: 'qc-bad', decision: 'approve', reasonCode: 'ok',
  }), isCode('TRUSTED_ROLE_MISMATCH'));
  const qcDecision = h.service.decideQc('plan-3', { ...qc, idempotencyKey: 'qc-3', decision: 'approve', reasonCode: 'ok' });
  assert.equal(qcDecision.decision.receipt.artifact.sha256, SHA_INTEGRATED);
  assert.notEqual(qcDecision.decision.reportDigest, SHA_INTEGRATED);
  assert.throws(() => h.service.issueFinalReceipt('plan-3', { ...lead, idempotencyKey: 'final-3' }), isCode('FINAL_RECEIPT_INVALID'));
  // 已发回执旧件再整合：旧终稿回执被替代、不可再评分（只能新建 revision 重审）
  const reintegrated = h.service.submitIntegration('plan-3', {
    ...integrator, idempotencyKey: 'int-4', artifact: { sha256: SHA_REV1, sizeBytes: 14, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [],
  });
  assert.ok(reintegrated.supersededReceiptIds.includes(qcDecision.receipt.receiptId));
  assert.throws(() => h.service.score('plan-3', { actorId: 'scorer', score: 1 }), isCode('FINAL_RECEIPT_INVALID'));
});

test('自动修订两轮耗尽升级 + 受控接管开启新 attempt：旧 attempt 写入按旧围栏拒绝、留痕只读', () => {
  const h = harness();
  const firstPlan = h.service.createPlan(planInput({ planId: 'plan-4' }));
  assert.equal(firstPlan.state, 'FROZEN');
  const draft = h.service.submitDraft('plan-4', {
    ...lead, idempotencyKey: 'draft-4', relativePath: 'workspace/run-1/revisions/1/draft.xlsx',
    sha256: SHA_DRAFT, sizeBytes: 10, mediaType: XLSX,
  });
  const c1 = h.service.addContribution('plan-4', {
    ...contributor, artifactRevision: draft.revision, artifactSha256: SHA_DRAFT, reasonCode: 'r', comment: 'c',
  });
  h.service.submitIntegration('plan-4', {
    ...integrator, idempotencyKey: 'int-4', artifact: { sha256: SHA_INTEGRATED, sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: c1.contributionId, decision: 'accept', reasonCode: 'ok' }],
  });
  let lastRev = h.service.materialize('plan-4', {
    ...lead, idempotencyKey: 'mat-4a', artifact: { sha256: SHA_INTEGRATED, sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  for (let round = 1; round <= 2; round += 1) {
    h.service.openQc('plan-4', {
      ...qc, targetRevision: lastRev.revision, targetSha256: lastRev.receipt.artifact.sha256, targetReceiptId: lastRev.receipt.receiptId,
    });
    const revise = h.service.decideQc('plan-4', {
      ...qc, idempotencyKey: `qc-revise-${round}`, decision: 'request_revision', reasonCode: 'fix',
    });
    assert.equal(revise.state, 'REVISE');
    lastRev = h.service.materialize('plan-4', {
      ...lead, idempotencyKey: `mat-4-${round}`, artifact: { sha256: SHA_REV1, sizeBytes: 14, mediaType: XLSX, fileName: 'dvp.xlsx' },
    });
  }
  h.service.openQc('plan-4', {
    ...qc, targetRevision: lastRev.revision, targetSha256: lastRev.receipt.artifact.sha256, targetReceiptId: lastRev.receipt.receiptId,
  });
  const escalated = h.service.decideQc('plan-4', {
    ...qc, idempotencyKey: 'qc-revise-3', decision: 'request_revision', reasonCode: 'fix-again',
  });
  assert.equal(escalated.state, 'ESCALATED');
  assert.deepEqual(escalated.escalation?.todoRoles, ['project-owner', 'dm-qc']);

  const nextPlan = h.service.takeover('plan-4', { actorId: 'owner-1', reasonCode: 'takeover', newReviewAttemptId: 'attempt-2' });
  assert.equal(nextPlan.reviewAttemptId, 'attempt-2');
  assert.equal(nextPlan.state, 'FROZEN');
  assert.throws(() => h.service.submitDraft('plan-4', {
    ...lead, idempotencyKey: 'draft-old', relativePath: 'workspace/run-1/revisions/9/draft.xlsx',
    sha256: SHA_DRAFT, sizeBytes: 10, mediaType: XLSX,
  }), isCode('FENCE_STALE_WRITE_REJECTED'));
  const oldAttempts = h.service.attemptsOf('artifact-1', 'tenant-1', 'proj-1');
  assert.ok(oldAttempts.some((a) => a.attemptId === 'attempt-1' && a.supersededByAttemptId === 'attempt-2' && a.closeReason === 'takeover'));
  assert.ok(oldAttempts.some((a) => a.attemptId === 'attempt-2' && a.state === 'FROZEN'));
  // CR02/04：接管后新实例从持久层重载 next 计划快照与旧 attempt 留痕（不只存内存）。
  const reloadedAfterTakeover = h.reloaded();
  const reloadedNextPlan = reloadedAfterTakeover.getPlan(nextPlan.planId);
  assert.equal(reloadedNextPlan.reviewAttemptId, 'attempt-2');
  assert.equal(reloadedNextPlan.state, 'FROZEN');
  assert.equal(reloadedNextPlan.artifactId, 'artifact-1');
  assert.equal(reloadedAfterTakeover.getPlan('plan-4').supersededByAttemptId, 'attempt-2');
  // 新 attempt 可写且复用同一制品单调修订序列（新草稿不会回落到 revision 1）
  const nextDraft = h.service.submitDraft(nextPlan.planId, {
    ...lead, idempotencyKey: 'draft-4-next', relativePath: 'workspace/run-1/revisions/10/draft.xlsx',
    sha256: SHA_REV1, sizeBytes: 14, mediaType: XLSX,
  });
  assert.ok(nextDraft.revision > lastRev.revision);
});

test('持久化失败不静默：仓库写入异常原样上报，不吞错', () => {
  const h = harness();
  h.service.createPlan(planInput({ planId: 'plan-5' }));
  h.repo.setFailSave(true);
  assert.throws(() => h.service.submitDraft('plan-5', {
    ...lead, idempotencyKey: 'draft-5', relativePath: 'workspace/run-1/revisions/1/draft.xlsx',
    sha256: SHA_DRAFT, sizeBytes: 10, mediaType: XLSX,
  }), /simulated persistence failure/);
});

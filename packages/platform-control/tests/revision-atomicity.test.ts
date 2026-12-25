/** K3 修订原子性/失败重放/QC 明确结论回归（无 PG 定点，合成数据，不连 PG）：
 *  存储首次失败后同 key 重试、嵌套状态完整回滚、退回件不得 ACTIVE 冒充批准、
 *  QC 明确结论（批准/退回+目标版本）持久化解析、错版与同 actor/同岗位反例、接管重载。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { ReceiptScope } from '../src/delivery/final-receipt.js';
import { InMemoryRevisionAllocator } from '../src/delivery/revision-allocator.js';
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
  serializeTakeoverSnapshot,
  deserializeTakeoverNext,
  type RevisionProductionStore,
} from '../src/collaboration/revision-production.js';
import { parsePersistedQcVerdict } from '../src/pg/store/collaboration-revisions.js';

const NOW = '2026-12-22T00:00:00.000Z';
const isCode = (code: string) => (error: unknown) => error instanceof PlatformError && error.code === code;
const SHA = (c: string) => c.repeat(64);
const SCOPE: ReceiptScope = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', sceneId: 'scene-1', formationVersion: '1.0.0' };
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
  snapshotDigest: SHA('b'),
  digests: { guidance: SHA('c'), knowledgeManifest: SHA('d'), input: SHA('e') },
  ...overrides,
});

/** 可注入首次保存失败的持久化仓库：快照真往返、接管同时持久 previous/next 快照。 */
function memoryRepo() {
  const snapshots = new Map<string, string>();
  const attempts: ReviewAttemptRecord[] = [];
  const events: Array<{ type: string; revision: number }> = [];
  let failNextSave = false;
  const repo: RevisionPlanRepository = {
    createAttempt(plan) {
      attempts.push({
        attemptId: plan.reviewAttemptId, planId: plan.planId, formationId: plan.formationId, state: plan.state,
        stagingDir: plan.stagingDir, reservationKey: plan.reservationKey, createdAt: plan.createdAt,
        supersededByAttemptId: null, closedAt: null, closeReason: null,
      });
    },
    load(planId) {
      const payload = snapshots.get(planId);
      return payload === undefined ? undefined : deserializeRevisionPlan(payload) ?? undefined;
    },
    save(plan, event) {
      if (failNextSave) {
        failNextSave = false;
        throw new Error('injected first save failure');
      }
      snapshots.set(plan.planId, serializeRevisionPlan(plan));
      if (event) events.push({ type: event.receiptType, revision: event.receipt.identity.revision });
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
    },
    listAttempts(artifactId) {
      return attempts.filter((item) => {
        const payload = snapshots.get(item.planId);
        const parsed = payload === undefined ? undefined : deserializeRevisionPlan(payload);
        return parsed !== undefined && parsed !== null && parsed.artifactId === artifactId;
      }).map((item) => ({ ...item }));
    },
  };
  return {
    repo, snapshots, attempts, events,
    failNextSave() { failNextSave = true; },
    snapshotOf(planId: string) { return snapshots.get(planId); },
  };
}

const fakeStore = { db: {}, transaction: <T>(fn: () => T): T => fn() } as unknown as RevisionProductionStore;

function harness() {
  const mr = memoryRepo();
  const allocator = new InMemoryRevisionAllocator({ now: () => NOW });
  let seq = 0;
  const service = createProductionRevisionService({
    store: fakeStore, now: () => NOW, uuid: () => `k3-${++seq}`, repository: mr.repo, allocator,
  });
  const reloaded = (): InMemoryRevisionService => createProductionRevisionService({
    store: fakeStore, now: () => NOW, uuid: () => `k3-r-${++seq}`, repository: mr.repo, allocator,
  });
  return { ...mr, allocator, service, reloaded };
}

const draftInput = (key = 'draft-1') => ({
  ...lead, idempotencyKey: key, relativePath: 'workspace/run-1/revisions/1/draft.xlsx',
  sha256: SHA('a'), sizeBytes: 10, mediaType: XLSX,
});

function draftAndIntegrate(h: ReturnType<typeof harness>, planId: string) {
  const draft = h.service.submitDraft(planId, draftInput());
  const c1 = h.service.addContribution(planId, {
    ...contributor, idempotencyKey: 'c-1', artifactRevision: draft.revision, artifactSha256: SHA('a'),
    reasonCode: 'clarity', comment: '合成意见',
  });
  const integrated = h.service.submitIntegration(planId, {
    ...integrator, idempotencyKey: 'int-1',
    artifact: { sha256: SHA('1'), sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: c1.contributionId, decision: 'accept', reasonCode: 'ok' }],
  });
  return { draft, c1, integrated };
}

test('存储首次失败后同 key 重试：草稿/整合/QC 均零脏状态、不重复占用修订、非假成功', () => {
  const h = harness();
  h.service.createPlan(planInput({ planId: 'plan-retry' }));

  // 草稿：首次持久失败，内存保持 FROZEN/无草稿/无幂等登记；同 key 重试复用原修订 1 成功。
  h.failNextSave();
  assert.throws(() => h.service.submitDraft('plan-retry', draftInput('draft-1')), /injected first save failure/);
  let view = h.service.getPlan('plan-retry');
  assert.equal(view.state, 'FROZEN');
  assert.equal(view.draft, null);
  const draft = h.service.submitDraft('plan-retry', draftInput('draft-1'));
  assert.equal(draft.replayed, false);
  assert.equal(draft.revision, 1);
  assert.equal(h.allocator.maxRevision({ tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' }), 1);
  assert.equal(h.events.filter((e) => e.type === 'draft').length, 1);
  // 成功后的同 key 重放：返回原 revision/原回执，标记 replayed。
  const replay = h.service.submitDraft('plan-retry', draftInput('draft-1'));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, 1);
  assert.equal(replay.receipt.receiptId, draft.receipt.receiptId);

  const c1 = h.service.addContribution('plan-retry', {
    ...contributor, idempotencyKey: 'c-1', artifactRevision: 1, artifactSha256: SHA('a'), reasonCode: 'clarity', comment: '合成意见',
  });
  // 整合：首次持久失败，嵌套贡献决策/整合记录/旧回执状态全部保持原样；同 key 重试只分配一次 revision。
  h.failNextSave();
  assert.throws(() => h.service.submitIntegration('plan-retry', {
    ...integrator, idempotencyKey: 'int-1',
    artifact: { sha256: SHA('1'), sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: c1.contributionId, decision: 'accept', reasonCode: 'ok' }],
  }), /injected first save failure/);
  view = h.service.getPlan('plan-retry');
  assert.equal(view.state, 'DRAFTED');
  assert.equal(view.integrations.length, 0);
  assert.equal(view.contributions[0].decision, null);
  assert.equal(h.allocator.getReceipt(draft.receipt.receiptId)?.state, 'ACTIVE');
  const integrated = h.service.submitIntegration('plan-retry', {
    ...integrator, idempotencyKey: 'int-1',
    artifact: { sha256: SHA('1'), sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
    decisions: [{ contributionId: c1.contributionId, decision: 'accept', reasonCode: 'ok' }],
  });
  assert.equal(integrated.replayed, false);
  assert.equal(integrated.revision, 2);
  assert.equal(h.service.getPlan('plan-retry').contributions[0].decision, 'accept');
  assert.equal(h.events.filter((e) => e.type === 'integrated').length, 1);

  const mat = h.service.materialize('plan-retry', {
    ...lead, idempotencyKey: 'mat-1',
    artifact: { sha256: SHA('1'), sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  h.service.openQc('plan-retry', {
    ...qc, targetRevision: mat.revision, targetSha256: SHA('1'), targetReceiptId: mat.receipt.receiptId,
  });
  // QC 决策：首次持久失败，QC_PENDING 绑定保持不动；同 key 重试成功且只占一个 QC 修订号。
  h.failNextSave();
  assert.throws(() => h.service.decideQc('plan-retry', {
    ...qc, idempotencyKey: 'qc-1', decision: 'approve', reasonCode: 'QC_PASS', summary: '通过',
  }), /injected first save failure/);
  view = h.service.getPlan('plan-retry');
  assert.equal(view.state, 'QC_PENDING');
  assert.ok(view.qcBinding !== null);
  assert.equal(view.qcDecisions.length, 0);
  const decided = h.service.decideQc('plan-retry', {
    ...qc, idempotencyKey: 'qc-1', decision: 'approve', reasonCode: 'QC_PASS', summary: '通过',
  });
  assert.equal(decided.state, 'APPROVED');
  assert.equal(h.allocator.maxRevision({ tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' }), 4);
  assert.equal(h.events.filter((e) => e.type === 'qc').length, 1);
});

test('退回反例与 QC 明确结论持久化：request_revision 回执 SUPERSEDED 不得冒充批准；缺字段不推定批准', () => {
  const h = harness();
  h.service.createPlan(planInput({ planId: 'plan-qc' }));
  draftAndIntegrate(h, 'plan-qc');
  const mat = h.service.materialize('plan-qc', {
    ...lead, idempotencyKey: 'mat-qc', artifact: { sha256: SHA('1'), sizeBytes: 12, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  // 错版/错摘要/错回执拒绝。
  assert.throws(() => h.service.openQc('plan-qc', {
    ...qc, targetRevision: mat.revision - 1, targetSha256: SHA('1'), targetReceiptId: mat.receipt.receiptId,
  }), isCode('STALE_ARTIFACT'));
  assert.throws(() => h.service.openQc('plan-qc', {
    ...qc, targetRevision: mat.revision, targetSha256: SHA('0'), targetReceiptId: mat.receipt.receiptId,
  }), isCode('ARTIFACT_DIGEST_MISMATCH'));
  // 同 actor / 同岗位反例：同 actor 自审拒绝；不同 actor 但冒用主笔岗位拒绝；贡献者同 actor 拒绝。
  assert.throws(() => h.service.openQc('plan-qc', {
    ...qc, actorId: lead.actorId, targetRevision: mat.revision, targetSha256: SHA('1'), targetReceiptId: mat.receipt.receiptId,
  }), isCode('FINAL_RECEIPT_INVALID'));
  assert.throws(() => h.service.openQc('plan-qc', {
    ...qc, actorId: 'qc-2', roleId: 'dm-lead', targetRevision: mat.revision, targetSha256: SHA('1'), targetReceiptId: mat.receipt.receiptId,
  }), isCode('TRUSTED_ROLE_MISMATCH'));
  assert.throws(() => h.service.openQc('plan-qc', {
    ...qc, actorId: contributor.actorId, targetRevision: mat.revision, targetSha256: SHA('1'), targetReceiptId: mat.receipt.receiptId,
  }), isCode('FINAL_RECEIPT_INVALID'));

  h.service.openQc('plan-qc', {
    ...qc, targetRevision: mat.revision, targetSha256: SHA('1'), targetReceiptId: mat.receipt.receiptId,
  });
  const revise = h.service.decideQc('plan-qc', {
    ...qc, idempotencyKey: 'qc-reject', decision: 'request_revision', reasonCode: 'QC_FIX', summary: '退回修改',
  });
  assert.equal(revise.state, 'REVISE');
  // 退回回执已被 SUPERSEDED，不得以 ACTIVE 的 qc 回执冒充批准。
  assert.notEqual(revise.receipt.state, 'ACTIVE');
  assert.equal(revise.receipt.state, 'SUPERSEDED');
  assert.equal(revise.decision.receipt.state, 'SUPERSEDED');
  assert.equal(h.allocator.getReceipt(revise.receipt.receiptId)?.state, 'SUPERSEDED');

  // 持久化 payload 显式带退回结论 + 目标版本；缺字段/篡改目标版本一律不推定批准。
  const payload = h.snapshotOf('plan-qc');
  assert.ok(payload !== undefined);
  const verdict = parsePersistedQcVerdict(payload as string);
  assert.ok(verdict !== null);
  assert.equal(verdict?.decision, 'request_revision');
  assert.equal(verdict?.verdict, 'REQUEST_REVISION');
  assert.equal(verdict?.targetRevision, mat.revision);
  assert.equal(verdict?.targetSha256, SHA('1'));
  assert.equal(verdict?.targetReceiptId, mat.receipt.receiptId);
  assert.equal(verdict?.reportDigest.length, 64);
  assert.equal(parsePersistedQcVerdict(JSON.stringify({ schemaVersion: 'collaboration-plan-snapshot/v1', plan: {} })), null);
  const tampered = JSON.parse(payload as string) as { qcVerdict?: { verdict?: string } };
  if (tampered.qcVerdict) tampered.qcVerdict.verdict = 'APPROVED';
  assert.equal(parsePersistedQcVerdict(JSON.stringify(tampered)), null);

  // 修订后再次独立 QC 批准：明确 APPROVED 结论与目标版本（新修订）。
  const mat2 = h.service.materialize('plan-qc', {
    ...lead, idempotencyKey: 'mat-qc-2', artifact: { sha256: SHA('2'), sizeBytes: 14, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  h.service.openQc('plan-qc', {
    ...qc, targetRevision: mat2.revision, targetSha256: SHA('2'), targetReceiptId: mat2.receipt.receiptId,
  });
  const approved = h.service.decideQc('plan-qc', {
    ...qc, idempotencyKey: 'qc-approve', decision: 'approve', reasonCode: 'QC_PASS', summary: '通过',
  });
  assert.equal(approved.receipt.state, 'ACTIVE');
  const approvedVerdict = parsePersistedQcVerdict(h.snapshotOf('plan-qc') as string);
  assert.equal(approvedVerdict?.verdict, 'APPROVED');
  assert.equal(approvedVerdict?.targetRevision, mat2.revision);
  assert.equal(approvedVerdict?.targetSha256, SHA('2'));
});

test('接管重载：新计划快照持久化并可跨实例加载，旧 attempt 只留痕且旧写拒绝', () => {
  const h = harness();
  h.service.createPlan(planInput({ planId: 'plan-tk' }));
  const { draft } = draftAndIntegrate(h, 'plan-tk');
  const next = h.service.takeover('plan-tk', { actorId: 'owner-1', reasonCode: 'TAKEOVER', newReviewAttemptId: 'attempt-2' });
  assert.equal(next.reviewAttemptId, 'attempt-2');
  assert.equal(next.state, 'FROZEN');
  // 接管后新实例从持久层重载 next 计划（快照/身份/尝试一致）与旧计划留痕。
  const restarted = h.reloaded();
  const loadedNext = restarted.getPlan(next.planId);
  assert.equal(loadedNext.reviewAttemptId, 'attempt-2');
  assert.equal(loadedNext.state, 'FROZEN');
  assert.equal(loadedNext.artifactId, 'artifact-1');
  assert.equal(loadedNext.roles.qcRoleId, 'dm-qc');
  assert.equal(restarted.getPlan('plan-tk').supersededByAttemptId, 'attempt-2');
  // 旧 attempt 写入按旧围栏拒绝；新 attempt 可写且修订号继续单调。
  assert.throws(() => restarted.submitDraft('plan-tk', draftInput('draft-old')), isCode('FENCE_STALE_WRITE_REJECTED'));
  const nextDraft = restarted.submitDraft(loadedNext.planId, {
    ...lead, idempotencyKey: 'draft-next', relativePath: 'workspace/run-1/revisions/9/draft.xlsx',
    sha256: SHA('9'), sizeBytes: 18, mediaType: XLSX,
  });
  assert.ok(nextDraft.revision > draft.revision);
  assert.equal(nextDraft.receipt.reviewAttemptId, 'attempt-2');
  // 接管冻结快照序列化纯函数往返：无回执也能恢复 next 快照，planId 不符返回 null。
  const prevState = deserializeRevisionPlan(serializeRevisionPlan(deserializeRevisionPlan(h.snapshotOf('plan-tk') as string) as RevisionPlanState) as string);
  assert.ok(prevState !== null);
  const embedded = deserializeTakeoverNext(serializeTakeoverSnapshot(prevState as RevisionPlanState, {
    ...(prevState as RevisionPlanState), planId: 'plan-next-x', reviewAttemptId: 'attempt-next-x',
  }), 'plan-next-x');
  assert.equal(embedded?.reviewAttemptId, 'attempt-next-x');
  assert.equal(deserializeTakeoverNext(serializeTakeoverSnapshot(prevState as RevisionPlanState, {
    ...(prevState as RevisionPlanState), planId: 'plan-next-x', reviewAttemptId: 'attempt-next-x',
  }), 'other-plan'), null);
});

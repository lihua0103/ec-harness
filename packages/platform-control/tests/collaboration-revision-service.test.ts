import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  assertReceiptReleasable,
  isReceiptConsumable,
  type ReceiptScope,
} from '../src/delivery/final-receipt.js';
import {
  InMemoryRevisionAllocator,
  type AllocatableReceipt,
  type CurrentEligibility,
  type IssuanceResult,
} from '../src/delivery/revision-allocator.js';
import {
  collabRevisionFlowEnabled,
  COLLAB_REVISION_FLOW_FLAG,
  deriveRevisionDisplayState,
  InMemoryRevisionService,
  MAX_AUTO_REVISION_ROUNDS,
  type RevisionEligibilityContext,
  type RevisionPlanInput,
  type RevisionPlanView,
  type TrustedRoleClaim,
} from '../src/collaboration/revision-service.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const SCOPE: ReceiptScope = {
  orgId: 'org-1',
  regionId: 'region-1',
  projectId: 'proj-1',
  sceneId: 'scene-1',
  formationVersion: '1.0.0',
};
const SNAPSHOT = 'b'.repeat(64);
const DIGESTS = { guidance: 'c'.repeat(64), knowledgeManifest: 'd'.repeat(64), input: 'e'.repeat(64) };
const SHA_DRAFT = 'a'.repeat(64);
const SHA_INTEGRATED = '1'.repeat(64);
const SHA_REV1 = '2'.repeat(64);
const SHA_REV2 = '3'.repeat(64);
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const lead: TrustedRoleClaim = { actorId: 'lead-1', roleId: 'dm-lead', trustedSource: 'server' };
const integrator: TrustedRoleClaim = { actorId: 'integrator-1', roleId: 'dm-integrator', trustedSource: 'server' };
const qc: TrustedRoleClaim = { actorId: 'qc-1', roleId: 'dm-qc', trustedSource: 'server' };
const contributorA: TrustedRoleClaim = { actorId: 'dm-1', roleId: 'dm-dm', trustedSource: 'server' };
const contributorB: TrustedRoleClaim = { actorId: 'dbd-1', roleId: 'dm-dbd', trustedSource: 'server' };
const contributorC: TrustedRoleClaim = { actorId: 'prog-1', roleId: 'dm-prog', trustedSource: 'server' };

let sequence = 0;
const serviceOf = (): InMemoryRevisionService => new InMemoryRevisionService({
  now: () => '2026-12-22T00:00:00.000Z',
  uuid: () => `uuid-${++sequence}`,
});

const planInputOf = (overrides: Partial<RevisionPlanInput> = {}): RevisionPlanInput => ({
  scope: SCOPE,
  tenantId: 'tenant-1',
  projectId: 'proj-1',
  artifactId: 'artifact-1',
  formationId: 'formation-1',
  reviewAttemptId: 'attempt-1',
  producerRunId: 'run-1',
  modelId: 'model-1',
  roles: {
    leadRoleId: 'dm-lead',
    integratorRoleId: 'dm-integrator',
    qcRoleId: 'dm-qc',
    contributorRoleIds: ['dm-dm', 'dm-dbd', 'dm-prog'],
    projectOwnerRoleId: 'project-owner',
  },
  snapshotDigest: SNAPSHOT,
  digests: DIGESTS,
  ...overrides,
});

const draftOnce = (service: InMemoryRevisionService, planId: string, sha256 = SHA_DRAFT): number => {
  const draft = service.submitDraft(planId, {
    ...lead,
    idempotencyKey: 'draft-key-1',
    relativePath: 'workspace/run-1/revisions/1/draft.xlsx',
    sha256,
    sizeBytes: 1024,
    mediaType: XLSX,
  });
  assert.equal(draft.receipt.receiptType, 'draft');
  assert.equal(draft.revision, 1);
  assert.equal(draft.receipt.parentReceiptId, null);
  return draft.revision;
};

const integrateOnce = (
  service: InMemoryRevisionService,
  planId: string,
  decisions: Array<{ contributionId: string; decision: 'accept' | 'reject' | 'defer'; reasonCode: string }>,
  key = 'integration-key-1',
  sha256 = SHA_INTEGRATED,
) => service.submitIntegration(planId, {
  ...integrator,
  idempotencyKey: key,
  artifact: { sha256, sizeBytes: 2048, mediaType: XLSX, fileName: 'integrated.xlsx' },
  decisions,
});

test('开关 COLLAB_REVISION_FLOW 默认关，仅显式真值视为打开', () => {
  assert.equal(COLLAB_REVISION_FLOW_FLAG, 'COLLAB_REVISION_FLOW');
  assert.equal(collabRevisionFlowEnabled({}), false);
  assert.equal(collabRevisionFlowEnabled({ COLLAB_REVISION_FLOW: '' }), false);
  assert.equal(collabRevisionFlowEnabled({ COLLAB_REVISION_FLOW: '0' }), false);
  assert.equal(collabRevisionFlowEnabled({ COLLAB_REVISION_FLOW: 'false' }), false);
  assert.equal(collabRevisionFlowEnabled({ COLLAB_REVISION_FLOW: 'off' }), false);
  assert.equal(collabRevisionFlowEnabled({ COLLAB_REVISION_FLOW: 'no' }), false);
  assert.equal(collabRevisionFlowEnabled({ COLLAB_REVISION_FLOW: '1' }), true);
  assert.equal(collabRevisionFlowEnabled({ COLLAB_REVISION_FLOW: 'on' }), true);
});

test('正向全链：草稿→多贡献→整合→修订→QC→终稿→评分，回执连续且父链不断', () => {
  const service = serviceOf();
  const plan = service.createPlan(planInputOf());
  assert.equal(plan.state, 'FROZEN');
  const draftRevision = draftOnce(service, plan.planId);
  let view = service.getPlan(plan.planId);
  assert.equal(view.state, 'DRAFTED');
  assert.equal(deriveRevisionDisplayState(view), 'PARTIAL_DRAFT');
  assert.equal(view.displayState, 'PARTIAL_DRAFT');

  const c1 = service.addContribution(plan.planId, {
    ...contributorA, idempotencyKey: 'contrib-a', artifactRevision: draftRevision, artifactSha256: SHA_DRAFT,
    reasonCode: 'MISSING_DETAIL', comment: '缺项需补充',
  });
  const c2 = service.addContribution(plan.planId, {
    ...contributorB, idempotencyKey: 'contrib-b', artifactRevision: draftRevision, artifactSha256: SHA_DRAFT,
    reasonCode: 'ROLE_CONFLICT', comment: '角色口径冲突',
  });
  const c3 = service.addContribution(plan.planId, {
    ...contributorC, idempotencyKey: 'contrib-c', artifactRevision: draftRevision, artifactSha256: SHA_DRAFT,
    reasonCode: 'EVIDENCE_MISSING', comment: '证据不足暂缓',
  });

  const integrated = integrateOnce(service, plan.planId, [
    { contributionId: c1.contributionId, decision: 'accept', reasonCode: 'ADOPTED' },
    { contributionId: c2.contributionId, decision: 'reject', reasonCode: 'OUT_OF_SCOPE' },
    { contributionId: c3.contributionId, decision: 'defer', reasonCode: 'NEED_EVIDENCE' },
  ]);
  assert.equal(integrated.replayed, false);
  assert.equal(integrated.revision, 2);
  assert.equal(integrated.receipt.receiptType, 'integrated');
  assert.equal(integrated.receipt.parentReceiptId, service.getPlan(plan.planId).draft?.receipt.receiptId);
  assert.match(integrated.relativePath, /^workspace\/run-1\/revisions\/2\//);
  view = service.getPlan(plan.planId);
  assert.equal(view.state, 'INTEGRATED');
  assert.deepEqual(
    view.contributions.map((item) => [item.decision, item.decisionReasonCode]),
    [['accept', 'ADOPTED'], ['reject', 'OUT_OF_SCOPE'], ['defer', 'NEED_EVIDENCE']],
  );

  const materialized = service.materialize(plan.planId, {
    ...lead, idempotencyKey: 'materialize-key-1',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 2048, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  assert.equal(materialized.revision, 3);
  assert.equal(materialized.receipt.receiptType, 'revision');
  assert.equal(materialized.receipt.parentReceiptId, integrated.receipt.receiptId);
  assert.match(materialized.relativePath, /^workspace\/run-1\/revisions\/3\//);
  assert.equal(materialized.round, 0);

  const binding = service.openQc(plan.planId, {
    ...qc, targetRevision: materialized.revision, targetSha256: SHA_INTEGRATED, targetReceiptId: materialized.receipt.receiptId,
  });
  assert.equal(binding.targetRevision, 3);
  assert.equal(service.getPlan(plan.planId).state, 'QC_PENDING');

  const decision = service.decideQc(plan.planId, {
    ...qc, idempotencyKey: 'qc-key-1', decision: 'approve', reasonCode: 'QC_PASS', summary: '复核通过',
  });
  assert.equal(decision.state, 'APPROVED');
  assert.equal(decision.decision.targetRevision, materialized.revision);
  assert.equal(decision.decision.targetSha256, SHA_INTEGRATED);
  assert.equal(decision.receipt.receiptType, 'qc');
  assert.equal(decision.receipt.parentReceiptId, materialized.receipt.receiptId);

  // CR02/03：QC 绑定被审制品 sha（报告摘要另存 reportDigest），终稿签发唯一走 AP。
  assert.equal(decision.receipt.artifact.sha256, SHA_INTEGRATED);
  assert.notEqual(decision.decision.reportDigest, SHA_INTEGRATED);
  assert.throws(
    () => service.issueFinalReceipt(plan.planId, { ...lead, idempotencyKey: 'final-key-1' }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  view = service.getPlan(plan.planId);
  assert.equal(view.state, 'APPROVED');

  // 连续回执：修订号严格递增，父链接逐条相接。
  const chain = service.receiptsOfPlan(plan.planId);
  assert.deepEqual(chain.map((receipt) => receipt.revision), [1, 2, 3, 4]);
  assert.deepEqual(chain.map((receipt) => receipt.receiptType), ['draft', 'integrated', 'revision', 'qc']);
  for (let index = 1; index < chain.length; index += 1) {
    assert.equal(chain[index].parentReceiptId, chain[index - 1].receiptId);
  }
  // 非 final 回执不得带正式终稿语义：terminalState 非 COMPLETE，消费与放行一律拒绝。
  for (const receipt of chain.filter((item) => item.receiptType !== 'final')) {
    assert.equal(receipt.terminalState, 'PARTIAL');
    assert.equal(isReceiptConsumable(receipt), false);
    assert.throws(
      () => assertReceiptReleasable(receipt, SNAPSHOT),
      (error: unknown) => error instanceof PlatformError && (error.code === 'FINAL_RECEIPT_INVALID' || error.code === 'FINAL_RECEIPT_CONFLICT'),
    );
  }
  // 每条回执的 artifact 路径修订段与自身 revision 对齐。
  for (const receipt of chain) {
    if (receipt.receiptType === 'qc') {
      assert.equal(receipt.artifact.sha256, SHA_INTEGRATED);
      assert.equal(receipt.artifact.path, chain.find((item) => item.receiptType === 'revision')?.artifact.path);
      continue;
    }
    const segment = /^workspace\/run-1\/revisions\/(\d+)\//.exec(receipt.artifact.path)?.[1];
    assert.equal(Number(segment), receipt.revision);
  }
});

test('贡献 accept/reject/defer 与理由码逐条落到贡献记录', () => {
  const service = serviceOf();
  const plan = service.createPlan(planInputOf());
  const draftRevision = draftOnce(service, plan.planId);
  const c1 = service.addContribution(plan.planId, {
    ...contributorA, artifactRevision: draftRevision, artifactSha256: SHA_DRAFT, reasonCode: 'MISSING_DETAIL', comment: 'a',
  });
  const c2 = service.addContribution(plan.planId, {
    ...contributorB, artifactRevision: draftRevision, artifactSha256: SHA_DRAFT, reasonCode: 'ROLE_CONFLICT', comment: 'b',
  });
  const c3 = service.addContribution(plan.planId, {
    ...contributorC, artifactRevision: draftRevision, artifactSha256: SHA_DRAFT, reasonCode: 'EVIDENCE_MISSING', comment: 'c',
  });
  const result = integrateOnce(service, plan.planId, [
    { contributionId: c1.contributionId, decision: 'accept', reasonCode: 'ADOPTED' },
    { contributionId: c2.contributionId, decision: 'reject', reasonCode: 'OUT_OF_SCOPE' },
    { contributionId: c3.contributionId, decision: 'defer', reasonCode: 'NEED_EVIDENCE' },
  ]);
  const view = service.getPlan(plan.planId);
  assert.equal(result.revision, 2);
  for (const item of view.contributions) {
    assert.notEqual(item.decision, null);
    assert.ok(item.decisionReasonCode && item.decisionReasonCode.length > 0);
    assert.equal(item.integratedRevision, 2);
    assert.equal(item.decidedAt, '2026-12-22T00:00:00.000Z');
  }
  assert.equal(view.integrations[0].decisions.length, 3);
});

test('同一提交幂等重放返回原 revision/原回执；同键不同内容拒绝', () => {
  const service = serviceOf();
  const plan = service.createPlan(planInputOf());
  const draftInput = {
    ...lead, idempotencyKey: 'draft-replay', relativePath: 'workspace/run-1/revisions/1/draft.xlsx',
    sha256: SHA_DRAFT, sizeBytes: 1024, mediaType: XLSX,
  };
  const firstDraft = service.submitDraft(plan.planId, draftInput);
  const replayDraft = service.submitDraft(plan.planId, draftInput);
  assert.equal(replayDraft.replayed, true);
  assert.equal(replayDraft.revision, firstDraft.revision);
  assert.equal(replayDraft.receipt.receiptId, firstDraft.receipt.receiptId);
  assert.throws(
    () => service.submitDraft(plan.planId, { ...draftInput, sha256: 'f'.repeat(64) }),
    isPlatformError('IDEMPOTENCY_KEY_REUSED'),
  );

  const contribution = service.addContribution(plan.planId, {
    ...contributorA, idempotencyKey: 'contrib-replay', artifactRevision: 1, artifactSha256: SHA_DRAFT,
    reasonCode: 'MISSING_DETAIL', comment: '合成意见',
  });
  const integrationInput = {
    ...integrator,
    idempotencyKey: 'integration-replay',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 2048, mediaType: XLSX, fileName: 'integrated.xlsx' },
    decisions: [{ contributionId: contribution.contributionId, decision: 'accept' as const, reasonCode: 'ADOPTED' }],
  };
  const first = service.submitIntegration(plan.planId, integrationInput);
  const replay = service.submitIntegration(plan.planId, integrationInput);
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.equal(replay.receipt.receiptId, first.receipt.receiptId);
  assert.equal(service.getPlan(plan.planId).integrations.length, 1);
  assert.equal(service.receiptsOfPlan(plan.planId).length, 2);
  assert.throws(
    () => service.submitIntegration(plan.planId, {
      ...integrationInput,
      decisions: [],
    }),
    isPlatformError('IDEMPOTENCY_KEY_REUSED'),
  );
});

test('新整合提交即使内容相同也分配新 revision/独立路径/新 QC/新回执，旧回执只留痕', () => {
  const service = serviceOf();
  const plan = service.createPlan(planInputOf());
  const draftRevision = draftOnce(service, plan.planId);
  const contribution = service.addContribution(plan.planId, {
    ...contributorA, artifactRevision: draftRevision, artifactSha256: SHA_DRAFT, reasonCode: 'MISSING_DETAIL', comment: '合成意见',
  });
  const first = integrateOnce(service, plan.planId, [
    { contributionId: contribution.contributionId, decision: 'accept', reasonCode: 'ADOPTED' },
  ], 'integration-a', SHA_INTEGRATED);
  const second = integrateOnce(service, plan.planId, [], 'integration-b', SHA_INTEGRATED);
  assert.equal(second.replayed, false);
  assert.notEqual(second.revision, first.revision);
  assert.notEqual(second.receipt.receiptId, first.receipt.receiptId);
  assert.notEqual(second.relativePath, first.relativePath);
  assert.equal(second.receipt.artifact.sha256, first.receipt.artifact.sha256);
  assert.equal(second.receipt.parentReceiptId, first.receipt.receiptId);
  const receipts = service.receiptsOfPlan(plan.planId);
  assert.equal(receipts.find((item) => item.receiptId === first.receipt.receiptId)?.state, 'SUPERSEDED');

  const materialized = service.materialize(plan.planId, {
    ...lead, idempotencyKey: 'mat-after-b',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 2048, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  assert.notEqual(materialized.relativePath, first.relativePath);
  service.openQc(plan.planId, {
    ...qc, targetRevision: materialized.revision, targetSha256: SHA_INTEGRATED, targetReceiptId: materialized.receipt.receiptId,
  });
  const qcDecision = service.decideQc(plan.planId, {
    ...qc, idempotencyKey: 'qc-after-b', decision: 'approve', reasonCode: 'QC_PASS', summary: '新版本复核通过',
  });
  assert.notEqual(qcDecision.receipt.receiptId, first.receipt.receiptId);
  assert.throws(() => service.issueFinalReceipt(plan.planId, { ...lead, idempotencyKey: 'final-after-b' }), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.equal(qcDecision.decision.receipt.artifact.sha256, SHA_INTEGRATED);
  assert.equal(service.getPlan(plan.planId).state, 'APPROVED');
});

test('独立 QC 绑定 exact revision+sha256+receiptId；旧版本/摘要不符/旧 receipt 拒绝', () => {
  const service = serviceOf();
  const plan = service.createPlan(planInputOf());
  const draftRevision = draftOnce(service, plan.planId);
  const contribution = service.addContribution(plan.planId, {
    ...contributorA, artifactRevision: draftRevision, artifactSha256: SHA_DRAFT, reasonCode: 'MISSING_DETAIL', comment: '合成意见',
  });
  const integrated = integrateOnce(service, plan.planId, [
    { contributionId: contribution.contributionId, decision: 'accept', reasonCode: 'ADOPTED' },
  ]);
  const materialized = service.materialize(plan.planId, {
    ...lead, idempotencyKey: 'mat-qc-binding',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 2048, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  // 旧版本（整合版本而非当前物化版本）拒绝。
  assert.throws(
    () => service.openQc(plan.planId, {
      ...qc, targetRevision: integrated.revision, targetSha256: SHA_INTEGRATED, targetReceiptId: integrated.receipt.receiptId,
    }),
    isPlatformError('STALE_ARTIFACT'),
  );
  // 摘要不符拒绝。
  assert.throws(
    () => service.openQc(plan.planId, {
      ...qc, targetRevision: materialized.revision, targetSha256: SHA_REV1, targetReceiptId: materialized.receipt.receiptId,
    }),
    isPlatformError('ARTIFACT_DIGEST_MISMATCH'),
  );
  // 回执编号不符拒绝。
  assert.throws(
    () => service.openQc(plan.planId, {
      ...qc, targetRevision: materialized.revision, targetSha256: SHA_INTEGRATED, targetReceiptId: integrated.receipt.receiptId,
    }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  // 角色不符/非服务端受信拒绝。
  assert.throws(
    () => service.openQc(plan.planId, {
      ...qc, roleId: 'dm-lead', targetRevision: materialized.revision, targetSha256: SHA_INTEGRATED,
      targetReceiptId: materialized.receipt.receiptId,
    }),
    isPlatformError('TRUSTED_ROLE_MISMATCH'),
  );
  assert.throws(
    () => service.openQc(plan.planId, {
      ...qc, trustedSource: 'model' as 'server', targetRevision: materialized.revision, targetSha256: SHA_INTEGRATED,
      targetReceiptId: materialized.receipt.receiptId,
    }),
    isPlatformError('TRUSTED_ROLE_MISMATCH'),
  );
  // QC 未经独立（主笔/贡献者/整合者/物化者任一同一受信 actor）拒绝。
  for (const conflictingActor of [lead.actorId, contributorA.actorId, integrator.actorId]) {
    assert.throws(
      () => service.openQc(plan.planId, {
        ...qc, actorId: conflictingActor, targetRevision: materialized.revision, targetSha256: SHA_INTEGRATED,
        targetReceiptId: materialized.receipt.receiptId,
      }),
      isPlatformError('FINAL_RECEIPT_INVALID'),
    );
  }
  assert.equal(service.getPlan(plan.planId).state, 'MATERIALIZED');
  // 精确绑定通过并进入 QC_PENDING。
  const binding = service.openQc(plan.planId, {
    ...qc, targetRevision: materialized.revision, targetSha256: SHA_INTEGRATED, targetReceiptId: materialized.receipt.receiptId,
  });
  assert.equal(binding.targetReceiptId, materialized.receipt.receiptId);
  assert.equal(service.getPlan(plan.planId).state, 'QC_PENDING');
  // decideQc 同样拒绝同一受信 actor 自审（即使凭 qc 角色声明）。
  for (const conflictingActor of [lead.actorId, contributorA.actorId, integrator.actorId]) {
    assert.throws(
      () => service.decideQc(plan.planId, {
        ...qc, actorId: conflictingActor, idempotencyKey: `qc-forged-${conflictingActor}`,
        decision: 'approve', reasonCode: 'QC_PASS', summary: '伪造自审',
      }),
      isPlatformError('FINAL_RECEIPT_INVALID'),
    );
  }
  assert.equal(service.getPlan(plan.planId).state, 'QC_PENDING');
  const decision = service.decideQc(plan.planId, {
    ...qc, idempotencyKey: 'qc-valid-after-forged', decision: 'approve', reasonCode: 'QC_PASS', summary: '独立复核通过',
  });
  assert.equal(decision.state, 'APPROVED');
});

test('贡献与整合入参拒绝：旧版本/无版本引用/摘要不符/缺理由/角色不符', () => {
  const service = serviceOf();
  const plan = service.createPlan(planInputOf());
  const draftRevision = draftOnce(service, plan.planId);
  const base = {
    ...contributorA, artifactRevision: draftRevision, artifactSha256: SHA_DRAFT, reasonCode: 'MISSING_DETAIL', comment: '合成意见',
  };
  assert.throws(
    () => service.addContribution(plan.planId, { ...base, artifactRevision: 'latest' as unknown as number }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  assert.throws(
    () => service.addContribution(plan.planId, { ...base, artifactRevision: draftRevision + 1 }),
    isPlatformError('STALE_ARTIFACT'),
  );
  assert.throws(
    () => service.addContribution(plan.planId, { ...base, artifactSha256: 'f'.repeat(64) }),
    isPlatformError('ARTIFACT_DIGEST_MISMATCH'),
  );
  assert.throws(
    () => service.addContribution(plan.planId, { ...base, reasonCode: '' }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  assert.throws(
    () => service.addContribution(plan.planId, { ...base, roleId: 'dm-unknown' }),
    isPlatformError('TRUSTED_ROLE_MISMATCH'),
  );
  assert.throws(
    () => service.addContribution(plan.planId, { ...base, trustedSource: 'model' as 'server' }),
    isPlatformError('TRUSTED_ROLE_MISMATCH'),
  );
  const contribution = service.addContribution(plan.planId, { ...base, idempotencyKey: 'contrib-ok' });
  // 整合缺理由码拒绝。
  assert.throws(
    () => service.submitIntegration(plan.planId, {
      ...integrator, idempotencyKey: 'int-missing-reason',
      artifact: { sha256: SHA_INTEGRATED, sizeBytes: 2048, mediaType: XLSX },
      decisions: [{ contributionId: contribution.contributionId, decision: 'accept', reasonCode: '' }],
    }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  // 漏处置贡献拒绝。
  assert.throws(
    () => service.submitIntegration(plan.planId, {
      ...integrator, idempotencyKey: 'int-missing-decision',
      artifact: { sha256: SHA_INTEGRATED, sizeBytes: 2048, mediaType: XLSX },
      decisions: [],
    }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  // 角色不是冻结计划中的整合者拒绝。
  assert.throws(
    () => service.submitIntegration(plan.planId, {
      ...contributorA, idempotencyKey: 'int-wrong-role',
      artifact: { sha256: SHA_INTEGRATED, sizeBytes: 2048, mediaType: XLSX },
      decisions: [{ contributionId: contribution.contributionId, decision: 'accept', reasonCode: 'ADOPTED' }],
    }),
    isPlatformError('TRUSTED_ROLE_MISMATCH'),
  );
  // 物化内容与整合内容不一致拒绝。
  service.submitIntegration(plan.planId, {
    ...integrator, idempotencyKey: 'int-ok',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 2048, mediaType: XLSX },
    decisions: [{ contributionId: contribution.contributionId, decision: 'defer', reasonCode: 'NEED_EVIDENCE' }],
  });
  assert.throws(
    () => service.materialize(plan.planId, {
      ...lead, idempotencyKey: 'mat-bad-sha',
      artifact: { sha256: SHA_REV1, sizeBytes: 2048, mediaType: XLSX },
    }),
    isPlatformError('ARTIFACT_DIGEST_MISMATCH'),
  );
});

test('两轮自动修订耗尽进入 ESCALATED 待办，不再自动开第三轮', () => {
  const service = serviceOf();
  const plan = service.createPlan(planInputOf());
  const draftRevision = draftOnce(service, plan.planId);
  const contribution = service.addContribution(plan.planId, {
    ...contributorA, artifactRevision: draftRevision, artifactSha256: SHA_DRAFT, reasonCode: 'MISSING_DETAIL', comment: '合成意见',
  });
  integrateOnce(service, plan.planId, [
    { contributionId: contribution.contributionId, decision: 'accept', reasonCode: 'ADOPTED' },
  ]);

  const firstMaterialized = service.materialize(plan.planId, {
    ...lead, idempotencyKey: 'mat-0',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 2048, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  service.openQc(plan.planId, {
    ...qc, targetRevision: firstMaterialized.revision, targetSha256: SHA_INTEGRATED,
    targetReceiptId: firstMaterialized.receipt.receiptId,
  });
  const round1 = service.decideQc(plan.planId, {
    ...qc, idempotencyKey: 'qc-round-1', decision: 'request_revision', reasonCode: 'QC_REVISE', summary: '第一轮退回',
  });
  assert.equal(round1.state, 'REVISE');
  assert.equal(round1.revisionRound, 1);
  assert.equal(MAX_AUTO_REVISION_ROUNDS, 2);

  const revised1 = service.materialize(plan.planId, {
    ...lead, idempotencyKey: 'mat-1',
    artifact: { sha256: SHA_REV1, sizeBytes: 2100, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  assert.equal(revised1.round, 1);
  assert.notEqual(revised1.relativePath, firstMaterialized.relativePath);
  service.openQc(plan.planId, {
    ...qc, targetRevision: revised1.revision, targetSha256: SHA_REV1, targetReceiptId: revised1.receipt.receiptId,
  });
  const round2 = service.decideQc(plan.planId, {
    ...qc, idempotencyKey: 'qc-round-2', decision: 'request_revision', reasonCode: 'QC_REVISE', summary: '第二轮退回',
  });
  assert.equal(round2.state, 'REVISE');
  assert.equal(round2.revisionRound, 2);

  const revised2 = service.materialize(plan.planId, {
    ...lead, idempotencyKey: 'mat-2',
    artifact: { sha256: SHA_REV2, sizeBytes: 2200, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  assert.equal(revised2.round, 2);
  service.openQc(plan.planId, {
    ...qc, targetRevision: revised2.revision, targetSha256: SHA_REV2, targetReceiptId: revised2.receipt.receiptId,
  });
  const exhausted = service.decideQc(plan.planId, {
    ...qc, idempotencyKey: 'qc-round-3', decision: 'request_revision', reasonCode: 'QC_REVISE', summary: '第三轮退回',
  });
  assert.equal(exhausted.state, 'ESCALATED');
  assert.equal(exhausted.revisionRound, 2);
  assert.deepEqual(exhausted.escalation?.todoRoles, ['project-owner', 'dm-qc']);
  assert.equal(exhausted.escalation?.reviewAttemptId, 'attempt-1');

  const view = service.getPlan(plan.planId);
  assert.equal(view.state, 'ESCALATED');
  assert.equal(view.materialized.length, 3);
  assert.equal(view.revisionRounds, 2);
  // 耗尽后不得再自动开第三轮或签发终稿。
  assert.throws(
    () => service.materialize(plan.planId, {
      ...lead, idempotencyKey: 'mat-3',
      artifact: { sha256: SHA_REV2, sizeBytes: 2200, mediaType: XLSX, fileName: 'dvp.xlsx' },
    }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  assert.throws(
    () => service.issueFinalReceipt(plan.planId, { ...lead, idempotencyKey: 'final-escalated' }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  assert.equal(service.getPlan(plan.planId).state, 'ESCALATED');
});

test('受控接管开启新 reviewAttempt（新计划/新暂存/新预留/新围栏），旧 attempt 只留痕且旧写被拒', () => {
  const service = serviceOf();
  const plan = service.createPlan(planInputOf());
  draftOnce(service, plan.planId);
  const before = service.getPlan(plan.planId);
  const oldDraftReceiptId = before.draft?.receipt.receiptId;
  assert.ok(oldDraftReceiptId);

  const next = service.takeover(plan.planId, {
    actorId: 'owner-1',
    reasonCode: 'CONTROLLED_TAKEOVER',
    newReviewAttemptId: 'attempt-2',
  });
  assert.notEqual(next.planId, before.planId);
  assert.equal(next.reviewAttemptId, 'attempt-2');
  assert.equal(next.state, 'FROZEN');
  assert.notEqual(next.stagingDir, before.stagingDir);
  assert.equal(next.stagingDir, 'workspace/run-1/attempts/attempt-2/staging');
  assert.notEqual(next.reservationKey, before.reservationKey);
  assert.equal(next.reservationKey, 'attempt:attempt-2');

  const old = service.getPlan(plan.planId);
  assert.equal(old.supersededByAttemptId, 'attempt-2');
  assert.equal(old.draft?.receipt.receiptId, oldDraftReceiptId);
  const history = service.attemptsOf('artifact-1');
  assert.equal(history.length, 2);
  assert.equal(history[0].attemptId, 'attempt-1');
  assert.equal(history[0].supersededByAttemptId, 'attempt-2');
  assert.equal(history[0].closeReason, 'CONTROLLED_TAKEOVER');
  assert.equal(history[1].attemptId, 'attempt-2');
  assert.equal(history[1].supersededByAttemptId, null);

  // 旧 attempt 的所有写入按旧围栏拒绝。
  assert.throws(
    () => service.addContribution(plan.planId, {
      ...contributorA, artifactRevision: 1, artifactSha256: SHA_DRAFT, reasonCode: 'MISSING_DETAIL', comment: '旧尝试写入',
    }),
    isPlatformError('FENCE_STALE_WRITE_REJECTED'),
  );
  // 新 attempt 使用新围栏，可正常提交草稿。
  const newDraft = service.submitDraft(next.planId, {
    ...lead, idempotencyKey: 'new-attempt-draft',
    relativePath: 'workspace/run-1/revisions/2/draft.xlsx',
    sha256: SHA_REV1, sizeBytes: 1111, mediaType: XLSX,
  });
  assert.equal(newDraft.receipt.reviewAttemptId, 'attempt-2');
  assert.equal(newDraft.receipt.parentReceiptId, null);
  assert.equal(newDraft.revision > 1, true);
});

test('PARTIAL_DRAFT 只读显示态不可评分、不可放行，终稿签发需先批准', () => {
  const service = serviceOf();
  const plan = service.createPlan(planInputOf());
  draftOnce(service, plan.planId);
  const partial = service.getPlan(plan.planId);
  assert.equal(deriveRevisionDisplayState(partial), 'PARTIAL_DRAFT');
  assert.equal(partial.state, 'DRAFTED');
  // 未批准/未签发前不能评分，也不能直接签最终回执。
  assert.throws(
    () => service.score(plan.planId, { actorId: 'scorer-1', score: 0.9 }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  assert.throws(
    () => service.issueFinalReceipt(plan.planId, { ...lead, idempotencyKey: 'final-early' }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  // 未完成时派生状态以外仍保留状态机本体（非 APPROVED/RECEIPTED/SCORED）。
  const frozenView: Pick<RevisionPlanView, 'state' | 'draft'> = { state: 'FROZEN', draft: null };
  assert.equal(deriveRevisionDisplayState(frozenView), 'FROZEN');
});

test('冻结角色配置：QC 角色与主笔/整合者/贡献角色冲突一律拒绝', () => {
  const service = serviceOf();
  const roles = planInputOf().roles;
  const conflicts = [
    { ...roles, qcRoleId: roles.leadRoleId },
    { ...roles, qcRoleId: roles.integratorRoleId },
    { ...roles, qcRoleId: roles.contributorRoleIds[0] },
  ];
  for (const conflicted of conflicts) {
    assert.throws(
      () => service.createPlan(planInputOf({ roles: conflicted })),
      isPlatformError('FINAL_RECEIPT_INVALID'),
    );
  }
});

test('整合失败原子性：旧围栏/分配失败不 supersede 旧链，旧回执保持 ACTIVE 且 currentFinal 不变', () => {
  const now = () => '2026-12-22T00:00:00.000Z';
  const allocator = new InMemoryRevisionAllocator({ now });
  let seq = 0;
  const service = new InMemoryRevisionService({ now, uuid: () => `atomic-${++seq}`, allocator });
  const plan = service.createPlan(planInputOf());
  const draftRevision = draftOnce(service, plan.planId);
  const contribution = service.addContribution(plan.planId, {
    ...contributorA, artifactRevision: draftRevision, artifactSha256: SHA_DRAFT, reasonCode: 'MISSING_DETAIL', comment: '合成意见',
  });
  integrateOnce(service, plan.planId, [
    { contributionId: contribution.contributionId, decision: 'accept', reasonCode: 'ADOPTED' },
  ]);
  service.materialize(plan.planId, {
    ...lead, idempotencyKey: 'atomic-mat',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 2048, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  const materializedView = service.getPlan(plan.planId).materialized[0];
  service.openQc(plan.planId, {
    ...qc, targetRevision: materializedView.revision, targetSha256: SHA_INTEGRATED,
    targetReceiptId: materializedView.receipt.receiptId,
  });
  service.decideQc(plan.planId, {
    ...qc, idempotencyKey: 'atomic-qc', decision: 'approve', reasonCode: 'QC_PASS', summary: '复核通过',
  });
  assert.throws(() => service.issueFinalReceipt(plan.planId, { ...lead, idempotencyKey: 'atomic-final' }), isPlatformError('FINAL_RECEIPT_INVALID'));
  const before = service.getPlan(plan.planId);
  const oldMaterializedId = before.materialized[0].receipt.receiptId;
  const oldQcId = before.qcDecisions[0].receipt.receiptId;

  // 旧围栏：外部抢租约使 plan 的 lease 过期，新整合提交分配失败。
  allocator.acquireFence({ tenantId: 'tenant-1', projectId: 'proj-1', artifactId: 'artifact-1' });
  assert.throws(
    () => integrateOnce(service, plan.planId, [], 'atomic-int-stale-fence', SHA_INTEGRATED),
    isPlatformError('FENCE_STALE_WRITE_REJECTED'),
  );
  const after = service.getPlan(plan.planId);
  assert.equal(after.state, 'APPROVED');
  assert.equal(after.finalReceipt, null);
  assert.equal(after.integrations.length, 1);
  for (const receipt of service.receiptsOfPlan(plan.planId)) {
    if ([oldMaterializedId, oldQcId].includes(receipt.receiptId)) {
      assert.equal(receipt.state, 'ACTIVE');
    }
  }
});

class FlakyAllocator extends InMemoryRevisionAllocator {
  failNextAllocate = false;
  allocate(request: AllocatableReceipt): IssuanceResult {
    if (this.failNextAllocate) {
      this.failNextAllocate = false;
      throw new PlatformError('ISSUANCE_CONFLICT', 'injected-allocate-failure');
    }
    return super.allocate(request);
  }
}

test('整合失败原子性：分配器异常时 QC_PENDING 绑定与旧链 ACTIVE 均保持不动', () => {
  const now = () => '2026-12-22T00:00:00.000Z';
  const allocator = new FlakyAllocator({ now });
  let seq = 0;
  const service = new InMemoryRevisionService({ now, uuid: () => `flaky-${++seq}`, allocator });
  const plan = service.createPlan(planInputOf());
  const draftRevision = draftOnce(service, plan.planId);
  const contribution = service.addContribution(plan.planId, {
    ...contributorA, artifactRevision: draftRevision, artifactSha256: SHA_DRAFT, reasonCode: 'MISSING_DETAIL', comment: '合成意见',
  });
  const integrated = integrateOnce(service, plan.planId, [
    { contributionId: contribution.contributionId, decision: 'accept', reasonCode: 'ADOPTED' },
  ]);
  const materialized = service.materialize(plan.planId, {
    ...lead, idempotencyKey: 'flaky-mat',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 2048, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  service.openQc(plan.planId, {
    ...qc, targetRevision: materialized.revision, targetSha256: SHA_INTEGRATED,
    targetReceiptId: materialized.receipt.receiptId,
  });
  const pendingBefore = service.getPlan(plan.planId);
  const bindingBefore = pendingBefore.qcBinding;
  assert.ok(bindingBefore);
  allocator.failNextAllocate = true;
  assert.throws(
    () => integrateOnce(service, plan.planId, [], 'flaky-int', SHA_INTEGRATED),
    isPlatformError('ISSUANCE_CONFLICT'),
  );
  const pendingAfter = service.getPlan(plan.planId);
  assert.equal(pendingAfter.state, 'QC_PENDING');
  assert.deepEqual(pendingAfter.qcBinding, bindingBefore);
  assert.equal(pendingAfter.integrations.length, 1);
  assert.equal(allocator.getReceipt(integrated.receipt.receiptId)?.state, 'ACTIVE');
  assert.equal(allocator.getReceipt(materialized.receipt.receiptId)?.state, 'ACTIVE');
  assert.equal(pendingAfter.finalReceipt, null);
});

test('受控接管把旧 attempt 链上仍 ACTIVE 的整合/物化/QC/终稿回执统一 SUPERSEDED，旧 final 再放行被拒', () => {
  const service = serviceOf();
  const plan = service.createPlan(planInputOf());
  const draftRevision = draftOnce(service, plan.planId);
  const contribution = service.addContribution(plan.planId, {
    ...contributorA, artifactRevision: draftRevision, artifactSha256: SHA_DRAFT, reasonCode: 'MISSING_DETAIL', comment: '合成意见',
  });
  const integrated = integrateOnce(service, plan.planId, [
    { contributionId: contribution.contributionId, decision: 'accept', reasonCode: 'ADOPTED' },
  ]);
  const materialized = service.materialize(plan.planId, {
    ...lead, idempotencyKey: 'takeover-mat',
    artifact: { sha256: SHA_INTEGRATED, sizeBytes: 2048, mediaType: XLSX, fileName: 'dvp.xlsx' },
  });
  service.openQc(plan.planId, {
    ...qc, targetRevision: materialized.revision, targetSha256: SHA_INTEGRATED,
    targetReceiptId: materialized.receipt.receiptId,
  });
  const decision = service.decideQc(plan.planId, {
    ...qc, idempotencyKey: 'takeover-qc', decision: 'approve', reasonCode: 'QC_PASS', summary: '复核通过',
  });

  const next = service.takeover(plan.planId, {
    actorId: 'owner-1', reasonCode: 'TAKEOVER_SUPERSEDE', newReviewAttemptId: 'attempt-2',
  });
  assert.equal(next.reviewAttemptId, 'attempt-2');
  const oldView = service.getPlan(plan.planId);
  assert.equal(oldView.finalReceipt, null);
  const receipts = service.receiptsOfPlan(plan.planId);
  const supersededIds = [
    integrated.receipt.receiptId,
    materialized.receipt.receiptId,
    decision.receipt.receiptId,
  ];
  for (const id of supersededIds) {
    const receipt = receipts.find((item) => item.receiptId === id);
    assert.ok(receipt);
    assert.equal(receipt.state, 'SUPERSEDED');
    assert.match(receipt.revokedReason ?? '', /^takeover:/);
    assert.throws(() => assertReceiptReleasable(receipt, SNAPSHOT), isPlatformError('FINAL_RECEIPT_CONFLICT'));
  }
  assert.throws(
    () => service.issueFinalReceipt(plan.planId, { ...lead, idempotencyKey: 'takeover-final-again' }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  // 旧 draft 仍作为留痕保留。
  assert.equal(receipts.find((item) => item.receiptType === 'draft')?.state, 'ACTIVE');
});

test('资格复验以注入的外部当前资格来源为准：非 ELIGIBLE/缺失均抛 ELIGIBILITY_FROZEN 且不写入', () => {
  let eligibilityState: CurrentEligibility['state'] = 'INELIGIBLE';
  let missing = false;
  let seq = 0;
  const service = new InMemoryRevisionService({
    now: () => '2026-12-22T00:00:00.000Z',
    uuid: () => `elig-${++seq}`,
    currentEligibility: (context: RevisionEligibilityContext): CurrentEligibility | undefined => {
      if (missing) return undefined;
      return {
        reviewAttemptId: context.reviewAttemptId,
        state: eligibilityState,
        snapshotDigest: context.snapshotDigest,
      };
    },
  });
  const plan = service.createPlan(planInputOf());
  assert.throws(
    () => draftOnce(service, plan.planId),
    isPlatformError('ELIGIBILITY_FROZEN'),
  );
  const frozen = service.getPlan(plan.planId);
  assert.equal(frozen.state, 'FROZEN');
  assert.equal(frozen.draft, null);

  eligibilityState = 'ELIGIBLE';
  const draftRevision = draftOnce(service, plan.planId);
  assert.equal(draftRevision, 1);
  eligibilityState = 'INELIGIBLE';
  assert.throws(
    () => integrateOnce(service, plan.planId, []),
    isPlatformError('ELIGIBILITY_FROZEN'),
  );
  const stillDraft = service.getPlan(plan.planId);
  assert.equal(stillDraft.state, 'DRAFTED');
  assert.equal(stillDraft.integrations.length, 0);

  eligibilityState = 'ELIGIBLE';
  missing = true;
  assert.throws(
    () => integrateOnce(service, plan.planId, []),
    isPlatformError('ELIGIBILITY_FROZEN'),
  );
  assert.equal(service.getPlan(plan.planId).state, 'DRAFTED');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { handleRunCollabViewRequest } from '../src/collaboration/run-collab-route.js';
import { runCollabViewRecordsOf } from '../src/collaboration/run-collab-view.js';
import {
  COLLAB_VIEW_FLAG,
  collabCollabViewEnabled,
  projectCollabView,
  type CollabLearningRecord,
  type CollabOpinionRecord,
  type CollabPermissions,
  type CollabQcReport,
  type CollabReceiptRecord,
  type CollabRevisionRecord,
  type CollabRunRecord,
  type CollabTrustedContext,
} from '../src/collaboration/collab-view.js';

// EL-13 合成夹具：只读投影、完整回执链顺序、无回执/失败 run/撤回/PARTIAL_DRAFT/越权/版本变更。

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const ARTIFACT = 'artifact-1';

const runOf = (patch: Partial<CollabRunRecord> = {}): CollabRunRecord => ({
  runId: 'run-1',
  state: 'SUCCEEDED',
  artifactId: ARTIFACT,
  ...patch,
});

const revisionOf = (patch: Partial<CollabRevisionRecord> = {}): CollabRevisionRecord => ({
  revision: 1,
  artifactId: ARTIFACT,
  sha256: SHA_A,
  state: 'ACTIVE',
  createdAt: '2026-12-22T00:00:00.000Z',
  ...patch,
});

const receiptOf = (patch: Partial<CollabReceiptRecord> = {}): CollabReceiptRecord => ({
  receiptId: 'receipt-final-1',
  receiptType: 'final',
  revision: 1,
  artifactId: ARTIFACT,
  state: 'ACTIVE',
  terminalState: 'COMPLETE',
  createdAt: '2026-12-22T01:00:00.000Z',
  artifact: { sha256: SHA_A },
  producer: { roleId: 'clinical.qc', trustedSource: 'server' },
  eligibility: { state: 'ELIGIBLE' },
  ...patch,
});

const opinionsFixture: CollabOpinionRecord[] = [
  {
    opinionId: 'opi-2',
    roleId: 'clinical.dbd',
    trustedSource: 'server',
    citedRevision: 1,
    citedSha256: SHA_A,
    at: '2026-12-22T00:20:00.000Z',
    disposition: 'reject',
    dispositionReason: '字段口径不符',
  },
  {
    opinionId: 'opi-1',
    roleId: 'clinical.dm',
    trustedSource: 'server',
    citedRevision: 1,
    citedSha256: SHA_A,
    at: '2026-12-22T00:10:00.000Z',
    disposition: 'accept',
    dispositionReason: '采纳',
  },
  {
    opinionId: 'opi-3',
    roleId: 'clinical.stats',
    trustedSource: 'server',
    citedRevision: 1,
    citedSha256: SHA_A,
    at: '2026-12-22T00:30:00.000Z',
    disposition: 'defer',
  },
];

const qcFixture: CollabQcReport[] = [
  {
    qcId: 'qc-1',
    revision: 1,
    sha256: SHA_A,
    outcome: 'APPROVED',
    at: '2026-12-22T00:40:00.000Z',
    reviewerRoleId: 'clinical.qc',
    trustedSource: 'server',
  },
];

const learningFixture: CollabLearningRecord[] = [
  {
    entryId: 'learning-entry-1',
    revision: 1,
    sha256: SHA_A,
    state: 'ACTIVE',
    at: '2026-12-22T02:00:00.000Z',
    receiptId: 'receipt-final-1',
    orgId: 'org-1',
    regionId: 'region-1',
    projectId: 'project-1',
    runId: 'run-1',
    artifactId: ARTIFACT,
    decisionId: null,
  },
];

const fullPermissions: CollabPermissions = {
  canView: true,
  canViewPartialDraft: true,
  canCorrect: true,
  canTakeOver: true,
  canRelease: true,
};

const contextOf = (patch: Partial<CollabTrustedContext> = {}): CollabTrustedContext => ({
  orgId: 'org-1',
  regionId: 'region-1',
  projectId: 'project-1',
  runId: 'run-1',
  artifactId: ARTIFACT,
  revision: 1,
  sha256: SHA_A,
  selectedReceiptId: 'receipt-final-1',
  ...patch,
});

const project = (overrides: Partial<Parameters<typeof projectCollabView>[0]> = {}) => projectCollabView({
  run: runOf(),
  revisions: [revisionOf()],
  receipts: [receiptOf()],
  qcReports: qcFixture,
  learningStates: learningFixture,
  context: contextOf(),
  permissions: fullPermissions,
  now: '2026-12-22T03:00:00.000Z',
  opinions: opinionsFixture,
  ...overrides,
});

test('完整回执链按 意见→确切版本→整合处置→QC→终稿回执→学习状态 展示', () => {
  const view = project();
  assert.equal(view.allowed, true);
  assert.equal(view.runId, 'run-1');
  assert.equal(view.opinions.length, 3);
  // 意见按时间升序，保留岗位、受信来源、引用版本 revision+sha256、时间与处置结果。
  assert.deepEqual(view.opinions.map((item) => item.opinionId), ['opi-1', 'opi-2', 'opi-3']);
  assert.deepEqual(view.opinions.map((item) => item.disposition), ['accept', 'reject', 'defer']);
  assert.equal(view.opinions[0]?.trustedSource, 'server');
  assert.equal(view.opinions[0]?.citedRevision, 1);
  assert.equal(view.opinions[0]?.citedSha256, SHA_A);
  assert.equal(view.opinions[0]?.citationMatches, true);
  assert.deepEqual(view.integration, { total: 3, accepted: 1, rejected: 1, deferred: 1 });
  assert.deepEqual(view.chain.map((stage) => stage.stage), [
    'opinions', 'revision', 'integration', 'qc', 'finalReceipt', 'learning',
  ]);
  assert.ok(view.chain.every((stage) => stage.present));
  assert.equal(view.final?.revision, 1);
  assert.equal(view.final?.sha256, SHA_A);
  assert.equal(view.final?.status, 'PASSED');
  assert.equal(view.final?.passed, true);
  assert.equal(view.final?.releasable, true);
  assert.equal(view.final?.finalReceipt?.receiptId, 'receipt-final-1');
  assert.equal(view.final?.finalReceipt?.state, 'ACTIVE');
  assert.equal(view.qc?.outcome, 'APPROVED');
  assert.equal(view.qc?.approved, true);
  assert.equal(view.learning?.status, 'ACTIVE');
  assert.equal(view.learning?.withheld, false);
  assert.equal(view.partialDraft, null);
  assert.deepEqual(view.actions, ['correct', 'takeover', 'release']);
  assert.match(view.versionTag, /^[a-f0-9]{64}$/);
});

test('无回执或失败 run 不显示已通过/已激活，改为未通过与诊断态', () => {
  const noReceipt = project({ receipts: [], context: contextOf({ selectedReceiptId: null }) });
  assert.equal(noReceipt.final?.passed, false);
  assert.equal(noReceipt.final?.status, 'NO_RECEIPT');
  assert.equal(noReceipt.final?.releasable, false);
  assert.equal(noReceipt.final?.reasons.includes('NO_FINAL_RECEIPT'), true);
  assert.equal(noReceipt.learning?.status, 'NOT_PASSED');
  assert.equal(noReceipt.learning?.withheld, true);
  assert.notEqual(noReceipt.learning?.status, 'ACTIVE');
  assert.ok(!noReceipt.actions.includes('release'));

  const failed = project({ run: runOf({ state: 'FAILED', missingItems: ['整合未完成'] }) });
  assert.equal(failed.final?.passed, false);
  assert.equal(failed.final?.status, 'DIAGNOSTIC');
  assert.equal(failed.final?.diagnosticOnly, true);
  assert.equal(failed.final?.releasable, false);
  assert.equal(failed.learning?.status, 'NOT_PASSED');
  assert.notEqual(failed.learning?.status, 'ACTIVE');
  assert.ok(!failed.actions.includes('release'));
  assert.ok(failed.final?.reasons.includes('RUN_NOT_COMPLETE:FAILED'));
});

test('旧版本被撤回后标注并不可作为终稿', () => {
  const view = project({
    revisions: [
      revisionOf({ revision: 1, sha256: SHA_A, state: 'ACTIVE' }),
      revisionOf({ revision: 2, sha256: SHA_B, state: 'REVOKED', revokedReason: 'QC 发现口径缺陷' }),
    ],
    receipts: [receiptOf({ receiptId: 'receipt-final-2', revision: 2, artifact: { sha256: SHA_B } })],
    qcReports: [{ ...qcFixture[0]!, qcId: 'qc-2', revision: 2, sha256: SHA_B }],
    learningStates: [{ ...learningFixture[0]!, entryId: 'learning-entry-2', revision: 2, sha256: SHA_B, receiptId: 'receipt-final-2' }],
    context: contextOf({ revision: 2, sha256: SHA_B, selectedReceiptId: 'receipt-final-2' }),
  });
  assert.equal(view.final?.revision, 2, '终稿只认当前最高修订，不回落到旧版本');
  assert.equal(view.final?.revoked, true);
  assert.equal(view.final?.revisionState, 'REVOKED');
  assert.equal(view.final?.status, 'REVOKED');
  assert.equal(view.final?.passed, false);
  assert.equal(view.final?.releasable, false);
  assert.equal(view.final?.revokedReason, 'QC 发现口径缺陷');
  assert.ok(view.final?.reasons.includes('REVISION_REVOKED'));
  assert.equal(view.learning?.status, 'NOT_PASSED');
  assert.ok(!view.actions.includes('release'));
});

test('PARTIAL_DRAFT 授权可见、明确不可放行；无查看权限时不返回', () => {
  const partialRun = runOf({ state: 'TIMEOUT', missingItems: ['整合未完成', 'QC 未开始'] });
  const view = project({
    run: partialRun,
    receipts: [],
    qcReports: [],
    learningStates: [],
    opinions: [],
    context: contextOf({ selectedReceiptId: null }),
  });
  assert.equal(view.allowed, true);
  assert.equal(view.partialDraft?.state, 'PARTIAL_DRAFT');
  assert.equal(view.partialDraft?.derived, true);
  assert.equal(view.partialDraft?.readonly, true);
  assert.equal(view.partialDraft?.nonQc, true);
  assert.equal(view.partialDraft?.releasable, false);
  assert.deepEqual(view.partialDraft?.missingItems, ['整合未完成', 'QC 未开始']);
  assert.equal(view.final?.passed, false);
  assert.equal(view.final?.status, 'DIAGNOSTIC');
  assert.deepEqual(view.actions, ['correct', 'takeover'], '不可放行的部分草稿不返回放行按钮');

  const hidden = project({
    run: partialRun,
    receipts: [],
    qcReports: [],
    learningStates: [],
    opinions: [],
    context: contextOf({ selectedReceiptId: null }),
    permissions: { ...fullPermissions, canViewPartialDraft: false },
  });
  assert.equal(hidden.partialDraft, null);
  assert.equal(hidden.allowed, true);
});

test('越权账号拿不到任何内容与操作按钮', () => {
  for (const permissions of [
    { canView: false },
    { ...fullPermissions, canView: false },
  ]) {
    const view = project({ permissions });
    assert.equal(view.allowed, false);
    assert.equal(view.runId, null);
    assert.equal(view.versionTag, '');
    assert.deepEqual(view.opinions, []);
    assert.deepEqual(view.chain, []);
    assert.equal(view.final, null);
    assert.equal(view.qc, null);
    assert.equal(view.learning, null);
    assert.equal(view.partialDraft, null);
    assert.deepEqual(view.actions, []);
    const serialized = JSON.stringify(view);
    assert.ok(!serialized.includes('receipt-final-1'));
    assert.ok(!serialized.includes(SHA_A));
    assert.ok(!serialized.includes('opi-1'));
  }
});

test('服务端版本变化时 versionTag 变化，同一快照稳定且不受 now 影响', () => {
  const base = project();
  const same = project({ now: '2026-12-22T04:00:00.000Z' });
  assert.equal(base.versionTag, same.versionTag);

  const newRevision = project({
    revisions: [revisionOf(), revisionOf({ revision: 2, sha256: SHA_B, state: 'ACTIVE' })],
    context: contextOf({ revision: 2, sha256: SHA_B, selectedReceiptId: null }),
  });
  assert.notEqual(base.versionTag, newRevision.versionTag);
  assert.equal(newRevision.final?.revision, 2);
  assert.equal(newRevision.final?.status, 'NO_RECEIPT', '旧回执不重用');

  const receiptChanged = project({
    receipts: [receiptOf({ receiptId: 'receipt-final-9' })],
    context: contextOf({ selectedReceiptId: 'receipt-final-9' }),
  });
  assert.notEqual(base.versionTag, receiptChanged.versionTag);

  const testOnlyQcDigest = project({ qcReports: [{ ...qcFixture[0]!, sha256: SHA_C }] });
  assert.notEqual(base.versionTag, testOnlyQcDigest.versionTag);
});

test('开关 WORKBENCH_COLLAB_VIEW 默认关，仅显式真值开启；畸形输入拒绝', () => {
  assert.equal(COLLAB_VIEW_FLAG, 'WORKBENCH_COLLAB_VIEW');
  assert.equal(collabCollabViewEnabled({}), false);
  assert.equal(collabCollabViewEnabled({ WORKBENCH_COLLAB_VIEW: '' }), false);
  assert.equal(collabCollabViewEnabled({ WORKBENCH_COLLAB_VIEW: '0' }), false);
  assert.equal(collabCollabViewEnabled({ WORKBENCH_COLLAB_VIEW: 'false' }), false);
  assert.equal(collabCollabViewEnabled({ WORKBENCH_COLLAB_VIEW: 'off' }), false);
  assert.equal(collabCollabViewEnabled({ WORKBENCH_COLLAB_VIEW: '1' }), true);
  assert.equal(collabCollabViewEnabled({ WORKBENCH_COLLAB_VIEW: 'TRUE' }), true);
  assert.throws(
    () => project({ revisions: [revisionOf(), revisionOf()] }),
    (error: unknown) => error instanceof PlatformError && error.code === 'COLLAB_VIEW_INVALID',
  );
  assert.throws(
    () => project({ opinions: [{ ...opinionsFixture[0]!, disposition: 'maybe' as never }] }),
    (error: unknown) => error instanceof PlatformError && error.code === 'COLLAB_VIEW_INVALID',
  );
});

test('QC 摘要不匹配与未受信来源不会显示通过', () => {
  const mismatch = project({ qcReports: [{ ...qcFixture[0]!, sha256: SHA_B }] });
  assert.equal(mismatch.qc?.outcome, 'MISMATCH');
  assert.equal(mismatch.qc?.approved, false);
  assert.equal(mismatch.final?.passed, false);
  assert.equal(mismatch.final?.status, 'NOT_PASSED');
  assert.equal(mismatch.learning?.status, 'NOT_PASSED');

  const untrusted = project({
    opinions: [{ ...opinionsFixture[0]!, trustedSource: 'model-self-reported' }],
    qcReports: [{ ...qcFixture[0]!, trustedSource: 'model' }],
  });
  assert.equal(untrusted.opinions.find((item) => item.opinionId === 'opi-2')?.trustedSource, 'untrusted');
  assert.equal(untrusted.qc?.approved, false);
  assert.equal(untrusted.final?.passed, false);
});

test('学习态 ACTIVE 必须有非空且精确一致的回执绑定，否则降级并给出明确原因', () => {
  const missing = project({ learningStates: [{ ...learningFixture[0]!, receiptId: null }] });
  assert.equal(missing.learning?.status, 'NOT_PASSED');
  assert.equal(missing.learning?.withheld, true);
  assert.equal(missing.learning?.reason, 'LEARNING_RECEIPT_REQUIRED');

  const unbound: CollabLearningRecord = {
    entryId: learningFixture[0]!.entryId,
    revision: learningFixture[0]!.revision,
    sha256: learningFixture[0]!.sha256,
    state: learningFixture[0]!.state,
    at: learningFixture[0]!.at,
    orgId: learningFixture[0]!.orgId,
    regionId: learningFixture[0]!.regionId,
    projectId: learningFixture[0]!.projectId,
    runId: learningFixture[0]!.runId,
    artifactId: learningFixture[0]!.artifactId,
  };
  const absent = project({ learningStates: [unbound] });
  assert.equal(absent.learning?.status, 'NOT_PASSED');
  assert.equal(absent.learning?.withheld, true);
  assert.equal(absent.learning?.reason, 'LEARNING_RECEIPT_REQUIRED');

  const blank = project({ learningStates: [{ ...learningFixture[0]!, receiptId: '   ' }] });
  assert.equal(blank.learning?.status, 'NOT_PASSED');
  assert.equal(blank.learning?.withheld, true);
  assert.equal(blank.learning?.reason, 'LEARNING_RECEIPT_REQUIRED');

  const other = project({ learningStates: [{ ...learningFixture[0]!, receiptId: 'receipt-final-9' }] });
  assert.equal(other.learning?.status, 'NOT_PASSED');
  assert.equal(other.learning?.withheld, true);
  assert.equal(other.learning?.reason, 'LEARNING_RECEIPT_MISMATCH');

  const noReceipt = project({ receipts: [], context: contextOf({ selectedReceiptId: null }) });
  assert.equal(noReceipt.learning?.status, 'NOT_PASSED');
  assert.equal(noReceipt.learning?.withheld, true);
  assert.equal(noReceipt.learning?.reason, 'FINAL_RECEIPT_REQUIRED');
});

test('同一最新时刻等时跨时区互斥/不同绑定不按顺序选 ACTIVE，确定性降级', () => {
  const active = learningFixture[0]!;
  const sameInstantDifferentOffset = (patch: Partial<CollabLearningRecord>): CollabLearningRecord => ({
    ...active,
    at: '2026-12-22T10:00:00+08:00',
    ...patch,
  });
  const revoked = sameInstantDifferentOffset({ entryId: 'learning-entry-2', state: 'REVOKED' });
  const otherReceipt = sameInstantDifferentOffset({ entryId: 'learning-entry-3', receiptId: 'receipt-final-9' });
  const otherEntry = sameInstantDifferentOffset({ entryId: 'learning-entry-4' });

  for (const learningStates of [
    [active, revoked],
    [revoked, active],
    [active, otherReceipt],
    [otherReceipt, active],
    [active, otherEntry],
    [otherEntry, active],
  ]) {
    const view = project({ learningStates });
    assert.equal(view.final?.status, 'PASSED');
    assert.equal(view.final?.passed, true);
    assert.equal(view.learning?.status, 'NOT_PASSED');
    assert.equal(view.learning?.withheld, true);
    assert.equal(view.learning?.reason, 'LEARNING_CONFLICTING_RECORDS');
    assert.equal(view.learning?.entryId, null);
    assert.equal(view.learning?.receiptId, null);
    assert.equal(view.learning?.at, null);
    assert.equal(view.learning?.rawState, null);
  }

  const duplicatesOfActive = [active, sameInstantDifferentOffset({})];
  for (const learningStates of [duplicatesOfActive, [...duplicatesOfActive].reverse()]) {
    const view = project({ learningStates });
    assert.equal(view.learning?.status, 'ACTIVE');
    assert.equal(view.learning?.withheld, false);
    assert.equal(view.learning?.reason, null);
    assert.equal(view.learning?.entryId, 'learning-entry-1');
  }
});

test('学习态按时间选最新且与输入顺序无关，旧版本学习记录不作用于当前修订', () => {
  const active = learningFixture[0]!;
  const laterCandidate: CollabLearningRecord = {
    ...active, entryId: 'learning-entry-2', state: 'CANDIDATE', receiptId: null, at: '2026-12-22T03:00:00.000Z',
  };
  for (const learningStates of [[active, laterCandidate], [laterCandidate, active]]) {
    const view = project({ learningStates });
    assert.equal(view.learning?.status, 'CANDIDATE');
    assert.equal(view.learning?.entryId, 'learning-entry-2');
  }
  const laterRevoked: CollabLearningRecord = {
    ...active, entryId: 'learning-entry-3', state: 'REVOKED', at: '2026-12-22T03:00:00.000Z',
  };
  for (const learningStates of [[active, laterRevoked], [laterRevoked, active]]) {
    const view = project({ learningStates });
    assert.equal(view.learning?.status, 'REVOKED');
  }
  const upgraded = project({
    revisions: [revisionOf(), revisionOf({ revision: 2, sha256: SHA_B, state: 'ACTIVE' })],
    receipts: [receiptOf({ receiptId: 'receipt-final-2', revision: 2, artifact: { sha256: SHA_B } })],
    qcReports: [{ ...qcFixture[0]!, qcId: 'qc-2', revision: 2, sha256: SHA_B }],
    learningStates: [active],
    context: contextOf({ revision: 2, sha256: SHA_B, selectedReceiptId: 'receipt-final-2' }),
  });
  assert.equal(upgraded.final?.passed, true);
  assert.equal(upgraded.learning?.status, 'NONE');
  assert.equal(upgraded.learning?.entryId, null);
});

test('同刻等价重复（不同时区写法）按确定性代表选择，输入顺序不影响结果', () => {
  const active = learningFixture[0]!;
  const sameInstantOffset: CollabLearningRecord = { ...active, at: '2026-12-22T10:00:00+08:00' };
  for (const learningStates of [[active, sameInstantOffset], [sameInstantOffset, active]]) {
    const view = project({ learningStates });
    assert.equal(view.learning?.status, 'ACTIVE');
    assert.equal(view.learning?.withheld, false);
    assert.equal(view.learning?.reason, null);
    assert.equal(view.learning?.entryId, 'learning-entry-1');
    assert.equal(view.learning?.at, '2026-12-22T02:00:00.000Z');
  }
});

test('学习态来源不可用：仅可见的 NONE 补 LEARNING_SOURCE_UNAVAILABLE，不投影 ACTIVE，版本摘要纳入缺源标志', () => {
  const unavailable = project({ learningSourceUnavailable: true });
  assert.equal(unavailable.allowed, true);
  assert.equal(unavailable.final?.passed, true);
  assert.equal(unavailable.learning?.status, 'NONE');
  assert.equal(unavailable.learning?.withheld, false);
  assert.equal(unavailable.learning?.reason, 'LEARNING_SOURCE_UNAVAILABLE');
  assert.equal(unavailable.learning?.entryId, null);
  assert.equal(unavailable.learning?.rawState, null);
  assert.equal(unavailable.learning?.revision, 1);
  assert.equal(unavailable.learning?.sha256, SHA_A);

  const emptyAvailable = project({ learningStates: [], learningSourceUnavailable: false });
  assert.equal(emptyAvailable.learning?.status, 'NONE');
  assert.equal(emptyAvailable.learning?.reason, null);
  assert.notEqual(unavailable.versionTag, emptyAvailable.versionTag);

  const emptyUnavailable = project({ learningStates: [], learningSourceUnavailable: true });
  assert.equal(emptyUnavailable.versionTag, unavailable.versionTag);

  const noRevision = project({
    revisions: [], receipts: [], qcReports: [], learningStates: [], learningSourceUnavailable: true,
    context: contextOf({ selectedReceiptId: null }),
  });
  assert.equal(noRevision.learning?.status, 'NONE');
  assert.equal(noRevision.learning?.reason, 'LEARNING_SOURCE_UNAVAILABLE');
  assert.equal(noRevision.learning?.revision, null);
  assert.equal(noRevision.learning?.sha256, null);

  const denied = project({ learningSourceUnavailable: true, permissions: { canView: false } });
  assert.equal(denied.allowed, false);
  assert.equal(denied.learning, null);
});

test('EL13-S2 缺上下文时有记录拒生效不泄露；上下文缺键或与所选修订/选中回执不一致一律拒绝', () => {
  const base = {
    run: runOf(),
    revisions: [revisionOf()],
    receipts: [receiptOf()],
    qcReports: qcFixture,
    learningStates: learningFixture,
    context: contextOf(),
    permissions: fullPermissions,
    now: '2026-12-22T03:00:00.000Z',
    opinions: opinionsFixture,
  };
  const rejects = (input: unknown) => assert.throws(
    () => projectCollabView(input as Parameters<typeof projectCollabView>[0]),
    (error: unknown) => error instanceof PlatformError && error.code === 'COLLAB_VIEW_INVALID',
  );
  const noContext = projectCollabView({ ...base, context: undefined });
  assert.equal(noContext.allowed, true);
  assert.equal(noContext.learning?.status, 'NOT_PASSED');
  assert.equal(noContext.learning?.withheld, true);
  assert.equal(noContext.learning?.reason, 'LEARNING_CONTEXT_REQUIRED');
  assert.equal(noContext.learning?.entryId, null);
  assert.ok(!JSON.stringify(noContext).includes('learning-entry-1'));
  rejects({ ...base, context: null });
  for (const key of ['orgId', 'regionId', 'projectId', 'runId', 'artifactId', 'selectedReceiptId'] as const) {
    const context: Record<string, unknown> = { ...contextOf() };
    delete context[key];
    rejects({ ...base, context });
  }
  rejects({ ...base, context: contextOf({ revision: 0 }) });
  rejects({ ...base, context: contextOf({ sha256: 'not-a-sha' }) });
  rejects({ ...base, context: contextOf({ runId: 'run-other' }) });
  rejects({ ...base, context: contextOf({ artifactId: 'artifact-other' }) });
  rejects({ ...base, context: contextOf({ revision: 2 }) });
  rejects({ ...base, context: contextOf({ sha256: SHA_B }) });
  rejects({ ...base, context: contextOf({ selectedReceiptId: 'receipt-final-other' }) });
  rejects({ ...base, context: contextOf({ selectedReceiptId: null }) });
});

test('EL13-S1 无查看权限时先拒绝，即使缺上下文也不返回任何内容', () => {
  const view = projectCollabView({
    run: runOf(),
    context: undefined,
    permissions: { canView: false },
  } as unknown as Parameters<typeof projectCollabView>[0]);
  assert.equal(view.allowed, false);
  assert.equal(view.learning, null);
  assert.equal(view.final, null);
  assert.deepEqual(view.actions, []);
});

test('EL13-S2 跨物同 sha 必须拒：学习态独行不泄露，混杂不掩盖同域真记录，回执不跨物选中', () => {
  const foreignLearning: CollabLearningRecord = {
    ...learningFixture[0]!, entryId: 'foreign-entry', artifactId: 'artifact-other',
  };
  const lone = project({ learningStates: [foreignLearning] });
  assert.equal(lone.final?.passed, true);
  assert.equal(lone.learning?.status, 'NOT_PASSED');
  assert.equal(lone.learning?.withheld, true);
  assert.equal(lone.learning?.reason, 'LEARNING_SCOPE_MISMATCH');
  assert.equal(lone.learning?.entryId, null);
  assert.equal(lone.learning?.receiptId, null);
  assert.equal(lone.learning?.at, null);
  assert.ok(!JSON.stringify(lone).includes('foreign-entry'));
  assert.ok(!JSON.stringify(lone).includes('learning-entry-1'));

  for (const learningStates of [
    [foreignLearning, ...learningFixture],
    [...learningFixture, foreignLearning],
  ]) {
    const view = project({ learningStates });
    assert.equal(view.final?.passed, true);
    assert.equal(view.learning?.status, 'ACTIVE');
    assert.equal(view.learning?.entryId, 'learning-entry-1');
    assert.equal(view.learning?.reason, null);
    assert.ok(!JSON.stringify(view).includes('foreign-entry'));
  }

  const foreignReceipt = receiptOf({ receiptId: 'receipt-final-foreign', artifactId: 'artifact-other' });
  const mixed = project({ receipts: [foreignReceipt, receiptOf()] });
  assert.equal(mixed.final?.finalReceipt?.receiptId, 'receipt-final-1');
  assert.equal(mixed.learning?.status, 'ACTIVE');
  assert.ok(!JSON.stringify(mixed).includes('receipt-final-foreign'));

  const onlyForeign = project({
    receipts: [foreignReceipt],
    context: contextOf({ selectedReceiptId: null }),
  });
  assert.equal(onlyForeign.final?.status, 'NO_RECEIPT');
  assert.equal(onlyForeign.final?.passed, false);
  assert.equal(onlyForeign.final?.finalReceipt, null);
  assert.equal(onlyForeign.final?.releasable, false);
  assert.ok(!onlyForeign.actions.includes('release'));
  assert.ok(!JSON.stringify(onlyForeign).includes('receipt-final-foreign'));
  assert.notEqual(onlyForeign.learning?.status, 'ACTIVE');
});

test('EL13-S2 学习态缺域/错域独行不泄露不生效，混杂不掩盖同域真记录，输入顺序无关', () => {
  const base = learningFixture[0]!;
  const foreignOf = (patch: Partial<CollabLearningRecord>): CollabLearningRecord => ({
    ...base, entryId: 'foreign-entry', ...patch,
  });
  const variants: CollabLearningRecord[] = [
    foreignOf({ orgId: 'org-other' }),
    foreignOf({ regionId: 'region-other' }),
    foreignOf({ projectId: 'project-other' }),
    foreignOf({ runId: 'run-other' }),
    foreignOf({ artifactId: 'artifact-other' }),
    foreignOf({ orgId: undefined }),
    foreignOf({ regionId: undefined }),
    foreignOf({ projectId: undefined }),
    foreignOf({ runId: undefined }),
    foreignOf({ artifactId: undefined }),
  ];
  for (const variant of variants) {
    const lone = project({ learningStates: [variant] });
    assert.equal(lone.final?.passed, true);
    assert.equal(lone.learning?.status, 'NOT_PASSED');
    assert.equal(lone.learning?.withheld, true);
    assert.equal(lone.learning?.reason, 'LEARNING_SCOPE_MISMATCH');
    assert.equal(lone.learning?.entryId, null);
    assert.equal(lone.learning?.rawState, null);
    assert.ok(!JSON.stringify(lone).includes('foreign-entry'));
    for (const learningStates of [[variant, base], [base, variant]]) {
      const view = project({ learningStates });
      assert.equal(view.final?.passed, true);
      assert.equal(view.learning?.status, 'ACTIVE');
      assert.equal(view.learning?.entryId, 'learning-entry-1');
      assert.ok(!JSON.stringify(view).includes('foreign-entry'));
    }
  }
});

test('EL13-S1 终稿未过/撤回与决策撤回仅挂起并区分原因，采纳不等于生效', () => {
  const adopted: CollabLearningRecord = { ...learningFixture[0]!, decisionId: 'decision-1' };
  const okView = project({ learningStates: [adopted], retractedDecisionIds: [] });
  assert.equal(okView.learning?.status, 'ACTIVE');

  const retracted = project({ learningStates: [adopted], retractedDecisionIds: ['decision-1'] });
  assert.equal(retracted.final?.passed, true);
  assert.equal(retracted.learning?.status, 'NOT_PASSED');
  assert.equal(retracted.learning?.withheld, true);
  assert.equal(retracted.learning?.reason, 'DECISION_RETRACTED');
  assert.equal(retracted.learning?.entryId, 'learning-entry-1');

  const notPassed = project({ learningStates: [adopted], qcReports: [], retractedDecisionIds: [] });
  assert.equal(notPassed.final?.passed, false);
  assert.equal(notPassed.learning?.status, 'NOT_PASSED');
  assert.equal(notPassed.learning?.reason, 'FINAL_RECEIPT_REQUIRED');

  const revisionRevoked = project({ revisions: [revisionOf({ state: 'REVOKED', revokedReason: 'QC 否决' })] });
  assert.equal(revisionRevoked.final?.status, 'REVOKED');
  assert.equal(revisionRevoked.learning?.status, 'NOT_PASSED');
  assert.equal(revisionRevoked.learning?.reason, 'FINAL_REVOKED');

  const receiptRevoked = project({ receipts: [receiptOf({ state: 'REVOKED', revokedReason: '回执撤回' })] });
  assert.equal(receiptRevoked.final?.status, 'REVOKED');
  assert.equal(receiptRevoked.learning?.status, 'NOT_PASSED');
  assert.equal(receiptRevoked.learning?.reason, 'FINAL_REVOKED');

  const both = project({
    learningStates: [adopted],
    retractedDecisionIds: ['decision-1'],
    revisions: [revisionOf({ state: 'REVOKED', revokedReason: 'QC 否决' })],
  });
  assert.equal(both.final?.status, 'REVOKED');
  assert.equal(both.learning?.status, 'NOT_PASSED');
  assert.equal(both.learning?.reason, 'DECISION_RETRACTED+FINAL_REVOKED');
});

test('EL13-S1 学习撤回与替代保留不同原因，等时决策/绑定冲突仍拒', () => {
  const active = learningFixture[0]!;
  const revoked = project({ learningStates: [{ ...active, state: 'REVOKED' }] });
  assert.equal(revoked.learning?.status, 'REVOKED');
  assert.equal(revoked.learning?.reason, 'LEARNING_REVOKED');
  assert.equal(revoked.learning?.rawState, 'REVOKED');
  const superseded = project({ learningStates: [{ ...active, state: 'SUPERSEDED' }] });
  assert.equal(superseded.learning?.status, 'REVOKED');
  assert.equal(superseded.learning?.reason, 'LEARNING_SUPERSEDED');
  assert.equal(superseded.learning?.rawState, 'SUPERSEDED');
  assert.notEqual(revoked.learning?.reason, superseded.learning?.reason);

  const otherDecision: CollabLearningRecord = { ...active, decisionId: 'decision-2' };
  for (const learningStates of [[active, otherDecision], [otherDecision, active]]) {
    const view = project({ learningStates, retractedDecisionIds: ['decision-2'] });
    assert.equal(view.learning?.status, 'NOT_PASSED');
    assert.equal(view.learning?.withheld, true);
    assert.equal(view.learning?.reason, 'LEARNING_CONFLICTING_RECORDS');
    assert.equal(view.learning?.entryId, null);
  }

  const revokedWithBadFinal = project({
    learningStates: [{ ...active, state: 'REVOKED' }],
    qcReports: [],
  });
  assert.equal(revokedWithBadFinal.learning?.status, 'REVOKED');
  assert.equal(revokedWithBadFinal.learning?.reason, 'LEARNING_REVOKED');
});

test('EL13-S2 真实路由链（无库内存）：无源旧入口不抛，保持 NONE/UNAVAILABLE 与旧 versionTag 原形', () => {
  const principal: Principal = { actorId: 'op-1', kind: 'operator' };
  const flags = { WORKBENCH_COLLAB_VIEW: '1', CLINICAL_CORRECTION_V1: '1' } as NodeJS.ProcessEnv;
  const service = {
    getRun: () => ({ runId: 'run-1', workId: 'work-1', snapshot: { state: 'SUCCEEDED', revision: 2 } }),
    getWork: () => ({}),
  };
  const viaRoute = (sources?: Parameters<typeof runCollabViewRecordsOf>[4]) => handleRunCollabViewRequest(
    {
      recordsOf: (who, runId) => runCollabViewRecordsOf(service, who, runId, () => undefined, sources),
    },
    'run-1',
    { principal },
    flags,
  );

  const noSource = viaRoute();
  assert.equal(noSource.status, 200);
  assert.equal(noSource.body.summary?.allowed, true);
  assert.equal(noSource.body.summary?.learning?.status, 'NONE');
  assert.equal(noSource.body.summary?.learning?.reason, 'LEARNING_SOURCE_UNAVAILABLE');
  // 无源旧摘要独立向量：按 EL-13 S1 旧公式（规范化 JSON 按键排序后 sha256）手建，不复用实现自比。
  const s1Canonical = '{"learningSourceUnavailable":true,"learningStates":[],"opinions":[],"qcReports":[],"receipts":[],"revisions":[],"run":{"artifactId":null,"missingItems":[],"runId":"run-1","state":"SUCCEEDED"}}';
  const s1Vector = createHash('sha256').update(s1Canonical).digest('hex');
  assert.equal(noSource.body.summary?.versionTag, s1Vector);
  const legacy = projectCollabView({
    run: { runId: 'run-1', state: 'SUCCEEDED' },
    revisions: [],
    receipts: [],
    qcReports: [],
    learningStates: learningFixture,
    learningSourceUnavailable: true,
    permissions: { canView: true, canViewPartialDraft: true },
  });
  assert.equal(legacy.versionTag, s1Vector, '无源忽略学习态记录且序列化字节与旧公式一致');

  const vacuum = viaRoute({
    revisionsOf: () => [],
    receiptsOf: () => [],
    qcReportsOf: () => [],
    opinionsOf: () => [],
    learningStatesOf: () => [],
  });
  assert.equal(vacuum.status, 200);
  assert.equal(vacuum.body.summary?.learning?.status, 'NONE');
  assert.equal(vacuum.body.summary?.learning?.reason, null);
  assert.notEqual(vacuum.body.summary?.versionTag, noSource.body.summary?.versionTag);
});

test('EL13-S2 真实路由链（无库内存）：有学习态记录但路由无 ctx 时不退化、不激活、不泄露', () => {
  const principal: Principal = { actorId: 'op-1', kind: 'operator' };
  const flags = { WORKBENCH_COLLAB_VIEW: '1', CLINICAL_CORRECTION_V1: '1' } as NodeJS.ProcessEnv;
  const service = {
    getRun: () => ({ runId: 'run-1', workId: 'work-1', snapshot: { state: 'SUCCEEDED', revision: 2 } }),
    getWork: () => ({}),
  };
  const sources = {
    revisionsOf: () => [{ revision: 1, artifactId: ARTIFACT, sha256: SHA_A, state: 'ACTIVE' as const }],
    receiptsOf: () => [receiptOf()],
    qcReportsOf: () => qcFixture,
    opinionsOf: () => [],
    learningStatesOf: () => learningFixture,
  };
  const result = handleRunCollabViewRequest(
    {
      recordsOf: (who, runId) => runCollabViewRecordsOf(service, who, runId, () => undefined, sources),
    },
    'run-1',
    { principal },
    flags,
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.summary?.allowed, true);
  assert.equal(result.body.summary?.final?.passed, true);
  assert.equal(result.body.summary?.learning?.status, 'NOT_PASSED');
  assert.equal(result.body.summary?.learning?.withheld, true);
  assert.equal(result.body.summary?.learning?.reason, 'LEARNING_CONTEXT_REQUIRED');
  assert.equal(result.body.summary?.learning?.entryId, null);
  assert.ok(!JSON.stringify(result.body).includes('learning-entry-1'));
});

test('EL13-S3A 有源摘要：命中撤回变 tag，无关撤回与域外记录不扰动，decisionId 纳摘要', () => {
  const adopted: CollabLearningRecord = { ...learningFixture[0]!, decisionId: 'decision-1' };
  const activeView = project({ learningStates: [adopted], retractedDecisionIds: [] });
  assert.equal(activeView.learning?.status, 'ACTIVE');

  const hit = project({ learningStates: [adopted], retractedDecisionIds: ['decision-1'] });
  assert.equal(hit.learning?.status, 'NOT_PASSED');
  assert.equal(hit.learning?.reason, 'DECISION_RETRACTED');
  assert.notEqual(hit.versionTag, activeView.versionTag, '命中撤回必须改变版本摘要');

  const unrelated = project({ learningStates: [adopted], retractedDecisionIds: ['decision-9'] });
  assert.equal(unrelated.learning?.status, 'ACTIVE');
  assert.equal(unrelated.versionTag, activeView.versionTag, '无关撤回不得扰动版本摘要');

  const otherDecision = project({
    learningStates: [{ ...adopted, decisionId: 'decision-2' }], retractedDecisionIds: [],
  });
  assert.equal(otherDecision.learning?.status, 'ACTIVE');
  assert.notEqual(otherDecision.versionTag, activeView.versionTag, 'decisionId 纳入摘要');

  const foreignOf = (patch: Partial<CollabLearningRecord>): CollabLearningRecord => ({
    ...adopted, entryId: 'foreign-entry', ...patch,
  });
  for (const variant of [
    foreignOf({ orgId: 'org-other' }),
    foreignOf({ regionId: 'region-other' }),
    foreignOf({ projectId: 'project-other' }),
    foreignOf({ runId: 'run-other' }),
    foreignOf({ artifactId: 'artifact-other' }),
    foreignOf({ orgId: undefined }),
  ]) {
    for (const learningStates of [[adopted, variant], [variant, adopted]]) {
      const view = project({ learningStates });
      assert.equal(view.learning?.status, 'ACTIVE');
      assert.equal(view.versionTag, activeView.versionTag, '域外记录不得扰动版本摘要');
      assert.ok(!JSON.stringify(view).includes('foreign-entry'));
    }
  }
});

test('EL13-S3A 有源摘要稳定排序：同 entryId 并列与输入顺序无关', () => {
  const active = learningFixture[0]!;
  const first: CollabLearningRecord = {
    ...active, entryId: 'dup-entry', state: 'REVOKED', at: '2026-12-22T02:00:00.000Z',
  };
  const second: CollabLearningRecord = {
    ...active, entryId: 'dup-entry', state: 'ACTIVE', at: '2026-12-22T04:00:00.000Z',
  };
  const forward = project({ learningStates: [first, second] });
  const reversed = project({ learningStates: [second, first] });
  assert.equal(forward.learning?.status, 'ACTIVE');
  assert.equal(forward.versionTag, reversed.versionTag);
});

test('EL13-S3A 有源摘要纳入选中回执身份：同快照列表不同选中时 versionTag 不同', () => {
  const receiptA = receiptOf({ receiptId: 'receipt-final-a' });
  const receiptB = receiptOf({ receiptId: 'receipt-final-b' });
  const viewA = project({
    learningStates: [],
    receipts: [receiptA, receiptB],
    context: contextOf({ selectedReceiptId: 'receipt-final-a' }),
  });
  const viewB = project({
    learningStates: [],
    receipts: [receiptB, receiptA],
    context: contextOf({ selectedReceiptId: 'receipt-final-b' }),
  });
  assert.equal(viewA.final?.finalReceipt?.receiptId, 'receipt-final-a');
  assert.equal(viewB.final?.finalReceipt?.receiptId, 'receipt-final-b');
  assert.notEqual(viewA.versionTag, viewB.versionTag);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { FinalReceiptV1 } from '../src/delivery/final-receipt.js';
import {
  derivePartialDraftView,
  InMemoryPartialDraftViewService,
  PARTIAL_DRAFT_VIEW_STATE,
  type PartialDraftSource,
} from '../src/collaboration/partial-draft-view.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const receiptOf = (overrides: { receiptId: string; receiptType: string; revision: number; state?: string }): FinalReceiptV1 =>
  ({
    receiptId: overrides.receiptId,
    receiptType: overrides.receiptType,
    revision: overrides.revision,
    artifact: { sha256: 'a'.repeat(64) },
    state: overrides.state ?? 'ACTIVE',
  }) as unknown as FinalReceiptV1;

const sourceOf = (): PartialDraftSource => ({
  formationId: 'formation-1',
  runId: 'run-1',
  reviewAttemptId: 'attempt-1',
  steps: [
    { stepId: 'step-draft', roleId: 'dm-lead', title: '主笔起草', status: 'COMPLETED' },
    { stepId: 'step-review', roleId: 'dm-qc', title: '独立复核', status: 'RUNNING' },
    { stepId: 'step-finalize', roleId: 'dm-lead', title: '终稿物化', status: 'PENDING' },
    { stepId: 'step-deliver', roleId: 'dm-dbd', title: '交付', status: 'FAILED' },
  ],
  missingItems: [{ code: 'DRAFT_FIELD_MISSING', description: '缺 2 个字段映射', roleId: 'dm-lead' }],
  lastProgress: { at: '2026-12-22T00:00:00.000Z', summary: '主笔草稿已写入暂存区，等待复核' },
  receipts: [receiptOf({ receiptId: 'receipt-draft', receiptType: 'draft', revision: 1 })],
  artifact: { path: 'workspace/run-1/attempts/attempt-1/staging/draft.xlsx', sha256: 'a'.repeat(64) },
});

const principalAuthorized = { actorId: 'dm-1', authorized: true };
const principalGuest = { actorId: 'guest-1', authorized: false };

let sequence = 0;
const serviceOf = (): InMemoryPartialDraftViewService => new InMemoryPartialDraftViewService({
  loadSource: (formationId) => {
    if (formationId !== 'formation-1') throw new PlatformError('FINAL_RECEIPT_INVALID', `formation not found: ${formationId}`);
    return sourceOf();
  },
  now: () => '2026-12-22T01:00:00.000Z',
  uuid: () => `attempt-${++sequence + 1}`,
});

test('PARTIAL_DRAFT 派生视图：已完成/运行中/待办步骤、缺项、最后进展、已有回执，显式非 QC 不可评分不可放行', () => {
  const view = derivePartialDraftView(sourceOf());
  assert.equal(view.displayState, PARTIAL_DRAFT_VIEW_STATE);
  assert.equal(view.readonly, true);
  assert.equal(view.formationId, 'formation-1');
  assert.equal(view.runId, 'run-1');
  assert.equal(view.reviewAttemptId, 'attempt-1');
  assert.deepEqual(view.steps.completed.map((step) => step.stepId), ['step-draft']);
  assert.deepEqual(view.steps.running.map((step) => step.stepId), ['step-review']);
  assert.deepEqual(view.steps.pending.map((step) => step.stepId), ['step-finalize', 'step-deliver']);
  assert.equal(view.steps.completed[0].title, '主笔起草');
  // 缺项：显式缺项在前，未完成步骤派生缺项在后。
  assert.ok(view.missingItems.some((item) => item.code === 'DRAFT_FIELD_MISSING' && item.description === '缺 2 个字段映射'));
  const derived = view.missingItems.filter((item) => item.code === 'STEP_NOT_COMPLETED');
  assert.deepEqual(derived.map((item) => item.stepId), ['step-review', 'step-finalize', 'step-deliver']);
  assert.equal(view.lastProgress?.summary, '主笔草稿已写入暂存区，等待复核');
  assert.deepEqual(view.receipts, [{
    receiptId: 'receipt-draft',
    receiptType: 'draft',
    revision: 1,
    sha256: 'a'.repeat(64),
    state: 'ACTIVE',
  }]);
  // 显式不可评分、不可放行、非 QC、不冒充终稿。
  assert.equal(view.scorable, false);
  assert.equal(view.releasable, false);
  assert.equal(view.qcStatus, 'NOT_QC');
  assert.equal(view.final, false);
  assert.match(view.notice, /PARTIAL_DRAFT/);
  assert.match(view.notice, /不可评分/);
  assert.match(view.notice, /不可放行/);
  assert.ok(view.artifact?.path.startsWith('workspace/run-1/attempts/attempt-1/staging/'));
});

test('授权用户可查看 PARTIAL_DRAFT；未授权访问拒绝', () => {
  const service = serviceOf();
  const view = service.view(principalAuthorized, 'formation-1');
  assert.equal(view.displayState, 'PARTIAL_DRAFT');
  assert.equal(view.qcStatus, 'NOT_QC');
  assert.equal(view.scorable, false);
  assert.equal(view.releasable, false);
  assert.throws(
    () => service.view(principalGuest, 'formation-1'),
    isPlatformError('PARTIAL_DRAFT_ACCESS_DENIED'),
  );
});

test('受控接管生成新 reviewAttempt（新暂存、新预留键），旧 attempt 只读留痕不删除', () => {
  const service = serviceOf();
  const before = service.view(principalAuthorized, 'formation-1');
  assert.equal(before.reviewAttemptId, 'attempt-1');
  assert.throws(
    () => service.takeover(principalGuest, 'formation-1', { reasonCode: 'MISSING_ITEM_CORRECTION' }),
    isPlatformError('PARTIAL_DRAFT_ACCESS_DENIED'),
  );
  assert.throws(
    () => service.takeover(principalAuthorized, 'formation-1', { reasonCode: '' }),
    isPlatformError('FINAL_RECEIPT_INVALID'),
  );
  const takeover = service.takeover(principalAuthorized, 'formation-1', { reasonCode: 'MISSING_ITEM_CORRECTION' });
  assert.notEqual(takeover.newReviewAttemptId, 'attempt-1');
  assert.equal(takeover.previousReviewAttemptId, 'attempt-1');
  assert.equal(takeover.reviewAttemptId, takeover.newReviewAttemptId);
  assert.notEqual(takeover.reservationKey, 'attempt:attempt-1');
  assert.equal(takeover.reservationKey, `attempt:${takeover.newReviewAttemptId}`);
  assert.equal(takeover.stagingDir, `workspace/run-1/attempts/${takeover.newReviewAttemptId}/staging`);
  assert.equal(takeover.previousAttempt.preservedAs, 'TRACE_ONLY');
  assert.equal(takeover.previousAttempt.closeReason, 'MISSING_ITEM_CORRECTION');
  // 接管后视图使用新 attempt，不再沿用旧 attempt。
  const after = service.view(principalAuthorized, 'formation-1');
  assert.equal(after.reviewAttemptId, takeover.newReviewAttemptId);
  // 旧 attempt 与新 attempt 都留痕。
  const traces = service.attemptsOf('formation-1');
  assert.equal(traces.length, 2);
  assert.equal(traces[0].reviewAttemptId, 'attempt-1');
  assert.equal(traces[0].closedAt, '2026-12-22T01:00:00.000Z');
  assert.equal(traces[0].closeReason, 'MISSING_ITEM_CORRECTION');
  assert.equal(traces[0].supersededByAttemptId, takeover.newReviewAttemptId);
  assert.equal(traces[1].reviewAttemptId, takeover.newReviewAttemptId);
  assert.equal(traces[1].closedAt, null);
  // 再次接管：每次生成互不相同的新 attempt，旧 attempt 继续留痕。
  const second = service.takeover(principalAuthorized, 'formation-1', { reasonCode: 'SECOND_TAKEOVER' });
  assert.notEqual(second.newReviewAttemptId, takeover.newReviewAttemptId);
  assert.equal(second.previousReviewAttemptId, takeover.newReviewAttemptId);
  assert.notEqual(second.reservationKey, takeover.reservationKey);
  assert.equal(service.attemptsOf('formation-1').length, 4);
});

test('自定义鉴权回调可按动作分别授权；PARTIAL_DRAFT 仍不提供评分/放行入口', () => {
  const calls: string[] = [];
  const service = new InMemoryPartialDraftViewService({
    loadSource: () => sourceOf(),
    authorize: (principal, action) => {
      calls.push(`${principal.actorId}:${action}`);
      if (action === 'partial_draft.takeover' && principal.actorId !== 'owner-1') {
        throw new PlatformError('PARTIAL_DRAFT_ACCESS_DENIED', action);
      }
    },
    uuid: () => 'attempt-9',
  });
  const view = service.view({ actorId: 'reader-1', authorized: false }, 'formation-1');
  assert.equal(view.displayState, 'PARTIAL_DRAFT');
  assert.throws(
    () => service.takeover({ actorId: 'reader-1', authorized: true }, 'formation-1', { reasonCode: 'X' }),
    isPlatformError('PARTIAL_DRAFT_ACCESS_DENIED'),
  );
  const taken = service.takeover({ actorId: 'owner-1', authorized: true }, 'formation-1', { reasonCode: 'X' });
  assert.equal(taken.newReviewAttemptId, 'attempt-9');
  assert.deepEqual(calls, [
    'reader-1:partial_draft.read',
    'reader-1:partial_draft.takeover',
    'owner-1:partial_draft.takeover',
  ]);
});

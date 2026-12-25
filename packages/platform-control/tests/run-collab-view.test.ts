/** EL-13 run 协作视图用例（定点单测，不落库不联网）：路由匹配、开关组合独立性、越权 fail-closed、
 *  无 QC 非终稿、撤回不显示有效、学习 ACTIVE 无可放行终稿回执时降级未通过（纠错≠证明改善）、
 *  work.edit 探针拒绝折算 canCorrect=false 且策略面不可用原样上抛。EL13-S3B：可信上下文经 contextOf
 *  权威源授权后透传（形状不完整不可构建、未授权零取数），各成维互不遮盖。夹具全部为合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthorizationError, type Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';
import {
  buildRunCollabViewResponse,
  clinicalCorrectionV1Enabled,
  runCollabViewRecordsOf,
  type RunCollabViewRecords,
  type RunCollabViewServiceLike,
} from '../src/collaboration/run-collab-view.js';
import { handleRunCollabViewRequest, matchRunCollabViewRoute } from '../src/collaboration/run-collab-route.js';
import type { CollabLearningRecord, CollabTrustedContext } from '../src/collaboration/collab-view.js';

const AT = '2026-12-22T00:00:00.000Z';
const SHA = 'a'.repeat(64);
const operator: Principal = { actorId: 'op-1', kind: 'operator' };
const FLAGS_ON = { WORKBENCH_COLLAB_VIEW: '1', CLINICAL_CORRECTION_V1: '1' } as NodeJS.ProcessEnv;
const COLLAB_ONLY = { WORKBENCH_COLLAB_VIEW: '1' } as NodeJS.ProcessEnv;
const CORRECTION_ONLY = { CLINICAL_CORRECTION_V1: '1' } as NodeJS.ProcessEnv;

const TRUSTED_CONTEXT: CollabTrustedContext = {
  orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', runId: 'run-1',
  artifactId: 'art-2', revision: 2, sha256: SHA, selectedReceiptId: null,
};
const scopedRecord = (overrides: Partial<CollabLearningRecord> = {}): CollabLearningRecord => ({
  entryId: 'e-1', revision: 2, sha256: SHA, state: 'ACTIVE', at: AT, receiptId: null, orgId: 'org-1',
  regionId: 'region-1', projectId: 'proj-1', runId: 'run-1', artifactId: 'art-2', ...overrides,
});

const editableRecords = (overrides: Partial<RunCollabViewRecords> = {}): RunCollabViewRecords => ({
  run: { runId: 'run-1', state: 'SUCCEEDED' },
  workId: 'work-1',
  canEditWork: true,
  authoritativeRevision: 2,
  ...overrides,
});

test('路由匹配：GET /api/runs/:id/collab-view 命中，其余方法与路径不命中', () => {
  assert.deepEqual(matchRunCollabViewRoute('GET', ['api', 'runs', 'run-1', 'collab-view']), { runId: 'run-1' });
  assert.deepEqual(matchRunCollabViewRoute('GET', ['runs', 'run-1', 'collab-view']), { runId: 'run-1' });
  assert.equal(matchRunCollabViewRoute('POST', ['api', 'runs', 'run-1', 'collab-view']), null);
  assert.equal(matchRunCollabViewRoute('GET', ['api', 'runs', 'run-1', 'receipt']), null);
  assert.equal(matchRunCollabViewRoute('GET', ['api', 'runs', '', 'collab-view']), null);
  assert.equal(matchRunCollabViewRoute('GET', ['api', 'runs', 'run-1']), null);
});

test('正例：两开关开启 + work.edit + 权威版本 → canCorrect=true，六段如实缺项（无QC非终稿）', () => {
  const body = buildRunCollabViewResponse(editableRecords(), FLAGS_ON);
  assert.deepEqual(
    Object.keys(body).sort(),
    ['canCorrect', 'collabEnabled', 'runId', 'summary', 'workId'],
  );
  assert.equal(body.runId, 'run-1');
  assert.equal(body.workId, 'work-1');
  assert.equal(body.canCorrect, true);
  assert.equal(body.collabEnabled, true);
  assert.ok(body.summary);
  assert.equal(body.summary.allowed, true);
  assert.equal(body.summary.chain.length, 6);
  assert.equal(body.summary.final?.status, 'NO_RECEIPT');
  assert.equal(body.summary.final?.passed, false);
  assert.equal(body.summary.final?.releasable, false);
  assert.equal(body.summary.qc?.outcome, 'MISSING');
  assert.equal(body.summary.learning?.status, 'NONE');
  assert.deepEqual(body.summary.actions, ['correct']);
  assert.equal(body.summary.partialDraft, null);
});

test('纠错开关独立：仅 CLINICAL_CORRECTION_V1 关 → canCorrect=false 但 summary 照常', () => {
  const body = buildRunCollabViewResponse(editableRecords(), COLLAB_ONLY);
  assert.equal(body.canCorrect, false);
  assert.equal(body.collabEnabled, true);
  assert.ok(body.summary);
  assert.deepEqual(body.summary.actions, []);
});

test('协作开关独立：仅 WORKBENCH_COLLAB_VIEW 关 → summary 恒 null，canCorrect 不受影响', () => {
  const body = buildRunCollabViewResponse(editableRecords(), CORRECTION_ONLY);
  assert.equal(body.collabEnabled, false);
  assert.equal(body.summary, null);
  assert.equal(body.canCorrect, true);
  const bothOff = buildRunCollabViewResponse(editableRecords(), {} as NodeJS.ProcessEnv);
  assert.equal(bothOff.collabEnabled, false);
  assert.equal(bothOff.summary, null);
});

test('canCorrect 反例：无 work 绑定 / 无 work.edit / 无权威可纠错版本 / UNKNOWN run 一律 false', () => {
  assert.equal(buildRunCollabViewResponse(editableRecords({ workId: null }), FLAGS_ON).canCorrect, false);
  assert.equal(buildRunCollabViewResponse(editableRecords({ canEditWork: false }), FLAGS_ON).canCorrect, false);
  assert.equal(buildRunCollabViewResponse(editableRecords({ authoritativeRevision: null }), FLAGS_ON).canCorrect, false);
  assert.equal(buildRunCollabViewResponse(editableRecords({ authoritativeRevision: 0 }), FLAGS_ON).canCorrect, false);
  assert.equal(
    buildRunCollabViewResponse(editableRecords({ run: { runId: 'run-1', state: 'UNKNOWN' } }), FLAGS_ON).canCorrect,
    false,
  );
});

test('未完成 run：PARTIAL_DRAFT 为派生只读态，不可放行且缺项清单如实透传', () => {
  const body = buildRunCollabViewResponse(
    editableRecords({ run: { runId: 'run-1', state: 'RUNNING', missingItems: ['QC_REPORT'] } }), FLAGS_ON,
  );
  assert.ok(body.summary);
  assert.deepEqual(body.summary.partialDraft, {
    state: 'PARTIAL_DRAFT', derived: true, readonly: true, releasable: false, nonQc: true,
    missingItems: ['QC_REPORT'],
  });
  assert.equal(body.summary.final?.status, 'DIAGNOSTIC');
  assert.equal(body.summary.final?.passed, false);
});

test('撤回不显示有效：终稿 REVOKED + 无可信上下文 → 缺 ctx 拒生效（fail-closed），不误报缺终稿', () => {
  const body = buildRunCollabViewResponse(editableRecords({
    run: { runId: 'run-1', state: 'SUCCEEDED' },
    revisions: [{ revision: 2, artifactId: 'art-2', sha256: SHA, state: 'REVOKED', revokedReason: 'QC_FAIL' }],
    receipts: [{
      receiptId: 'r-1', receiptType: 'final', revision: 2, artifactId: 'art-2', state: 'REVOKED',
      terminalState: 'COMPLETE', createdAt: AT, artifact: { sha256: SHA },
    }],
    learningStates: [{ entryId: 'e-1', revision: 2, sha256: SHA, state: 'ACTIVE', at: AT }],
  }), FLAGS_ON);
  assert.ok(body.summary);
  assert.equal(body.summary.final?.status, 'REVOKED');
  assert.equal(body.summary.final?.revoked, true);
  assert.equal(body.summary.final?.passed, false);
  assert.equal(body.summary.learning?.status, 'NOT_PASSED');
  assert.equal(body.summary.learning?.withheld, true);
  assert.equal(body.summary.learning?.reason, 'LEARNING_CONTEXT_REQUIRED');
});

test('记录装配：work.edit 探针通过/拒绝折算，越权与策略面不可用 fail-closed 上抛', () => {
  const getWorkCalls: string[] = [];
  const service: RunCollabViewServiceLike = {
    getRun: (runId) => ({ runId, workId: 'work-1', snapshot: { state: 'SUCCEEDED', revision: 2 } }),
    getWork: (workId) => {
      getWorkCalls.push(workId);
      return {};
    },
  };
  const ok = runCollabViewRecordsOf(service, operator, 'run-1', () => undefined);
  assert.deepEqual(getWorkCalls, ['work-1']);
  assert.equal(ok.canEditWork, true);
  assert.equal(ok.authoritativeRevision, 2);
  const denied = runCollabViewRecordsOf(
    service,
    operator,
    'run-1',
    () => { throw Object.create(AuthorizationError.prototype); },
  );
  assert.equal(denied.canEditWork, false);
  const deniedCode = runCollabViewRecordsOf(
    service,
    operator,
    'run-1',
    () => { throw new PlatformError('WORK_EDIT_NOT_GRANTED'); },
  );
  assert.equal(deniedCode.canEditWork, false);
  assert.equal(
    runCollabViewRecordsOf(
      { ...service, getRun: () => ({ runId: 'run-1', workId: null, snapshot: { state: 'SUCCEEDED' } }) },
      operator,
      'run-1',
      () => { throw new Error('must-not-be-called'); },
    ).canEditWork,
    false,
  );
  assert.throws(
    () => runCollabViewRecordsOf(service, operator, 'run-1', () => {
      throw new PlatformError('PLATFORM_POLICY_UNAVAILABLE');
    }),
    (error: unknown) => error instanceof PlatformError,
  );
  assert.throws(
    () => runCollabViewRecordsOf(
      { ...service, getRun: () => { throw new PlatformError('RUN_NOT_VISIBLE'); } },
      operator,
      'run-1',
      () => undefined,
    ),
    (error: unknown) => error instanceof PlatformError,
  );
  const stale = runCollabViewRecordsOf(
    { ...service, getRun: () => ({ runId: 'run-1', workId: null, snapshot: { state: 'SUCCEEDED', revision: 0 } }) },
    operator,
    'run-1',
    () => undefined,
  );
  assert.equal(stale.authoritativeRevision, null);
  assert.equal(stale.workId, null);
});

test('路由入口：命中返回 200 与合同形状；记录装配抛错原样上抛（不吞成 200）', () => {
  const result = handleRunCollabViewRequest(
    { recordsOf: () => editableRecords() },
    'run-1',
    { principal: operator },
    FLAGS_ON,
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.canCorrect, true);
  assert.equal(result.body.summary?.allowed, true);
  assert.throws(
    () => handleRunCollabViewRequest(
      {
        recordsOf: () => {
          throw new PlatformError('RUN_NOT_VISIBLE');
        },
      },
      'run-1',
      { principal: operator },
      FLAGS_ON,
    ),
    (error: unknown) => error instanceof PlatformError,
  );
});

test('纠错开关判定：未设与关闭取值一律关，其余视为开', () => {
  assert.equal(clinicalCorrectionV1Enabled({} as NodeJS.ProcessEnv), false);
  assert.equal(clinicalCorrectionV1Enabled({ CLINICAL_CORRECTION_V1: '0' } as NodeJS.ProcessEnv), false);
  assert.equal(clinicalCorrectionV1Enabled({ CLINICAL_CORRECTION_V1: 'off' } as NodeJS.ProcessEnv), false);
  assert.equal(clinicalCorrectionV1Enabled({ CLINICAL_CORRECTION_V1: '1' } as NodeJS.ProcessEnv), true);
});

test('EL04-K2 sources 透传：revisions/opinions/learningStates 进入装配记录', () => {
  const stub = {
    getRun: () => ({ runId: 'run-1', workId: 'work-1', snapshot: { state: 'SUCCEEDED', revision: 1 } }),
    getWork: () => ({}),
  };
  const records = runCollabViewRecordsOf(stub, operator, 'run-1', () => undefined, {
    revisionsOf: () => [{ revision: 2, artifactId: 'art-1', sha256: SHA, state: 'ACTIVE' }],
    opinionsOf: () => [{ opinionId: 'o-1', roleId: 'dm', trustedSource: 'server', citedRevision: 2, citedSha256: SHA, at: AT, disposition: 'accept' }],
    qcReportsOf: () => [{ qcId: 'q-1', revision: 2, sha256: SHA, outcome: 'APPROVED', at: AT }],
    learningStatesOf: () => [],
  });
  assert.equal(records.revisions?.length, 1);
  assert.equal(records.opinions?.length, 1);
  assert.deepEqual(records.learningStates, []);
  const body = buildRunCollabViewResponse(records, FLAGS_ON);
  assert.equal(body.summary?.opinions?.length, 1);
  assert.equal(body.summary?.qc?.approved, true);
});

test('学习态来源不可用与有源真空区分：undefined→NONE+reason，[]→NONE+null，版本摘要随缺源变化', () => {
  const unavailable = buildRunCollabViewResponse(editableRecords({ learningStates: undefined }), FLAGS_ON);
  assert.ok(unavailable.summary);
  assert.equal(unavailable.summary.learning?.status, 'NONE');
  assert.equal(unavailable.summary.learning?.withheld, false);
  assert.equal(unavailable.summary.learning?.reason, 'LEARNING_SOURCE_UNAVAILABLE');
  assert.equal(unavailable.summary.learning?.entryId, null);

  const empty = buildRunCollabViewResponse(editableRecords({ learningStates: [] }), FLAGS_ON);
  assert.ok(empty.summary);
  assert.equal(empty.summary.learning?.status, 'NONE');
  assert.equal(empty.summary.learning?.reason, null);
  assert.equal(empty.summary.learning?.withheld, false);

  assert.notEqual(unavailable.summary.versionTag, empty.summary.versionTag);
  const emptyAgain = buildRunCollabViewResponse(editableRecords({ learningStates: [] }), FLAGS_ON);
  assert.equal(emptyAgain.summary?.versionTag, empty.summary.versionTag);
  // 关闭协作开关时不投影内容（缺源也不泄露 reason）。
  const off = buildRunCollabViewResponse(editableRecords({ learningStates: undefined }), CORRECTION_ONLY);
  assert.equal(off.collabEnabled, false);
  assert.equal(off.summary, null);
});

test('记录装配保留学习态来源：显式 undefined 不降级为 []，缺省 sources 亦为不可用', () => {
  const stub = {
    getRun: () => ({ runId: 'run-1', workId: 'work-1', snapshot: { state: 'SUCCEEDED', revision: 1 } }),
    getWork: () => ({}),
  };
  const unavailable = runCollabViewRecordsOf(stub, operator, 'run-1', () => undefined, {
    learningStatesOf: () => undefined,
  });
  assert.equal(unavailable.learningStates, undefined);
  const body = buildRunCollabViewResponse(unavailable, FLAGS_ON);
  assert.equal(body.summary?.learning?.status, 'NONE');
  assert.equal(body.summary?.learning?.reason, 'LEARNING_SOURCE_UNAVAILABLE');

  const empty = runCollabViewRecordsOf(stub, operator, 'run-1', () => undefined, {
    learningStatesOf: () => [],
  });
  assert.deepEqual(empty.learningStates, []);
  const emptyBody = buildRunCollabViewResponse(empty, FLAGS_ON);
  assert.equal(emptyBody.summary?.learning?.status, 'NONE');
  assert.equal(emptyBody.summary?.learning?.reason, null);

  const noSources = runCollabViewRecordsOf(stub, operator, 'run-1', () => undefined);
  assert.equal(noSources.learningStates, undefined);
});

test('EL13-S3B 完整 REVOKED：上下文齐备 → 撤回单独成维，学习 ACTIVE 拒生效报 FINAL_REVOKED', () => {
  const body = buildRunCollabViewResponse(editableRecords({
    run: { runId: 'run-1', state: 'SUCCEEDED' },
    revisions: [{ revision: 2, artifactId: 'art-2', sha256: SHA, state: 'REVOKED', revokedReason: 'QC_FAIL' }],
    receipts: [{
      receiptId: 'r-1', receiptType: 'final', revision: 2, artifactId: 'art-2', state: 'REVOKED',
      terminalState: 'COMPLETE', createdAt: AT, artifact: { sha256: SHA },
    }],
    learningStates: [scopedRecord()],
    context: { ...TRUSTED_CONTEXT, selectedReceiptId: 'r-1' },
  }), FLAGS_ON);
  assert.ok(body.summary);
  assert.equal(body.summary.learning?.status, 'NOT_PASSED');
  assert.equal(body.summary.learning?.withheld, true);
  assert.equal(body.summary.learning?.reason, 'FINAL_REVOKED');
});

test('EL13-S3B 独立缺终稿：无任何终稿回执 → 学习 ACTIVE 拒生效报 FINAL_RECEIPT_REQUIRED', () => {
  const body = buildRunCollabViewResponse(editableRecords({
    run: { runId: 'run-1', state: 'SUCCEEDED' },
    revisions: [{ revision: 2, artifactId: 'art-2', sha256: SHA, state: 'ACTIVE' }],
    learningStates: [scopedRecord()],
    context: TRUSTED_CONTEXT,
  }), FLAGS_ON);
  assert.equal(body.summary?.final?.status, 'NO_RECEIPT');
  assert.equal(body.summary?.learning?.status, 'NOT_PASSED');
  assert.equal(body.summary?.learning?.withheld, true);
  assert.equal(body.summary?.learning?.reason, 'FINAL_RECEIPT_REQUIRED');
});

test('EL13-S3B 跨域拒：上下文齐备但学习行物主维度不匹配 → SCOPE_MISMATCH 且不泄露标识', () => {
  const body = buildRunCollabViewResponse(editableRecords({
    run: { runId: 'run-1', state: 'SUCCEEDED' },
    revisions: [{ revision: 2, artifactId: 'art-2', sha256: SHA, state: 'ACTIVE' }],
    learningStates: [scopedRecord({ orgId: 'org-other' })],
    context: TRUSTED_CONTEXT,
  }), FLAGS_ON);
  assert.equal(body.summary?.learning?.status, 'NOT_PASSED');
  assert.equal(body.summary?.learning?.withheld, true);
  assert.equal(body.summary?.learning?.entryId, null);
  assert.equal(body.summary?.learning?.reason, 'LEARNING_SCOPE_MISMATCH');
});

test('EL13-S3B 完整 ACTIVE 正例：终稿可放行 + 回执绑定与上下文选中一致 → 学习 ACTIVE', () => {
  const body = buildRunCollabViewResponse(editableRecords({
    run: { runId: 'run-1', state: 'SUCCEEDED' },
    revisions: [{ revision: 2, artifactId: 'art-2', sha256: SHA, state: 'ACTIVE' }],
    receipts: [{
      receiptId: 'r-1', receiptType: 'final', revision: 2, artifactId: 'art-2', state: 'ACTIVE',
      terminalState: 'COMPLETE', createdAt: AT, artifact: { sha256: SHA },
      producer: { roleId: 'approver-1', trustedSource: 'server' },
    }],
    qcReports: [{ qcId: 'q-1', revision: 2, sha256: SHA, outcome: 'APPROVED', at: AT }],
    learningStates: [scopedRecord({ receiptId: 'r-1' })],
    context: { ...TRUSTED_CONTEXT, selectedReceiptId: 'r-1' },
  }), FLAGS_ON);
  assert.equal(body.summary?.final?.status, 'PASSED');
  assert.equal(body.summary?.learning?.status, 'ACTIVE');
  assert.equal(body.summary?.learning?.withheld, false);
  assert.equal(body.summary?.learning?.reason, null);
  assert.equal(body.summary?.learning?.receiptId, 'r-1');
});

test('EL13-S3B 记录装配透传可信上下文：形状不完整按不可构建（undefined），缺省亦无 ctx', () => {
  const stub = {
    getRun: () => ({ runId: 'run-1', workId: 'work-1', snapshot: { state: 'SUCCEEDED', revision: 2 } }),
    getWork: () => ({}),
  };
  const context = { ...TRUSTED_CONTEXT, selectedReceiptId: 'r-1' };
  const wired = runCollabViewRecordsOf(stub, operator, 'run-1', () => undefined, { contextOf: () => context });
  assert.deepEqual(wired.context, context);
  const malformed = runCollabViewRecordsOf(stub, operator, 'run-1', () => undefined, {
    contextOf: () => ({ ...context, orgId: '' }),
  });
  assert.equal(malformed.context, undefined);
  assert.equal(runCollabViewRecordsOf(stub, operator, 'run-1', () => undefined).context, undefined);
});

test('EL13-S3B 未授权零取数：getRun/getWork 未通过时不触达任何权威源（含可信上下文源）', () => {
  const calls: string[] = [];
  const sources = {
    receiptsOf: () => { calls.push('receipts'); return []; },
    learningStatesOf: () => { calls.push('learning'); return [] as CollabLearningRecord[]; },
    contextOf: () => { calls.push('context'); return undefined; },
  };
  const run = { runId: 'run-1', workId: 'work-1', snapshot: { state: 'SUCCEEDED', revision: 2 } };
  const denied: RunCollabViewServiceLike[] = [
    { getRun: () => { throw new PlatformError('RUN_NOT_VISIBLE'); }, getWork: () => ({}) },
    { getRun: () => run, getWork: () => { throw new PlatformError('WORK_NOT_VISIBLE'); } },
  ];
  for (const service of denied) {
    assert.throws(() => runCollabViewRecordsOf(service, operator, 'run-1', () => undefined, sources),
      (error: unknown) => error instanceof PlatformError);
  }
  assert.deepEqual(calls, []);
});

test('EL13S3B2 畸形上下文反例：坏sha/非法revision按不可构建→有源缺ctx诊断，无源旧tag不泄露，源错误上抛', () => {
  const stub = {
    getRun: () => ({ runId: 'run-1', workId: 'work-1', snapshot: { state: 'SUCCEEDED', revision: 2 } }),
    getWork: () => ({}),
  };
  for (const malformed of [{ ...TRUSTED_CONTEXT, sha256: 'zzz' }, { ...TRUSTED_CONTEXT, revision: 0 }]) {
    const records = runCollabViewRecordsOf(stub, operator, 'run-1', () => undefined, {
      contextOf: () => malformed,
      learningStatesOf: () => [scopedRecord()],
      revisionsOf: () => [{ revision: 2, artifactId: 'art-2', sha256: SHA, state: 'ACTIVE' }],
    });
    assert.equal(records.context, undefined);
    const learning = buildRunCollabViewResponse(records, FLAGS_ON).summary?.learning;
    assert.equal(learning?.status, 'NOT_PASSED');
    assert.equal(learning?.reason, 'LEARNING_CONTEXT_REQUIRED');
  }
  const noLearn = { learningStatesOf: () => undefined };
  const plain = runCollabViewRecordsOf(stub, operator, 'run-1', () => undefined, noLearn);
  const badCtx = runCollabViewRecordsOf(stub, operator, 'run-1', () => undefined, {
    ...noLearn, contextOf: () => ({ ...TRUSTED_CONTEXT, sha256: 'zzz' }),
  });
  assert.equal(badCtx.context, undefined);
  assert.equal(buildRunCollabViewResponse(badCtx, FLAGS_ON).summary?.versionTag,
    buildRunCollabViewResponse(plain, FLAGS_ON).summary?.versionTag);
  assert.throws(() => runCollabViewRecordsOf(stub, operator, 'run-1', () => undefined, {
    contextOf: () => { throw new PlatformError('COLLAB_CONTEXT_SOURCE_FAILED'); },
  }), (error: unknown) => error instanceof PlatformError);
});

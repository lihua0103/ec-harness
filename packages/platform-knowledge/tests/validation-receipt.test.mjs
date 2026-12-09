// 跨进程验证回执（KA13）实际落地测试：请求绑定候选/套件，回执逐用例核验后按 claims/coverage 激活。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KnowledgeService,
  createValidationReceipt,
  digest,
} from '../lib/index.js';

const ctx = { pluginId: 'p' };
// 内容激活要求回执携带真实退出证据（V-01 与 V-02 同口径）；期望激活的回执一律带上。
const EXIT_PROOF = { exit: { outcome: 'COMPLETED', code: 0 } };
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';
const draft = (id, claims) => {
  assert.deepEqual(claims, ['claim-a']);
  return receiptSeed(id);
};

const suiteFor = (knowledgeId, candidateDigest, overrides = {}) => ({
  id: 'receipt-suite',
  version: '1.0.0',
  knowledgeIds: [knowledgeId],
  cases: [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ],
  execute: async (_record, testCase) => testCase.input,
  coverage: [{
    knowledgeId,
    candidateDigest,
    claims: ['claim-a'],
    evidence: [{ suiteId: 'receipt-suite', suiteVersion: '1.0.0', caseIds: ['pos', 'neg', 'bnd'] }],
  }],
  ...overrides,
});

const executeCases = (suite) => suite.cases.map((testCase) => {
  const actual = testCase.input;
  return {
    id: testCase.id,
    group: testCase.group,
    passed: true,
    actualDigest: digest(actual),
    expectedDigest: digest(testCase.expected),
  };
});

test('an in-process executor receipt activates only after every case and claim is verified', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-receipt-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {safetyChecker:receiptChecker});
  try {
    const record = service.capture(ctx, draft('receipt.method', ['claim-a']));
    const suite = suiteFor('receipt.method', record.contentDigest);
    service.registerValidator('p', suite);

    const request = service.createValidationRequestFor(ctx, 'receipt.method', record.revision, 'receipt-suite', 'worker-1');
    assert.equal(request.candidateDigest, record.contentDigest);
    assert.match(request.caseSetDigest, /^[a-f0-9]{64}$/);

    const receipt = createValidationReceipt(request, 'executor-1', executeCases(suite), EXIT_PROOF);
    const applied = service.validateWithReceipt(ctx, 'receipt.method', record.revision, request, receipt, ['executor-1']);
    assert.equal(applied.state, 'ACTIVE');
    assert.equal(applied.validationScope, 'CONTENT_CLAIMS');
    assert.match(applied.receiptDigest, /^[a-f0-9]{64}$/);
    assert.equal(service.get(ctx, 'receipt.method').state, 'ACTIVE');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unapproved executor, a stale candidate and mismatched cases are rejected', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-receipt-negative-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {safetyChecker:receiptChecker});
  try {
    const record = service.capture(ctx, draft('receipt.stale', ['claim-a']));
    const suite = suiteFor('receipt.stale', record.contentDigest);
    service.registerValidator('p', suite);
    const request = service.createValidationRequestFor(ctx, 'receipt.stale', record.revision, 'receipt-suite', 'worker-1');

    // Unapproved executor.
    const foreign = createValidationReceipt(request, 'executor-x', executeCases(suite));
    assert.throws(
      () => service.validateWithReceipt(ctx, 'receipt.stale', record.revision, request, foreign, ['executor-1']),
      /KNOWLEDGE_RECEIPT_REJECTED:EXECUTOR_NOT_APPROVED/,
    );

    // Missing or extra case results never activate.
    const partial = createValidationReceipt(request, 'executor-1', executeCases(suite).slice(0, 2));
    assert.throws(
      () => service.validateWithReceipt(ctx, 'receipt.stale', record.revision, request, partial, ['executor-1']),
      /KNOWLEDGE_RECEIPT_CASE_COUNT_MISMATCH/,
    );
    const duplicate = createValidationReceipt(request, 'executor-1', [
      ...executeCases(suite).slice(0, 2),
      executeCases(suite)[0],
    ]);
    assert.throws(
      () => service.validateWithReceipt(ctx, 'receipt.stale', record.revision, request, duplicate, ['executor-1']),
      /KNOWLEDGE_RECEIPT_CASE_MISMATCH/,
    );

    // A result that claims a different expectation is rejected even when it reports passed:
    // 它声称 passed 却两个摘要不符，现在在结构合同层就以 FAKE_PASSED 拒绝（早于套件期望比对）。
    const wrongExpectation = createValidationReceipt(request, 'executor-1', executeCases(suite).map((result) =>
      result.id === 'pos' ? { ...result, expectedDigest: digest(999) } : result));
    assert.throws(
      () => service.validateWithReceipt(ctx, 'receipt.stale', record.revision, request, wrongExpectation, ['executor-1']),
      /KNOWLEDGE_RECEIPT_FAKE_PASSED/,
    );
    // 期望本身写错（但两个摘要自洽）仍是更精确的 EXPECTATION_MISMATCH。
    const selfConsistentWrongExpectation = createValidationReceipt(request, 'executor-1', executeCases(suite).map((result) =>
      result.id === 'pos' ? { ...result, expectedDigest: digest(999), actualDigest: digest(999) } : result));
    assert.throws(
      () => service.validateWithReceipt(ctx, 'receipt.stale', record.revision, request, selfConsistentWrongExpectation, ['executor-1']),
      /KNOWLEDGE_RECEIPT_EXPECTATION_MISMATCH/,
    );

    // A receipt for a different revision cannot activate a newer candidate.
    const newer = service.capture(ctx, receiptSeed('receipt.stale', 2), record.revision);
    assert.throws(
      () => service.validateWithReceipt(ctx, 'receipt.stale', newer.revision, request, createValidationReceipt(request, 'executor-1', executeCases(suite), EXIT_PROOF), ['executor-1']),
      /KNOWLEDGE_REQUEST_TARGET_MISMATCH|KNOWLEDGE_REQUEST_DIGEST_MISMATCH/,
    );
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a V-01 receipt needs real exit evidence to activate, and forged digests never activate (audit §9.6)', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-receipt-exit-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {safetyChecker:receiptChecker});
  try {
    const prepare = (id) => {
      const record = service.capture(ctx, draft(id, ['claim-a']));
      // 每个候选各用一个校验器 id：同一校验器不可重复注册。
      const suite = suiteFor(id, record.contentDigest, { id: `suite-${id}` });
      service.registerValidator('p', suite);
      const request = service.createValidationRequestFor(ctx, id, record.revision, `suite-${id}`, 'worker-1');
      return { record, suite, request };
    };
    // (1) 照抄 digest(expected) 的伪造回执：声称 passed 但实际摘要与预期不符 → 结构层即拒，候选不动。
    const { record: forged, suite: forgedSuite, request: forgedRequest } = prepare('receipt.forged');
    const forgedReceipt = createValidationReceipt(forgedRequest, 'executor-1', executeCases(forgedSuite).map((result) => ({
      ...result, actualDigest: digest({ notExecuted: result.id }),
    })), EXIT_PROOF);
    assert.throws(
      () => service.validateWithReceipt(ctx, 'receipt.forged', forged.revision, forgedRequest, forgedReceipt, ['executor-1']),
      /KNOWLEDGE_RECEIPT_FAKE_PASSED/,
    );
    assert.equal(service.get(ctx, 'receipt.forged').state, 'CANDIDATE');

    // (2) 不带退出证据 / 退出结局非正常完成 / 退出码非 0：用例全过也只记工具回归，候选不激活。
    for (const [id, facts] of [
      ['receipt.noexit', {}],
      ['receipt.crashed', { exit: { outcome: 'CRASHED', code: 3 } }],
      ['receipt.exitnonzero', { exit: { outcome: 'COMPLETED', code: 1 } }],
    ]) {
      const { record, suite, request } = prepare(id);
      const applied = service.validateWithReceipt(ctx, id, record.revision, request,
        createValidationReceipt(request, 'executor-1', executeCases(suite), facts), ['executor-1']);
      assert.equal(applied.state, 'CANDIDATE', `${id}: 无真实退出证据不得内容激活`);
      assert.equal(applied.validationScope, 'TOOL_REGRESSION_ONLY', id);
      assert.ok(service.events(ctx, id).items.some((event) =>
        event.operation === 'VALIDATION_SCOPE_INSUFFICIENT' && JSON.stringify(event).includes('EXIT_PROOF_MISSING')), id);
    }

    // (3) 退出证据形状不合法（自由文本冒充 COMPLETED）→ 拒绝，不当成有效证据。
    const { record: odd, suite: oddSuite, request: oddRequest } = prepare('receipt.exitodd');
    assert.throws(
      () => service.validateWithReceipt(ctx, 'receipt.exitodd', odd.revision, oddRequest,
        { ...createValidationReceipt(oddRequest, 'executor-1', executeCases(oddSuite)), exit: { outcome: 'completed' } }, ['executor-1']),
      /KNOWLEDGE_RECEIPT_EXIT_INVALID/,
    );
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a repeated receipt is idempotent and a second different receipt for one request is refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-receipt-idempotent-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {safetyChecker:receiptChecker});
  try {
    const record = service.capture(ctx, draft('receipt.dup', ['claim-a']));
    const suite = suiteFor('receipt.dup', record.contentDigest);
    service.registerValidator('p', suite);
    const request = service.createValidationRequestFor(ctx, 'receipt.dup', record.revision, 'receipt-suite', 'worker-1');
    const receipt = createValidationReceipt(request, 'executor-1', executeCases(suite), EXIT_PROOF);
    const first = service.validateWithReceipt(ctx, 'receipt.dup', record.revision, request, receipt, ['executor-1']);
    assert.equal(first.state, 'ACTIVE');
    assert.equal(first.duplicate, false);

    const eventsAfterFirst = service.events(ctx, 'receipt.dup').items.length;
    const replay = service.validateWithReceipt(ctx, 'receipt.dup', record.revision, request, receipt, ['executor-1']);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.state, 'ACTIVE');
    assert.equal(replay.receiptDigest, first.receiptDigest);
    assert.equal(service.events(ctx, 'receipt.dup').items.length, eventsAfterFirst, '重复回执不得再写状态事件');

    // 同一请求的第二份「不同」回执：结构合法、只是记录时间不同（摘要不同）→ 以已应用拒绝。
    // （篡改摘要的伪造回执会更早地在结构合同层被 FAKE_PASSED 拒绝，见下一条用例。）
    const competing = createValidationReceipt(request, 'executor-1', executeCases(suite), '2000-01-01T00:00:00.000Z', EXIT_PROOF);
    assert.throws(
      () => service.validateWithReceipt(ctx, 'receipt.dup', record.revision, request, competing, ['executor-1']),
      /KNOWLEDGE_RECEIPT_ALREADY_APPLIED/,
    );
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
test('a failing case keeps the candidate and records the receipt as evidence', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-receipt-failing-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {safetyChecker:receiptChecker});
  try {
    const record = service.capture(ctx, draft('receipt.failing', ['claim-a']));
    const suite = suiteFor('receipt.failing', record.contentDigest);
    service.registerValidator('p', suite);
    const request = service.createValidationRequestFor(ctx, 'receipt.failing', record.revision, 'receipt-suite', 'worker-1');
    const results = executeCases(suite).map((result) => (result.id === 'neg' ? { ...result, passed: false } : result));
    const applied = service.validateWithReceipt(ctx, 'receipt.failing', record.revision, request, createValidationReceipt(request, 'executor-1', results), ['executor-1']);
    assert.equal(applied.state, 'CANDIDATE');
    assert.equal(applied.reason, 'VALIDATION_FAILED');
    const events = service.events(ctx, 'receipt.failing').items;
    assert.ok(events.some((event) => event.operation === 'VALIDATION_FAILED'));
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
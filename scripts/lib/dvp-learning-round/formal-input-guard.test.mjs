import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FORMAL_EXIT_CODES,
  assertFormalInput,
  evaluateFormalInput,
  formalExitCodeOf,
} from './formal-input-guard.mjs';

const DIGEST = 'a'.repeat(64);

function validReceipt(overrides = {}) {
  return {
    schemaVersion: 'final-receipt/v1',
    receiptId: 'rcpt-1',
    receiptType: 'final',
    state: 'ACTIVE',
    terminalState: 'COMPLETE',
    revision: 1,
    artifact: { path: 'workspace/4-DVP/revisions/1/dvp.xlsx', sha256: DIGEST },
    eligibility: { state: 'ELIGIBLE' },
    producerRunId: 'run-lead-1',
    ...overrides,
  };
}

test('EL-02 正向：COMPLETE + 权威回执 + 实际摘要一致才放行', () => {
  const verdict = evaluateFormalInput({
    terminalState: 'COMPLETE',
    receipt: validReceipt(),
    expectedDigest: DIGEST,
    actualDigest: DIGEST,
    runId: 'run-lead-1',
  });
  assert.equal(verdict.ok, true);
  const result = assertFormalInput({
    terminalState: 'COMPLETE',
    receipt: validReceipt(),
    expectedDigest: DIGEST,
    actualDigest: DIGEST,
    runId: 'run-lead-1',
  });
  assert.equal(result.ok, true);
  assert.equal(result.receiptId, 'rcpt-1');
  assert.equal(result.digest, DIGEST);
});

test('EL-02 反向：各种非正式输入均拒绝且错误码明确', () => {
  const base = {
    terminalState: 'COMPLETE',
    receipt: validReceipt(),
    expectedDigest: DIGEST,
    actualDigest: DIGEST,
    runId: 'run-lead-1',
  };
  for (const state of ['TIMEOUT', 'PARTIAL', 'FAILED', 'MISSING_DIGEST', 'STALE_ARTIFACT']) {
    assert.throws(() => assertFormalInput({ ...base, terminalState: state }), /FORMAL_STATE_NOT_COMPLETE/);
  }
  assert.throws(() => assertFormalInput({ ...base, receipt: null }), /FINAL_RECEIPT_INVALID/);
  assert.throws(() => assertFormalInput({ ...base, runId: 'scoring' }), /FINAL_RECEIPT_INVALID/);
  assert.throws(() => assertFormalInput({ ...base, runId: null }), /FINAL_RECEIPT_INVALID/);
  assert.throws(() => assertFormalInput({ ...base, receipt: validReceipt({ state: 'REVOKED' }) }), /FINAL_RECEIPT_INVALID/);
  assert.throws(() => assertFormalInput({ ...base, receipt: validReceipt({ receiptType: 'draft' }) }), /FINAL_RECEIPT_INVALID/);
  assert.throws(() => assertFormalInput({ ...base, receipt: validReceipt({ schemaVersion: 'final-receipt/v0' }) }), /FINAL_RECEIPT_INVALID/);
  assert.throws(() => assertFormalInput({ ...base, receipt: validReceipt({ terminalState: 'PARTIAL' }) }), /FINAL_RECEIPT_INVALID/);
  assert.throws(() => assertFormalInput({ ...base, receipt: validReceipt({ eligibility: { state: 'FROZEN' } }) }), /FINAL_RECEIPT_INVALID/);
  assert.throws(() => assertFormalInput({ ...base, receipt: validReceipt({ eligibility: undefined }) }), /FINAL_RECEIPT_INVALID/);
  assert.throws(() => assertFormalInput({ ...base, receipt: validReceipt({ eligibility: null }) }), /FINAL_RECEIPT_INVALID/);
  assert.throws(() => assertFormalInput({ ...base, actualDigest: 'b'.repeat(64) }), /ARTIFACT_DIGEST_MISMATCH/);
  assert.throws(() => assertFormalInput({ ...base, expectedDigest: 'b'.repeat(64) }), /ARTIFACT_DIGEST_MISMATCH/);
  assert.throws(() => assertFormalInput({ ...base, expectedDigest: null }), /MISSING_DIGEST|FINAL_RECEIPT_INVALID/);
  assert.throws(() => assertFormalInput({ ...base, receipt: validReceipt({ artifact: { path: 'x', sha256: null } }) }), /FINAL_RECEIPT_INVALID|MISSING_DIGEST/);
});

test('EL-02 退出码映射非零', () => {
  assert.equal(FORMAL_EXIT_CODES.COMPLETE, 0);
  assert.equal(formalExitCodeOf('COMPLETE'), 0);
  for (const state of ['FAILED', 'TIMEOUT', 'PARTIAL', 'MISSING_DIGEST', 'STALE_ARTIFACT']) {
    assert.ok(formalExitCodeOf(state) > 0);
  }
});

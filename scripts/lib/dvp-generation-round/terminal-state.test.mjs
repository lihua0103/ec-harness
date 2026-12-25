import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  TERMINAL_STATES,
  assertFormalTerminal,
  classifyTerminalState,
  terminalExitCode,
} from './terminal-state.mjs';

const doneSteps = [
  { stepId: 'lead', state: 'DONE' },
  { stepId: 'review', state: 'DONE' },
];

const formalReceipt = {
  schemaVersion: 'final-receipt/v1',
  state: 'ACTIVE',
  terminalState: 'COMPLETE',
  receiptType: 'final',
  eligibility: { state: 'ELIGIBLE' },
};

test('EL-02 仅 COMPLETE 可进入正式评分，其余终态各自独立状态与非零退出码', () => {
  const complete = classifyTerminalState({
    generatedProduced: true,
    steps: doneSteps,
    shaVerdict: { status: 'match' },
    receipt: formalReceipt,
  });
  assert.equal(complete.state, 'COMPLETE');
  assert.equal(complete.exitCode, 0);
  assert.equal(complete.formalScorable, true);
  assert.deepEqual(assertFormalTerminal(complete).state, 'COMPLETE');

  // 缺权威回执即使 sha 匹配、步骤完成也不得判 COMPLETE
  const noReceipt = classifyTerminalState({
    generatedProduced: true,
    steps: doneSteps,
    shaVerdict: { status: 'match' },
  });
  assert.equal(noReceipt.state, 'MISSING_DIGEST');
  assert.equal(noReceipt.formalScorable, false);
  assert.ok(noReceipt.reasons.includes('FINAL_RECEIPT_MISSING'));

  const timeout = classifyTerminalState({ timedOut: true, generatedProduced: true, shaVerdict: { status: 'match' } });
  assert.equal(timeout.state, 'TIMEOUT');
  assert.equal(timeout.formalScorable, false);
  assert.ok(timeout.exitCode !== 0);

  const failed = classifyTerminalState({ formationFailed: true, generatedProduced: false });
  assert.equal(failed.state, 'FAILED');

  const partial = classifyTerminalState({
    generatedProduced: true,
    steps: [{ stepId: 'lead', state: 'DONE' }, { stepId: 'review', state: 'RUNNING' }],
    shaVerdict: { status: 'match' },
    receipt: formalReceipt,
  });
  assert.equal(partial.state, 'PARTIAL');
  assert.equal(partial.formalScorable, false);

  const missingDigest = classifyTerminalState({
    generatedProduced: true,
    steps: doneSteps,
    shaVerdict: { status: 'skipped', reason: 'LEAD_SHA_FIELD_MISSING' },
  });
  assert.equal(missingDigest.state, 'MISSING_DIGEST');
  assert.equal(missingDigest.formalScorable, false);

  const stale = classifyTerminalState({
    generatedProduced: true,
    steps: doneSteps,
    shaVerdict: { status: 'mismatch', reason: 'GENERATED_SHA_MISMATCH' },
  });
  assert.equal(stale.state, 'STALE_ARTIFACT');
  assert.equal(stale.formalScorable, false);

  assert.deepEqual([...TERMINAL_STATES].sort(), ['COMPLETE', 'FAILED', 'MISSING_DIGEST', 'PARTIAL', 'STALE_ARTIFACT', 'TIMEOUT'].sort());
  assert.equal(terminalExitCode('COMPLETE'), 0);
  for (const state of TERMINAL_STATES.filter((item) => item !== 'COMPLETE')) {
    assert.ok(terminalExitCode(state) !== 0, `${state} 必须非零退出`);
  }
});

test('EL-02 非 COMPLETE 进入正式评分直接抛 FORMAL_STATE_NOT_COMPLETE', () => {
  for (const state of ['TIMEOUT', 'PARTIAL', 'FAILED', 'MISSING_DIGEST', 'STALE_ARTIFACT']) {
    assert.throws(() => assertFormalTerminal(state), /FORMAL_STATE_NOT_COMPLETE/);
  }
  assert.equal(assertFormalTerminal('COMPLETE').state, 'COMPLETE');
});

test('EL-02 回执非 ACTIVE/非 final 时不被当 COMPLETE', () => {
  const revoked = classifyTerminalState({
    generatedProduced: true,
    steps: doneSteps,
    shaVerdict: { status: 'match' },
    receipt: { ...formalReceipt, state: 'REVOKED' },
  });
  assert.notEqual(revoked.state, 'COMPLETE');
  assert.equal(revoked.formalScorable, false);
  const draft = classifyTerminalState({
    generatedProduced: true,
    steps: doneSteps,
    shaVerdict: { status: 'match' },
    receipt: { ...formalReceipt, receiptType: 'draft' },
  });
  assert.notEqual(draft.state, 'COMPLETE');
  assert.equal(draft.formalScorable, false);
  const notEligible = classifyTerminalState({
    generatedProduced: true,
    steps: doneSteps,
    shaVerdict: { status: 'match' },
    receipt: { ...formalReceipt, eligibility: { state: 'FROZEN' } },
  });
  assert.notEqual(notEligible.state, 'COMPLETE');
  const ok = classifyTerminalState({
    generatedProduced: true,
    steps: doneSteps,
    shaVerdict: { status: 'match' },
    receipt: formalReceipt,
  });
  assert.equal(ok.state, 'COMPLETE');
});

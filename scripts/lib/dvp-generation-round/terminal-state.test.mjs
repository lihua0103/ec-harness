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

// R1-QC AC4：受权 QC 封存终稿判定输入（结构化对象，非裸布尔）
const qcSealAuthority = {
  leadRunId: 'run-lead-1',
  producerMatch: true,
  roundEchoMatch: true,
  consumerRunId: 'run-consumer-1',
  verdictAuthorized: true,
  registeredMatch: true,
  diskDigestMatch: true,
  parentReceiptId: 'receipt-parent-1',
};

test('R1-QC AC4 sha 不一致：无受权 QC 封存仍 STALE_ARTIFACT，受权全条件通过才按封存终稿 COMPLETE', () => {
  const base = {
    generatedProduced: true,
    steps: doneSteps,
    shaVerdict: { status: 'mismatch', reason: 'GENERATED_SHA_MISMATCH' },
    receipt: formalReceipt,
  };
  const rejected = classifyTerminalState(base);
  assert.equal(rejected.state, 'STALE_ARTIFACT');
  assert.equal(rejected.formalScorable, false);

  // 裸布尔、残缺对象与任一条件为假一律不构成受权（非裸布尔绕过）
  for (const broken of [
    { ...qcSealAuthority, producerMatch: false },
    { ...qcSealAuthority, verdictAuthorized: false },
    { ...qcSealAuthority, diskDigestMatch: false },
    { ...qcSealAuthority, registeredMatch: false },
    { ...qcSealAuthority, roundEchoMatch: false },
    { ...qcSealAuthority, leadRunId: '' },
    { ...qcSealAuthority, consumerRunId: '' },
    { ...qcSealAuthority, parentReceiptId: '' },
    { leadRunId: 'run-lead-1', producerMatch: true },
    true,
    null,
  ]) {
    const stale = classifyTerminalState({ ...base, qcSealAuthoritative: broken });
    assert.equal(stale.state, 'STALE_ARTIFACT', `受权输入 ${JSON.stringify(broken)} 不得放行`);
  }

  const authorized = classifyTerminalState({ ...base, qcSealAuthoritative: qcSealAuthority });
  assert.equal(authorized.state, 'COMPLETE');
  assert.equal(authorized.exitCode, 0);
  assert.equal(authorized.formalScorable, true);
  assert.ok(authorized.reasons.includes('QC_SEALED_FINAL_AUTHORITY'));
  assert.ok(authorized.reasons.includes('GENERATED_SHA_MISMATCH'));

  // 受权不放宽其余守卫：回执非 ACTIVE 仍不得 COMPLETE
  const revoked = classifyTerminalState({
    ...base,
    receipt: { ...formalReceipt, state: 'REVOKED' },
    qcSealAuthoritative: qcSealAuthority,
  });
  assert.notEqual(revoked.state, 'COMPLETE');
  assert.equal(revoked.formalScorable, false);
});

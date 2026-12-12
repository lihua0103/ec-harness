// ENG-07 签核二分：逐票分类表、机器类回执自决、签署类拒代理主体、机器类拒人工签署、
// 缺 class 记 problem；default-pointer 置指针前先做分类校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  assertSignerNotProxy,
  classifySignoffTickets,
  decideMachineTicket,
  machineReceiptDigest,
  type SignoffTicket,
} from '../src/release/signoff-classification.js';
import { promoteDefaultPointer } from '../src/release/default-pointer.js';

const tickets: SignoffTicket[] = [
  { ticketId: 't-artifact', gateId: 'artifact-verify', signoffClass: 'machine', requiredLevel: 'L2' },
  { ticketId: 't-receipt', gateId: 'qc-receipt', signoffClass: 'machine', requiredLevel: 'L2' },
  { ticketId: 't-qc', gateId: 'qc-signoff', signoffClass: 'signer', requiredLevel: 'L3', namedSigner: 'qa-lead' },
];

test('逐票分类表按类别分组', () => {
  const table = classifySignoffTickets(tickets);
  assert.deepEqual(table.machine.map((ticket) => ticket.ticketId), ['t-artifact', 't-receipt']);
  assert.deepEqual(table.signer.map((ticket) => ticket.ticketId), ['t-qc']);
  assert.deepEqual(table.problems, []);
});

test('机器类凭确定性回执自决：摘要可复算，回执不符或错绑则失败', () => {
  const ticket = tickets[0];
  const evidence = { artifactDigest: 'abc123', verifyRun: 'run-7' };
  const receipt = {
    ticketId: ticket.ticketId,
    gateId: ticket.gateId,
    evidence,
    digest: machineReceiptDigest(ticket.ticketId, ticket.gateId, evidence),
  };
  const decided = decideMachineTicket(ticket, receipt);
  assert.equal(decided.ok, true);
  assert.equal(decided.matched, true);
  assert.equal(decided.recomputedDigest, receipt.digest);
  assert.equal(machineReceiptDigest(ticket.ticketId, ticket.gateId, { verifyRun: 'run-7', artifactDigest: 'abc123' }), receipt.digest, '摘要与证据键序无关');

  const tampered = decideMachineTicket(ticket, { ...receipt, digest: '0'.repeat(64) });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.matched, false);

  const wrongTicket = decideMachineTicket(ticket, { ...receipt, ticketId: 't-other' });
  assert.equal(wrongTicket.ok, false);
  assert.equal(wrongTicket.matched, false);
});

test('签署类代理主体被拒，具名签署人通过', () => {
  const signerTicket = tickets[2];
  assert.throws(
    () => assertSignerNotProxy(signerTicket, 'proxy-bot'),
    (error: unknown) => error instanceof PlatformError && error.code === 'SIGNOFF_PROXY_SUBJECT_REJECTED',
  );
  assert.doesNotThrow(() => assertSignerNotProxy(signerTicket, 'qa-lead'));
});

test('机器类票不接受人工签署', () => {
  assert.throws(
    () => assertSignerNotProxy(tickets[0], 'qa-lead'),
    (error: unknown) => error instanceof PlatformError && error.code === 'SIGNOFF_MACHINE_TICKET_MANUAL_SIGN',
  );
});

test('缺 class、类别与签署声明矛盾都记 problem', () => {
  const table = classifySignoffTickets([
    { ticketId: 't-none', gateId: 'g-none', requiredLevel: 'L1' },
    { ticketId: 't-machine-signed', gateId: 'g-m', signoffClass: 'machine', requiredLevel: 'L2', namedSigner: 'qa-lead' },
    { ticketId: 't-signer-unnamed', gateId: 'g-s', signoffClass: 'signer', requiredLevel: 'L3' },
  ]);
  assert.deepEqual(table.problems.map((problem) => `${problem.ticketId}:${problem.code}`), [
    't-none:SIGNOFF_CLASS_MISSING',
    't-machine-signed:SIGNOFF_MACHINE_TICKET_NAMED_SIGNER',
    't-signer-unnamed:SIGNOFF_SIGNER_TICKET_NAMED_SIGNER_MISSING',
  ]);
});

test('default-pointer 在门禁判定前做分类校验，有 problem 即拒绝置指针', () => {
  const outcome = promoteDefaultPointer({
    gateResults: [{ gateId: 'qc-signoff', ok: true }],
    releaseId: 'release-2',
    currentPointer: null,
    signoffTickets: [{ ticketId: 't-none', gateId: 'qc-signoff', requiredLevel: 'L2' }],
  });
  assert.equal(outcome.promoted, false);
  assert.equal(outcome.refusal, 'RELEASE_POINTER_SIGNOFF_CLASSIFICATION_INVALID');
  assert.deepEqual(outcome.signoffProblems?.map((problem) => problem.code), ['SIGNOFF_CLASS_MISSING']);
  const passing = promoteDefaultPointer({
    gateResults: [{ gateId: 'qc-signoff', ok: true }],
    releaseId: 'release-2',
    currentPointer: null,
    signoffTickets: tickets,
  });
  assert.equal(passing.promoted, true);
});

/** Real-user admission regression (PLT-12, R13): permit registration with signers, scope and
 *  window validation, the seven-gate evidence check and admission verdicts. Objects only — no
 *  real identity source is contacted. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMISSION_GATES,
  createAdmissionLedger,
  decideRealUserAdmission,
  type AdmissionGrant,
  type AdmissionGate,
  type AdmissionSubject,
  type GateEvidence,
} from '../src/enterprise/index.ts';

const NOW = Date.parse('2026-12-01T10:00:00Z');
const SUBJECT: AdmissionSubject = { tenantId: 'tenant-a', projectId: 'proj-1', userId: 'user-001' };

function makeGrant(overrides: Partial<AdmissionGrant> = {}): AdmissionGrant {
  const base: AdmissionGrant = {
    grantId: 'grant-001',
    mode: 'PILOT',
    scope: { tenantIds: ['tenant-a'], projectIds: ['proj-1'] },
    signers: ['signer-a', 'signer-b'],
    issuedAt: NOW - 60_000,
    expiresAt: NOW + 60_000,
  };
  return { ...base, ...overrides };
}

function gateEvidence(gate: AdmissionGate, overrides: Partial<GateEvidence> = {}): GateEvidence {
  const base: GateEvidence = {
    gate,
    passed: true,
    evidenceRef: 'target-env/' + gate,
    owner: 'it-security',
    at: NOW - 1_000,
  };
  return { ...base, ...overrides };
}

function fullEvidence(): GateEvidence[] {
  return ADMISSION_GATES.map((gate) => gateEvidence(gate));
}

test('refuses to issue a permit with fewer than two distinct signers', () => {
  const ledger = createAdmissionLedger();
  assert.throws(() => ledger.issue(makeGrant({ signers: ['signer-a'] })), { code: 'ADMISSION_GRANT_INVALID' });
  assert.throws(() => ledger.issue(makeGrant({ signers: ['signer-a', 'signer-a'] })), {
    code: 'ADMISSION_GRANT_INVALID',
  });
});

test('refuses to issue with an inverted validity window or an empty scope', () => {
  const ledger = createAdmissionLedger();
  assert.throws(() => ledger.issue(makeGrant({ issuedAt: NOW + 60_000, expiresAt: NOW })), {
    code: 'ADMISSION_GRANT_INVALID',
  });
  assert.throws(() => ledger.issue(makeGrant({ scope: { tenantIds: [], projectIds: [] } })), {
    code: 'ADMISSION_GRANT_INVALID',
  });
});

test('admits when the permit is live and all seven gates carry valid evidence', () => {
  const decision = decideRealUserAdmission({
    grants: [makeGrant()],
    evidence: fullEvidence(),
    subject: SUBJECT,
    now: NOW,
  });
  assert.deepEqual(decision, { admitted: true, grantId: 'grant-001' });
});

test('rejects with ADMISSION_EVIDENCE_MISSING when one gate has no evidence', () => {
  const evidence = fullEvidence().filter((item) => item.gate !== 'recovery');
  const decision = decideRealUserAdmission({
    grants: [makeGrant()],
    evidence,
    subject: SUBJECT,
    now: NOW,
  });
  assert.deepEqual(decision, { admitted: false, reasons: ['ADMISSION_EVIDENCE_MISSING'] });
});

test('rejects with ADMISSION_EVIDENCE_MISSING when an evidenceRef is empty', () => {
  const evidence = fullEvidence();
  evidence[3] = gateEvidence('tenant-composite-key', { evidenceRef: '' });
  const decision = decideRealUserAdmission({
    grants: [makeGrant()],
    evidence,
    subject: SUBJECT,
    now: NOW,
  });
  assert.deepEqual(decision, { admitted: false, reasons: ['ADMISSION_EVIDENCE_MISSING'] });
});

test('treats evidence dated in the future as missing', () => {
  const evidence = ADMISSION_GATES.map((gate) => gateEvidence(gate, { at: NOW + 5_000 }));
  const decision = decideRealUserAdmission({
    grants: [makeGrant()],
    evidence,
    subject: SUBJECT,
    now: NOW,
  });
  assert.deepEqual(decision, { admitted: false, reasons: ['ADMISSION_EVIDENCE_MISSING'] });
});

test('rejects with ADMISSION_GATE_FAILED when a gate is marked not passed', () => {
  const evidence = fullEvidence();
  evidence[1] = gateEvidence('member-revocation', { passed: false });
  const decision = decideRealUserAdmission({
    grants: [makeGrant()],
    evidence,
    subject: SUBJECT,
    now: NOW,
  });
  assert.deepEqual(decision, { admitted: false, reasons: ['ADMISSION_GATE_FAILED'] });
});

test('rejects with ADMISSION_GRANT_EXPIRED once the permit window has passed', () => {
  const decision = decideRealUserAdmission({
    grants: [makeGrant({ grantId: 'grant-old', expiresAt: NOW - 1_000 })],
    evidence: fullEvidence(),
    subject: SUBJECT,
    now: NOW,
  });
  assert.deepEqual(decision, { admitted: false, reasons: ['ADMISSION_GRANT_EXPIRED'] });
});

test('rejects with ADMISSION_GRANT_REVOKED after the permit is revoked', () => {
  const ledger = createAdmissionLedger();
  ledger.issue(makeGrant());
  ledger.revoke({ grantId: 'grant-001', revokedAt: NOW - 500, revokedBy: 'security-desk', reason: 'offboarding' });
  const decision = decideRealUserAdmission({
    grants: ledger.list(),
    evidence: fullEvidence(),
    subject: SUBJECT,
    now: NOW,
  });
  assert.deepEqual(decision, { admitted: false, reasons: ['ADMISSION_GRANT_REVOKED'] });
});

test('rejects with ADMISSION_SCOPE_MISMATCH when the tenant is outside the scope', () => {
  const decision = decideRealUserAdmission({
    grants: [makeGrant()],
    evidence: fullEvidence(),
    subject: { tenantId: 'tenant-b', projectId: 'proj-1', userId: 'user-001' },
    now: NOW,
  });
  assert.deepEqual(decision, { admitted: false, reasons: ['ADMISSION_SCOPE_MISMATCH'] });
});

test('rejects with ADMISSION_NO_GRANT when no permit is registered', () => {
  const decision = decideRealUserAdmission({
    grants: [],
    evidence: fullEvidence(),
    subject: SUBJECT,
    now: NOW,
  });
  assert.deepEqual(decision, { admitted: false, reasons: ['ADMISSION_NO_GRANT'] });
});

test('picks the live permit when several are registered', () => {
  const ledger = createAdmissionLedger();
  ledger.issue(makeGrant({ grantId: 'grant-expired', expiresAt: NOW - 1_000 }));
  ledger.issue(makeGrant({ grantId: 'grant-live', expiresAt: NOW + 60_000 }));
  const decision = decideRealUserAdmission({
    grants: ledger.list(),
    evidence: fullEvidence(),
    subject: SUBJECT,
    now: NOW,
  });
  assert.deepEqual(decision, { admitted: true, grantId: 'grant-live' });
});

test('findValid returns the live permit and undefined once revoked', () => {
  const ledger = createAdmissionLedger();
  ledger.issue(makeGrant());
  assert.equal(ledger.findValid(SUBJECT, NOW)?.grantId, 'grant-001');
  ledger.revoke({ grantId: 'grant-001', revokedAt: NOW, revokedBy: 'security-desk', reason: 'rotation' });
  assert.equal(ledger.findValid(SUBJECT, NOW), undefined);
});

test('a permit that is not yet effective (issuedAt > now) is not live', () => {
  const ledger = createAdmissionLedger();
  ledger.issue(makeGrant({ grantId: 'grant-future', issuedAt: NOW + 60_000, expiresAt: NOW + 120_000 }));
  const decision = decideRealUserAdmission({
    grants: ledger.list(),
    evidence: fullEvidence(),
    subject: SUBJECT,
    now: NOW,
  });
  assert.deepEqual(decision, { admitted: false, reasons: ['ADMISSION_GRANT_EXPIRED'] });
});

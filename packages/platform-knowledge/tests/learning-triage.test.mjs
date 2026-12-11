// KNW-30：学习个案分诊闸门测试——四种分诊拒绝码、通过返回 null、五种采用拒绝码、
// 采用全过返回 null，以及闸门判定顺序。
import test from 'node:test';
import assert from 'node:assert/strict';
import { adoptionGate, validateTriageDecision } from '../lib/index.js';

const baseDecision = () => ({
  caseId: 'case-001',
  category: 'transferable-experience',
  decidedBy: { subject: 'agent-a', independent: true },
  planId: 'plan-001',
  reasons: ['signal:repeated-across-cases'],
  at: '2026-12-09T00:00:00.000Z',
});

const validate = (patch, overrides = {}) => validateTriageDecision({
  decision: { ...baseDecision(), ...patch },
  authorizedSubjects: ['agent-a', 'agent-b'],
  approvedPlanIds: ['plan-001', 'plan-002'],
  ...overrides,
});

const baseEligibility = () => ({
  caseId: 'case-001',
  category: 'transferable-experience',
  deprojected: true,
  deduplicated: true,
  independentlyVerified: true,
  audiencePublished: true,
});

const eligible = (patch) => adoptionGate({ ...baseEligibility(), ...patch });

test('a blank case id is rejected as invalid', () => {
  assert.equal(validate({ caseId: '   ' }), 'TRIAGE_CASE_ID_INVALID');
});

test('a subject outside the authorized list is rejected', () => {
  assert.equal(validate({ decidedBy: { subject: 'agent-x', independent: true } }), 'TRIAGE_NOT_AUTHORIZED');
});

test('a non-independent subject is rejected', () => {
  assert.equal(validate({ decidedBy: { subject: 'agent-a', independent: false } }), 'TRIAGE_NOT_INDEPENDENT');
});

test('a plan outside the approved list is rejected', () => {
  assert.equal(validate({ planId: 'plan-999' }), 'TRIAGE_PLAN_NOT_APPROVED');
});

test('an authorized independent subject under an approved plan passes', () => {
  assert.equal(validate({}), null);
});

test('every non-transferable category is rejected by the adoption gate', () => {
  const categories = [
    'personal-preference',
    'project-exception',
    'business-judgment',
    'tool-template-defect',
    'scorer-defect',
    'undecided',
    'no-reuse',
  ];
  for (const category of categories) {
    assert.equal(eligible({ category }), 'TRIAGE_NOT_TRANSFERABLE', category);
  }
});

test('an undeprojected transferable case is rejected', () => {
  assert.equal(eligible({ deprojected: false }), 'TRIAGE_NOT_DEPROJECTED');
});

test('a non-deduplicated transferable case is rejected', () => {
  assert.equal(eligible({ deduplicated: false }), 'TRIAGE_NOT_DEDUPLICATED');
});

test('an unverified transferable case is rejected', () => {
  assert.equal(eligible({ independentlyVerified: false }), 'TRIAGE_NOT_INDEPENDENTLY_VERIFIED');
});

test('an unpublished transferable case is rejected', () => {
  assert.equal(eligible({ audiencePublished: false }), 'TRIAGE_AUDIENCE_UNPUBLISHED');
});

test('a fully qualified transferable case passes the adoption gate', () => {
  assert.equal(eligible({}), null);
});

test('the adoption gate reports transferability before deprojection', () => {
  assert.equal(eligible({ category: 'project-exception', deprojected: false }), 'TRIAGE_NOT_TRANSFERABLE');
});

test('the triage gate reports the case id before authorization', () => {
  assert.equal(
    validate({ caseId: ' ', decidedBy: { subject: 'agent-x', independent: false }, planId: 'plan-999' }),
    'TRIAGE_CASE_ID_INVALID',
  );
});

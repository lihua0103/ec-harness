// KNW-11：业务裁定激活层级测试——六种拒绝码、A1 具名负责人通过、决定人去空白、
// 两种业务层级、有效期三态、生命周期四个分支，以及调用不修改输入。
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideActivation, isActivationExpired, nextLifecycle } from '../lib/index.js';

const baseRequest = () => ({
  tier: 'PROJECT_DECISION',
  decidedBy: 'owner-a',
  autonomyLevel: 'A1',
  purpose: 'clinical-review',
  objectScope: ['project:a1'],
  basis: ['review-2026-01'],
  reevaluateWhen: 'project-scope-change',
  audience: ['knowledge-engineer'],
  validUntil: '2026-06-01T00:00:00.000Z',
});

const withRequest = (patch) => ({ ...baseRequest(), ...patch });

const denyCode = (result) => (result.ok === false ? result.code : undefined);

test('an unknown activation tier is rejected at runtime', () => {
  assert.equal(denyCode(decideActivation(withRequest({ tier: 'TEAM_DECISION' }))), 'ACTIVATION_TIER_INVALID');
});

test('a blank business owner is rejected as pending decision', () => {
  assert.equal(denyCode(decideActivation(withRequest({ decidedBy: '   ' }))), 'ACTIVATION_OWNER_MISSING');
});

test('an activation request below A1 is rejected', () => {
  assert.equal(denyCode(decideActivation(withRequest({ autonomyLevel: 'A0' }))), 'ACTIVATION_REQUIRES_A1');
});

test('an empty object scope is rejected as incomplete', () => {
  assert.equal(denyCode(decideActivation(withRequest({ objectScope: [] }))), 'ACTIVATION_SCOPE_INCOMPLETE');
});

test('a missing audience is rejected', () => {
  assert.equal(denyCode(decideActivation(withRequest({ audience: [] }))), 'ACTIVATION_AUDIENCE_MISSING');
});

test('an unparseable validity time is rejected', () => {
  assert.equal(denyCode(decideActivation(withRequest({ validUntil: 'not-a-time' }))), 'ACTIVATION_VALIDITY_INVALID');
});

test('an A1 named owner passes with the requested tier and decision', () => {
  const result = decideActivation(baseRequest());
  assert.equal(result.ok, true);
  assert.equal(result.activation.tier, 'PROJECT_DECISION');
  assert.equal(result.activation.decidedBy, 'owner-a');
  assert.equal(result.activation.purpose, 'clinical-review');
  assert.deepEqual(result.activation.objectScope, ['project:a1']);
  assert.deepEqual(result.activation.basis, ['review-2026-01']);
  assert.equal(result.activation.reevaluateWhen, 'project-scope-change');
  assert.equal(result.activation.validUntil, '2026-06-01T00:00:00.000Z');
});

test('leading and trailing whitespace is trimmed from the decidedBy', () => {
  const result = decideActivation(withRequest({ decidedBy: '  owner-b  ' }));
  assert.equal(result.ok, true);
  assert.equal(result.activation.decidedBy, 'owner-b');
});

test('business review tier passes and keeps its tier', () => {
  const result = decideActivation(withRequest({ tier: 'BUSINESS_REVIEW' }));
  assert.equal(result.ok, true);
  assert.equal(result.activation.tier, 'BUSINESS_REVIEW');
});

test('a request without validUntil passes without a validity deadline', () => {
  const result = decideActivation(withRequest({ validUntil: undefined }));
  assert.equal(result.ok, true);
  assert.equal(result.activation.validUntil, undefined);
});

test('an activation is expired only after its validUntil', () => {
  const activation = decideActivation(baseRequest()).activation;
  assert.equal(isActivationExpired(activation, '2026-06-01T00:00:00.000Z'), false);
  assert.equal(isActivationExpired(activation, '2026-06-01T00:00:00.001Z'), true);
});

test('an activation without validUntil never expires', () => {
  const activation = { tier: 'PROJECT_DECISION', decidedBy: 'owner-a', purpose: 'clinical-review', objectScope: ['project:a1'], basis: ['review-2026-01'] };
  assert.equal(isActivationExpired(activation, '2099-01-01T00:00:00.000Z'), false);
});

test('next lifecycle keeps WITHDRAWN terminal', () => {
  assert.equal(nextLifecycle('WITHDRAWN', { activation: decideActivation(baseRequest()) }), 'WITHDRAWN');
});

test('next lifecycle keeps an already ACTIVE revision active', () => {
  assert.equal(nextLifecycle('ACTIVE', { activation: { ok: false, code: 'ACTIVATION_OWNER_MISSING' } }), 'ACTIVE');
});

test('next lifecycle activates a candidate after a passing business decision', () => {
  assert.equal(nextLifecycle('CANDIDATE', { activation: decideActivation(baseRequest()) }), 'ACTIVE');
});

test('next lifecycle keeps a candidate when the business decision is denied', () => {
  assert.equal(nextLifecycle('CANDIDATE', { activation: { ok: false, code: 'ACTIVATION_REQUIRES_A1' } }), 'CANDIDATE');
});

test('deciding activation does not modify the request', () => {
  const deepFreeze = (value) => {
    if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value)) deepFreeze(item);
      Object.freeze(value);
    }
    return value;
  };
  const request = deepFreeze(baseRequest());
  const snapshot = structuredClone(request);
  assert.equal(decideActivation(request).ok, true);
  assert.deepEqual(request, snapshot);
});

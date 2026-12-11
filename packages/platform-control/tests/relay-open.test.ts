/** SCN-05: 跨应用接力按场景注册逐个开放——纯内核（注册/决策/留痕）行为，未注册一律拒绝。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import {
  decideRelay,
  recordRelayHandoff,
  registerRelay,
  relayHandoffVerified,
  relayRegistrationKey,
  type RelayHandoff,
  type RelayRegistration,
} from '../src/scenarios/relay-open.js';

const registration = (overrides?: Partial<RelayRegistration>): RelayRegistration => ({
  scenarioId: 's-consult',
  fromAppId: 'ec.dvp',
  toAppId: 'ec.doc',
  openedBy: 'op-1',
  openedAt: '2026-12-10T00:00:00.000Z',
  ...overrides,
});

const request = (scenarioId: string, fromAppId: string, toAppId: string) => ({
  scenarioId,
  fromAppId,
  toAppId,
  stepId: 'step-1',
});

const codeOf = (action: () => void): string => {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof PlatformError);
    return error.code;
  }
  throw new Error('expected PlatformError');
};

test('未注册的跨应用接力被拒', () => {
  const decision = decideRelay([], request('s-consult', 'ec.dvp', 'ec.doc'));
  assert.deepEqual(decision, { ok: false, code: 'RELAY_NOT_REGISTERED' });
});

test('场景对但目标应用错、目标对但场景错，均被拒（逐个开放，不泛化）', () => {
  const registrations = registerRelay([], registration());
  assert.deepEqual(
    decideRelay(registrations, request('s-consult', 'ec.dvp', 'ec.other')),
    { ok: false, code: 'RELAY_NOT_REGISTERED' },
  );
  assert.deepEqual(
    decideRelay(registrations, request('s-other', 'ec.dvp', 'ec.doc')),
    { ok: false, code: 'RELAY_NOT_REGISTERED' },
  );
});

test('已注册的接力放行并带回命中注册', () => {
  const registrations = registerRelay([], registration());
  const decision = decideRelay(registrations, request('s-consult', 'ec.dvp', 'ec.doc'));
  assert.equal(decision.ok, true);
  if (decision.ok) assert.deepEqual(decision.registration, registration());
});

test('应用内交接不设卡：ok 且不带 registration', () => {
  const decision = decideRelay([], request('s-consult', 'ec.dvp', 'ec.dvp'));
  assert.deepEqual(decision, { ok: true });
});

test('重复开放同键抛 RELAY_ALREADY_REGISTERED；同应用内开放抛 RELAY_NOT_CROSS_APP', () => {
  const registrations = registerRelay([], registration());
  assert.equal(codeOf(() => registerRelay(registrations, registration())), 'RELAY_ALREADY_REGISTERED');
  assert.equal(
    codeOf(() => registerRelay([], registration({ fromAppId: 'ec.doc', toAppId: 'ec.doc' }))),
    'RELAY_NOT_CROSS_APP',
  );
});

test('交接留痕：键冻结、重复 handoffId 被拒、一条 accepted 后验证为真', () => {
  const entry = registration();
  let handoffs: RelayHandoff[] = [];
  handoffs = recordRelayHandoff(handoffs, entry, {
    handoffId: 'h-1',
    fromStepId: 'step-1',
    accepted: false,
    at: '2026-12-10T00:01:00.000Z',
  });
  assert.equal(handoffs[0].registrationKey, 's-consult|ec.dvp|ec.doc');
  assert.equal(relayHandoffVerified(handoffs, entry), false);
  assert.equal(
    codeOf(() => recordRelayHandoff(handoffs, entry, {
      handoffId: 'h-1',
      fromStepId: 'step-2',
      accepted: true,
      at: '2026-12-10T00:02:00.000Z',
    })),
    'RELAY_HANDOFF_DUPLICATE',
  );
  handoffs = recordRelayHandoff(handoffs, entry, {
    handoffId: 'h-2',
    fromStepId: 'step-2',
    accepted: true,
    at: '2026-12-10T00:02:00.000Z',
  });
  assert.equal(relayHandoffVerified(handoffs, entry), true);
  // 别的注册键下没有 accepted 留痕，不串。
  assert.equal(relayHandoffVerified(handoffs, registration({ scenarioId: 's-other' })), false);
});

test('入参为空抛 RELAY_INPUT_INVALID；注册键支持三元组写法', () => {
  assert.deepEqual(decideRelay([], request('', 'ec.dvp', 'ec.doc')), { ok: false, code: 'RELAY_INPUT_INVALID' });
  assert.deepEqual(decideRelay([], request('s-consult', '  ', 'ec.doc')), { ok: false, code: 'RELAY_INPUT_INVALID' });
  assert.equal(decideRelay([], request('s-consult', 'ec.dvp', 'ec.doc')).ok, false);
  assert.equal(
    codeOf(() => registerRelay([], registration({ openedBy: ' ' }))),
    'RELAY_INPUT_INVALID',
  );
  assert.equal(relayRegistrationKey(['s-consult', 'ec.dvp', 'ec.doc']), 's-consult|ec.dvp|ec.doc');
  assert.equal(relayRegistrationKey(registration()), 's-consult|ec.dvp|ec.doc');
});

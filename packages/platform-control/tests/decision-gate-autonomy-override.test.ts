// 决策门的角色×场景档位覆盖：覆盖只往下压（数字更小更严格），更宽松或相等时保持原档位，
// 无覆盖记录时判定与不装配端口完全一致。夹具沿用 tests/decision-gate.test.ts 的内存假端口风格。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditBasisCodes,
  runDecisionGate,
  type DecisionGatePorts,
  type DecisionGateRequest,
} from '../src/decision-gate.js';
import type { DecisionAuditRecord } from '../src/decision-store.js';
import type { DecisionPolicy } from '@ec-clinical/platform-runtime';
import type { Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'user:override-op', kind: 'operator', role: 'qa' };

/** 内存假端口：审计行收进数组；override 可选，缺省时不装配覆盖端口，withEmptyOverride
 *  装配端口但查不到记录。 */
const memoryPorts = (
  options: { policy?: DecisionPolicy; maxLevel?: string; withEmptyOverride?: boolean } = {},
) => {
  const audits: DecisionAuditRecord[] = [];
  const ports: DecisionGatePorts = {
    policyFor: () => options.policy,
    appendAudit: (record: DecisionAuditRecord) => {
      audits.push(record);
      return audits.length;
    },
    ...(options.maxLevel !== undefined
      ? { autonomyOverrideOf: () => ({ maxLevel: options.maxLevel as string }) }
      : options.withEmptyOverride
        ? { autonomyOverrideOf: () => undefined }
        : {}),
  };
  return { audits, ports };
};

const baseRequest = (overrides: Partial<DecisionGateRequest> = {}): DecisionGateRequest => ({
  action: 'run.create',
  appId: 'listing',
  scenarioId: 'default',
  principal: operator,
  humanApproved: true,
  independentEvidence: true,
  now: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const policyOf = (entries: DecisionPolicy['entries']): DecisionPolicy =>
  ({ schema: 'dsh.decision-policy/1', version: 1, entries });

const rule = (action: string, level: DecisionPolicy['entries'][number]['level']) =>
  ({ scenarioId: '*', roleId: '*', action, level, rationale: '测试规则' });

test('override caps an A2 policy rule to A1 and records the override basis', () => {
  const { audits, ports } = memoryPorts({ policy: policyOf([rule('run.create', 'A2')]), maxLevel: 'A1' });
  const outcome = runDecisionGate(baseRequest(), ports);
  assert.equal(outcome.level, 'A1', '覆盖值 A1 压住策略 A2');
  assert.ok(outcome.basis.some((item) => item.includes('autonomy override cap A1')), 'basis 含覆盖依据');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].autonomyLevel, 'A1');
  assert.ok(auditBasisCodes(audits[0].basis).some((item) => item.includes('autonomy override cap A1')));
});

test('override looser than the policy level does not widen the decision', () => {
  const { ports } = memoryPorts({ policy: policyOf([rule('run.create', 'A1')]), maxLevel: 'A3' });
  const outcome = runDecisionGate(baseRequest(), ports);
  assert.equal(outcome.level, 'A1', '覆盖 A3 不把策略 A1 放宽');
  assert.ok(!outcome.basis.some((item) => item.includes('autonomy override cap')), '未压档不补覆盖依据');
});

test('override equal to the policy level leaves the decision unchanged', () => {
  const { ports } = memoryPorts({ policy: policyOf([rule('run.create', 'A2')]), maxLevel: 'A2' });
  const outcome = runDecisionGate(baseRequest(), ports);
  assert.equal(outcome.level, 'A2');
  assert.ok(!outcome.basis.some((item) => item.includes('autonomy override cap')));
});

test('without an override record the outcome matches a run without the port', () => {
  const withPort = memoryPorts({ policy: policyOf([rule('run.create', 'A2')]), withEmptyOverride: true });
  const withoutPort = memoryPorts({ policy: policyOf([rule('run.create', 'A2')]) });
  const first = runDecisionGate(baseRequest({ humanApproved: false }), withPort.ports);
  const second = runDecisionGate(baseRequest({ humanApproved: false }), withoutPort.ports);
  assert.deepEqual(first.basis, second.basis, '依据清单一致');
  assert.equal(first.level, second.level);
  assert.equal(first.conservativeDefault, second.conservativeDefault);
  assert.equal(first.policyVersion, second.policyVersion);
  assert.equal(withPort.audits.length, withoutPort.audits.length);
});

test('an A0 policy rule stays A0 and is not raised by an override', () => {
  const { audits, ports } = memoryPorts({ policy: policyOf([rule('run.create', 'A0')]), maxLevel: 'A3' });
  assert.throws(() => runDecisionGate(baseRequest(), ports), (error: unknown) =>
    (error as { code?: string }).code === 'AUTONOMY_DECISION_REJECTED');
  assert.equal(audits[0].reason, 'LEVEL_A0');
  assert.equal(audits[0].autonomyLevel, 'A0');
});

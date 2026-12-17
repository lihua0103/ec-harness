// 决策策略（AUT-01）、全局停止降档（AUT-09）与四类专门审计事件（AUT-10）：内存库建表后验证
// 场景×角色×动作解析 A0–A3 全覆盖、未命中保守档、全局停止 A2/A3 降 A1、四类事件写入后按类型检索。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { applyScenarioAutonomySchema } from '../src/scenario-autonomy-schema.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import {
  CONSERVATIVE_LEVEL,
  decisionPolicyRulePut,
  decisionPolicyRulesForScenario,
  resolveEffectiveLevel,
  resolvePolicy,
  resolvePolicyRule,
  type DecisionPolicyRule,
} from '../src/autonomy/decision-policy.js';
import {
  AUTONOMY_DECISION_EVENT_TYPES,
  buildAutonomyDecisionEvent,
  countAutonomyDecisionEvents,
  listAutonomyDecisionEvents,
  recordAutonomyDecisionEvent,
  type AutonomyDecisionEventInput,
} from '../src/autonomy/autonomy-audit-events.js';
import { PlatformError } from '../src/registry.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';

const T0 = '2026-01-01T00:00:00.000Z';
const AT = '2026-01-02T00:00:00.000Z';

/** 建内存库并建两套表（场景目录 + 决策策略）与既有自治审计表，调用方负责 close。 */
const policyDb = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  applyScenarioAutonomySchema(db);
  applyAutonomySchema(db);
  return db;
};

const rule = (patch: Partial<DecisionPolicyRule> & Pick<DecisionPolicyRule, 'policyId' | 'level'>): DecisionPolicyRule => ({
  scenarioId: 'dvp.produce',
  roleId: 'clinical.dm-programmer',
  action: 'run.create',
  version: 1,
  effectiveFrom: T0,
  createdAt: T0,
  ...patch,
});

test('decision policy resolves all four levels and falls back to the conservative level', (t) => {
  const db = policyDb(t);
  try {
    const levels = ['A0', 'A1', 'A2', 'A3'] as const;
    levels.forEach((level, index) => {
      decisionPolicyRulePut(db, rule({ policyId: `policy-${level}`, level, action: `action-${index}` }));
      assert.equal(resolvePolicy(db, 'dvp.produce', 'clinical.dm-programmer', `action-${index}`, AT), level);
    });
    assert.equal(resolvePolicy(db, 'dvp.produce', 'clinical.dm-programmer', 'unknown.action', AT), undefined);
    assert.equal(resolveEffectiveLevel(undefined, false), CONSERVATIVE_LEVEL);
    assert.equal(CONSERVATIVE_LEVEL, 'A0');
  } finally {
    closeFixtureDb(db);
  }
});

test('policy lookup prefers the most specific rule and honours version and effective_from', (t) => {
  const db = policyDb(t);
  try {
    decisionPolicyRulePut(db, rule({ policyId: 'p-wild', scenarioId: '*', roleId: '*', level: 'A3' }));
    decisionPolicyRulePut(db, rule({ policyId: 'p-role', roleId: 'clinical.qc', level: 'A2' }));
    decisionPolicyRulePut(db, rule({ policyId: 'p-exact', level: 'A1' }));
    assert.equal(resolvePolicy(db, 'dvp.produce', 'clinical.dm-programmer', 'run.create', AT), 'A1');
    assert.equal(resolvePolicy(db, 'dvp.produce', 'clinical.qc', 'run.create', AT), 'A2');
    assert.equal(resolvePolicy(db, 'listing.produce', 'clinical.dm', 'run.create', AT), 'A3');
    // 生效时间未到：规则不参与解析。
    decisionPolicyRulePut(db, rule({ policyId: 'p-future', level: 'A0', effectiveFrom: '2027-01-01T00:00:00.000Z' }));
    assert.equal(resolvePolicy(db, 'dvp.produce', 'clinical.dm-programmer', 'run.create', AT), 'A1');
    const hit = resolvePolicyRule(db, { scenarioId: 'dvp.produce', roleId: 'clinical.dm-programmer', action: 'run.create', at: AT });
    assert.equal(hit?.policyId, 'p-exact');
    // 版本化：同 policy_id 新版本覆盖旧版本。
    decisionPolicyRulePut(db, rule({ policyId: 'p-exact', level: 'A2', version: 2 }));
    assert.equal(resolvePolicy(db, 'dvp.produce', 'clinical.dm-programmer', 'run.create', AT), 'A2');
    assert.equal(decisionPolicyRulesForScenario(db, 'dvp.produce').filter((item) => item.policyId === 'p-exact').length, 2);
  } finally {
    closeFixtureDb(db);
  }
});

test('invalid policy rows are rejected before any write', (t) => {
  const db = policyDb(t);
  try {
    assert.throws(
      () => decisionPolicyRulePut(db, rule({ policyId: 'bad-level', level: 'A9' as never })),
      (error: unknown) => error instanceof PlatformError && error.code === 'DECISION_POLICY_INVALID',
    );
    assert.throws(
      () => decisionPolicyRulePut(db, rule({ policyId: 'bad-version', level: 'A1', version: 0 })),
      (error: unknown) => error instanceof PlatformError && error.code === 'DECISION_POLICY_INVALID',
    );
    const rows = db.prepare('SELECT COUNT(*) AS count FROM decision_policy').get();
    assert.equal(Number(rows?.count), 0);
  } finally {
    closeFixtureDb(db);
  }
});

test('global stop downgrades A2/A3 to A1 and leaves A0/A1 untouched (AUT-09)', (t) => {
  assert.equal(resolveEffectiveLevel('A0', true), 'A0');
  assert.equal(resolveEffectiveLevel('A1', true), 'A1');
  assert.equal(resolveEffectiveLevel('A2', true), 'A1');
  assert.equal(resolveEffectiveLevel('A3', true), 'A1');
  assert.equal(resolveEffectiveLevel('A3', false), 'A3');
  assert.equal(resolveEffectiveLevel(undefined, true), 'A0');
  const db = policyDb(t);
  try {
    decisionPolicyRulePut(db, rule({ policyId: 'p-a3', level: 'A3' }));
    assert.equal(resolvePolicy(db, 'dvp.produce', 'clinical.dm-programmer', 'run.create', AT), 'A3');
    assert.equal(resolveEffectiveLevel(resolvePolicy(db, 'dvp.produce', 'clinical.dm-programmer', 'run.create', AT), true), 'A1');
  } finally {
    closeFixtureDb(db);
  }
});

const eventInput = (type: AutonomyDecisionEventInput['type'], traceId: string): AutonomyDecisionEventInput => ({
  type,
  actor: 'clinical.dm-programmer',
  role: 'clinical.dm-programmer',
  level: 'A2',
  action: 'run.release',
  outcome: 'APPLIED',
  basis: ['POLICY:dvp.produce|clinical.dm-programmer|run.release=A2', 'EVIDENCE:artifact-digest-1'],
  evidenceRefs: ['artifact:dvp-candidate@rev-1'],
  traceId,
  at: AT,
  object: { kind: 'run', id: 'run-1', version: 'rev-1' },
  policyVersion: 2,
});

test('four autonomy decision audit event types are written and searchable by type (AUT-10)', (t) => {
  const db = policyDb(t);
  try {
    assert.deepEqual([...AUTONOMY_DECISION_EVENT_TYPES], ['AUTO_RELEASE', 'AUTO_ACTIVATION', 'AUTO_UPGRADE', 'AUTO_DOWNGRADE']);
    for (const type of AUTONOMY_DECISION_EVENT_TYPES) {
      recordAutonomyDecisionEvent(db, eventInput(type, `trace:${type}`));
    }
    assert.equal(countAutonomyDecisionEvents(db), 4);
    for (const type of AUTONOMY_DECISION_EVENT_TYPES) {
      const rows = listAutonomyDecisionEvents(db, { type });
      assert.equal(rows.length, 1, `${type} must be retrievable once`);
      assert.equal(rows[0]!.event.type, type);
      assert.ok(rows[0]!.event.basis.some((item) => item.startsWith('POLICY:')), 'basis must locate the policy clause');
      assert.deepEqual(rows[0]!.event.evidenceRefs, ['artifact:dvp-candidate@rev-1']);
      assert.equal(rows[0]!.event.policyVersion, 2);
    }
    // 幂等：同一事件重放不写第二行。
    const replay = recordAutonomyDecisionEvent(db, eventInput('AUTO_RELEASE', 'trace:AUTO_RELEASE'));
    assert.equal(countAutonomyDecisionEvents(db, 'AUTO_RELEASE'), 1);
    assert.equal(replay > 0, true);
    // 校验失败零写入。
    assert.throws(
      () => recordAutonomyDecisionEvent(db, { ...eventInput('AUTO_RELEASE', 'trace:bad'), basis: [] }),
      (error: unknown) => error instanceof PlatformError && error.code === 'AUTONOMY_AUDIT_EVENT_INVALID',
    );
    assert.equal(countAutonomyDecisionEvents(db), 4);
    const built = buildAutonomyDecisionEvent(eventInput('AUTO_UPGRADE', 'trace:built'));
    assert.equal(built.tenantId, 'default');
    assert.equal(built.assertionDigest.length, 64);
  } finally {
    closeFixtureDb(db);
  }
});

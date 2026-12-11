import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DecisionPolicyError, diffDecisionPolicies, lookupRule, parseDecisionPolicy,
  decideAutonomy, GLOBAL_CONSERVATIVE_DEFAULT_ANNOTATION, NO_CONSERVATIVE_DEFAULT_SITUATIONS,
  type AutonomyCatalog, type AutonomyLevel, type DecisionPolicy, type DecisionRule,
} from '../src/decision/index.js';

const rule = (scenarioId: string, roleId: string, action: string, level: AutonomyLevel, rationale = '策略声明的档位依据'): DecisionRule =>
  ({ scenarioId, roleId, action, level, rationale });
const policy = (version: number, entries: DecisionRule[]): DecisionPolicy =>
  ({ schema: 'dsh.decision-policy/1', version, entries });
/** 绕过类型面构造非法策略原文，专供解析器负例使用。 */
const rawPolicy = (overrides: Record<string, unknown>): unknown =>
  ({ schema: 'dsh.decision-policy/1', version: 1, entries: [], ...overrides });

const baseCatalog = (): AutonomyCatalog => ({
  forbidden: ['prescription.selfsign'],
  irreversibleRequiringSignoff: ['discharge.finalize'],
  humanAccountability: ['medication.order'],
  approved: ['prescription.selfsign', 'discharge.finalize', 'medication.order', 'vital.signs.log', 'summary.export'],
});

const decide = (overrides: {
  action: string;
  humanApproved?: boolean;
  roleId?: string;
  policy?: DecisionPolicy;
  scenario?: { id: string; defaultAutonomy?: AutonomyLevel };
  catalog?: AutonomyCatalog;
  independentEvidence?: boolean;
  uncertainSituations?: string[];
}) => decideAutonomy({
  catalog: baseCatalog(),
  independentEvidence: true,
  uncertainSituations: [],
  ...overrides,
});

const isPolicyInvalid = (error: unknown): boolean => error instanceof DecisionPolicyError && error.code === 'DECISION_POLICY_INVALID';

test('forbidden actions are rejected as A0 even with a human approval click', () => {
  const record = decide({ action: 'prescription.selfsign', humanApproved: true });
  assert.equal(record.level, 'A0');
  assert.equal(record.rejected, true);
  assert.equal(record.reason, 'ACTION_FORBIDDEN');
  assert.deepEqual(record.basis, ['ACTION_FORBIDDEN']);
  assert.equal(record.conservativeDefault, false);
});

test('an approved action with a matching rule runs at A3', () => {
  const record = decide({ action: 'vital.signs.log', policy: policy(3, [rule('*', '*', 'vital.signs.log', 'A3')]) });
  assert.equal(record.level, 'A3');
  assert.equal(record.rejected, false);
  assert.equal(record.reason, undefined);
  assert.equal(record.conservativeDefault, false);
  assert.equal(record.policyVersion, 3);
  assert.deepEqual(record.basis, []);
});

test('A2 rule grants supervised-range autonomy for an approved reversible action', () => {
  const record = decide({ action: 'summary.export', policy: policy(2, [rule('triage', '*', 'summary.export', 'A2')]), scenario: { id: 'triage' } });
  assert.equal(record.level, 'A2');
  assert.equal(record.rejected, false);
});

test('human-accountability actions are capped at A1 (named pending approval) even when the rule says A3', () => {
  const record = decide({ action: 'medication.order', policy: policy(2, [rule('*', '*', 'medication.order', 'A3')]) });
  assert.equal(record.level, 'A1');
  assert.equal(record.rejected, false);
  assert.ok(record.basis.includes('HUMAN_ACCOUNTABILITY_REQUIRED'));
});

test('irreversible actions requiring signoff stay at A1 even when policy grants A3', () => {
  const record = decide({ action: 'discharge.finalize', policy: policy(5, [rule('*', '*', 'discharge.finalize', 'A3')]) });
  assert.equal(record.level, 'A1');
  assert.equal(record.rejected, false);
  assert.ok(record.basis.includes('IRREVERSIBLE_REQUIRES_SIGNOFF'));
});

test('the irreversible cap also compresses a scenario-declared A3 default to A1', () => {
  const record = decide({ action: 'discharge.finalize', scenario: { id: 'discharge', defaultAutonomy: 'A3' } });
  assert.equal(record.level, 'A1');
  assert.equal(record.conservativeDefault, true);
  assert.ok(record.basis.includes('IRREVERSIBLE_REQUIRES_SIGNOFF'));
});

test('actions outside the approved list are rejected even when a permissive rule exists', () => {
  const record = decide({ action: 'cohort.purge', policy: policy(1, [rule('*', '*', 'cohort.purge', 'A2')]) });
  assert.equal(record.rejected, true);
  assert.equal(record.reason, 'ACTION_NOT_APPROVED');
  assert.equal(record.level, 'A0');
  assert.deepEqual(record.basis, ['ACTION_NOT_APPROVED']);
});

test('missing independent evidence caps autonomy at A1', () => {
  const record = decide({ action: 'vital.signs.log', policy: policy(4, [rule('*', '*', 'vital.signs.log', 'A3')]), independentEvidence: false });
  assert.equal(record.level, 'A1');
  assert.equal(record.rejected, false);
  assert.ok(record.basis.includes('INDEPENDENT_EVIDENCE_MISSING'));
});

test('missing policy falls back to the global conservative default with the global annotation', () => {
  const record = decide({ action: 'vital.signs.log' });
  assert.equal(record.level, 'A1');
  assert.equal(record.rejected, false);
  assert.equal(record.conservativeDefault, true);
  assert.deepEqual(record.scenarioDefaultAnnotation, GLOBAL_CONSERVATIVE_DEFAULT_ANNOTATION);
});

test('a scenario-declared default wins over the global fallback and carries no global annotation', () => {
  const record = decide({ action: 'vital.signs.log', scenario: { id: 'triage', defaultAutonomy: 'A2' } });
  assert.equal(record.level, 'A2');
  assert.equal(record.conservativeDefault, true);
  assert.equal(record.scenarioDefaultAnnotation, undefined);
});

test('rules written per role resolve separately within the same scenario and action', () => {
  const table = policy(6, [
    rule('triage', 'physician', 'vital.signs.log', 'A3'),
    rule('triage', 'nurse', 'vital.signs.log', 'A2'),
  ]);
  const physician = decide({ action: 'vital.signs.log', roleId: 'physician', policy: table, scenario: { id: 'triage' } });
  assert.equal(physician.level, 'A3');
  assert.equal(physician.conservativeDefault, false);
  const nurse = decide({ action: 'vital.signs.log', roleId: 'nurse', policy: table, scenario: { id: 'triage' } });
  assert.equal(nurse.level, 'A2');
  assert.equal(nurse.conservativeDefault, false);
});

test('an omitted roleId hits only wildcard-role rules', () => {
  const table = policy(6, [
    rule('triage', 'physician', 'vital.signs.log', 'A3'),
    rule('triage', '*', 'vital.signs.log', 'A1'),
  ]);
  const record = decide({ action: 'vital.signs.log', policy: table, scenario: { id: 'triage' } });
  assert.equal(record.level, 'A1');
  assert.equal(record.conservativeDefault, false);
});

test('policy version is recorded even when no rule matches and the conservative fallback fires', () => {
  const record = decide({
    action: 'vital.signs.log',
    policy: policy(7, [rule('other-scenario', '*', 'vital.signs.log', 'A2')]),
    scenario: { id: 'triage' },
  });
  assert.equal(record.level, 'A1');
  assert.equal(record.policyVersion, 7);
  assert.equal(record.conservativeDefault, true);
  assert.deepEqual(record.scenarioDefaultAnnotation, GLOBAL_CONSERVATIVE_DEFAULT_ANNOTATION);
});

test('each of the four no-conservative-default situations blocks the release with its annotation key', () => {
  for (const situation of Object.keys(NO_CONSERVATIVE_DEFAULT_SITUATIONS)) {
    const record = decide({ action: 'vital.signs.log', uncertainSituations: [situation] });
    assert.equal(record.rejected, true, situation);
    assert.equal(record.reason, 'CONSERVATIVE_DEFAULT_NOT_ALLOWED', situation);
    assert.ok(record.basis.includes(situation), situation);
  }
});

test('uncertain situations outside the four do not block, and a matched rule does not lift the block', () => {
  assert.equal(decide({ action: 'vital.signs.log', uncertainSituations: ['unknown_situation'] }).rejected, false);
  const blocked = decide({
    action: 'summary.export',
    policy: policy(1, [rule('*', '*', 'summary.export', 'A2')]),
    uncertainSituations: ['outbound_send'],
  });
  assert.equal(blocked.rejected, true);
  assert.equal(blocked.reason, 'CONSERVATIVE_DEFAULT_NOT_ALLOWED');
  assert.equal(blocked.level, 'A2');
});

test('parseDecisionPolicy accepts a well-formed policy with wildcard scenario and role', () => {
  const parsed = parseDecisionPolicy(policy(1, [
    rule('triage', 'nurse', 'vital.signs.log', 'A2', '生命体征记录为可逆的域内操作'),
    rule('*', '*', 'vital.signs.log', 'A1'),
  ]));
  assert.equal(parsed.schema, 'dsh.decision-policy/1');
  assert.equal(parsed.version, 1);
  assert.equal(parsed.entries.length, 2);
});

test('parseDecisionPolicy rejects unknown keys, bad schema, bad version, duplicate rules and invalid levels', () => {
  assert.throws(() => parseDecisionPolicy(rawPolicy({ extra: true })), isPolicyInvalid);
  assert.throws(() => parseDecisionPolicy(rawPolicy({ schema: 'other/1' })), isPolicyInvalid);
  assert.throws(() => parseDecisionPolicy(rawPolicy({ version: 0 })), isPolicyInvalid);
  assert.throws(() => parseDecisionPolicy(42), isPolicyInvalid);
  assert.throws(() => parseDecisionPolicy(rawPolicy({
    entries: [{ scenarioId: '*', roleId: '*', action: 'vital.signs.log', level: 'A1', rationale: 'r', priority: 1 }],
  })), isPolicyInvalid);
  assert.throws(() => parseDecisionPolicy(rawPolicy({
    entries: [{ scenarioId: '**', roleId: '*', action: 'vital.signs.log', level: 'A1', rationale: 'r' }],
  })), isPolicyInvalid);
  assert.throws(() => parseDecisionPolicy(rawPolicy({
    entries: [{ scenarioId: '*', roleId: '*', action: 'vital.signs.log', level: 'A4', rationale: 'r' }],
  })), isPolicyInvalid);
  assert.throws(() => parseDecisionPolicy(policy(1, [
    rule('triage', 'nurse', 'vital.signs.log', 'A2'),
    rule('triage', 'nurse', 'vital.signs.log', 'A1'),
  ])), isPolicyInvalid);
});

test('lookupRule prefers exact scenario and exact role over wildcards', () => {
  const table = policy(1, [
    rule('*', '*', 'vital.signs.log', 'A1'),
    rule('triage', '*', 'vital.signs.log', 'A2'),
    rule('*', 'nurse', 'vital.signs.log', 'A3'),
    rule('triage', 'nurse', 'vital.signs.log', 'A0'),
  ]);
  assert.equal(lookupRule(table, { scenarioId: 'triage', roleId: 'nurse', action: 'vital.signs.log' })?.level, 'A0');
  assert.equal(lookupRule(table, { scenarioId: 'triage', roleId: 'other', action: 'vital.signs.log' })?.level, 'A2');
  assert.equal(lookupRule(table, { scenarioId: 'ward', roleId: 'nurse', action: 'vital.signs.log' })?.level, 'A3');
  assert.equal(lookupRule(table, { scenarioId: 'ward', roleId: 'other', action: 'vital.signs.log' })?.level, 'A1');
  assert.equal(lookupRule(table, { scenarioId: 'ward', roleId: 'other', action: 'other.action' }), undefined);
});

test('diffDecisionPolicies reports one added, one removed and one changed rule', () => {
  const before = policy(1, [
    rule('triage', '*', 'vital.signs.log', 'A2'),
    rule('ward', '*', 'summary.export', 'A1'),
    rule('ward', '*', 'record.write', 'A1'),
  ]);
  const after = policy(2, [
    rule('triage', '*', 'vital.signs.log', 'A3'),
    rule('ward', '*', 'record.write', 'A1'),
    rule('ward', '*', 'summary.notify', 'A2'),
  ]);
  const diff = diffDecisionPolicies(before, after);
  assert.deepEqual(diff.added.map((entry) => entry.action), ['summary.notify']);
  assert.deepEqual(diff.removed.map((entry) => entry.action), ['summary.export']);
  assert.equal(diff.changed.length, 1);
  assert.equal(diff.changed[0].key, 'triage|*|vital.signs.log');
  assert.equal(diff.changed[0].before.level, 'A2');
  assert.equal(diff.changed[0].after.level, 'A3');
  assert.equal(diffDecisionPolicies(before, before).changed.length, 0);
});

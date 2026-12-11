/** 队形视图透出升级级别的测试：级别随步骤视图带出、缺省落 null，以及两版之间只有级别变化时
 *  按字段差异报告。全部为纯数据构造，不落真库。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { Formation } from '@ec-clinical/platform-runtime';
import { stepViewChanges, toFormationView } from '../src/formation-executor/formation-view.js';
import {
  formationRecordOf, stepRecordsOf, toFormation, type FormationStepWithLevel,
} from '../src/formation-executor/formation-mapping.js';

const FORMATION_ID = 'formation.view.escalation';

/** 构造一步：默认无依赖、PENDING、attempts=0，级别按用例给。 */
const stepOf = (
  stepId: string, overrides: Partial<FormationStepWithLevel> = {},
): FormationStepWithLevel => ({
  stepId,
  roleId: `role.${stepId}`,
  kind: 'lead',
  dependsOn: [],
  state: 'PENDING',
  attempts: 0,
  ...overrides,
});

/** 构造队形：只填视图用得上的字段。 */
const formationOf = (steps: readonly FormationStepWithLevel[]): Formation => ({
  scenarioId: 'scenario.view.escalation',
  planId: 'plan.view.escalation',
  planVersion: 1,
  maxConcurrency: 2,
  degradable: {},
  steps,
  degradations: [],
  resolutions: [],
  cancelRequested: false,
});

test('步骤行带级别时，视图步骤的 escalationLevel 取该级别', () => {
  const formation = formationOf([stepOf('draft', { escalationLevel: 'blocking' })]);
  const records = stepRecordsOf(FORMATION_ID, formation);
  assert.equal(records[0]?.escalationLevel, 'blocking');
  const restored = toFormation({
    formation: formationRecordOf(FORMATION_ID, 'work.view.escalation', formation, 'coauthor', {
      actorId: 'operator.view.escalation', kind: 'operator',
    }),
    steps: records,
  });
  const [step] = toFormationView(restored).steps;
  assert.ok(step);
  assert.equal(step.escalationLevel, 'blocking');
});

test('步骤无级别字段时，视图步骤的 escalationLevel 落 null', () => {
  const [step] = toFormationView(formationOf([stepOf('draft')])).steps;
  assert.ok(step);
  assert.equal(step.escalationLevel, null);
});

test('两版之间只有级别变化时，fields 含 escalationLevel 且只报该步骤', () => {
  const before = formationOf([stepOf('draft'), stepOf('review', { dependsOn: ['draft'] })]);
  const after = formationOf([
    stepOf('draft', { escalationLevel: 'important' }),
    stepOf('review', { dependsOn: ['draft'] }),
  ]);
  const changes = stepViewChanges(toFormationView(before), toFormationView(after));
  assert.equal(changes.length, 1);
  const [change] = changes;
  assert.ok(change);
  assert.equal(change.kind, 'updated');
  assert.equal(change.stepId, 'draft');
  if (change.kind !== 'updated') return;
  assert.deepEqual(change.fields, ['escalationLevel']);
  assert.equal(change.after.escalationLevel, 'important');
  assert.equal(change.before.escalationLevel, null);
});

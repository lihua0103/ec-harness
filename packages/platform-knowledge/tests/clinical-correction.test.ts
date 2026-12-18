import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  clinicalAdvice, compareClinicalRows, parseClinicalCorrection, parseLearningCaseSourceEvent,
  type ClinicalCorrection, type ClinicalScope,
} from '../src/learning.ts';

const fixtures = [
  ['dm-dvp', 'dvp.produce', 'OPTIONAL', 'REQUIRED', 'CONDITIONAL'],
  ['dm-dvp', 'dvp.revise', 'REQUIRED', 'CONDITIONAL', 'OPTIONAL'],
  ['dm-listing', 'listing.produce', 'SOURCE_ONLY', 'DUAL_FLAG', 'REVIEW_DISCORDANCE'],
  ['dm-listing', 'listing.rerun-batch', 'DUAL_FLAG', 'REVIEW_DISCORDANCE', 'SOURCE_ONLY'],
  ['dm-participants', 'participants.produce', 'VISIT_ORDER', 'EVENT_ORDER', 'REVIEW_TIMELINE'],
  ['dm-viz', 'viz.denominator', 'OBSERVATIONS', 'UNIQUE_SUBJECTS', 'UNIQUE_VISITS'],
  ['edc-build', 'build.field', 'ALWAYS_VISIBLE', 'CONDITIONAL_DISPLAY', 'READ_ONLY'],
];
const base: ClinicalScope = {
  roleId: 'clinical.dm', scenario: 'dvp.produce', edc: 'RAVE1', baseline: 'V2',
  visit: 'W6', form: 'LAB', field: 'RESULT', condition: 'SCHEDULED',
};
const correction: ClinicalCorrection = { ...base, before: 'OPTIONAL', after: 'REQUIRED', reasonCode: 'PROTOCOL' };
const evidence = { runId: 'run-1', correctionId: 'corr-1', inputDigest: 'a'.repeat(64), artifactDigest: 'b'.repeat(64) };
const signal = {
  runId: evidence.runId, inputDigest: evidence.inputDigest, artifactDigest: evidence.artifactDigest,
  kind: 'revision.manual_edited', eventId: 'revision:run-1:correction:corr-1',
  payloadVersion: 2, contributor: 'platform-control', projectionVersion: 'l01-case/1',
  semantics: { note: 'PROTOCOL', evidence, clinical: correction },
};

for (const [directory, scenario, before, after, alternative] of fixtures) {
  test('插件清单与受控差异一致 ' + scenario, () => {
    const file = new URL('../../../plugins/' + directory + '/knowledge/manifest.json', import.meta.url);
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    const { pluginId, clinicalRoleRequirements } = manifest;
    assert.ok(clinicalRoleRequirements.length);
    for (const { id: roleId } of clinicalRoleRequirements) {
      const scope = { ...base, scenario, roleId, ...(directory === 'dm-viz' ? { visit: 'NA', form: 'NA' } : {}) };
      const row = { key: 'Item-1', scope, action: before };
      const [delta] = compareClinicalRows([row], [{ ...row, action: after }], pluginId, 'QC');
      assert.ok(delta.state === 'REVIEW');
      assert.deepEqual(delta.clinical, { ...scope, before, after, reasonCode: 'QC' });
      const event = { ...signal, semantics: { note: 'QC', evidence, clinical: delta.clinical } };
      assert.deepEqual(parseLearningCaseSourceEvent(event, pluginId).semantics?.clinical, delta.clinical);
      const advice = clinicalAdvice(delta.clinical);
      assert.ok(advice.length > 5 && !advice.includes(scope.field));
      assert.notEqual(clinicalAdvice({ ...delta.clinical, after: alternative }), advice);
    }
  });
}

test('结构化纠正禁止自报任意字段、无效角色、通配符、未知动作或未变化', () => {
  for (const change of [
    { roleId: 'clinical.qa' }, { scenario: 'dvp.unknown' }, { edc: '*' }, { form: 'any' },
    { field: 'NA' }, { baseline: 'V 2' }, { condition: 'UNKNOWN' }, { visit: '../file' },
    { after: 'OPTIONAL' }, { after: 'constructor' }, { before: 'OBSERVATIONS' }, { before: 2 },
    { reasonCode: 'note' }, { rawData: 'unexpected' }, { visit: 'a'.repeat(97) },
  ]) assert.throws(() => parseClinicalCorrection({ ...correction, ...change }), /CLINICAL_CORRECTION_INVALID/);
  assert.throws(() => parseClinicalCorrection(correction, 'dm-listing'), /CLINICAL_CORRECTION_INVALID/);
  assert.throws(() => parseClinicalCorrection({ ...correction, scenario: 'viz.denominator', before: 'OBSERVATIONS',
    after: 'UNIQUE_VISITS' }), /CLINICAL_CORRECTION_INVALID/);
  assert.ok(Object.isFrozen(parseClinicalCorrection(correction)));
});

test('结构化语义只允许带纠正依据且上下层摘要一致的 v2 人工修改', () => {
  const invalid = (changes: object) =>
    assert.throws(() => parseLearningCaseSourceEvent({ ...signal, ...changes }, 'dm-dvp'), /LEARNING_CASE_SOURCE_INVALID/);
  for (const change of [
    { kind: 'review.commented' }, { kind: 'run.failed' }, { payloadVersion: undefined },
    { contributor: 'other' }, { projectionVersion: 'unknown' }, { artifactDigest: 'not-equal' },
    { inputDigest: undefined },
  ]) invalid(change);
  for (const change of [
    { note: 'uncontrolled' }, { clinical: null }, { clinical: undefined },
    { evidence: { ...evidence, reviewId: 'review1' } }, { evidence: { ...evidence, correctionId: undefined } },
    { evidence: { ...evidence, runId: 'another' } }, { clinical: { ...correction, field: '' } },
  ]) invalid({ semantics: { ...signal.semantics, ...change } });
  assert.throws(() => parseLearningCaseSourceEvent(signal, 'dm-listing'), /LEARNING_CASE_SOURCE_INVALID/);
});

test('旧版投影和 v2 非结构化审阅兼容', () => {
  const legacy = { eventId: 'evt', runId: 'r', contributor: 'platform-control', projectionVersion: 'l01-case/1',
    kind: 'review.commented' };
  assert.deepEqual(parseLearningCaseSourceEvent(legacy), legacy);
  const comment = { ...legacy, payloadVersion: 2, semantics: { note: '既有备注', evidence: { runId: 'r', reviewId: 'v' } } };
  assert.deepEqual(parseLearningCaseSourceEvent(comment), comment);
});

test('版本变化、行迁移、增删均不自动生成纠正，行序不参与匹配', () => {
  const first = { key: 'r1', scope: base, action: 'OPTIONAL' };
  const second = { key: 'r2', scope: { ...base, visit: 'W8' }, action: 'REQUIRED' };
  assert.deepEqual(compareClinicalRows([first, second], [second, first], 'dm-dvp', 'METADATA'), []);
  const moved = { ...first, scope: { ...base, baseline: 'V3', visit: 'W9' }, action: 'REQUIRED' };
  assert.deepEqual(compareClinicalRows([first, second], [moved, { ...second, key: 'r3' }], 'dm-dvp', 'METADATA'), [
    { key: 'r1', state: 'HOLD', reason: 'REMAPPED', changed: ['baseline', 'visit'] },
    { key: 'r2', state: 'HOLD', reason: 'REMOVED' },
    { key: 'r3', state: 'HOLD', reason: 'ADDED' },
  ]);
});

test('范围重复转澄清，行键重复或夹带额外数据终止比对', () => {
  const a = { key: 'r1', scope: base, action: 'OPTIONAL' };
  const b = { ...a, key: 'r2' };
  const held = compareClinicalRows([a,b], [{ ...a, action: 'REQUIRED' }, b], 'dm-dvp', 'EXCEPTION');
  assert.equal(held.length, 2);
  assert.ok(held.every(item => item.state === 'HOLD' && item.reason === 'AMBIGUOUS_SCOPE'));
  assert.throws(() => compareClinicalRows([a,a], [a], 'dm-dvp', 'EXCEPTION'), /CLINICAL_CORRECTION_INVALID/);
  const extra = { ...a, raw: 'unexpected' };
  assert.throws(() => compareClinicalRows([a], [extra], 'dm-dvp', 'QC'), /CLINICAL_CORRECTION_INVALID/);
});

test('首批场景复核岗位按允许上限收窄，不能从同一插件的其他场景继承', () => {
  for (const roleId of ['clinical.dm-programmer', 'clinical.dm-lead', 'clinical.medical']) {
    assert.equal(parseClinicalCorrection({ ...correction, roleId }).roleId, roleId);
    assert.throws(() => parseClinicalCorrection({ ...correction, roleId, scenario: 'dvp.revise' }));
  }
  for (const [directory, scenario, before, after] of fixtures) {
    const aggregate = directory === 'dm-viz' ? { visit: 'NA', form: 'NA' } : {};
    const input = { ...correction, ...aggregate, scenario, roleId: 'clinical.qc', before, after };
    if (['dvp.produce', 'dvp.revise', 'listing.produce', 'participants.produce'].includes(scenario))
      assert.equal(parseClinicalCorrection(input).roleId, 'clinical.qc');
    else assert.throws(() => parseClinicalCorrection(input));
  }
});

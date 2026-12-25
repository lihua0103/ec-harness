// AP17e：服务端 buildActivationContext 状态校验——按官方 PATTERN_STATUSES（ExperiencePatternV1.status）
// 校验自有 state/status 至少其一，并存必须有效且相同；缺失/未知/矛盾 fail-closed，仅合法非 ACTIVE 跳过。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIVATION_CONTEXT_UNAVAILABLE, buildActivationContext } from '../src/feedback/activation-context.js';
import { PATTERN_STATUSES, toLegacyView } from '../src/experience/pattern-v1.js';

const VALID_SCOPE = { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.dm'] };
const INPUT = { knowledgeId: 'k-1', runId: 'run-qc', orgId: 'org-1', region: 'region-1', projectId: 'proj-1' };

function portWith(patterns: unknown[]) {
  return {
    get: (id: string, revision?: number) => (revision === undefined
      ? { knowledgeId: id, revision: 2 }
      : { knowledgeId: id, revision, state: 'ACTIVE' }),
    experiencePatternList: () => patterns,
  };
}

function row(overrides: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    patternId: 'pat-live',
    revision: 2,
    scope: VALID_SCOPE,
    condition: { edc: 'edc-1' },
    conflictsWith: [],
  };
  return { ...base, ...overrides };
}

const NON_ACTIVE = PATTERN_STATUSES.filter((status) => status !== 'ACTIVE');

test('AP17e：state 或 status 其一为合法 ACTIVE，或两者并存均为 ACTIVE，均正常投影', () => {
  const shapes = [
    row({ state: 'ACTIVE' }),
    row({ status: 'ACTIVE' }),
    row({ state: 'ACTIVE', status: 'ACTIVE' }),
  ];
  for (const item of shapes) {
    const context = buildActivationContext(portWith([item]), INPUT);
    assert.equal(context.activePatterns.length, 1, JSON.stringify(item));
    assert.equal(context.activePatterns[0].state, 'ACTIVE');
    assert.equal(context.activePatterns[0].patternId, 'pat-live');
  }
});

test('AP17e：仅合法非 ACTIVE（官方枚举其余状态，state/status 任一或并存相同）跳过不纳入', () => {
  assert.ok(NON_ACTIVE.length > 0);
  for (const status of NON_ACTIVE) {
    for (const item of [row({ state: status }), row({ status }), row({ state: status, status })]) {
      const context = buildActivationContext(portWith([item]), INPUT);
      assert.equal(context.activePatterns.length, 0, JSON.stringify(item));
      assert.equal(JSON.stringify(context).includes('pat-live'), false);
    }
  }
});

test('AP17e：缺失状态（state/status 均无）fail-closed 拒绝', () => {
  for (const item of [row(), row({ state: undefined, status: undefined })]) {
    assert.throws(
      () => buildActivationContext(portWith([item]), INPUT),
      (error: unknown) => (error as Error).message === ACTIVATION_CONTEXT_UNAVAILABLE,
      JSON.stringify(item),
    );
  }
});

test('AP17e：未知状态（非官方枚举、大小写/空白不符、非法类型）拒绝而非静默跳过或洗成 ACTIVE', () => {
  const badStates: unknown[] = ['DRAFT', 'ARCHIVED', 'active', 'Active', ' ACTIVE', 'ACTIVE ', 'REVOKED ', '', 123, true, null, {}, []];
  for (const bad of badStates) {
    for (const item of [
      row({ state: bad, status: 'ACTIVE' }),
      row({ state: 'ACTIVE', status: bad }),
      row({ state: bad }),
      row({ status: bad }),
    ]) {
      assert.throws(
        () => buildActivationContext(portWith([item]), INPUT),
        (error: unknown) => (error as Error).message === ACTIVATION_CONTEXT_UNAVAILABLE,
        JSON.stringify(item),
      );
    }
  }
});

test('AP17e：state 与 status 并存且矛盾（无论 ACTIVE 在哪个字段）拒绝，不洗成 ACTIVE 也不跳过', () => {
  const contradictions = [
    row({ state: 'ACTIVE', status: 'REVOKED' }),
    row({ state: 'REVOKED', status: 'ACTIVE' }),
    row({ state: 'CANDIDATE', status: 'CONFLICT' }),
    row({ state: 'SUPERSEDED', status: 'REVOKED' }),
  ];
  for (const item of contradictions) {
    assert.throws(
      () => buildActivationContext(portWith([item]), INPUT),
      (error: unknown) => (error as Error).message === ACTIVATION_CONTEXT_UNAVAILABLE,
      JSON.stringify(item),
    );
  }
});

test('AP17e：保留既有域隔离与 ACTIVE 字段校验——跨域条目仍跳过不外泄，合法 ACTIVE 缺 condition/conflictsWith 仍拒绝', () => {
  const foreign = [row({ patternId: 'pat-foreign', scope: { ...VALID_SCOPE, projectId: 'proj-other' }, status: 'ACTIVE' })];
  const onlyForeign = buildActivationContext(portWith(foreign), INPUT);
  assert.equal(onlyForeign.activePatterns.length, 0);
  assert.equal(JSON.stringify(onlyForeign).includes('pat-foreign'), false);

  const mixed = buildActivationContext(portWith([row({ patternId: 'pat-old', status: 'SUPERSEDED' }), row({ status: 'ACTIVE' })]), INPUT);
  assert.equal(mixed.activePatterns.length, 1);
  assert.equal(mixed.activePatterns[0].patternId, 'pat-live');

  for (const badActive of [
    row({ state: 'ACTIVE', condition: undefined }),
    row({ status: 'ACTIVE', conflictsWith: undefined }),
    row({ status: 'ACTIVE', revision: 0 }),
  ]) {
    assert.throws(
      () => buildActivationContext(portWith([badActive]), INPUT),
      (error: unknown) => (error as Error).message === ACTIVATION_CONTEXT_UNAVAILABLE,
      JSON.stringify(badActive),
    );
  }
});

test('EL10M1：混合列表中官方 toLegacyView 旧只读外壳跳过不投影，不吞同域合法 ACTIVE；全旧为空', () => {
  const legacyWithActiveNested = toLegacyView({
    patternId: 'pat-legacy', revision: 9, status: 'ACTIVE', why: 'legacy-secret', operator: 'legacy-user',
  });
  const allLegacy = buildActivationContext(portWith([legacyWithActiveNested]), INPUT);
  assert.deepEqual(allLegacy.activePatterns, []);
  assert.equal(JSON.stringify(allLegacy).includes('pat-legacy'), false);
  assert.equal(JSON.stringify(allLegacy).includes('legacy-secret'), false);

  const mixed = buildActivationContext(portWith([
    legacyWithActiveNested,
    row({ patternId: 'pat-foreign', scope: { ...VALID_SCOPE, projectId: 'proj-other' }, status: 'ACTIVE', conflictsWith: [] }),
    row({ patternId: 'pat-live', status: 'ACTIVE', schemaVersion: 'experience-pattern/v1', conflictsWith: [] }),
  ]), INPUT);
  assert.deepEqual(mixed.activePatterns.map((item) => item.patternId), ['pat-live']);
  assert.equal(mixed.activePatterns[0].state, 'ACTIVE');
  assert.equal(JSON.stringify(mixed).includes('pat-legacy'), false);
  assert.equal(JSON.stringify(mixed).includes('pat-foreign'), false);
});

test('EL10M1：展平 legacy:true、只读/不可激活与 ACTIVE 冲突、伪旧或损坏外壳均受控拒', () => {
  const exactLegacy = toLegacyView({ patternId: 'pat-old', status: 'ACTIVE' });
  const bad: unknown[] = [
    { ...row({ status: 'ACTIVE' }), legacy: true },
    { ...row({ state: 'ACTIVE' }), legacy: true },
    { ...row({ status: 'ACTIVE' }), readOnly: true },
    { ...row({ status: 'ACTIVE' }), activatable: false },
    { ...row({ status: 'ACTIVE' }), eligibleForValidation: false },
    { ...exactLegacy, scope: VALID_SCOPE },
    { ...exactLegacy, state: 'ACTIVE' },
    { ...exactLegacy, status: 'ACTIVE' },
    { ...exactLegacy, schemaVersion: 'experience-pattern/v1' },
    { legacy: true },
    { legacy: true, readOnly: true, status: 'LEGACY', schemaVersion: null, activatable: false, eligibleForValidation: false },
    { legacy: true, readOnly: true, status: 'LEGACY', schemaVersion: null, activatable: false, eligibleForValidation: false, record: null },
    { legacy: true, readOnly: true, status: 'LEGACY', schemaVersion: null, activatable: false, eligibleForValidation: false, record: [] },
    { legacy: true, readOnly: true, status: 'LEGACY', schemaVersion: null, activatable: false, eligibleForValidation: false, record: 'x' },
    { ...row({ status: 'ACTIVE' }), schemaVersion: null },
  ];
  for (const item of bad) {
    assert.throws(
      () => buildActivationContext(portWith([item]), INPUT),
      (error: unknown) => (error as Error).message === ACTIVATION_CONTEXT_UNAVAILABLE,
      JSON.stringify(item),
    );
  }
});

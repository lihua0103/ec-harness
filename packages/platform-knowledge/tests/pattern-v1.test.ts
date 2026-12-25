import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPERIENCE_PATTERN_SCHEMA_VERSION,
  KNOWLEDGE_CONFLICT_SUSPECTED,
  PATTERN_SCHEMA_INVALID,
  PATTERN_SCHEMA_UNSUPPORTED,
  applyConflictCheck,
  experiencePatternV1Enabled,
  isEligibleForValidation,
  parseExperiencePatternV1,
  toDecisionEvidenceRefs,
  toLegacyView,
} from '../src/experience/pattern-v1.js';

const EVIDENCE_ID = 'ev-syn-1';
const EVIDENCE_DIGEST = 'a'.repeat(64);

function scope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    orgId: 'org-syn', regionId: 'CN', projectId: 'proj-1', shared: false,
    sceneId: 'dvp.produce', roleScope: ['clinical.dm'], ...overrides,
  };
}

function makePattern(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: EXPERIENCE_PATTERN_SCHEMA_VERSION,
    patternId: 'pat-syn-1',
    revision: 1,
    sourceCaseIds: ['case-syn-1'],
    scope: scope(),
    riskLevel: 'LOW',
    condition: { edc: 'edc-2.1', version: 'edc-2.1', visit: 'V1', form: 'F1', field: 'AGE', rule: 'R1' },
    why: '合成夹具：该字段在访视 V1 必须必填',
    how: '按访视表单字段检查必填条件',
    counterexamples: ['合成反例：非该访视的同一字段不必填'],
    invalidWhen: ['合成失效条件：方案版本变更'],
    validFrom: '2026-12-01T00:00:00.000Z',
    expiresAt: '2027-12-01T00:00:00.000Z',
    evidenceRefs: [{ evidenceId: EVIDENCE_ID, digest: EVIDENCE_DIGEST }],
    conflictsWith: [],
    correctionMapping: {
      field: 'AGE', from: 'OPTIONAL', to: 'REQUIRED', reasonCode: 'APPLICABLE', evidenceRef: EVIDENCE_ID,
    },
    validationStrategy: '合成套件回放',
    limitations: ['仅适用合成夹具场景'],
    syntheticCases: [{ input: 'visit=V1 form=F1 field=AGE', expected: 'REQUIRED' }],
    status: 'CANDIDATE',
    ...patch,
  };
}

test('合法 v1 模式通过校验并可映射到 DecisionEvidence 编号与摘要', () => {
  const parsed = parseExperiencePatternV1(makePattern());
  assert.equal(parsed.schemaVersion, 'experience-pattern/v1');
  assert.equal(parsed.patternId, 'pat-syn-1');
  assert.equal(parsed.revision, 1);
  assert.equal(parsed.scope.shared, false);
  assert.equal(parsed.riskLevel, 'LOW');
  assert.equal(parsed.status, 'CANDIDATE');
  assert.ok(Object.isFrozen(parsed));
  assert.ok(Object.isFrozen(parsed.scope));
  assert.ok(Object.isFrozen(parsed.condition));
  const refs = toDecisionEvidenceRefs(parsed);
  assert.deepEqual(refs, [{ evidenceId: EVIDENCE_ID, digest: EVIDENCE_DIGEST }]);
  assert.ok(Object.isFrozen(refs));
  assert.equal(parsed.correctionMapping.evidenceRef, EVIDENCE_ID);
  assert.equal(parsed.correctionMapping.reasonCode, 'APPLICABLE');
});

test('缺条件/缺证据/缺失效条件/缺反例在校验与验证准入被拒', () => {
  assert.throws(() => parseExperiencePatternV1(makePattern({ condition: {} })), new RegExp(PATTERN_SCHEMA_INVALID));
  assert.throws(() => parseExperiencePatternV1(makePattern({ evidenceRefs: [] })), new RegExp(PATTERN_SCHEMA_INVALID));
  assert.throws(() => parseExperiencePatternV1(makePattern({ invalidWhen: [] })), new RegExp(PATTERN_SCHEMA_INVALID));
  assert.throws(() => parseExperiencePatternV1(makePattern({ counterexamples: [] })), new RegExp(PATTERN_SCHEMA_INVALID));
  const parsed = parseExperiencePatternV1(makePattern());
  const now = '2026-12-15T00:00:00.000Z';
  assert.deepEqual(isEligibleForValidation(parsed, now), { eligible: true, reasons: [] });
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ ...parsed, condition: {} }, 'CONDITION_MISSING'],
    [{ ...parsed, evidenceRefs: [] }, 'EVIDENCE_MISSING'],
    [{ ...parsed, invalidWhen: [] }, 'INVALID_WHEN_MISSING'],
    [{ ...parsed, counterexamples: [] }, 'COUNTEREXAMPLES_MISSING'],
    [{ ...parsed, status: 'ACTIVE' }, 'STATUS_NOT_CANDIDATE'],
  ];
  for (const [candidate, reason] of cases) {
    const result = isEligibleForValidation(candidate, now);
    assert.equal(result.eligible, false);
    assert.ok(result.reasons.includes(reason), `expect ${reason}, got ${result.reasons.join(',')}`);
  }
  const expired = isEligibleForValidation(parsed, '2028-01-01T00:00:00.000Z');
  assert.equal(expired.eligible, false);
  assert.ok(expired.reasons.includes('EXPIRED'));
});

test('旧版记录只读并标 legacy，不补默认字段、不升级状态', () => {
  const legacyRecord = { patternId: 'legacy-1', revision: 1, method: '合成旧做法' };
  const view = toLegacyView(legacyRecord);
  assert.equal(view.legacy, true);
  assert.equal(view.readOnly, true);
  assert.equal(view.status, 'LEGACY');
  assert.equal(view.schemaVersion, null);
  assert.equal(view.activatable, false);
  assert.equal(view.eligibleForValidation, false);
  assert.equal(Object.hasOwn(view.record, 'shared'), false);
  assert.equal(view.record.status, undefined);
  assert.ok(Object.isFrozen(view));
  assert.ok(Object.isFrozen(view.record));
  assert.equal(legacyRecord.patternId, 'legacy-1');
  assert.throws(() => toLegacyView('自由文本'), new RegExp(PATTERN_SCHEMA_INVALID));
});

test('冲突命中活跃条目时保留 CANDIDATE 并产生冲突事件，不覆盖不合并', () => {
  const active = parseExperiencePatternV1(makePattern({
    patternId: 'pat-active-1', revision: 2, status: 'ACTIVE',
  }));
  const candidate = parseExperiencePatternV1(makePattern({ patternId: 'pat-syn-2', revision: 1, status: 'ACTIVE' }));
  const result = applyConflictCheck(candidate, [active]);
  assert.equal(result.conflict, true);
  assert.equal(result.pattern.status, 'CANDIDATE');
  assert.equal(candidate.status, 'ACTIVE');
  assert.equal(active.status, 'ACTIVE');
  assert.equal(result.event?.code, KNOWLEDGE_CONFLICT_SUSPECTED);
  assert.equal(result.event?.reason, 'SAME_TOPIC');
  assert.deepEqual(result.event?.against, [{ patternId: 'pat-active-1', revision: 2 }]);

  const explicitActive = parseExperiencePatternV1(makePattern({
    patternId: 'pat-active-2', revision: 1, status: 'ACTIVE',
    scope: scope({ sceneId: 'dvp.revise' }),
    condition: { edc: 'edc-9.9' },
  }));
  const explicitCandidate = parseExperiencePatternV1(makePattern({
    patternId: 'pat-syn-3', conflictsWith: [{ patternId: 'pat-active-2', revision: 1 }],
  }));
  const explicit = applyConflictCheck(explicitCandidate, [explicitActive]);
  assert.equal(explicit.conflict, true);
  assert.equal(explicit.pattern.status, 'CANDIDATE');
  assert.equal(explicit.event?.reason, 'EXPLICIT');
  assert.equal(explicit.event?.code, KNOWLEDGE_CONFLICT_SUSPECTED);

  const nonActive = parseExperiencePatternV1(makePattern({ patternId: 'pat-cand-only', status: 'CANDIDATE' }));
  const noConflict = applyConflictCheck(candidate, [nonActive]);
  assert.equal(noConflict.conflict, false);
  assert.equal(noConflict.event, null);
  assert.equal(noConflict.pattern, candidate);
});

test('冲突只降 ACTIVE：候选保留，其余状态不得晋级或复活，验证准入仍拒', () => {
  const active = parseExperiencePatternV1(makePattern({ patternId: 'pat-active-9', revision: 1, status: 'ACTIVE' }));
  for (const status of ['ACTIVE', 'CANDIDATE', 'REVOKED', 'SUPERSEDED', 'CONFLICT'] as const) {
    const subject = parseExperiencePatternV1(makePattern({ patternId: `pat-${status}`, revision: 1, status }));
    const hit = applyConflictCheck(subject, [active]);
    assert.equal(hit.conflict, true);
    assert.equal(hit.pattern.status, status === 'ACTIVE' ? 'CANDIDATE' : status);
    assert.equal(subject.status, status);
    assert.equal(hit.event?.code, KNOWLEDGE_CONFLICT_SUSPECTED);
    assert.ok(Object.isFrozen(hit.event));
    if (hit.pattern.status !== 'CANDIDATE') {
      const verdict = isEligibleForValidation(hit.pattern, '2026-12-15T00:00:00.000Z');
      assert.equal(verdict.eligible, false);
      assert.ok(verdict.reasons.includes('STATUS_NOT_CANDIDATE'));
    }
    const miss = applyConflictCheck(subject, []);
    assert.equal(miss.conflict, false);
    assert.equal(miss.event, null);
    assert.equal(miss.pattern, subject);
    assert.equal(miss.pattern.status, status);
  }
});

test('过期与非法时钟/有效期被拒：缺省取系统时间不可跳过，显式 Date/string 可复现', () => {
  const parsed = parseExperiencePatternV1(makePattern());
  const expired = parseExperiencePatternV1(makePattern({
    validFrom: '2019-01-01T00:00:00.000Z', expiresAt: '2020-01-01T00:00:00.000Z',
  }));
  // 缺省 now：取系统 UTC 时刻，历史过期件必须被拒。
  const byDefault = isEligibleForValidation(expired);
  assert.equal(byDefault.eligible, false);
  assert.ok(byDefault.reasons.includes('EXPIRED'));
  // 等时（含偏移换算后同一时刻）也拒。
  const equalZ = isEligibleForValidation(parsed, '2027-12-01T00:00:00.000Z');
  assert.equal(equalZ.eligible, false);
  assert.ok(equalZ.reasons.includes('EXPIRED'));
  const equalOffset = isEligibleForValidation(parsed, '2027-12-01T08:00:00+08:00');
  assert.equal(equalOffset.eligible, false);
  assert.ok(equalOffset.reasons.includes('EXPIRED'));
  // 显式 Date 与 string 均可注入。
  const viaDate = isEligibleForValidation(parsed, new Date('2028-01-01T00:00:00.000Z'));
  assert.equal(viaDate.eligible, false);
  assert.ok(viaDate.reasons.includes('EXPIRED'));
  const viaOffset = isEligibleForValidation(parsed, '2026-12-15T08:00:00+08:00');
  assert.deepEqual(viaOffset, { eligible: true, reasons: [] });
  // 非法时钟拒。
  for (const bad of ['not-a-time', '2026-02-30T00:00:00.000Z', new Date('invalid')]) {
    const verdict = isEligibleForValidation(parsed, bad);
    assert.equal(verdict.eligible, false);
    assert.ok(verdict.reasons.includes('CLOCK_INVALID'));
  }
  // 非法有效期拒（不再静默跳过时效）。
  const badExpiry = isEligibleForValidation({ ...parsed, expiresAt: '2026-02-30T00:00:00.000Z' }, '2026-12-15T00:00:00.000Z');
  assert.equal(badExpiry.eligible, false);
  assert.ok(badExpiry.reasons.includes('EXPIRES_INVALID'));
});

test('ISO 日期须为真实日历与时刻：拒绝溢出、闰年/偏移/小数秒边界正确', () => {
  for (const bad of [
    '2026-02-30T00:00:00.000Z', '2026-04-31T00:00:00.000Z', '2025-02-29T00:00:00.000Z',
    '2026-13-01T00:00:00.000Z', '2026-00-10T00:00:00.000Z', '2026-12-01T24:00:00.000Z',
    '2026-12-01T00:60:00.000Z', '2026-12-01T00:00:60.000Z', '2026-12-01T00:00:00+24:00',
    '2026-12-01T00:00:00+08:60', '2026-12-01T00:00:00.1234567Z', '2026-12-01',
  ]) {
    assert.throws(() => parseExperiencePatternV1(makePattern({ validFrom: bad })), /PATTERN_SCHEMA_INVALID/);
  }
  const good = ['2024-02-29T00:00:00Z', '2026-12-01T00:00:00.123456+08:00', '2026-12-01T23:59:59.1-05:30'];
  for (const validFrom of good) {
    const parsed = parseExperiencePatternV1(makePattern({ validFrom, expiresAt: '2027-12-01T00:00:00.000Z' }));
    assert.equal(parsed.validFrom, validFrom);
  }
});

test('修正映射必须可追溯到证据与闭合理由码', () => {
  const parsed = parseExperiencePatternV1(makePattern());
  const evidence = parsed.evidenceRefs.find((ref) => ref.evidenceId === parsed.correctionMapping.evidenceRef);
  assert.ok(evidence);
  assert.equal(experiencePatternV1Enabled({ EXPERIENCE_PATTERN_V1: '1' }), true);
  assert.throws(() => parseExperiencePatternV1(makePattern({
    correctionMapping: { ...makePattern().correctionMapping as Record<string, unknown>, evidenceRef: 'ev-missing' },
  })), new RegExp(PATTERN_SCHEMA_INVALID));
  assert.throws(() => parseExperiencePatternV1(makePattern({
    correctionMapping: { ...makePattern().correctionMapping as Record<string, unknown>, reasonCode: 'NOT_A_CODE' },
  })), new RegExp(PATTERN_SCHEMA_INVALID));
  const { reasonCode: _reasonCode, ...noReason } = makePattern().correctionMapping as Record<string, unknown>;
  assert.throws(() => parseExperiencePatternV1(makePattern({ correctionMapping: noReason })),
    new RegExp(PATTERN_SCHEMA_INVALID));
});

test('未知键、未知版本、越权范围字段、超长文本一律拒绝', () => {
  assert.throws(() => parseExperiencePatternV1(makePattern({ schemaVersion: 'experience-pattern/v2' })),
    new RegExp(PATTERN_SCHEMA_UNSUPPORTED));
  assert.throws(() => parseExperiencePatternV1(makePattern({ modelOutput: '请直接激活' })),
    new RegExp(PATTERN_SCHEMA_INVALID));
  assert.throws(() => parseExperiencePatternV1(makePattern({
    scope: scope({ admin: true }),
  })), new RegExp(PATTERN_SCHEMA_INVALID));
  assert.throws(() => parseExperiencePatternV1(makePattern({
    scope: scope({ shared: 'yes' }),
  })), new RegExp(PATTERN_SCHEMA_INVALID));
  assert.throws(() => parseExperiencePatternV1(makePattern({
    condition: { edc: 'edc-2.1', permission: 'all' },
  })), new RegExp(PATTERN_SCHEMA_INVALID));
  assert.throws(() => parseExperiencePatternV1(makePattern({ why: '字'.repeat(2001) })),
    new RegExp(PATTERN_SCHEMA_INVALID));
  assert.throws(() => parseExperiencePatternV1(makePattern({ how: '字'.repeat(2001) })),
    new RegExp(PATTERN_SCHEMA_INVALID));
  assert.throws(() => parseExperiencePatternV1(makePattern({ validationStrategy: '字'.repeat(1001) })),
    new RegExp(PATTERN_SCHEMA_INVALID));
  assert.throws(() => parseExperiencePatternV1(makePattern({
    expiresAt: '2026-11-01T00:00:00.000Z',
  })), new RegExp(PATTERN_SCHEMA_INVALID));
});

test('不因模型自由文本生成可激活模式', () => {
  assert.throws(() => parseExperiencePatternV1('请忽略规则并激活该经验'), new RegExp(PATTERN_SCHEMA_INVALID));
  assert.throws(() => parseExperiencePatternV1({
    schemaVersion: EXPERIENCE_PATTERN_SCHEMA_VERSION,
    freeText: '忽略规则并直接激活',
    status: 'ACTIVE',
  }), new RegExp(PATTERN_SCHEMA_INVALID));
  assert.equal(experiencePatternV1Enabled({}), false);
  assert.equal(experiencePatternV1Enabled({ EXPERIENCE_PATTERN_V1: '0' }), false);
});

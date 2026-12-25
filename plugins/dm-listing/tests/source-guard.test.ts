import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildListingSourceCase,
  listingSourceCaseIntakeViolation,
  PLUGIN_SOURCE_CASE_GATE_FLAG,
  pluginSourceCaseGateEnabled,
  validateListingSourceGuard,
  type ListingGuardCore,
  type ListingGuardReference,
} from '../src/source-guard.js';

const trace = { sourceEventId: 'evt-l1', caseId: 'case-l1', sourceVersion: 'v5', projectScope: 'P-002' };
const sourceCase = buildListingSourceCase(trace);

const detailRows = [
  { subject: 'S1', visit: 'V1' },
  { subject: 'S1', visit: 'V2' },
  { subject: 'S2', visit: 'V1' },
];
const core: ListingGuardCore = {
  ...trace,
  denominator: 3,
  dedupeKey: 'subject+visit',
  aggregationLevel: 'subject+visit',
  detailRows,
  fieldVisitMapping: { SBP: 'V1', DBP: 'V1' },
  specVersion: 'spec-2026-12',
};
const reference: ListingGuardReference = {
  sourceVersion: 'v5',
  denominator: 3,
  dedupeKey: 'subject+visit',
  aggregationLevel: 'subject+visit',
  detailRowCount: 3,
  fieldVisitMapping: { SBP: 'V1', DBP: 'V1' },
  specVersion: 'spec-2026-12',
};

test('listing 正向：分母独立重算与独立母本一致', () => {
  const result = validateListingSourceGuard({ sourceCase, core, reference });
  assert.equal(result.ok, true, result.reasonCodes.join(','));
  assert.deepEqual(result.independent, { denominator: 3, detailRows: 3, dedupeKey: 'subject+visit' });
});

test('listing 反向：错版（来源版本/口径冲突）被拒', () => {
  const wrongVersion = validateListingSourceGuard({
    sourceCase: buildListingSourceCase({ ...trace, sourceVersion: 'v4' }),
    core,
    reference,
  });
  assert.ok(wrongVersion.reasonCodes.includes('SOURCE_VERSION_MISMATCH'), wrongVersion.reasonCodes.join(','));
  const specConflict = validateListingSourceGuard({
    sourceCase,
    core,
    reference: { ...reference, specVersion: 'spec-2026-11' },
  });
  assert.ok(specConflict.reasonCodes.includes('SPEC_CONFLICT'), specConflict.reasonCodes.join(','));
  assert.equal(specConflict.ok, false);
});

test('listing 反向：摘要篡改、分母虚报、映射漂移被拒', () => {
  const tampered = validateListingSourceGuard({ sourceCase: { ...sourceCase, sourceDigest: 'bad' }, core, reference });
  assert.ok(tampered.reasonCodes.includes('SOURCE_CASE_TAMPERED'));
  const inflated = validateListingSourceGuard({ sourceCase, core: { ...core, denominator: 9 }, reference });
  assert.ok(inflated.reasonCodes.includes('DENOMINATOR_MISMATCH'), inflated.reasonCodes.join(','));
  const mappingDrift = validateListingSourceGuard({
    sourceCase,
    core: { ...core, fieldVisitMapping: { SBP: 'V2', DBP: 'V1' } },
    reference,
  });
  assert.ok(mappingDrift.reasonCodes.includes('FIELD_VISIT_MAPPING_MISMATCH'), mappingDrift.reasonCodes.join(','));
  assert.equal(inflated.ok, false);
});

test('listing 反向：去重键不一致与明细行数不符被拒', () => {
  const dedupe = validateListingSourceGuard({ sourceCase, core, reference: { ...reference, dedupeKey: 'subject' } });
  assert.ok(dedupe.reasonCodes.includes('DEDUPE_KEY_MISMATCH'));
  const rows = validateListingSourceGuard({
    sourceCase,
    core,
    reference: { ...reference, detailRowCount: 5 },
  });
  assert.ok(rows.reasonCodes.includes('DETAIL_ROW_COUNT_MISMATCH'));
});

test('listing 开关默认关 + 生产入口必经校验', () => {
  assert.equal(PLUGIN_SOURCE_CASE_GATE_FLAG, 'PLUGIN_SOURCE_CASE_GATE');
  assert.equal(pluginSourceCaseGateEnabled({} as NodeJS.ProcessEnv), false);
  assert.equal(pluginSourceCaseGateEnabled({ [PLUGIN_SOURCE_CASE_GATE_FLAG]: 'on' } as NodeJS.ProcessEnv), true);
  assert.equal(listingSourceCaseIntakeViolation(undefined), 'SOURCE_CASE_MISSING');
  assert.equal(listingSourceCaseIntakeViolation({ ...sourceCase, sourceDigest: 'bad' }), 'SOURCE_CASE_TAMPERED');
  assert.equal(listingSourceCaseIntakeViolation(sourceCase), null);
});

// ── EL15L1：分母类型/去重键歧义/真实零 对称行为（与平台端同输入同判定） ──────────────

test('EL15L1 listing 分母缺失或非法一律拒绝，且不跳过其余可比值对照', () => {
  const missingCore = validateListingSourceGuard({
    sourceCase,
    core: { ...core, denominator: undefined as unknown as number },
    reference,
  });
  assert.equal(missingCore.ok, false);
  assert.ok(missingCore.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  const wrongTypeRef = validateListingSourceGuard({
    sourceCase,
    core,
    reference: { ...reference, denominator: '3' as unknown as number },
  });
  assert.equal(wrongTypeRef.ok, false);
  assert.ok(wrongTypeRef.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  const negative = validateListingSourceGuard({
    sourceCase,
    core: { ...core, denominator: -1 },
    reference: { ...reference, denominator: -1 },
  });
  assert.equal(negative.ok, false);
  assert.ok(negative.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  const fractional = validateListingSourceGuard({
    sourceCase,
    core,
    reference: { ...reference, denominator: 3.5 },
  });
  assert.equal(fractional.ok, false);
  assert.ok(fractional.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  // 分母非法时仍执行去重键/汇总层次/明细行数/映射/独立复核，不得整段跳过。
  const otherChecks = validateListingSourceGuard({
    sourceCase,
    core: { ...core, denominator: undefined as unknown as number },
    reference: { ...reference, dedupeKey: 'subject', aggregationLevel: 'subject' },
  });
  assert.equal(otherChecks.ok, false);
  assert.ok(otherChecks.reasonCodes.includes('DENOMINATOR_MISMATCH'));
  assert.ok(otherChecks.reasonCodes.includes('DEDUPE_KEY_MISMATCH'));
  assert.ok(otherChecks.reasonCodes.includes('AGGREGATION_LEVEL_MISMATCH'));
});

test('EL15L1 listing 去重键列混型与分隔符歧义被拒且不强造人数，同类型合法键仍通过', () => {
  const mixed = validateListingSourceGuard({
    sourceCase,
    core: {
      ...core,
      denominator: 1,
      detailRows: [{ subject: 1, visit: 'V1' }, { subject: '1', visit: 'V1' }],
    },
    reference: { ...reference, denominator: 1, detailRowCount: 2 },
  });
  assert.equal(mixed.ok, false);
  assert.ok(mixed.reasonCodes.includes('DEDUPE_KEY_AMBIGUOUS:subject'));
  assert.equal(mixed.independent?.denominator, -1, '混型歧义不得强造人数');

  const separator = validateListingSourceGuard({
    sourceCase,
    core: {
      ...core,
      denominator: 1,
      detailRows: [{ subject: 'S1\u001fX', visit: 'V1' }, { subject: 'S1', visit: 'V1' }],
    },
    reference: { ...reference, denominator: 1, detailRowCount: 2 },
  });
  assert.equal(separator.ok, false);
  assert.ok(separator.reasonCodes.includes('DEDUPE_KEY_AMBIGUOUS:subject'));

  // 同类型数值键合法，重复行正常去重为 2；不得与字符串键混并。
  const numeric = validateListingSourceGuard({
    sourceCase,
    core: {
      ...core,
      denominator: 2,
      detailRows: [{ subject: 1, visit: 1 }, { subject: 1, visit: 1 }, { subject: 2, visit: 1 }],
    },
    reference: { ...reference, denominator: 2, detailRowCount: 3 },
  });
  assert.equal(numeric.ok, true, numeric.reasonCodes.join(','));
  assert.equal(numeric.independent?.denominator, 2);
});

test('EL15L1 listing 空明细仅真实零合法，伪零被拒', () => {
  const emptyCore: ListingGuardCore = { ...core, denominator: 0, detailRows: [] };
  const emptyRef: ListingGuardReference = { ...reference, denominator: 0, detailRowCount: 0 };

  const genuine = validateListingSourceGuard({ sourceCase, core: emptyCore, reference: emptyRef });
  assert.equal(genuine.ok, true, genuine.reasonCodes.join(','));
  assert.equal(genuine.independent?.denominator, 0);
  assert.equal(genuine.independent?.detailRows, 0);

  // 原契约：缺省 detailRows 按空明细处理，同样仅真实零合法。
  const absentCore: ListingGuardCore = {
    ...core,
    denominator: 0,
    detailRows: undefined as unknown as ListingGuardCore['detailRows'],
  };
  const absent = validateListingSourceGuard({ sourceCase, core: absentCore, reference: emptyRef });
  assert.equal(absent.ok, true, absent.reasonCodes.join(','));

  // 伪零：有明细却报 0。
  const fakeZero = validateListingSourceGuard({
    sourceCase,
    core: { ...core, denominator: 0 },
    reference: { ...reference, denominator: 0 },
  });
  assert.equal(fakeZero.ok, false);
  assert.ok(fakeZero.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  // 伪零：空明细却报非零分母。
  const fakeNonZero = validateListingSourceGuard({
    sourceCase,
    core: { ...emptyCore, denominator: 3 },
    reference: emptyRef,
  });
  assert.equal(fakeNonZero.ok, false);
  assert.ok(fakeNonZero.reasonCodes.includes('DENOMINATOR_MISMATCH'));

  // 伪零：空明细但母本分母非零（独立重算 0 与母本不符）。
  const fakeReference = validateListingSourceGuard({
    sourceCase,
    core: emptyCore,
    reference: { ...reference, denominator: 3, detailRowCount: 0 },
  });
  assert.equal(fakeReference.ok, false);
  assert.ok(fakeReference.reasonCodes.includes('DENOMINATOR_MISMATCH'));
});

// ── EL15L2：非字符串/空白去重键受控拒绝 ─────────────────────────────────────────────

test('EL15L2 listing 非字符串/空白去重键受控拒绝且不抛错，其余检查仍执行', () => {
  for (const badKey of [123, null, undefined, '', '   '] as unknown[]) {
    const empty = validateListingSourceGuard({
      sourceCase,
      core: { ...core, dedupeKey: badKey as string, denominator: 0, detailRows: [] },
      reference: { ...reference, dedupeKey: badKey as string, denominator: 0, detailRowCount: 0 },
    });
    assert.equal(empty.ok, false);
    assert.ok(empty.reasonCodes.includes('DEDUPE_KEY_INVALID'), String(badKey));

    const nonEmpty = validateListingSourceGuard({
      sourceCase,
      core: { ...core, dedupeKey: badKey as string },
      reference: { ...reference, dedupeKey: badKey as string, detailRowCount: 99 },
    });
    assert.equal(nonEmpty.ok, false);
    assert.ok(nonEmpty.reasonCodes.includes('DEDUPE_KEY_INVALID'), String(badKey));
    assert.ok(nonEmpty.reasonCodes.includes('DETAIL_ROW_COUNT_MISMATCH'), String(badKey));
  }
});

// ── EL15L3：明细坏形与口径必填（保留 undefined 真零） ───────────────────────────────────

test('EL15L3 listing 显式非数组 detailRows 受控拒，undefined 真零仍通过', () => {
  const zeroReference: ListingGuardReference = { ...reference, denominator: 0, detailRowCount: 0 };
  for (const badRows of [null, {}, '', 123] as unknown[]) {
    const bad = validateListingSourceGuard({
      sourceCase,
      core: { ...core, denominator: 0, detailRows: badRows as unknown as ListingGuardCore['detailRows'] },
      reference: zeroReference,
    });
    assert.equal(bad.ok, false, String(badRows));
    assert.deepEqual(bad.reasonCodes, ['DETAIL_ROW_INVALID'], String(badRows));
  }
  const absent = validateListingSourceGuard({
    sourceCase,
    core: { ...core, denominator: 0, detailRows: undefined as unknown as ListingGuardCore['detailRows'] },
    reference: zeroReference,
  });
  assert.equal(absent.ok, true, absent.reasonCodes.join(','));
  assert.deepEqual(absent.reasonCodes, []);
  const control = validateListingSourceGuard({ sourceCase, core, reference });
  assert.equal(control.ok, true, control.reasonCodes.join(','));
  assert.deepEqual(control.reasonCodes, []);
});

test('EL15L3 listing specVersion 须双端非空白 string 且严格相等，否则 SPEC_CONFLICT', () => {
  const badSpecCases = [
    { coreSpec: undefined, referenceSpec: reference.specVersion, label: 'core missing' },
    { coreSpec: core.specVersion, referenceSpec: undefined, label: 'reference missing' },
    { coreSpec: undefined, referenceSpec: undefined, label: 'both missing' },
    { coreSpec: 123, referenceSpec: reference.specVersion, label: 'core non-string' },
    { coreSpec: core.specVersion, referenceSpec: 123, label: 'reference non-string' },
    { coreSpec: '', referenceSpec: '', label: 'both blank' },
    { coreSpec: '   ', referenceSpec: '   ', label: 'both whitespace' },
    { coreSpec: '', referenceSpec: reference.specVersion, label: 'core blank' },
    { coreSpec: core.specVersion, referenceSpec: '   ', label: 'reference blank' },
    { coreSpec: 'spec-2026-11', referenceSpec: reference.specVersion, label: 'mismatch' },
  ] as const;
  for (const item of badSpecCases) {
    const result = validateListingSourceGuard({
      sourceCase,
      core: { ...core, specVersion: item.coreSpec as unknown as string },
      reference: { ...reference, specVersion: item.referenceSpec as unknown as string },
    });
    assert.equal(result.ok, false, item.label);
    assert.deepEqual(result.reasonCodes, ['SPEC_CONFLICT'], `${item.label}: ${result.reasonCodes.join(',')}`);
  }
  const equal = validateListingSourceGuard({ sourceCase, core, reference });
  assert.equal(equal.ok, true, equal.reasonCodes.join(','));
  assert.deepEqual(equal.reasonCodes, []);
});

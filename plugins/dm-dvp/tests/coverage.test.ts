/** 锚点驱动应写清单与对账门禁（缺陷 f）单测：封闭形状解析、三分账对账、量级护栏、T1 物化。
 *  口径见 docs/DVP-RULE-COUNTING-SPEC.md；全部合成夹具，不读真实项目。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCoverageManifest,
  reconcileCoverage,
  materializeUniversalRules,
  pageRulesFromSections,
  checkCoverageAgainstInputExpectation,
  unknownAlsAnchorRefs,
  resolveCoverageGuardrail,
  DEFAULT_COVERAGE_GUARDRAIL,
} from '../src/coverage.ts';
import { coerceRuleInput } from '../src/rules.ts';
import { parseWorkbookInputJson } from '../src/input.ts';
import { parseLogic } from '../src/firewhen.ts';
import { writeDvpWorkbook, type RegistryTemplate } from '../src/write.ts';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const manifestOf = (anchors: unknown[], over: Record<string, unknown> = {}) =>
  ({ schemaVersion: 1, kind: 'dvp-coverage-manifest', roundId: 'R2', anchors, ...over });

const anchor = (over: Record<string, unknown>) => ({
  anchorId: 'ANC-001', page: 'EditChecks', source: 'ALS', ref: 'ALS-001', title: '合成锚点', ...over,
});

test('覆盖护栏阈值由部署配置提供（2026-12-27）：缺省即内置口径，逐键可覆盖，非法值 fail-closed', () => {
  assert.deepEqual(resolveCoverageGuardrail(undefined), DEFAULT_COVERAGE_GUARDRAIL);
  assert.deepEqual(resolveCoverageGuardrail({ minRatio: 0.5 }), { ...DEFAULT_COVERAGE_GUARDRAIL, minRatio: 0.5 });
  for (const bad of [{ minRatio: -0.1 }, { maxRatio: 0.5 }, { nope: 1 }, { minRatio: '0.9' }, { minRatio: 2 }, { minRatio: 1.2 }]) {
    assert.throws(() => resolveCoverageGuardrail(bad), (error: unknown) => (error as { code?: string }).code === 'DVP_COVERAGE_GUARDRAIL_INVALID', JSON.stringify(bad));
  }
  // 同一份配置同时驱动写簿下限/上限与应写清单下限：1/4 在缺省 0.95 下 FAIL，部署调到 0.2 后 PASS。
  const manifest = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'A1', ref: 'R1' }), anchor({ anchorId: 'A2', ref: 'R2' }),
    anchor({ anchorId: 'A3', ref: 'R3' }), anchor({ anchorId: 'A4', ref: 'R4' }),
  ]));
  const rules = { EditChecks: [{ id: 'R1' }] };
  const settings = resolveCoverageGuardrail({ minRatio: 0.2 });
  assert.equal(reconcileCoverage(manifest, rules, { guardrailRatio: DEFAULT_COVERAGE_GUARDRAIL.minRatio, maxRatio: DEFAULT_COVERAGE_GUARDRAIL.maxRatio }).guardrailFail, true);
  assert.equal(reconcileCoverage(manifest, rules, { guardrailRatio: settings.minRatio, maxRatio: settings.maxRatio }).guardrailFail, false);
  // 应写清单：三个规则页各有锚点、合计 4 个，相对输入预期 8 个 = 50%——缺省下限 0.95 FAIL，部署调到 0.5 后 PASS。
  const spread = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'A1', ref: 'R1' }), anchor({ anchorId: 'A2', ref: 'R2' }),
    anchor({ anchorId: 'M1', ref: 'R3', page: 'ManualReview' }), anchor({ anchorId: 'D1', ref: 'R4', page: 'Dynamic' }),
  ]));
  const expectation = { activeFields: 0, activeChecks: 8, activeDerivations: 0, sources: [] } as unknown as Parameters<typeof checkCoverageAgainstInputExpectation>[1];
  assert.equal(checkCoverageAgainstInputExpectation(spread, expectation, { minRatio: DEFAULT_COVERAGE_GUARDRAIL.inputMinRatio }).ok, false);
  assert.equal(checkCoverageAgainstInputExpectation(spread, expectation, { minRatio: 0.5 }).ok, true);
});

test('清单封闭形状解析：未知键硬拒、anchorId 去重、page/source/pattern 枚举校验', () => {
  assert.equal(parseCoverageManifest(manifestOf([anchor({})])).anchors.length, 1);
  // 未知键硬拒（门禁依据不做宽容归一）。
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({}), { ...anchor({ anchorId: 'ANC-002' }), surprise: 1 }])), /未识别键/);
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({}), anchor({})])), /anchorId 重复/);
  assert.throws(() => parseCoverageManifest({ schemaVersion: 2, kind: 'dvp-coverage-manifest', anchors: [anchor({})] }), /schemaVersion/);
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({ page: 'NoPage' })])), /page 不在枚举/);
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({ source: 'GOSSIP' })])), /source 不在枚举/);
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({ pattern: { kind: 'MAGIC', field: 'X' } })])), /pattern.kind 不在固定模式枚举/);
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({ pattern: { kind: 'DATE_ORDER', field: 'A' } })])), /DATE_ORDER 需要 secondField/);
  assert.throws(() => parseCoverageManifest(manifestOf([anchor({ pattern: { kind: 'RANGE_NUMERIC', field: 'A' } })])), /RANGE_NUMERIC 需要 min\/max/);
  assert.throws(() => parseCoverageManifest(manifestOf([])), /非空数组/);
});

test('对账三分账：anchorRef 命中、id==ref 命中、锚漏写/锚外写分账正确', () => {
  const manifest = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'ANC-001', ref: 'ALS-001' }),
    anchor({ anchorId: 'ANC-002', ref: 'ALS-002' }),
    anchor({ anchorId: 'ANC-003', ref: 'ALS-003' }),
  ]));
  const rules = {
    EditChecks: [
      { id: 'EC-1', anchorRef: 'ANC-001' },
      { id: 'ALS-002' },                    // id == ref 命中
    ],
  };
  const result = reconcileCoverage(manifest, rules);
  const row = result.rows.find((r) => r.page === 'EditChecks')!;
  assert.equal(row.anchors, 3);
  assert.equal(row.written, 2);
  assert.equal(row.matched, 2);
  assert.deepEqual(row.anchorMissing, ['ANC-003'], '锚漏写=清单有簿上无');
  assert.deepEqual(row.uncovered, [], '两条规则分别经 anchorRef/id==ref 命中，无锚外写');
  // 锚外写：规则的 anchorRef 与 id 都对不上任何锚点。
  const withExtra = reconcileCoverage(manifest, { EditChecks: [...rules.EditChecks!, { id: 'EC-X', anchorRef: 'ANC-404' }] });
  assert.deepEqual(withExtra.rows.find((r) => r.page === 'EditChecks')!.uncovered, ['EC-X']);
});

test('量级护栏 0.95：已写/锚点 <95% 直接 FAIL；无锚点页无写入 NA、有写入按锚外写 FAIL', () => {
  const manifest = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'A1', ref: 'R1' }), anchor({ anchorId: 'A2', ref: 'R2' }),
    anchor({ anchorId: 'A3', ref: 'R3' }), anchor({ anchorId: 'A4', ref: 'R4' }),
  ]));
  const sparse = reconcileCoverage(manifest, { EditChecks: [{ id: 'R1' }] });
  const row = sparse.rows.find((r) => r.page === 'EditChecks')!;
  assert.equal(row.guardrail, 'FAIL', '1/4=25% <95%');
  assert.ok(row.reasons.includes('COVERAGE_UNDERCOVERAGE'));
  assert.equal(sparse.guardrailFail, true);
  const dense = reconcileCoverage(manifest, { EditChecks: [{ id: 'R1' }, { id: 'R2' }, { id: 'R3' }, { id: 'R4' }] });
  assert.equal(dense.rows.find((r) => r.page === 'EditChecks')!.guardrail, 'PASS');
  // 无锚点且无写入的页 NA 不对账。
  const emptyPage = reconcileCoverage(manifest, { EditChecks: [{ id: 'R1' }, { id: 'R2' }, { id: 'R3' }, { id: 'R4' }] });
  assert.equal(emptyPage.rows.find((r) => r.page === 'Dynamic')!.guardrail, 'NA');
  // R14 口径：无锚点页写入行按锚外写 FAIL（不再静默 NA）。
  const noAnchor = reconcileCoverage(parseCoverageManifest(manifestOf([anchor({ anchorId: 'A1', ref: 'R1' })])), {
    EditChecks: [{ id: 'R1' }],
    Dynamic: [{ id: 'DY-1' }],
  });
  const dynRow = noAnchor.rows.find((r) => r.page === 'Dynamic')!;
  assert.equal(dynRow.guardrail, 'FAIL', '无锚点页有写入=锚外写');
  assert.deepEqual(dynRow.uncovered, ['DY-1']);
  assert.ok(dynRow.reasons.includes('COVERAGE_UNCOVERED_ROWS'));
  assert.equal(noAnchor.guardrailFail, true);
  assert.ok(noAnchor.notices.some((n) => n.startsWith('COVERAGE_NO_ANCHORS:Dynamic')));
});

test('R14 P0-3：uncovered>0、重复 anchorRef/id、written/anchors>1.5 一律 guardrailFail（含原因码）', () => {
  const manifest = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'A1', ref: 'R1' }), anchor({ anchorId: 'A2', ref: 'R2' }),
  ]));
  // 锚外写：2 条合法 + 1 条清单外。
  const uncovered = reconcileCoverage(manifest, {
    EditChecks: [{ id: 'R1', anchorRef: 'A1' }, { id: 'R2', anchorRef: 'A2' }, { id: 'EC-X', anchorRef: 'A404' }],
  });
  const uRow = uncovered.rows.find((r) => r.page === 'EditChecks')!;
  assert.deepEqual(uRow.uncovered, ['EC-X']);
  assert.equal(uRow.guardrail, 'FAIL');
  assert.ok(uRow.reasons.includes('COVERAGE_UNCOVERED_ROWS'));
  assert.equal(uncovered.guardrailFail, true);
  // 重复 anchorRef：两条规则指同一锚点。
  const dupRef = reconcileCoverage(manifest, {
    EditChecks: [{ id: 'R1', anchorRef: 'A1' }, { id: 'EC-2', anchorRef: 'A1' }, { id: 'R2', anchorRef: 'A2' }],
  });
  const dRow = dupRef.rows.find((r) => r.page === 'EditChecks')!;
  assert.equal(dRow.guardrail, 'FAIL');
  assert.ok(dRow.reasons.includes('COVERAGE_ANCHOR_DUP'), '重复 anchorRef 必须拒');
  // 重复 id。
  const dupId = reconcileCoverage(manifest, {
    EditChecks: [{ id: 'R1' }, { id: 'R1' }, { id: 'R2' }],
  });
  assert.ok(dupId.rows.find((r) => r.page === 'EditChecks')!.reasons.includes('COVERAGE_ANCHOR_DUP'), '重复 id 必须拒');
  // 过量写入：4 条对 2 锚点=200% >1.5（同时重复引用锚点）。
  const excess = reconcileCoverage(manifest, {
    EditChecks: [
      { id: 'R1', anchorRef: 'A1' }, { id: 'R2', anchorRef: 'A2' },
      { id: 'EC-3', anchorRef: 'A1' }, { id: 'EC-4', anchorRef: 'A2' },
    ],
  });
  const eRow = excess.rows.find((r) => r.page === 'EditChecks')!;
  assert.equal(eRow.ratio, 2);
  assert.equal(eRow.guardrail, 'FAIL');
  assert.ok(eRow.reasons.includes('COVERAGE_EXCESS_ROWS'));
  assert.equal(excess.guardrailFail, true);
  // 过量与重复引用同源时，显式 maxRatio 只放宽倍率、不放宽重复引用（COVERAGE_ANCHOR_DUP 仍拒）。
  assert.ok(reconcileCoverage(manifest, {
    EditChecks: [{ id: 'R1', anchorRef: 'A1' }, { id: 'R2', anchorRef: 'A2' }, { id: 'EC-3', anchorRef: 'A1' }, { id: 'EC-4', anchorRef: 'A2' }],
  }, { maxRatio: 2 }).rows.find((r) => r.page === 'EditChecks')!.reasons.includes('COVERAGE_ANCHOR_DUP'));
});

test('R14 P0-2 分桶回归：R14 旧清单（字段 136/743、规则 291/918）双桶 FAIL；单页缺锚/爆量 FAIL；恰达 95% 且三页为正 PASS', () => {
  const pageAnchors = (page: string, count: number, prefix: string) => Array.from({ length: count }, (_, i) =>
    anchor({ anchorId: `${prefix}-${i + 1}`, page, ref: `R-${prefix}-${i + 1}` }));
  // R14 旧清单形态：136 字段锚 / 291 规则锚（EC 136 + MR 15 + DY 140）。
  const r14 = parseCoverageManifest(manifestOf([
    ...pageAnchors('FieldEditChecks', 136, 'F'), ...pageAnchors('EditChecks', 136, 'E'),
    ...pageAnchors('ManualReview', 15, 'M'), ...pageAnchors('Dynamic', 140, 'D'),
  ]));
  const expectation = { activeFields: 743, activeChecks: 909, activeDerivations: 9 };
  const r14Check = checkCoverageAgainstInputExpectation(r14, expectation);
  assert.equal(r14Check.ok, false, 'R14 18%/32% 清单必须 FAIL');
  assert.equal(r14Check.rows.find((r) => r.bucket.startsWith('FieldEditChecks'))!.guardrail, 'FAIL');
  assert.equal(r14Check.rows.find((r) => r.bucket.startsWith('EditChecks+ManualReview+Dynamic'))!.guardrail, 'FAIL');
  assert.match(r14Check.detail, /136 \/ 输入预期 743/);
  assert.match(r14Check.detail, /291 \/ 输入预期 918/);
  // 规则页缺锚（Dynamic=0）即使总量足也 FAIL。
  const noDynamic = parseCoverageManifest(manifestOf([
    ...pageAnchors('FieldEditChecks', 743, 'F'), ...pageAnchors('EditChecks', 500, 'E'),
    ...pageAnchors('ManualReview', 418, 'M'),
  ]));
  const noDynCheck = checkCoverageAgainstInputExpectation(noDynamic, expectation);
  assert.equal(noDynCheck.ok, false, 'Dynamic 页缺席必须 FAIL');
  assert.ok(noDynCheck.rows.find((r) => r.bucket === 'Dynamic/page_anchors_bounds')!.reasons!.includes('COVERAGE_PAGE_ANCHORS_MISSING'));
  // 单页爆量（Dynamic 2000 > 918×1.5=1377）FAIL。
  const excessive = parseCoverageManifest(manifestOf([
    ...pageAnchors('FieldEditChecks', 743, 'F'), ...pageAnchors('EditChecks', 400, 'E'),
    ...pageAnchors('ManualReview', 20, 'M'), ...pageAnchors('Dynamic', 2000, 'D'),
  ]));
  const excessCheck = checkCoverageAgainstInputExpectation(excessive, expectation);
  assert.equal(excessCheck.ok, false, 'Dynamic 爆量凑数必须 FAIL');
  assert.ok(excessCheck.rows.find((r) => r.bucket === 'Dynamic/page_anchors_bounds')!.reasons!.includes('COVERAGE_PAGE_ANCHORS_EXCESS'));
  // 三页为正 + 总量恰达 95% + 字段恰达 95% → PASS。
  const okManifest = parseCoverageManifest(manifestOf([
    ...pageAnchors('FieldEditChecks', 706, 'F'), ...pageAnchors('EditChecks', 870, 'E'),
    ...pageAnchors('ManualReview', 1, 'M'), ...pageAnchors('Dynamic', 2, 'D'),
  ]));
  const okCheck = checkCoverageAgainstInputExpectation(okManifest, expectation);
  assert.equal(okCheck.ok, true, '873/918 与 706/743 且三页为正应 PASS：' + okCheck.detail);
});

test('R14 P0-4：unknownAlsAnchorRefs 校验 source:ALS ref 命中 ALS 真实 id 集；非 ALS 源不校验', () => {
  const expectation = {
    activeFields: 2, activeChecks: 2, activeDerivations: 1,
    fieldIds: ['AE.AEEND', 'AE.AESTDT'], checkIds: ['CHK_DATE', 'CHK_RANGE'], derivationIds: ['DEV_AGE'],
  };
  const manifest = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'F1', page: 'FieldEditChecks', source: 'ALS', ref: 'AE.AEEND' }),
    anchor({ anchorId: 'F2', page: 'FieldEditChecks', source: 'ALS', ref: 'AE.AESTDT' }),
    anchor({ anchorId: 'E1', page: 'EditChecks', source: 'ALS', ref: 'CHK_DATE' }),
    anchor({ anchorId: 'D1', page: 'Dynamic', source: 'ALS', ref: 'DEV_AGE' }),
    anchor({ anchorId: 'M1', page: 'ManualReview', source: 'ALS', ref: 'CHK_RANGE' }),
    anchor({ anchorId: 'P1', page: 'EditChecks', source: 'PROTOCOL', ref: '方案§4.1' }),
  ]));
  assert.deepEqual(unknownAlsAnchorRefs(manifest, expectation), [], '全部命中 ALS 真实 id');
  const bad = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'F1', page: 'FieldEditChecks', source: 'ALS', ref: 'AE.NOPE' }),
    anchor({ anchorId: 'E1', page: 'EditChecks', source: 'ALS', ref: 'CHK_DATE' }),
    anchor({ anchorId: 'D1', page: 'Dynamic', source: 'ALS', ref: 'FAKE_CHECK' }),
  ]));
  const unknown = unknownAlsAnchorRefs(bad, expectation);
  assert.equal(unknown.length, 2, '未知字段 ref 与未知规则 ref 各一条');
  assert.ok(unknown.some((m) => m.includes('AE.NOPE')));
  assert.ok(unknown.some((m) => m.includes('FAKE_CHECK')));
  assert.deepEqual(unknownAlsAnchorRefs(bad, { activeFields: 2 }), [], '未带 ALS id 集时不判（NA）');
  // CR-02：空 id 数组（schema 未识别/零 active 行）按 NA 降级，不误报 UNKNOWN。
  assert.deepEqual(
    unknownAlsAnchorRefs(bad, { activeFields: 0, checkIds: [], derivationIds: [], fieldIds: [] }),
    [],
    '空 id 集必须 NA 降级，不得把全部 ALS 锚点误报 COVERAGE_ANCHOR_REF_UNKNOWN',
  );
  assert.deepEqual(unknownAlsAnchorRefs(bad, { activeFields: 0, fieldIds: [] }), [], '仅空 fieldIds 同样 NA');
});

const bulkAnchors = (count: number) => Array.from({ length: count }, (_, i) =>
  anchor({ anchorId: `B-${i + 1}`, ref: `ALS-B${i + 1}` }));

test('量级护栏 0.95 回归：208/394 分窗缩水被拒；707/744 全量通过（不得以 50% 水位自限）', () => {
  // R13 教训：208/394≈53% 在 0.5 水位下被放行，分窗 733 行未合并。0.95 下必须直接 FAIL。
  const shrunk = reconcileCoverage(parseCoverageManifest(manifestOf(bulkAnchors(394))), {
    EditChecks: bulkAnchors(208).map((a) => ({ id: a.ref })),
  });
  const shrunkRow = shrunk.rows.find((r) => r.page === 'EditChecks')!;
  assert.equal(shrunkRow.anchors, 394);
  assert.equal(shrunkRow.written, 208);
  assert.equal(shrunkRow.guardrail, 'FAIL', '208/394≈53% <95% 必须拒');
  assert.equal(shrunk.guardrailFail, true);

  const full = reconcileCoverage(parseCoverageManifest(manifestOf(bulkAnchors(744))), {
    EditChecks: bulkAnchors(707).map((a) => ({ id: a.ref })),
  });
  const fullRow = full.rows.find((r) => r.page === 'EditChecks')!;
  assert.equal(fullRow.written, 707);
  assert.equal(fullRow.guardrail, 'PASS', '707/744≈95.03% 恰过 0.95 水位');
  assert.equal(full.guardrailFail, false);
});

test('T1 物化：pattern 锚点产出确定性规则 IR（带 anchorRef），未声明 pattern 的留在 unmaterialized', () => {
  const manifest = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'U1', source: 'UNIVERSAL', pattern: { kind: 'MISSING_REQUIRED', field: 'AE.AE_SERIOUS' } }),
    anchor({ anchorId: 'U2', source: 'UNIVERSAL', pattern: { kind: 'DATE_ORDER', field: 'AE.AE_STARTAT', secondField: 'AE.AE_ENDAT' } }),
    anchor({ anchorId: 'U3', source: 'UNIVERSAL', pattern: { kind: 'RANGE_NUMERIC', field: 'VS.VS_RES', min: 0, max: 200 } }),
    anchor({ anchorId: 'M1', source: 'ALS', ref: 'ALS-9', title: '模型编写空间' }),
  ]));
  const { rules, unmaterialized } = materializeUniversalRules(manifest);
  assert.equal(rules.length, 3);
  assert.deepEqual(unmaterialized, ['M1'], '未声明 pattern 的锚点不物化');
  const missing = rules.find((r) => r.anchorRef === 'U1')!;
  assert.equal(missing.queryType, 'Missing');
  assert.equal(missing.logic, 'AE.AE_SERIOUS is missing');
  const dateOrder = rules.find((r) => r.anchorRef === 'U2')!;
  assert.equal(dateOrder.logic, 'AE.AE_STARTAT > AE.AE_ENDAT', '仅当日期顺序违反 <= 时触发核查');
  const range = rules.find((r) => r.anchorRef === 'U3')!;
  assert.equal(range.logic, 'VS.VS_RES < 0 OR VS.VS_RES > 200');
  for (const r of rules) assert.ok(r.id.startsWith('U-'), '物化规则带 U- 前缀 id');
});

test('pageRulesFromSections：anchorRef 与 id 从写簿各区 IR 抽取（fieldLevel 用 formOid.fieldOid）', () => {
  const rules = pageRulesFromSections({
    crossField: [coerceRuleInput({ id: 'EC-1', anchorRef: 'ANC-001', queryType: 'Missing', discrepancyText: 'x', logic: 'A is missing' })],
    fieldLevel: [{ fieldOid: 'F.OID', anchorRef: 'ANC-002' }],
  });
  assert.deepEqual(rules.EditChecks, [{ id: 'EC-1', anchorRef: 'ANC-001' }]);
  assert.deepEqual(rules.FieldEditChecks, [{ id: 'F.OID', anchorRef: 'ANC-002' }]);
});

test('pageRulesFromSections：跨表单同 fieldOid（如 VS/VS2 的 TEMP）按 formOid.fieldOid 区分身份，不误判 COVERAGE_ANCHOR_DUP', () => {
  const manifest = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'VS.TEMP', page: 'FieldEditChecks', source: 'ALS', ref: 'VS.TEMP' }),
    anchor({ anchorId: 'VS2.TEMP', page: 'FieldEditChecks', source: 'ALS', ref: 'VS2.TEMP' }),
    anchor({ anchorId: 'VS.VISDAT', page: 'FieldEditChecks', source: 'ALS', ref: 'VS.VISDAT' }),
  ]));
  const rules = pageRulesFromSections({
    fieldLevel: [
      { formOid: 'VS', fieldOid: 'TEMP' },
      { formOid: 'VS2', fieldOid: 'TEMP' },
      { formOid: 'VS', fieldOid: 'VISDAT', anchorRef: 'VS.VISDAT' },
    ],
  });
  assert.deepEqual(rules.FieldEditChecks, [{ id: 'VS.TEMP' }, { id: 'VS2.TEMP' }, { id: 'VS.VISDAT', anchorRef: 'VS.VISDAT' }]);
  const row = reconcileCoverage(manifest, rules).rows.find((r) => r.page === 'FieldEditChecks')!;
  assert.equal(row.guardrail, 'PASS');
  assert.deepEqual(row.reasons, []);
  assert.deepEqual(row.uncovered, []);
  assert.equal(row.matched, 3);
});

// ── 写簿门禁集成：coverage 内联/文件引用 + 护栏拒绝 + registry 回执 ──
function tempWorkspace(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-coverage-ws-'));
  mkdirSync(join(dir, 'gen'), { recursive: true });
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const docWithRules = (anchorRefs: string[]) => JSON.stringify({
  crossField: anchorRefs.map((ref, i) => ({
    id: `EC-${i}`, formName: 'AE', targetField: `AE.F${i}`, queryType: 'Missing',
    discrepancyText: '缺失，请核查', logic: `AE.F${i} is missing`, ...(ref ? { anchorRef: ref } : {}),
  })),
});

test('写簿 coverage 门禁：护栏 FAIL 拒绝写盘；对账回执进 notices（锚漏写/锚外写逐条）', () => {
  const ws = tempWorkspace();
  try {
    const manifest = manifestOf([
      anchor({ anchorId: 'A1', ref: 'ALS-1' }), anchor({ anchorId: 'A2', ref: 'ALS-2' }),
      anchor({ anchorId: 'A3', ref: 'ALS-3' }), anchor({ anchorId: 'A4', ref: 'ALS-4' }),
    ]);
    // 只写 1/4 → 护栏 FAIL，拒绝写盘。
    let code = '';
    try {
      writeDvpWorkbook(ws.dir, join('gen', 'out.xlsx'), JSON.stringify({ coverage: manifest, ...JSON.parse(docWithRules(['A1'])) }));
    } catch (error) {
      code = (error as { code?: string }).code ?? '';
    }
    assert.equal(code, 'COVERAGE_GUARDRAIL_FAIL', '量级护栏硬拒（40 条 vs 300 条式巨差第一秒被抓）');
    // 写满 4/4 → PASS，回执带对账结果。
    const ok = writeDvpWorkbook(ws.dir, join('gen', 'out.xlsx'), JSON.stringify({ coverage: manifest, ...JSON.parse(docWithRules(['A1', 'A2', 'A3', 'A4'])) }));
    assert.ok(ok.coverage, '回执带 coverage 对账');
    assert.equal(ok.coverage!.guardrailFail, false);
    assert.equal(ok.coverage!.totals.matched, 4);
    assert.ok(ok.notices.some((n) => n.startsWith('COVERAGE_RECONCILE:')));
    // 锚外写（R14 P0-3）：多写一条清单外的规则 → 护栏 FAIL 拒绝写盘，错误明细带 COVERAGE_UNCOVERED_ROWS。
    let extraCode = '';
    let extraDetail = '';
    try {
      writeDvpWorkbook(ws.dir, join('gen', 'out2.xlsx'), JSON.stringify({
        coverage: manifest,
        ...JSON.parse(docWithRules(['A1', 'A2', 'A3', 'A4'])),
        crossField: [
          ...JSON.parse(docWithRules(['A1', 'A2', 'A3', 'A4'])).crossField,
          { id: 'EC-EXTRA', formName: 'AE', targetField: 'AE.FX', queryType: 'Missing', discrepancyText: 'x', logic: 'AE.FX is missing' },
        ],
      }));
    } catch (error) {
      extraCode = (error as { code?: string }).code ?? '';
      extraDetail = (error as Error).message;
    }
    assert.equal(extraCode, 'COVERAGE_GUARDRAIL_FAIL', '锚外写必须拒绝写盘（R14：uncovered 只进 notices 是漏洞）');
    assert.match(extraDetail, /COVERAGE_UNCOVERED_ROWS/, '错误明细带原因码');
    assert.equal(existsSync(join(ws.dir, join('gen', 'out2.xlsx'))), false, '零产物');
  } finally {
    ws.cleanup();
  }
});

test('R14 回归 e)：anchorFiles 索引形清单被封闭形状拒绝（COVERAGE_MANIFEST_INVALID）', () => {
  // 架构验收 e)：清单只允许 schemaVersion/kind/roundId/anchors；锚点文件索形（anchorFiles）必须拒绝。
  assert.throws(
    () => parseCoverageManifest({ schemaVersion: 1, kind: 'dvp-coverage-manifest', anchorFiles: ['a.json', 'b.json'] }),
    (e: unknown) => (e as { code?: string }).code === 'COVERAGE_MANIFEST_INVALID',
  );
  assert.throws(
    () => parseCoverageManifest({ schemaVersion: 1, kind: 'dvp-coverage-manifest', anchors: [anchor({})], anchorFiles: [] }),
    (e: unknown) => (e as { code?: string }).code === 'COVERAGE_MANIFEST_INVALID',
  );
});

test('R14 回归 d)：写簿 uncovered>0 → COVERAGE_GUARDRAIL_FAIL；重复 anchorRef → 同拒', () => {
  const ws = tempWorkspace();
  try {
    const manifest = manifestOf([
      anchor({ anchorId: 'A1', ref: 'ALS-1' }), anchor({ anchorId: 'A2', ref: 'ALS-2' }),
    ]);
    const baseRules = [
      { id: 'EC-0', formName: 'AE', targetField: 'AE.F0', queryType: 'Missing', discrepancyText: '缺失，请核查', logic: 'AE.F0 is missing', anchorRef: 'A1' },
      { id: 'EC-1', formName: 'AE', targetField: 'AE.F1', queryType: 'Missing', discrepancyText: '缺失，请核查', logic: 'AE.F1 is missing', anchorRef: 'A2' },
    ];
    // 锚外写。
    let code = '';
    try {
      writeDvpWorkbook(ws.dir, join('gen', 'unc.xlsx'), JSON.stringify({
        coverage: manifest,
        crossField: [...baseRules, { id: 'EC-X', formName: 'AE', targetField: 'AE.FX', queryType: 'Missing', discrepancyText: 'x', logic: 'AE.FX is missing' }],
      }));
    } catch (error) { code = (error as { code?: string }).code ?? ''; }
    assert.equal(code, 'COVERAGE_GUARDRAIL_FAIL');
    // 重复 anchorRef（两条规则指同一锚点 A1，A2 未命中）。
    let dupCode = '';
    let dupDetail = '';
    try {
      writeDvpWorkbook(ws.dir, join('gen', 'dup.xlsx'), JSON.stringify({
        coverage: manifest,
        crossField: [baseRules[0], { ...baseRules[1], anchorRef: 'A1' }],
      }));
    } catch (error) { dupCode = (error as { code?: string }).code ?? ''; dupDetail = (error as Error).message; }
    assert.equal(dupCode, 'COVERAGE_GUARDRAIL_FAIL');
    assert.match(dupDetail, /COVERAGE_ANCHOR_DUP/);
  } finally {
    ws.cleanup();
  }
});

test('coverage 文件引用：相对 directory、越界拒绝；dm_dvp_coverage_plan 同款解析', () => {
  const ws = tempWorkspace();
  try {
    const manifest = manifestOf([anchor({ anchorId: 'A1', ref: 'ALS-1' })]);
    writeFileSync(join(ws.dir, 'coverage.json'), JSON.stringify(manifest));
    const doc = JSON.stringify({ coverage: 'coverage.json', ...JSON.parse(docWithRules(['A1'])) });
    const result = writeDvpWorkbook(ws.dir, join('gen', 'out.xlsx'), doc);
    assert.ok(result.coverage && result.coverage.totals.anchors === 1);
    // 越界引用拒绝。
    let code = '';
    try {
      writeDvpWorkbook(ws.dir, join('gen', 'out2.xlsx'), JSON.stringify({ coverage: '../outside.json' }));
    } catch (error) {
      code = (error as { code?: string }).code ?? '';
    }
    assert.equal(code, 'COVERAGE_REF_OUTSIDE_DIRECTORY');
  } finally {
    ws.cleanup();
  }
});

test('模板注册表解析（缺陷 c）：resolveTemplate 注入时母本落缓存文件并回执指纹；注册表空显式失败', () => {
  const ws = tempWorkspace();
  try {
    // ① 注册表空 → TEMPLATE_REGISTRY_EMPTY 显式失败（不静默降级骨架）。
    let code = '';
    try {
      writeDvpWorkbook(ws.dir, join('gen', 'out.xlsx'), docWithRules([]), { resolveTemplate: () => undefined });
    } catch (error) {
      code = (error as { code?: string }).code ?? '';
    }
    assert.equal(code, 'TEMPLATE_REGISTRY_EMPTY');
    // ② 有版本：缓存文件落 .dvp-template-cache、移植回执带注册表版本与 sha256。
    // 用带骨架行的母本（表头下仅空骨架行）+ 一条生成规则，移植后零残留，满足写簿落盘门。
    const registryAsset = minimalMotherWithSkeletonBase64();
    const registryTemplate: RegistryTemplate = {
      assetBase64: registryAsset,
      version: 3,
      sha256: createHash('sha256').update(Buffer.from(registryAsset, 'base64')).digest('hex'),
      sourceProject: 'SYN-001',
      pinnedVersion: null,
    };
    const docWithMapping = JSON.stringify({
      ...JSON.parse(docWithRules(['A1'])),
      template: { templateMapping: [{ templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks', headerRows: 1 }] },
    });
    const result = writeDvpWorkbook(ws.dir, join('gen', 'out3.xlsx'), docWithMapping, { resolveTemplate: () => registryTemplate });
    assert.ok(result.registry, '回执带 registry');
    assert.equal(result.registry!.version, 3);
    assert.equal(result.registry!.sha256, registryTemplate.sha256);
    assert.equal(existsSync(join(ws.dir, '.dvp-template-cache')), false, '注册表母本不落工作区磁盘（防通用 shell 读取已交付 DVP）');
    assert.equal(result.template!.templatePath, `registry:v3:${registryTemplate.sha256}`, '模板回执指向内存注册表资产');
    assert.ok(result.template, '注册表模板走了母本移植路径');
    assert.ok(result.notices.some((n) => n.startsWith('TEMPLATE_REGISTRY:v3:')));
    // ③ 显式 templatePath 优先：resolveTemplate 不会被调用（模板缺失也不影响显式路径）。
    writeFileSync(join(ws.dir, 'mother.xlsx'), Buffer.from(minimalMotherWithSkeletonBase64(), 'base64'));
    const explicit = JSON.stringify({ template: { templatePath: 'mother.xlsx', templateMapping: [{ templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks', headerRows: 1 }] }, crossField: [{ id: 'EC-0', formName: 'AE', targetField: 'AE.F0', queryType: 'Missing', discrepancyText: '缺失，请核查', logic: 'AE.F0 is missing' }] });
    const r2 = writeDvpWorkbook(ws.dir, join('gen', 'out4.xlsx'), explicit, { resolveTemplate: () => undefined });
    assert.equal(r2.registry, undefined, '显式 templatePath 不走注册表');
    // ④ useRegistry=false 直调（不注入 resolveTemplate）恢复骨架路径——契约仅限注册表未注入场景。
    const off = JSON.stringify({ template: { useRegistry: false }, crossField: [] });
    const r3 = writeDvpWorkbook(ws.dir, join('gen', 'out5.xlsx'), off);
    assert.equal(r3.registry, undefined);
  } finally {
    ws.cleanup();
  }
});

test('R13 禁骨架兜底：注册表可用时 useRegistry=false 拒绝（TEMPLATE_REGISTRY_REQUIRED）；注册表为空/未注入才允许骨架', () => {
  const ws = tempWorkspace();
  try {
    const registryAsset = minimalMotherWithSkeletonBase64();
    const registryTemplate: RegistryTemplate = {
      assetBase64: registryAsset,
      version: 9,
      sha256: createHash('sha256').update(Buffer.from(registryAsset, 'base64')).digest('hex'),
      sourceProject: 'SYN-001',
      pinnedVersion: null,
    };
    // ① 注册表能解析到母本 → useRegistry=false 显式拒绝，不退回骨架。
    let code = '';
    let detail = '';
    try {
      writeDvpWorkbook(ws.dir, join('gen', 'out.xlsx'), JSON.stringify({ template: { useRegistry: false }, crossField: [] }), { resolveTemplate: () => registryTemplate });
    } catch (error) {
      code = (error as { code?: string }).code ?? '';
      detail = (error as Error).message;
    }
    assert.equal(code, 'TEMPLATE_REGISTRY_REQUIRED');
    assert.match(detail, /母本可用|不得退回无母本骨架|母本移植/);
    assert.equal(existsSync(join(ws.dir, join('gen', 'out.xlsx'))), false, '拒绝骨架兜底：零产物');
    // ② 注册表为空（resolveTemplate 返回 undefined）→ useRegistry=false 骨架路径保留（既有契约）。
    const empty = writeDvpWorkbook(ws.dir, join('gen', 'out2.xlsx'), JSON.stringify({ template: { useRegistry: false }, crossField: [] }), { resolveTemplate: () => undefined });
    assert.equal(empty.registry, undefined);
    // ③ 未注入 resolveTemplate（直调单测）→ 骨架路径保留。
    const direct = writeDvpWorkbook(ws.dir, join('gen', 'out3.xlsx'), JSON.stringify({ template: { useRegistry: false }, crossField: [] }));
    assert.equal(direct.registry, undefined);
  } finally {
    ws.cleanup();
  }
});

/** 最小母本 xlsx（含 Edit Checks 页头，供移植映射）base64。 */
function minimalMotherXlsxBase64(): string {
  // 与比对器同款最小写出逻辑：单页 Edit Checks，表头 + 一条母本数据行。
  const sheets = [{ name: 'Edit Checks', rows: [['规则编号', '检查变量', '判定逻辑', '差异文本'], ['MOTHER-1', 'X.X1', 'X.X1 is missing', '母本行（将被剔除）']] }];
  // 直接内嵌最小写出器（避免跨脚本 import；独立小函数）。
  const { writeMinimalXlsxForPlugin } = minimalWriter();
  return Buffer.from(writeMinimalXlsxForPlugin(sheets)).toString('base64');
}

/** 带骨架行（空值）的最小母本：映射成功页表头下仅骨架行，移植后零残留，满足写簿落盘门。
 *  表头用与 docWithRules 生成规则列语义可匹配的英文名。 */
function minimalMotherWithSkeletonBase64(): string {
  const sheets = [{ name: 'Edit Checks', rows: [['Unique ID', 'Form Name', 'Query Targeted Field', 'Logic'], ['', '', '', '']] }];
  const { writeMinimalXlsxForPlugin } = minimalWriter();
  return Buffer.from(writeMinimalXlsxForPlugin(sheets)).toString('base64');
}
function minimalWriter() {
  // 与 scripts/dvp-round-comparison.mjs 的 writeMinimalXlsx 相同的 STORED zip 结构（子集复制，避免脚本依赖）。
  const crcTable = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
  const crc32 = (buf: Buffer) => { let crc = -1; for (const b of buf) crc = (crc >>> 8) ^ crcTable[(crc ^ b) & 0xff]; return (crc ^ -1) >>> 0; };
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const colLetter = (i: number) => { let s = ''; i += 1; while (i > 0) { s = String.fromCharCode(65 + ((i - 1) % 26)) + s; i = Math.floor((i - 1) / 26); } return s; };
  const writeMinimalXlsxForPlugin = (sheets: Array<{ name: string; rows: string[][] }>): Buffer => {
    const shared: string[] = [];
    const si = (v: string) => { const i = shared.indexOf(v); if (i >= 0) return i; shared.push(v); return shared.length - 1; };
    const files = new Map<string, string>();
    files.set('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`);
    files.set('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
    files.set('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`);
    files.set('xl/_rels/workbook.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`);
    files.set('xl/sharedStrings.xml', `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${shared.map((s) => `<si><t>${esc(s)}</t></si>`).join('')}</sst>`);
    sheets.forEach((sheet, i) => {
      const rowsXml = sheet.rows.map((cells, ri) => `<row r="${ri + 1}">${cells.map((v, ci) => v === '' ? '' : `<c r="${colLetter(ci)}${ri + 1}" t="s"><v>${si(String(v))}</v></c>`).join('')}</row>`).join('');
      files.set(`xl/worksheets/sheet${i + 1}.xml`, `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`);
    });
    const chunks: Buffer[] = []; const central: Buffer[] = []; let offset = 0;
    for (const [name, content] of files) {
      const data = Buffer.from(content, 'utf8'); const nameBytes = Buffer.from(name, 'utf8');
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(crc32(data), 14);
      local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(nameBytes.length, 26);
      chunks.push(local, nameBytes, data);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt32LE(crc32(data), 16);
      cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
      cd.writeUInt16LE(nameBytes.length, 28); cd.writeUInt32LE(offset, 42);
      central.push(cd, nameBytes);
      offset += 30 + nameBytes.length + data.length;
    }
    const centralBuf = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.size, 8);
    eocd.writeUInt16LE(files.size, 10); eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...chunks, centralBuf, eocd]);
  };
  return { writeMinimalXlsxForPlugin };
}

test('T1 物化：FUTURE_DATE 产出可解析的 TODAY() 逻辑（不再降级 LOGIC_NOT_STRUCTURED）', () => {
  const manifest = parseCoverageManifest(manifestOf([
    anchor({ anchorId: 'U-FUT', source: 'UNIVERSAL', pattern: { kind: 'FUTURE_DATE', field: 'AE.AE_STARTAT' } }),
  ]));
  const { rules } = materializeUniversalRules(manifest);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].logic, 'AE.AE_STARTAT > TODAY()');
  const parsed = parseLogic(rules[0].logic);
  assert.equal(parsed.status, 'structured', '物化逻辑必须可结构化解析');
  assert.deepEqual(parsed.fields, ['AE.AE_STARTAT'], 'TODAY() 不误判为规则外字段');
});

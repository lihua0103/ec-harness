/** A01-02 r8：DATE_WINDOW 严格全键物化与对账回归（coverage 模块窗口语义）。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCoverageManifest, materializeUniversalRules, reconcileCoverage, pageRulesFromSections,
  formatDateWindow, parseDateWindow, sameDateWindow,
  COVERAGE_GUARDRAIL_RATIO, COVERAGE_MAX_RATIO, INPUT_COVERAGE_MIN_RATIO,
  type CoverageManifest, type DateWindowSpec,
} from '../src/coverage.js';

const WIN = { start: 'LB.LBDAT', end: 'LB.LBENDAT', min: 0, max: 42, minInclusive: true, maxInclusive: false };
const winAnchor = (anchorId: string, patternOver: Record<string, unknown> = {}, anchorOver: Record<string, unknown> = {}) => ({
  anchorId, page: 'EditChecks', source: 'UNIVERSAL', ref: `R-${anchorId}`, title: `窗口 ${anchorId}`,
  pattern: { kind: 'DATE_WINDOW', ...WIN, ...patternOver }, ...anchorOver,
});
const manifestOf = (anchors: unknown[]): CoverageManifest => parseCoverageManifest({ schemaVersion: 1, kind: 'dvp-coverage-manifest', anchors });
const throwsInvalid = (fn: () => unknown, re: RegExp) => {
  assert.throws(fn, (e: unknown) => e instanceof Error && 'code' in e && (e as { code: string }).code === 'COVERAGE_MANIFEST_INVALID'
    && re.test((e as Error).message), `应 COVERAGE_MANIFEST_INVALID 且匹配 ${re}`);
};
const pageAnchors = (page: string, count: number, prefix: string) =>
  Array.from({ length: count }, (_, i) => ({ anchorId: `${prefix}-${i + 1}`, page, source: 'ALS', ref: `${prefix}-R-${i + 1}`, title: `${page} ${i + 1}` }));

test('DATE_WINDOW 严格全键：六键缺一、非显式布尔、非安全整数、空区间、同字段、多余 operator/单字段、visits 均拒', () => {
  for (const key of ['start', 'end', 'min', 'max', 'minInclusive', 'maxInclusive'] as const) {
    const over: Record<string, unknown> = { ...WIN, [key]: undefined };
    throwsInvalid(() => parseCoverageManifest({ schemaVersion: 1, kind: 'dvp-coverage-manifest', anchors: [winAnchor('A', over)] }), new RegExp(`缺少 ${key}`));
  }
  throwsInvalid(() => manifestOf([winAnchor('A', { minInclusive: 1 })]), /pattern\.minInclusive 必须是布尔/);
  throwsInvalid(() => manifestOf([winAnchor('A', { maxInclusive: 'yes' })]), /pattern\.maxInclusive 必须是布尔/);
  throwsInvalid(() => manifestOf([winAnchor('A', { min: 1.5 })]), /min 必须是安全整数/);
  throwsInvalid(() => manifestOf([winAnchor('A', { max: 2 ** 53 })]), /max 必须是安全整数/);
  throwsInvalid(() => manifestOf([winAnchor('A', { min: 10, max: 1 })]), /min 大于 max/);
  throwsInvalid(() => manifestOf([winAnchor('A', { min: 7, max: 7, minInclusive: false, maxInclusive: false })]), /开区间为空/);
  throwsInvalid(() => manifestOf([winAnchor('A', { start: 'LB.LBDAT', end: 'LB.LBDAT' })]), /不得为同一字段/);
  throwsInvalid(() => manifestOf([winAnchor('A', { operator: '<=' })]), /不接受 operator/);
  throwsInvalid(() => manifestOf([winAnchor('A', { field: 'LB.LBDAT' })]), /不接受 field/);
  throwsInvalid(() => manifestOf([winAnchor('A', { secondField: 'LB.LBENDAT' })]), /不接受 secondField/);
  throwsInvalid(() => manifestOf([winAnchor('A', { visits: '  ' })]), /visits 若提供必须非空/);
  throwsInvalid(() => manifestOf([{ anchorId: 'M', page: 'EditChecks', source: 'UNIVERSAL', ref: 'RM', title: 'x', pattern: { kind: 'MISSING_REQUIRED', field: 'AE.AE_SERIOUS', visits: 'V1' } }]), /visits 仅 DATE_WINDOW 支持/);
  // 合法全键 + visits 通过；闭形清单拒 counts/note。
  const ok = manifestOf([winAnchor('A', { visits: 'V1;V2' })]);
  assert.equal(ok.anchors[0]!.pattern!.visits, 'V1;V2');
  for (const extra of ['counts', 'note']) {
    throwsInvalid(() => parseCoverageManifest({ schemaVersion: 1, kind: 'dvp-coverage-manifest', anchors: [winAnchor('A')], [extra]: {} }), new RegExp(`未识别键：${extra}`));
  }
});

test('T1 物化 DATE_WINDOW：双守卫+越界 OR 完整逻辑、visits 透传真值、target/related 完整引用；其他 pattern 不放宽', () => {
  const spec: DateWindowSpec = { start: 'LB.LBDAT', end: 'LB.LBENDAT', min: 0, max: 42, minInclusive: true, maxInclusive: false };
  const m = manifestOf([
    winAnchor('W1', { visits: 'V2;V5' }),
    { anchorId: 'U2', page: 'EditChecks', source: 'UNIVERSAL', ref: 'RU2', title: 'x', pattern: { kind: 'DATE_ORDER', field: 'AE.AE_STARTAT', secondField: 'AE.AE_ENDAT' } },
  ]);
  const { rules, unmaterialized } = materializeUniversalRules(m);
  assert.deepEqual(unmaterialized, []);
  const rule = rules.find((r) => r.anchorRef === 'W1')!;
  assert.equal(rule.logic, 'LB.LBDAT is not missing and LB.LBENDAT is not missing and (DateDiffDays(LB.LBENDAT, LB.LBDAT) < 0 or DateDiffDays(LB.LBENDAT, LB.LBDAT) >= 42)');
  assert.equal(rule.visits, 'V2;V5', 'visits 取锚点声明真值，不留空');
  assert.equal(rule.targetField, 'LB.LBDAT');
  assert.deepEqual(rule.relatedFields, ['LB.LBENDAT']);
  assert.equal(rule.queryType, 'Range');
  assert.equal(rule.id, 'U-W1');
  const dateOrder = rules.find((r) => r.anchorRef === 'U2')!;
  assert.equal(dateOrder.logic, 'AE.AE_STARTAT > AE.AE_ENDAT', '既有 DATE_ORDER 物化口径不变');
  assert.equal(dateOrder.visits, '', '无 visits 声明的既有 pattern 不受影响');
  // 含端点映射：两端含=严格违规 </>；解析器往返一致。
  assert.equal(formatDateWindow({ ...spec, minInclusive: false, maxInclusive: true }),
    'LB.LBDAT is not missing and LB.LBENDAT is not missing and (DateDiffDays(LB.LBENDAT, LB.LBDAT) <= 0 or DateDiffDays(LB.LBENDAT, LB.LBDAT) > 42)');
});

test('窗口解析器：往返一致；少守卫、旧形态守卫、乱串返回 null；错向自洽可解析但窗口判不一致；错界判不一致', () => {
  const spec: DateWindowSpec = { ...WIN };
  assert.ok(sameDateWindow(parseDateWindow(formatDateWindow(spec))!, spec));
  assert.equal(parseDateWindow('DateDiffDays(LB.LBENDAT, LB.LBDAT) < 0 or DateDiffDays(LB.LBENDAT, LB.LBDAT) >= 42'), null, '无守卫不可解析');
  assert.equal(parseDateWindow('LB.LBDAT is not missing and (DateDiffDays(LB.LBENDAT, LB.LBDAT) < 0 or DateDiffDays(LB.LBENDAT, LB.LBDAT) >= 42)'), null, '单守卫不可解析');
  assert.equal(parseDateWindow('NOT (LB.LBDAT is missing OR LB.LBENDAT is missing) AND (DateDiffDays(LB.LBENDAT,LB.LBDAT) < 0 OR DateDiffDays(LB.LBENDAT,LB.LBDAT) >= 42)'), null, '旧形态守卫不识别');
  assert.equal(parseDateWindow('自由文本窗口'), null);
  const swapped = parseDateWindow(formatDateWindow({ ...spec, start: spec.end, end: spec.start }))!;
  assert.ok(swapped, '参数与守卫一致换序的规则自洽可解析');
  assert.ok(!sameDateWindow(swapped, spec), '错向窗口与锚点规范必须判不一致');
  const wrongBound = parseDateWindow(formatDateWindow({ ...spec, max: 43 }))!;
  assert.ok(!sameDateWindow(wrongBound, spec), '错界必须判不一致');
  assert.ok(!sameDateWindow({ ...spec }, { ...spec, minInclusive: false }), '端点开闭不同必须判不一致');
});

test('对账不只比 ref：窗口缺失/错向/少守卫/错界一条即拒；正确窗口 PASS；pageRulesFromSections 透传 logic', () => {
  const m = manifestOf([winAnchor('W1')]);
  const logic = formatDateWindow({ ...WIN });
  const pass = reconcileCoverage(m, { EditChecks: [{ id: 'EC-1', anchorRef: 'W1', logic }] });
  assert.equal(pass.rows.find((r) => r.page === 'EditChecks')!.guardrail, 'PASS');
  assert.equal(pass.guardrailFail, false);
  const failOf = (row: { id: string; anchorRef?: string; logic?: string }, reason: string) => {
    const result = reconcileCoverage(m, { EditChecks: [row] });
    const r = result.rows.find((x) => x.page === 'EditChecks')!;
    assert.ok(r.reasons!.includes(reason), `${reason} 应在 reasons：${r.reasons}`);
    assert.equal(result.guardrailFail, true, '一条即拒');
  };
  failOf({ id: 'EC-1', anchorRef: 'W1' }, 'COVERAGE_WINDOW_MISSING');
  failOf({ id: 'EC-1', anchorRef: 'W1', logic: '自由文本' }, 'COVERAGE_WINDOW_MISSING');
  failOf({ id: 'EC-1', anchorRef: 'W1', logic: 'NOT (LB.LBDAT is missing OR LB.LBENDAT is missing) AND (LB.LBENDAT > LB.LBDAT)' }, 'COVERAGE_WINDOW_MISSING');
  failOf({ id: 'EC-1', anchorRef: 'W1', logic: formatDateWindow({ ...WIN, max: 43 }) }, 'COVERAGE_WINDOW_MISMATCH');
  failOf({ id: 'EC-1', anchorRef: 'W1', logic: formatDateWindow({ ...WIN, minInclusive: false, maxInclusive: true }) }, 'COVERAGE_WINDOW_MISMATCH');
  failOf({ id: 'EC-1', anchorRef: 'W1', logic: formatDateWindow({ ...WIN, start: WIN.end, end: WIN.start }) }, 'COVERAGE_WINDOW_MISMATCH');
  const sections = { crossField: [{ id: 'EC-1', anchorRef: 'W1', logic, changeMark: null, visits: '', formName: '', targetField: WIN.start, relatedFields: [WIN.end], queryType: 'Range', discrepancyText: 'x', issues: [] as string[] }] };
  assert.deepEqual(pageRulesFromSections(sections).EditChecks, [{ id: 'EC-1', anchorRef: 'W1', logic }]);
  // 非窗口锚点不带 logic 的既有调用不受影响。
  const legacy = reconcileCoverage(manifestOf([{ anchorId: 'P1', page: 'EditChecks', source: 'ALS', ref: 'RP1', title: 'x' }]), { EditChecks: [{ id: 'RP1' }] });
  assert.equal(legacy.rows.find((r) => r.page === 'EditChecks')!.guardrail, 'PASS');
});

test('字段级页有适用锚点缺一即拒（不靠比例）；规则页仍按 0.95 比例；NA 带原因与可核计数；缺省阈值不变', () => {
  const fec = manifestOf(pageAnchors('FieldEditChecks', 20, 'F'));
  const written = pageAnchors('FieldEditChecks', 20, 'F').slice(0, 19).map((a) => ({ id: (a as { ref: string }).ref }));
  const short = reconcileCoverage(fec, { FieldEditChecks: written });
  const shortRow = short.rows.find((r) => r.page === 'FieldEditChecks')!;
  assert.ok(shortRow.reasons!.includes('COVERAGE_FIELD_ANCHOR_MISSING'), '19/20=95% 恰过比例仍须缺一即拒');
  assert.equal(shortRow.anchorMissing.length, 1);
  assert.equal(short.guardrailFail, true);
  const full = reconcileCoverage(fec, { FieldEditChecks: pageAnchors('FieldEditChecks', 20, 'F').map((a) => ({ id: (a as { ref: string }).ref })) });
  assert.equal(full.rows.find((r) => r.page === 'FieldEditChecks')!.guardrail, 'PASS');
  // 规则页不套缺一即拒：EC 19/20 恰过 0.95 仍 PASS（缺省阈值不乱改）。
  const ec = manifestOf(pageAnchors('EditChecks', 20, 'E'));
  const ecRow = reconcileCoverage(ec, { EditChecks: pageAnchors('EditChecks', 20, 'E').slice(0, 19).map((a) => ({ id: (a as { ref: string }).ref })) }).rows.find((r) => r.page === 'EditChecks')!;
  assert.equal(ecRow.guardrail, 'PASS');
  // NA 不假绿：原因码 + 可核计数。
  const na = reconcileCoverage(manifestOf([winAnchor('W1')]), { EditChecks: [{ id: 'EC-1', anchorRef: 'W1', logic: formatDateWindow({ ...WIN }) }] });
  const naRow = na.rows.find((r) => r.page === 'Dynamic')!;
  assert.equal(naRow.guardrail, 'NA');
  assert.deepEqual(naRow.reasons, ['COVERAGE_PAGE_NA_NO_ANCHORS']);
  assert.equal(naRow.anchors, 0); assert.equal(naRow.written, 0); assert.equal(naRow.ratio, null);
  assert.ok(na.notices.some((n) => n.startsWith('COVERAGE_PAGE_NA:Dynamic')), 'NA 页留痕 notice');
  assert.equal(COVERAGE_GUARDRAIL_RATIO, 0.95);
  assert.equal(COVERAGE_MAX_RATIO, 1.5);
  assert.equal(INPUT_COVERAGE_MIN_RATIO, 0.95);
});

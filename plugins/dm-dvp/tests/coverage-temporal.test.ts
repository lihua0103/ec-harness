/** A01-02 r10-C：TEMPORAL 严格闭形清单与物化回归（coverage 模块时间语义）。
 *  范围说明：parseTemporal/sameTemporal 的对账接线（pageRulesFromSections 逻辑附行、窗口级对账）
 *  依赖 time-window.ts 两处缺陷修复（guardSet 未定义 ReferenceError、clockRange 开闭界往返翻转）
 *  后另轮落地，本文件只测不依赖解析器的闭形校验与物化路径。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCoverageManifest, materializeUniversalRules, reconcileCoverage, pageRulesFromSections, type CoverageManifest } from '../src/coverage.js';
import { formatTemporal, type TemporalSpec } from '../src/time-window.js';

const ORDER: TemporalSpec = { kind: 'order', left: 'AE.AESTDT', right: 'AE.AEENDAT', op: '<' };
const UNEQUAL: TemporalSpec = { kind: 'unequal', left: 'LB.LBDAT', right: 'LB.LBLDAT', op: '!=' };
const MIN4 = ['EC.ECENDAT', 'EC.ECENDTM', 'EC.ECSTDAT', 'EC.ECSTTM'];
const CLOCK = { kind: 'clockRange', field: 'VS2.VSTIM', min: 720, max: 1439, minInclusive: true, maxInclusive: true };
const temporalAnchor = (anchorId: string, field: string, temporal: unknown, patternOver: Record<string, unknown> = {}) => ({
  anchorId, page: 'EditChecks', source: 'UNIVERSAL', ref: `R-${anchorId}`, title: `时间 ${anchorId}`,
  pattern: { kind: 'TEMPORAL', field, temporal, ...patternOver },
});
const manifestOf = (anchors: unknown[]): CoverageManifest => parseCoverageManifest({ schemaVersion: 1, kind: 'dvp-coverage-manifest', anchors });
const throwsCode = (fn: () => unknown, code: string, re: RegExp) => {
  assert.throws(fn, (e: unknown) => e instanceof Error && 'code' in e && (e as { code: string }).code === code && re.test((e as Error).message), `应 ${code} 且匹配 ${re}`);
};
const throwsInvalid = (fn: () => unknown, re: RegExp) => throwsCode(fn, 'COVERAGE_MANIFEST_INVALID', re);

test('TEMPORAL 各 kind 严格封闭键：合法载荷通过；未识别键/缺键/op 越枚举/字段重复/同字段/坏界/空窗均拒', () => {
  const ok = manifestOf([temporalAnchor('T1', 'AE.AESTDT', ORDER)]);
  assert.deepEqual(ok.anchors[0]!.pattern!.temporal, ORDER);
  assert.equal(ok.anchors[0]!.pattern!.field, 'AE.AESTDT');

  throwsInvalid(() => manifestOf([temporalAnchor('A', 'AE.AESTDT', { ...ORDER, extra: 1 })]), /未识别键：extra/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'AE.AESTDT', { kind: 'order', left: 'A.X', op: '<' })]), /缺少 right/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'AE.AESTDT', { kind: 'window', left: 'A.X', right: 'B.Y', op: '<' })]), /temporal\.kind 不在时间规范枚举/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'AE.AESTDT', { ...ORDER, op: '<=' })]), /order 的 op 仅允许/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'AE.AESTDT', { ...ORDER, op: '!=' })]), /order 的 op 仅允许/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'AE.AESTDT', { kind: 'unequal', left: 'A.X', right: 'B.Y', op: '<' })]), /unequal 的 op 仅允许/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'AE.AESTDT', { ...ORDER, left: 'AE.AEENDAT' })]), /不得为同一字段/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'AE.AESTDT', { ...ORDER, left: '  ' })]), /必须是非空字段名/);

  throwsInvalid(() => manifestOf([temporalAnchor('A', 'EC.ECENDAT', { kind: 'minuteOrder', fields: MIN4.slice(0, 3), op: '<' })]), /恰好 4 个字段/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'EC.ECENDAT', { kind: 'minuteOrder', fields: [MIN4[0], MIN4[0], MIN4[2], MIN4[3]], op: '>' })]), /fields 不得重复/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'EC.ECENDAT', { kind: 'minuteOrder', fields: MIN4, op: '!=' })]), /minuteOrder 的 op 仅允许/);

  throwsInvalid(() => manifestOf([temporalAnchor('A', 'VS2.VSTIM', { kind: 'minuteWindow', fields: MIN4, min: 0, max: 1.5, minInclusive: true, maxInclusive: true })]), /max 必须是安全整数/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'VS2.VSTIM', { kind: 'minuteWindow', fields: MIN4, min: 30, max: 10, minInclusive: true, maxInclusive: true })]), /min 大于 max/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'VS2.VSTIM', { kind: 'minuteWindow', fields: MIN4, min: 7, max: 7, minInclusive: false, maxInclusive: false })]), /窗口为空/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'VS2.VSTIM', { kind: 'minuteWindow', fields: MIN4, min: 0, max: 120, minInclusive: 1, maxInclusive: true })]), /minInclusive 必须是布尔/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'VS2.VSTIM', { kind: 'clockRange', field: 'VS2.VSTIM', min: 0, max: 10, minInclusive: true, maxInclusive: 'yes' })]), /maxInclusive 必须是布尔/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'VS2.VSTIM', { kind: 'clockRange', field: '', min: 0, max: 10, minInclusive: true, maxInclusive: true })]), /field 必须是非空字段名/);
});

test('TEMPORAL 外层闭形：field 必填且必须落在谓词涉及字段；其余外层语义键拒；temporal 键仅 TEMPORAL；visits 非空或省略；T1 只 EditChecks', () => {
  // 目标不在谓词涉及字段：禁止未验证目标、禁止默认首字段。
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'OTHER.X', ORDER)]), /不在谓词涉及字段中/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'EC.ECSTDATX', { kind: 'minuteWindow', fields: MIN4, min: 0, max: 120, minInclusive: true, maxInclusive: true })]), /不在谓词涉及字段中/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'V.OTHERTM', CLOCK)]), /不在谓词涉及字段中/);
  // 外层禁止键 + temporal 缺失 + 非 TEMPORAL 带 temporal 键。
  for (const outer of [{ secondField: 'B.Y' }, { operator: '<' }, { start: 'A.X' }, { end: 'B.Y' }, { min: 0 }, { minInclusive: true }]) {
    throwsInvalid(() => manifestOf([temporalAnchor('A', 'AE.AESTDT', ORDER, outer)]), /不接受外层/);
  }
  throwsInvalid(() => manifestOf([{ anchorId: 'A', page: 'EditChecks', source: 'UNIVERSAL', ref: 'RA', title: 'x', pattern: { kind: 'TEMPORAL', field: 'AE.AESTDT' } }]), /需要 temporal 规范对象/);
  throwsInvalid(() => manifestOf([{ anchorId: 'A', page: 'EditChecks', source: 'UNIVERSAL', ref: 'RA', title: 'x', pattern: { kind: 'MISSING_REQUIRED', field: 'AE.AE_SERIOUS', temporal: ORDER } }]), /temporal 仅 TEMPORAL 支持/);
  throwsInvalid(() => manifestOf([{ anchorId: 'A', page: 'EditChecks', source: 'UNIVERSAL', ref: 'RA', title: 'x', pattern: { kind: 'TEMPORAL', temporal: ORDER } }]), /pattern\.field 必填/);
  // visits：非空或省略（产品 UN 原字面透传），不得自动 All。
  assert.equal(manifestOf([temporalAnchor('T', 'AE.AESTDT', ORDER, { visits: 'UN' })]).anchors[0]!.pattern!.visits, 'UN');
  assert.equal(manifestOf([temporalAnchor('T', 'AE.AESTDT', ORDER)]).anchors[0]!.pattern!.visits, undefined);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'AE.AESTDT', ORDER, { visits: '  ' })]), /visits 若提供必须非空/);
  // T1 固定模式只生成 EditChecks（既有通用门对 TEMPORAL 生效）。
  throwsInvalid(() => manifestOf([{ anchorId: 'A', page: 'FieldEditChecks', source: 'UNIVERSAL', ref: 'RA', title: 'x', pattern: { kind: 'TEMPORAL', field: 'AE.AESTDT', temporal: ORDER } }]), /T1 固定模式只生成 EditChecks/);
});

test('T1 物化 TEMPORAL：logic 由 formatTemporal 同源生成；target=外层 field（可为非首字段）；related=谓词涉及字段排除目标；visits 透传', () => {
  const { rules, unmaterialized } = materializeUniversalRules(manifestOf([
    temporalAnchor('O1', 'AE.AESTDT', ORDER, { visits: 'V1;V2' }),
    temporalAnchor('U1', 'LB.LBLDAT', UNEQUAL),
    // 目标不为首字段：minuteWindow 受质疑字段取锚日（fields 第 3 位），related 保持其余 3 字段顺序。
    temporalAnchor('MW1', MIN4[2], { kind: 'minuteWindow', fields: MIN4, min: 0, max: 120, minInclusive: true, maxInclusive: true }),
    temporalAnchor('CR1', 'VS2.VSTIM', CLOCK),
  ]));
  assert.deepEqual(unmaterialized, []);
  const o = rules.find((r) => r.anchorRef === 'O1')!;
  assert.equal(o.logic, 'AE.AESTDT is not missing and AE.AEENDAT is not missing and AE.AESTDT < AE.AEENDAT');
  assert.equal(o.queryType, 'Date');
  assert.equal(o.targetField, 'AE.AESTDT');
  assert.deepEqual(o.relatedFields, ['AE.AEENDAT']);
  assert.equal(o.visits, 'V1;V2', 'visits 取锚点声明真值，不留空不自动 All');
  assert.equal(o.id, 'U-O1');

  const u = rules.find((r) => r.anchorRef === 'U1')!;
  assert.equal(u.logic, 'LB.LBDAT is not missing and LB.LBLDAT is not missing and LB.LBDAT != LB.LBLDAT');
  assert.equal(u.queryType, 'Date');
  assert.deepEqual(u.relatedFields, ['LB.LBDAT'], '目标=right 时 related 只剩 left');

  const mw = rules.find((r) => r.anchorRef === 'MW1')!;
  assert.equal(mw.logic, 'EC.ECENDAT is not missing and EC.ECENDTM is not missing and EC.ECSTDAT is not missing and EC.ECSTTM is not missing'
    + ' and (TimeDiffMinutes(EC.ECENDAT, EC.ECENDTM, EC.ECSTDAT, EC.ECSTTM) < 0 or TimeDiffMinutes(EC.ECENDAT, EC.ECENDTM, EC.ECSTDAT, EC.ECSTTM) > 120)', '含界=true 用严格越界比较（与 time-window 契约同约定）');
  assert.equal(mw.queryType, 'Range');
  assert.equal(mw.targetField, MIN4[2], '受质疑字段显式指认，不默认首字段');
  assert.deepEqual(mw.relatedFields, [MIN4[0], MIN4[1], MIN4[3]]);

  const cr = rules.find((r) => r.anchorRef === 'CR1')!;
  assert.equal(cr.logic, 'VS2.VSTIM is not missing and MinuteOfDay(VS2.VSTIM) >= 720 and MinuteOfDay(VS2.VSTIM) <= 1439');
  assert.equal(cr.queryType, 'Range');
  assert.equal(cr.targetField, 'VS2.VSTIM');
  assert.deepEqual(cr.relatedFields, []);
  assert.ok(rules.every((r) => r.issues[0]!.startsWith('UNIVERSAL_TEMPLATE:')), '模板差异文本沿用既有待补口径提示');
  // 含端点映射（医统边界口径）：窗内触发 true→>=/<=，false→严格 >/<
  const c2 = materializeUniversalRules(manifestOf([temporalAnchor('C2', 'VS2.VSTIM', { kind: 'clockRange', field: 'VS2.VSTIM', min: 720, max: 1440, minInclusive: false, maxInclusive: false })])).rules[0]!;
  assert.equal(c2.logic, 'VS2.VSTIM is not missing and MinuteOfDay(VS2.VSTIM) > 720 and MinuteOfDay(VS2.VSTIM) < 1440');
});

test('既有 pattern 兼容不受扰：DATE_ORDER/DATE_WINDOW 物化口径不变，与 TEMPORAL 共存', () => {
  const rules = materializeUniversalRules(manifestOf([
    temporalAnchor('O1', 'AE.AESTDT', ORDER),
    { anchorId: 'D1', page: 'EditChecks', source: 'UNIVERSAL', ref: 'RD1', title: 'x', pattern: { kind: 'DATE_ORDER', field: 'AE.AESTDT', secondField: 'AE.AEENDAT' } },
    { anchorId: 'W1', page: 'EditChecks', source: 'UNIVERSAL', ref: 'RW1', title: 'x', pattern: { kind: 'DATE_WINDOW', start: 'LB.LBDAT', end: 'LB.LBENDAT', min: 0, max: 42, minInclusive: true, maxInclusive: false } },
  ])).rules;
  assert.equal(rules.find((r) => r.anchorRef === 'D1')!.logic, 'AE.AESTDT > AE.AEENDAT', '老 DATE_ORDER 裸比较不变');
  assert.equal(rules.find((r) => r.anchorRef === 'W1')!.logic, 'LB.LBDAT is not missing and LB.LBENDAT is not missing and (DateDiffDays(LB.LBENDAT, LB.LBDAT) < 0 or DateDiffDays(LB.LBENDAT, LB.LBDAT) >= 42)', '老 DATE_WINDOW 不变');
  assert.equal(rules.find((r) => r.anchorRef === 'O1')!.logic, 'AE.AESTDT is not missing and AE.AEENDAT is not missing and AE.AESTDT < AE.AEENDAT');
});

test('clockRange 值域（医统口径）：[0,1440]（1440=24:00 端点）合法，-1/1441 拒；空窗仍拒', () => {
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'VS2.VSTIM', { kind: 'clockRange', field: 'VS2.VSTIM', min: -1, max: 100, minInclusive: true, maxInclusive: true })]), /时刻窗界须在 \[0, 1440\]/);
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'VS2.VSTIM', { kind: 'clockRange', field: 'VS2.VSTIM', min: 0, max: 1441, minInclusive: true, maxInclusive: true })]), /时刻窗界须在 \[0, 1440\]/);
  const ok = manifestOf([temporalAnchor('OK', 'VS2.VSTIM', { kind: 'clockRange', field: 'VS2.VSTIM', min: 0, max: 1440, minInclusive: true, maxInclusive: true })]);
  const okTemporal = ok.anchors[0]!.pattern!.temporal!;
  assert.ok(okTemporal.kind === 'clockRange');
  assert.equal(okTemporal.max, 1440, '24:00 端点 max=1440 合法');
  throwsInvalid(() => manifestOf([temporalAnchor('A', 'VS2.VSTIM', { kind: 'clockRange', field: 'VS2.VSTIM', min: 60, max: 60, minInclusive: false, maxInclusive: false })]), /窗口为空/);
});

test('TEMPORAL 对账带 logic 与访问范围的接线：附行、命中同源 PASS、缺失/错配一条即拒', () => {
  const m = manifestOf([temporalAnchor('T1', 'AE.AESTDT', ORDER, { visits: 'V1;V2' })]);
  const logic = formatTemporal(ORDER);
  const pass = reconcileCoverage(m, { EditChecks: [{ id: 'EC-1', anchorRef: 'T1', logic }] });
  const row = pass.rows.find((r) => r.page === 'EditChecks')!;
  assert.equal(row.guardrail, 'PASS');
  assert.equal(pass.guardrailFail, false);
  const failOf = (written: { id: string; anchorRef?: string; logic?: string }, reason: string) => {
    const result = reconcileCoverage(m, { EditChecks: [written] });
    const r = result.rows.find((x) => x.page === 'EditChecks')!;
    assert.ok(r.reasons!.includes(reason), `${reason} 应在 reasons：${r.reasons}`);
    assert.equal(result.guardrailFail, true, '一条即拒');
  };
  failOf({ id: 'EC-1', anchorRef: 'T1' }, 'COVERAGE_WINDOW_MISSING');
  failOf({ id: 'EC-1', anchorRef: 'T1', logic: '自由文本' }, 'COVERAGE_WINDOW_MISSING');
  failOf({ id: 'EC-1', anchorRef: 'T1', logic: formatTemporal({ kind: 'order', left: 'LB.LBDAT', right: 'LB.LBENDAT', op: '<' }) }, 'COVERAGE_WINDOW_MISMATCH');
  failOf({ id: 'EC-1', anchorRef: 'T1', logic: formatTemporal(UNEQUAL) }, 'COVERAGE_WINDOW_MISMATCH');
  // pageRulesFromSections 对 TEMPORAL logic 附行（对账带 logic 与访问范围 visits 由规则行 IR 透传）。
  const sections = { crossField: [{ id: 'EC-1', anchorRef: 'T1', logic, changeMark: null, visits: 'V1;V2', formName: '', targetField: 'AE.AESTDT', relatedFields: ['AE.AEENDAT'], queryType: 'Date', discrepancyText: 'x', issues: [] as string[] }] };
  assert.deepEqual(pageRulesFromSections(sections).EditChecks, [{ id: 'EC-1', anchorRef: 'T1', logic }]);
});

/** 对账与基准内核合同：same/declared/not-collected/mismatch 四态、字段级 diffs、
 *  10 维基准（D1–D10，阈值两侧用例）、Matrix＋参考 ALS 无裁决 → 对账全 same（P0 合同）。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile } from '../src/kernel/reconcile.ts';
import { benchmark, BENCHMARK_DIMENSIONS } from '../src/kernel/benchmark.ts';
import { compile } from '../src/kernel/compile.ts';
import { K3_NOTE_PREFIX } from '../src/kernel/conventions.ts';
import type { BuildSpec, FieldSpec, FormSpec } from '../src/model/build-spec.ts';
import type { MatrixRow } from '../src/model/matrix.ts';

const field = (oid: string, overrides: Partial<FieldSpec> = {}): FieldSpec => ({
  oid, variableOid: oid, preText: '', sasLabel: '', headerText: '', helpText: '', controlType: 'Text', dataFormat: '', ...overrides,
});
const form = (oid: string, fields: FieldSpec[]): FormSpec => ({ oid, name: oid, active: true, fields });

function spec(forms: FormSpec[]): BuildSpec {
  return {
    project: 'DEMO', draftName: '', logicMode: 'draft', edcFamily: 'rave',
    forms, folders: [], matrices: [], dictionaries: [],
    draftMeta: { draftVersion: '1', draftDate: '', logic: { checks: [], derivations: [], customFunctions: [], coderTerms: [], labMappings: [], emailAlerts: [] }, formVisitCounts: {} },
  };
}

test('reconcile: same, declared and mismatch statuses with field-level diffs', () => {
  const expected = spec([
    form('AE', [field('AETERM', { preText: 'term' }), field('AESEV', { controlType: 'DropDown' })]),
    form('DM', [field('DMAGE')]),
  ]);
  const actual = spec([
    form('AE', [field('AETERM', { preText: 'term' }), field('AESEV', { controlType: 'Text' })]),
    form('EX', [field('EXDOSE')]),
  ]);
  const result = reconcile(expected, actual, { AE: 2, DM: 3, EX: 4 });
  assert.equal(result.rows, 3);
  assert.equal(result.same, 0);
  const ae = result.rowsDetail.find((row) => row.oid === 'AE')!;
  assert.equal(ae.status, 'mismatch');
  assert.equal(ae.row, 2);
  assert.ok(ae.diffs.some((diff) => diff.path === 'fields.AESEV.controlType' && diff.expected === 'DropDown' && diff.actual === 'Text'));
  const dm = result.rowsDetail.find((row) => row.oid === 'DM')!;
  assert.equal(dm.status, 'declared');
  const ex = result.rowsDetail.find((row) => row.oid === 'EX')!;
  assert.equal(ex.status, 'mismatch');
  assert.deepEqual(ex.diffs, [{ path: 'form', expected: 'absent', actual: 'undeclared' }]);
});

test('reconcile: identical forms count as same; both empty fails closed', () => {
  const specA = spec([form('AE', [field('AETERM')])]);
  const result = reconcile(specA, spec([form('AE', [field('AETERM')])]));
  assert.deepEqual({ rows: result.rows, same: result.same, declared: result.declared, mismatch: result.mismatch }, { rows: 1, same: 1, declared: 0, mismatch: 0 });
  assert.throws(() => reconcile(spec([]), spec([])), /RECONCILE_EMPTY/);
});

test('reconcile: rows with drop_rows rulings are declared-not-collected, not mismatch (D)', () => {
  const actual = spec([form('AE', [field('AETERM')]), form('VS', [field('VSDAT')])]);
  const expected = spec([form('VS', [field('VSDAT')])]);
  const result = reconcile(expected, actual, { AE: 2, VS: 3 }, { droppedRows: new Set([2]) });
  const ae = result.rowsDetail.find((row) => row.oid === 'AE')!;
  assert.equal(ae.status, 'not-collected');
  assert.equal(ae.row, 2);
  assert.deepEqual(ae.diffs, [{ path: 'form', expected: 'declared-not-collected', actual: 'present-in-als' }]);
  assert.deepEqual({ rows: result.rows, declared: result.declared, mismatch: result.mismatch }, { rows: 2, declared: 1, mismatch: 0 });
  // 对照：同一情形若无裁决仍是 mismatch。
  const strict = reconcile(spec([form('VS', [field('VSDAT')])]), spec([form('AE', [field('AETERM')]), form('VS', [field('VSDAT')])]), { AE: 2, VS: 3 });
  assert.equal(strict.rowsDetail.find((row) => row.oid === 'AE')!.status, 'mismatch');
});

test('reconcile: matrix + reference ALS without rulings reconciles all rows same (default M)', () => {
  const als = spec([
    form('AE', [field('AETERM', { preText: 'term' }), field('AESEV', { controlType: 'DropDown', dictionary: 'YESNO' })]),
    form('DM', [field('DMAGE')]),
  ]);
  const matrixRows: MatrixRow[] = [
    { row: 2, formName: 'Adverse Event', formOid: 'AE', comments: '', visits: ['Screening'] },
    { row: 3, formName: 'Demography', formOid: 'DM', comments: '', visits: ['Screening'] },
  ];
  const expected = compile(matrixRows, [], als, { project: als.project, logicMode: als.logicMode, edcFamily: 'rave', draftVersion: '1', date: '2026-12-16' });
  const result = reconcile(expected, als, { AE: 2, DM: 3 });
  assert.deepEqual({ rows: result.rows, same: result.same, declared: result.declared, mismatch: result.mismatch }, { rows: 2, same: 2, declared: 0, mismatch: 0 });
});

test('reconcile: every Matrix row gets a record; dropped row absent everywhere is not-collected (e)', () => {
  const actual = spec([form('VS', [field('VSDAT')]), form('DM', [field('DMAGE')])]);
  const matrixRows: MatrixRow[] = [
    { row: 2, formName: 'Adverse Event', formOid: 'AE', comments: '', visits: [] },
    { row: 3, formName: 'Vital Signs', formOid: 'VS', comments: '', visits: [] },
    { row: 4, formName: 'Demography', formOid: 'DM', comments: '', visits: [] },
  ];
  const expected = compile(
    matrixRows,
    [{ row: 2, oid: 'AE', kind: 'M', ops: [{ op: 'drop_rows', rows: [2] }] }],
    actual,
    { project: 'DEMO', logicMode: 'draft', edcFamily: 'rave', date: '2026-12-16' },
  );
  const result = reconcile(expected, actual, { AE: 2, VS: 3, DM: 4 }, { droppedRows: new Set([2]) });
  // 对账必须每个 Matrix 行一条记录：rows = 行数；第 2 行被裁决不收集 → not-collected 计入 declared。
  assert.equal(result.rows, 3);
  const ae = result.rowsDetail.find((row) => row.row === 2)!;
  assert.equal(ae.status, 'not-collected');
  assert.equal(ae.oid, 'AE');
  assert.deepEqual({ same: result.same, declared: result.declared, mismatch: result.mismatch }, { same: 2, declared: 1, mismatch: 0 });
});

/** 基准框架测试（与维度表内容无关的不变量；阈值两侧用例在 benchmark-dimensions.test.ts）。 */
const baseSpec = (): BuildSpec => spec([form('AE', [field('AETERM', { preText: 'x', sasLabel: 'x' })])]);

test('benchmark: dimension table drives output; table-independent invariants hold', () => {
  // 表不变量：非空、id 非空且唯一、每维带 K 编号与 describe 函数。
  assert.ok(BENCHMARK_DIMENSIONS.length > 0);
  const ids = BENCHMARK_DIMENSIONS.map((dimension) => dimension.id);
  assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0));
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(BENCHMARK_DIMENSIONS.every((dimension) => typeof dimension.convention === 'string' && dimension.convention.length > 0));
  assert.ok(BENCHMARK_DIMENSIONS.every((dimension) => typeof dimension.describe === 'function'));
  // 最小 spec：每维 describe 返回字符串；输出与表同长同序。
  const minimal = spec([]);
  for (const dimension of BENCHMARK_DIMENSIONS) {
    assert.equal(typeof dimension.describe(minimal), 'string', dimension.id);
  }
  const result = benchmark(baseSpec(), structuredClone(baseSpec()));
  assert.equal(result.dimensions.length, BENCHMARK_DIMENSIONS.length);
  assert.deepEqual(result.dimensions.map((dimension) => dimension.id), [...BENCHMARK_DIMENSIONS.map((dimension) => dimension.id)]);
  assert.equal(result.consistencyRate, 1);
  assert.deepEqual(result.residuals, []);
});

test('benchmark residuals list exactly the dims whose describe(a) !== describe(b); rate matches', () => {
  // 与维度表无关：两份 spec 在 logicMode 与 draftName 上确有差异，期望不一致集合由测试内
  // 逐维自行调用 describe(a)/describe(b) 求出，不依赖任何具体维度语义。
  const a = baseSpec();
  const b = { ...structuredClone(baseSpec()), logicMode: 'full' as const, draftName: 'DEV_X_V0.1_15Dec2026' };
  const result = benchmark(a, b);
  const expected = BENCHMARK_DIMENSIONS.filter((dimension) => dimension.describe(a) !== dimension.describe(b));
  assert.ok(expected.length > 0, '两份 spec 应至少造成一维不一致');
  assert.deepEqual(
    result.residuals.map((residual) => residual.id),
    expected.map((dimension) => dimension.id),
  );
  for (const residual of result.residuals) {
    const dimension = BENCHMARK_DIMENSIONS.find((entry) => entry.id === residual.id)!;
    assert.equal(residual.convention, dimension.convention);
    assert.equal(residual.a, dimension.describe(a));
    assert.equal(residual.b, dimension.describe(b));
    assert.notEqual(residual.a, residual.b);
  }
  assert.equal(result.dimensions.length, BENCHMARK_DIMENSIONS.length);
  const n = result.dimensions.length;
  assert.equal(result.consistencyRate, Number(((n - expected.length) / n).toFixed(4)));
});

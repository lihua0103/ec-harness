// R8 生成侧回退整改回归（全部合成夹具，不指向任何真实项目）：
// 1) templateMapping.generatedSheet 必须等于实际生成页名（R7 错映 Edit Checks Rave→Field Edit Checks 阻断）；
// 2) 列角色冲突守卫：显式位置 map 把 11 列生成布局套到 10 列 ALS 母本（R7 FEC H/I/J 错位、QNC 未落盘）阻断；
// 3) FEC 布尔列按实际表头位置正确落位（H=Is Required / I=Query Future Date / J=损坏列头 Query Nok=QNC）；
// 4) 防缩水：按 ALS 独立计数拒绝覆盖清单锚点明显缩水（331/331 恒等自证无效），写簿同口径阻断；
// 5) deriveAlsInputExpectation 从合成 ALS 工作簿独立计数 active 表单/字段/检查/派生。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { writeDvpWorkbook } from '../src/write.js';
import { workbookSheetRowValues } from '../src/template-xlsx.js';
import { DvpError } from '../src/parse.js';
import {
  checkCoverageAgainstInputExpectation, parseCoverageManifest, type CoverageAnchor, type CoveragePage,
} from '../src/coverage.js';
import { deriveAlsInputExpectation } from '../src/inputs.js';
import { makeWorkbook } from './fixtures/make-xlsx.js';

function buildFieldMother(sheetName: string, headers: readonly string[]): Buffer {
  const esc = (s: string): string => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const lastCol = String.fromCharCode(64 + headers.length);
  const headerCells = headers
    .map((h, i) => `<c r="${String.fromCharCode(65 + i)}1" s="1" t="inlineStr"><is><t xml:space="preserve">${esc(h)}</t></is></c>`)
    .join('');
  const skeletonCells = Array.from({ length: headers.length }, (_, i) => `<c r="${String.fromCharCode(65 + i)}2" s="1"/>`).join('');
  const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + `<dimension ref="A1:${lastCol}2"/><sheetData>`
    + `<row r="1" ht="20" customHeight="1">${headerCells}</row>`
    + `<row r="2" ht="30" customHeight="1">${skeletonCells}</row>`
    + '</sheetData></worksheet>';
  const files: Record<string, Uint8Array> = {
    'xl/workbook.xml': Buffer.from(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + `<sheets><sheet name="${esc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': Buffer.from(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': Buffer.from(sheet),
  };
  return Buffer.from(zipSync(files, { mtime: new Date('2020-01-01T00:00:00Z') }));
}

const ALS_HEADERS_DAMAGED = [
  'Add/Delete/Update\n (applicable for database amendment)', 'FormOID', 'Form Name', 'FieldOID', 'PreText',
  'ControlType', 'DataFormat', 'Is\nRequired\n(True/False)', 'Query\nFuture\nDate\n(True / False)',
  'Query\nNok;156a4g0e21h\n(True / False)',
];

function fieldRow(oid: string, qnc: boolean | null): Record<string, unknown> {
  return {
    formOid: 'AE', formName: 'Adverse Event', fieldOid: oid, preText: 'End Date',
    controlType: 'Text', dataFormat: '$10', isLog: false, isRequired: true,
    queryFutureDate: false, queryNonConformance: qnc,
  };
}

function withTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'dm-dvp-r8-'));
}

test('R8 模板映射：generatedSheet 必须等于实际生成页名；R7 错映（Edit Checks Rave→Field Edit Checks）与缺失映射阻断', () => {
  const dir = withTempDir();
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildFieldMother('Edit Checks Rave', ALS_HEADERS_DAMAGED));
    const rows = [fieldRow('AETERM', true), fieldRow('AEDECOD', false)];
    const doc = (mapping: Record<string, unknown>[]) => JSON.stringify({
      template: {
        templatePath: 'mother.xlsx', fieldLevelSheetName: 'Edit Checks Rave', fieldLevelLayout: 'als',
        templateMapping: mapping,
      },
      fieldLevel: rows,
    });
    const wrong = [{ templateSheet: 'Edit Checks Rave', generatedSheet: 'Field Edit Checks' }];
    for (const preview of [true, false]) {
      assert.throws(
        () => writeDvpWorkbook(dir, 'wrong.xlsx', doc(wrong), { preview }),
        (e: unknown) => e instanceof DvpError && e.code === 'TEMPLATE_MAPPING_INVALID'
          && /Field Edit Checks/.test(e.message) && /Edit Checks Rave/.test(e.message),
        `generatedSheet 与 fieldLevelSheetName 不一致必须阻断 preview=${String(preview)}`,
      );
    }
    assert.equal(existsSync(join(dir, 'wrong.xlsx')), false, '阻断发生在落盘前，零产物');

    // 映射缺失：字段级页有数据行但 templateMapping 未覆盖该页 → 同样阻断。
    assert.throws(
      () => writeDvpWorkbook(dir, 'missing-map.xlsx', JSON.stringify({
        template: { templatePath: 'mother.xlsx', fieldLevelSheetName: 'Edit Checks Rave', fieldLevelLayout: 'als', templateMapping: [{ templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks' }] },
        fieldLevel: rows,
      })),
      (e: unknown) => e instanceof DvpError && e.code === 'TEMPLATE_MAPPING_INVALID',
      '缺页映射必须阻断',
    );
    // 同名页自映射才放行（不再指向 Field Edit Checks）。
    const ok = writeDvpWorkbook(dir, 'self-map.xlsx', doc([{ templateSheet: 'Edit Checks Rave', generatedSheet: 'Edit Checks Rave' }]));
    assert.equal(ok.template?.receipts[0]?.status, 'TRANSPLANTED', '同名自映射应成功移植');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8 模板列角色冲突：11 列生成布局 + 位置 map 0..9 套 10 列 ALS 母本（R7 H/I/J 错位/QNC 丢失）阻断', () => {
  const dir = withTempDir();
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildFieldMother('Edit Checks Rave', ALS_HEADERS_DAMAGED));
    const rows = [fieldRow('AETERM', true), fieldRow('AEDECOD', false)];
    const positionalMap = { '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9 };
    const bad = JSON.stringify({
      template: {
        templatePath: 'mother.xlsx', fieldLevelSheetName: 'Edit Checks Rave',
        templateMapping: [{ templateSheet: 'Edit Checks Rave', generatedSheet: 'Edit Checks Rave', map: positionalMap }],
      },
      fieldLevel: rows,
    });
    for (const preview of [true, false]) {
      assert.throws(
        () => writeDvpWorkbook(dir, 'bad-map.xlsx', bad, { preview }),
        (e: unknown) => e instanceof DvpError && e.code === 'TEMPLATE_MAPPING_CONFLICT'
          && /IsLog|Is Required/.test(e.message) && /Query/.test(e.message),
        `列角色错位必须阻断 preview=${String(preview)}`,
      );
    }
    assert.equal(existsSync(join(dir, 'bad-map.xlsx')), false, '列角色冲突零产物');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8 FEC 布尔列落位：10 列 ALS 布局（无 map 自动对齐）与 11 列默认布局（正确 map）H/I/J 均正确', () => {
  const dir = withTempDir();
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildFieldMother('Edit Checks Rave', ALS_HEADERS_DAMAGED));
    const rows = [fieldRow('AETERM', true), fieldRow('AEDECOD', false)];

    // ALS 10 列布局：无 IsLog，自动对齐 + 损坏表头按位回收。
    const alsDoc = JSON.stringify({
      template: {
        templatePath: 'mother.xlsx', fieldLevelSheetName: 'Edit Checks Rave', fieldLevelLayout: 'als',
        templateMapping: [{ templateSheet: 'Edit Checks Rave', generatedSheet: 'Edit Checks Rave' }],
      },
      fieldLevel: rows,
    });
    const alsResult = writeDvpWorkbook(dir, 'als.xlsx', alsDoc);
    const alsReceipt = alsResult.template?.receipts[0];
    assert.equal(alsReceipt?.status, 'TRANSPLANTED');
    assert.equal(alsReceipt?.mappedColumns, 10, '10 列全部落位（含损坏列头 Query Nok→QNC）');
    const alsRows = workbookSheetRowValues(new Uint8Array(readFileSync(join(dir, 'als.xlsx'))), 'Edit Checks Rave');
    assert.equal(alsRows[0].cells.get(9), 'Query\nNok;156a4g0e21h\n(True / False)', '母本损坏表头逐字节保留');
    assert.deepEqual(alsRows.slice(1).map((r) => r.cells.get(7)), ['TRUE', 'TRUE'], 'H=Is Required');
    assert.deepEqual(alsRows.slice(1).map((r) => r.cells.get(8)), ['FALSE', 'FALSE'], 'I=Query Future Date');
    assert.deepEqual(alsRows.slice(1).map((r) => r.cells.get(9)), ['TRUE', 'FALSE'], 'J=Query Non-Conformance');

    // 11 列默认布局（含 IsLog）：正确 map 跳过 IsLog（7→母本无），IsRequired/QFD/QNC 落 H/I/J。
    const defaultMap = { '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '8': 7, '9': 8, '10': 9 };
    const defDoc = JSON.stringify({
      template: {
        templatePath: 'mother.xlsx', fieldLevelSheetName: 'Edit Checks Rave',
        templateMapping: [{ templateSheet: 'Edit Checks Rave', generatedSheet: 'Edit Checks Rave', map: defaultMap }],
      },
      fieldLevel: rows,
    });
    const defResult = writeDvpWorkbook(dir, 'default.xlsx', defDoc);
    assert.equal(defResult.template?.receipts[0]?.status, 'TRANSPLANTED');
    const defRows = workbookSheetRowValues(new Uint8Array(readFileSync(join(dir, 'default.xlsx'))), 'Edit Checks Rave');
    assert.deepEqual(defRows.slice(1).map((r) => r.cells.get(7)), ['TRUE', 'TRUE']);
    assert.deepEqual(defRows.slice(1).map((r) => r.cells.get(8)), ['FALSE', 'FALSE']);
    assert.deepEqual(defRows.slice(1).map((r) => r.cells.get(9)), ['TRUE', 'FALSE']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function anchors(page: CoveragePage, count: number, prefix: string): CoverageAnchor[] {
  return Array.from({ length: count }, (_, i) => ({
    anchorId: `${prefix}-A${i + 1}`, page, source: 'ALS' as const, ref: `${prefix}-R${i + 1}`, title: `synthetic ${prefix} ${i + 1}`,
  }));
}

test('R8 防缩水纯函数：331/331 恒等自证对照 ALS 独立计数（743 字段/909 检查+9 派生）被拒绝，全量放行', () => {
  const expectation = { activeForms: 62, activeFields: 743, activeChecks: 909, activeDerivations: 9 };
  const shrunk = parseCoverageManifest({
    schemaVersion: 1, kind: 'dvp-coverage-manifest',
    anchors: [
      ...anchors('FieldEditChecks', 185, 'FL'), ...anchors('EditChecks', 63, 'EC'),
      ...anchors('ManualReview', 16, 'MR'), ...anchors('Dynamic', 67, 'DY'),
    ],
  });
  const shrunkCheck = checkCoverageAgainstInputExpectation(shrunk, expectation);
  assert.equal(shrunkCheck.ok, false, '331 锚点 vs 743 字段/918 规则明显缩水必须拒绝');
  assert.equal(shrunkCheck.rows[0].guardrail, 'FAIL');
  assert.equal(shrunkCheck.rows[1].guardrail, 'FAIL');
  assert.match(shrunkCheck.detail, /185 \/ 输入预期 743/);
  assert.match(shrunkCheck.detail, /146 \/ 输入预期 918/);

  const full = parseCoverageManifest({
    schemaVersion: 1, kind: 'dvp-coverage-manifest',
    anchors: [
      ...anchors('FieldEditChecks', 743, 'FL'), ...anchors('EditChecks', 437, 'EC'),
      ...anchors('ManualReview', 20, 'MR'), ...anchors('Dynamic', 461, 'DY'),
    ],
  });
  const fullCheck = checkCoverageAgainstInputExpectation(full, expectation);
  assert.equal(fullCheck.ok, true, '全量覆盖应放行');
  assert.equal(fullCheck.rows.every((r) => r.guardrail === 'PASS'), true);

  const boundaryFail = parseCoverageManifest({
    schemaVersion: 1, kind: 'dvp-coverage-manifest',
    anchors: [...anchors('FieldEditChecks', 705, 'FL'), ...anchors('EditChecks', 870, 'EC'), ...anchors('ManualReview', 1, 'MR'), ...anchors('Dynamic', 1, 'DY')],
  });
  assert.equal(checkCoverageAgainstInputExpectation(boundaryFail, expectation).ok, false, '705/743<0.95 拒绝');
  const boundaryPass = parseCoverageManifest({
    schemaVersion: 1, kind: 'dvp-coverage-manifest',
    anchors: [...anchors('FieldEditChecks', 706, 'FL'), ...anchors('EditChecks', 871, 'EC'), ...anchors('ManualReview', 1, 'MR'), ...anchors('Dynamic', 1, 'DY')],
  });
  assert.equal(checkCoverageAgainstInputExpectation(boundaryPass, expectation).ok, true, '恰达 95% 放行（三规则页各自为正）');
  const noExpectation = parseCoverageManifest({ schemaVersion: 1, kind: 'dvp-coverage-manifest', anchors: anchors('FieldEditChecks', 1, 'FL') });
  assert.equal(checkCoverageAgainstInputExpectation(noExpectation, {}).ok, true, '无 ALS 预期时不判（NA）');
});

test('R14 P0-1+P0-4 写簿门禁：ALS 在场无 coverage 一律 COVERAGE_PLAN_REQUIRED（聚合行数 1679 不再放行）；未知 ALS ref 拒绝', () => {
  const dir = withTempDir();
  try {
    // R14 重放形态：744 字段 + 64 MR + 49 MRP + 822 Dynamic（聚合 1679 ≥ 0.95×1661）但不带 coverage → 拒写。
    const expectation = { activeFields: 743, activeChecks: 909, activeDerivations: 9 };
    const fieldRows = Array.from({ length: 744 }, (_, i) => ({
      formOid: 'AE', formName: 'Adverse Event', fieldOid: `FLD${i + 1}`, preText: 'End', controlType: 'Text',
      dataFormat: '$10', isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false, anchorRef: `F-${i + 1}`,
    }));
    const dynamicRows = Array.from({ length: 822 }, (_, i) => ({
      id: `DY-${i + 1}`, formName: 'AE', fieldName: `FLD${i + 1}`, type: 'Dynamic Field', visits: 'All', discrepancyText: 'Position updates per visit.',
    }));
    const r14Doc = JSON.stringify({ fieldLevel: fieldRows, dynamic: dynamicRows });
    for (const preview of [true, false]) {
      assert.throws(
        () => writeDvpWorkbook(dir, 'r14-replay.xlsx', r14Doc, { preview, inputExpectation: expectation }),
        (e: unknown) => e instanceof DvpError && e.code === 'COVERAGE_PLAN_REQUIRED',
        `无 coverage 的 R14 形态必须拒写 preview=${String(preview)}`,
      );
    }
    assert.equal(existsSync(join(dir, 'r14-replay.xlsx')), false, '零产物');
    // 无 ALS 预期（expectation 全 0）时旧路径保留：无 coverage 可写（无 ALS 单测兼容）。
    const noAls = writeDvpWorkbook(dir, 'no-als.xlsx', JSON.stringify({ dynamic: [] }), { inputExpectation: { activeFields: 0 } });
    assert.equal(existsSync(join(dir, 'no-als.xlsx')), true, 'expectation<=0 时旧兜底保留');
    assert.equal(noAls.coverage, undefined);
    // P0-4：未知 ALS ref（ALS id 集在场）→ COVERAGE_ANCHOR_REF_UNKNOWN。
    const badRefManifest = {
      schemaVersion: 1, kind: 'dvp-coverage-manifest',
      anchors: [{ anchorId: 'A1', page: 'EditChecks', source: 'ALS', ref: 'NOT_AN_ALS_CHECK', title: 'x' }],
    };
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad-ref.xlsx', JSON.stringify({ coverage: badRefManifest, crossField: [] }), {
        preview: true,
        inputExpectation: { activeFields: 1, activeChecks: 1, activeDerivations: 0, fieldIds: ['AE.F1'], checkIds: ['CHK_REAL'], derivationIds: [] },
      }),
      (e: unknown) => e instanceof DvpError && e.code === 'COVERAGE_ANCHOR_REF_UNKNOWN' && /NOT_AN_ALS_CHECK/.test(e.message),
    );
    // CR-02：ALS 解析到空 id 集（表头未识别/零 active 行）→ ref 校验 NA 降级，不误报 COVERAGE_ANCHOR_REF_UNKNOWN。
    const naRefManifest = {
      schemaVersion: 1, kind: 'dvp-coverage-manifest',
      anchors: [{ anchorId: 'F-F1', page: 'FieldEditChecks', source: 'ALS', ref: 'AE.FIELD1', title: 'x' }],
    };
    const naFieldRow = {
      formOid: 'AE', formName: 'Adverse Event', fieldOid: 'F1', preText: 'End Date', controlType: 'Text',
      dataFormat: '$10', isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false, anchorRef: 'F-F1',
    };
    const naResult = writeDvpWorkbook(dir, 'na-ref.xlsx', JSON.stringify({ coverage: naRefManifest, fieldLevel: [naFieldRow] }), {
      preview: true,
      inputExpectation: { activeFields: 0, fieldIds: [], checkIds: [], derivationIds: [] },
    });
    assert.equal(naResult.coverage?.guardrailFail, false, '空 ALS id 集时 ref 校验 NA 降级，不误报');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8 防缩水写盘门禁：无清单缩水 COVERAGE_PLAN_REQUIRED；清单缩水 COVERAGE_INPUT_UNDERCOVERAGE；全量放行', () => {
  const dir = withTempDir();
  try {
    const fecRow = (oid: string) => ({
      formOid: 'AE', formName: 'Adverse Event', fieldOid: oid, preText: 'End Date', controlType: 'Text',
      dataFormat: '$10', isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false, anchorRef: `F-${oid}`,
    });
    const coverage = (count: number) => ({
      schemaVersion: 1, kind: 'dvp-coverage-manifest',
      anchors: Array.from({ length: count }, (_, i) => ({
        // anchorId 与 fecRow.anchorRef（`F-${oid}`，oid 形如 F1）对齐；ref 为 ALS 字段形式 id。
        anchorId: `F-F${i + 1}`, page: 'FieldEditChecks', source: 'ALS', ref: `AE.FIELD${i + 1}`, title: `field ${i + 1}`,
      })),
    });
    const expectation = { activeFields: 10 };
    // 无 coverage 且规则数（1）远小于 ALS 预期（10）→ 拒绝。
    assert.throws(
      () => writeDvpWorkbook(dir, 'no-plan.xlsx', JSON.stringify({ fieldLevel: [fecRow('F1')] }), { preview: true, inputExpectation: expectation }),
      (e: unknown) => e instanceof DvpError && e.code === 'COVERAGE_PLAN_REQUIRED',
    );
    // 有 coverage 但清单锚点 1/10（写=锚 1/1 恒等自证）→ 拒绝。
    assert.throws(
      () => writeDvpWorkbook(dir, 'shrunk.xlsx', JSON.stringify({ coverage: coverage(1), fieldLevel: [fecRow('F1')] }), { preview: true, inputExpectation: expectation }),
      (e: unknown) => e instanceof DvpError && e.code === 'COVERAGE_INPUT_UNDERCOVERAGE' && /锚点 1 \/ 输入预期 10/.test(e.message),
    );
    assert.equal(existsSync(join(dir, 'shrunk.xlsx')), false);
    // 全量 10 锚点 + 10 行 → 放行并落盘。
    const fullRows = Array.from({ length: 10 }, (_, i) => fecRow(`F${i + 1}`));
    const ok = writeDvpWorkbook(dir, 'full.xlsx', JSON.stringify({ coverage: coverage(10), fieldLevel: fullRows }), { inputExpectation: expectation });
    assert.equal(ok.coverage?.guardrailFail, false);
    assert.equal(existsSync(join(dir, 'full.xlsx')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R8 ALS 独立计数：从合成 ALS 工作簿读取 Forms/Fields/Checks/Derivations 的 active 行数', async () => {
  const dir = withTempDir();
  try {
    const als = makeWorkbook([
      { name: 'Forms', rows: [['OID', 'DraftFormActive'], ['F1', 'TRUE'], ['F2', 'TRUE'], ['F3', 'FALSE']] },
      { name: 'Fields', rows: [['FormOID', 'FieldOID', 'DraftFieldActive'], ['F1', 'A', 'TRUE'], ['F1', 'B', 'TRUE'], ['F2', 'C', 'TRUE'], ['F2', 'D', 'FALSE']] },
      { name: 'Checks', rows: [['CheckName', 'CheckActive'], ['C1', 'TRUE'], ['C2', 'TRUE'], ['C3', 'FALSE']] },
      { name: 'Derivations', rows: [['DerivationName', 'Active'], ['D1', 'TRUE']] },
    ]);
    writeFileSync(join(dir, 'SYN-ALS.xlsx'), als);
    const expectation = await deriveAlsInputExpectation(dir);
    assert.ok(expectation, '必须从目录内 ALS 工作簿独立计数');
    assert.equal(expectation!.activeForms, 2);
    assert.equal(expectation!.activeFields, 3);
    assert.equal(expectation!.activeChecks, 2);
    assert.equal(expectation!.activeDerivations, 1);
    assert.deepEqual(expectation!.sources, ['SYN-ALS.xlsx']);
    // P0-4：active 真实 id 集（字段=formOid.fieldOid、检查=checkName、派生=derivationName）。
    assert.deepEqual(expectation!.fieldIds, ['F1.A', 'F1.B', 'F2.C']);
    assert.deepEqual(expectation!.checkIds, ['C1', 'C2']);
    assert.deepEqual(expectation!.derivationIds, ['D1']);
    assert.equal(await deriveAlsInputExpectation(withTempDir()), null, '无 ALS 文件返回 null（NA 不阻断）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

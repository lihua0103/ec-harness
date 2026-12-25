// R7 生成侧整改回归（全部合成夹具，不指向任何真实项目）：
// 1) 字段级页母本布尔表头损坏（Query Nok;...(True / False)）自动对齐按位回收，QNC 列不再被清空；
// 2) 模板/生成对象必需编码列（字段级布尔列）整列空 → REQUIRED_COLUMN_ALL_EMPTY 拒绝落盘且可重试；
// 3) ManualReview listing 级正例放行、字段级方案条款型负例阻断；
// 4) Dynamic 术语方向：Subject Status 合法，Participant Status 按 Rave 越枚举阻断。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { writeDvpWorkbook } from '../src/write.js';
import { workbookSheetRowValues } from '../src/template-xlsx.js';
import { DvpError } from '../src/parse.js';

/** 最小合成字段级母本：单页（sheetName），表头行 + 一行骨架数据。 */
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
  'Query\nNok;156a4g0e21h\n(True / False)', 'Test Subject Number ', 'Pass / Fail?', 'DM Comments ', 'DBD Comments',
];

function fieldRow(oid: string, qnc: boolean | null): Record<string, unknown> {
  return {
    formOid: 'AE', formName: 'Adverse Event', fieldOid: oid, preText: 'End Date',
    controlType: 'Text', dataFormat: '$10', isLog: false, isRequired: true,
    queryFutureDate: false, queryNonConformance: qnc,
  };
}

function withTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'dm-dvp-r7-'));
}

test('R7 修复：母本字段级页损坏布尔表头（Query Nok;...(True/False)）按位回收，QNC 列 TRUE/FALSE 不再清空', () => {
  const dir = withTempDir();
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildFieldMother('Field Edit Checks', ALS_HEADERS_DAMAGED.slice(0, 10)));
    const result = writeDvpWorkbook(dir, 'out.xlsx', JSON.stringify({
      template: {
        templatePath: 'mother.xlsx', fieldLevelSheetName: 'Edit Checks Rave', fieldLevelLayout: 'als',
        // 不给 map：走表头语义自动对齐 + 损坏布尔表头按位回收（R6 病例：列 9 曾被静默丢弃）。
        templateMapping: [{ templateSheet: 'Field Edit Checks', generatedSheet: 'Edit Checks Rave' }],
      },
      fieldLevel: [fieldRow('AETERM', true), fieldRow('AEDECOD', false), fieldRow('AEEND', true)],
    }));
    const receipt = result.template?.receipts.find((r) => r.templateSheet === 'Field Edit Checks');
    assert.equal(receipt?.status, 'TRANSPLANTED');
    assert.equal(receipt?.mappedColumns, 10, '母本 10 列（含损坏表头的 Query Non-Conformance）全部落位');
    assert.equal(receipt?.unmappedGeneratedColumns?.some((c) => /Query\s*Non-Conformance/i.test(c)) ?? false, false, 'QNC 列不得记为未映射');

    const rows = workbookSheetRowValues(new Uint8Array(readFileSync(join(dir, 'out.xlsx'))), 'Field Edit Checks');
    assert.equal(rows.length, 4, '表头 + 3 数据行');
    assert.equal(rows[0].cells.get(9), 'Query\nNok;156a4g0e21h\n(True / False)', '母本表头逐字节保留');
    assert.deepEqual(rows.slice(1).map((r) => r.cells.get(9)), ['TRUE', 'FALSE', 'TRUE'], 'QNC 值按行落位');
    // 同页 H/I 布尔列同样完整
    assert.deepEqual(rows.slice(1).map((r) => r.cells.get(7)), ['TRUE', 'TRUE', 'TRUE']);
    assert.deepEqual(rows.slice(1).map((r) => r.cells.get(8)), ['FALSE', 'FALSE', 'FALSE']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R7 阻断：R6 型 QNC 列整列空（模板声明该列却无值/漏映射）→ REQUIRED_COLUMN_ALL_EMPTY 拒绝落盘，补齐可重试', () => {
  const dir = withTempDir();
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildFieldMother('Field Edit Checks', ALS_HEADERS_DAMAGED));
    const document = (rows: Record<string, unknown>[], map?: Record<string, number>): string => JSON.stringify({
      template: {
        templatePath: 'mother.xlsx', fieldLevelSheetName: 'Edit Checks Rave', fieldLevelLayout: 'als',
        templateMapping: [{
          templateSheet: 'Field Edit Checks', generatedSheet: 'Edit Checks Rave',
          ...(map ? { map } : {}),
        }],
      },
      fieldLevel: rows,
    });
    // 显式映射漏掉第 9 列（R6 型丢失）→ 模板列声明了 QNC 却整列空 → 拒绝
    const mapWithoutQnc = { '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8 };
    for (const preview of [true, false]) {
      assert.throws(
        () => writeDvpWorkbook(dir, 'blocked.xlsx', document([fieldRow('AETERM', true), fieldRow('AEDECOD', false)], mapWithoutQnc), { preview }),
        (e: unknown) => e instanceof DvpError && e.code === 'REQUIRED_COLUMN_ALL_EMPTY' && /Query Nok;156a4g0e21h/.test(e.message),
        `漏映射导致整列空必须阻断 preview=${String(preview)}`,
      );
    }
    assert.equal(existsSync(join(dir, 'blocked.xlsx')), false, '拒绝发生在落盘前，零产物');
    // 输入本身缺 QNC 值（模型未填）→ 同样拒绝
    assert.throws(
      () => writeDvpWorkbook(dir, 'blocked2.xlsx', document([fieldRow('AETERM', null), fieldRow('AEDECOD', null)])),
      (e: unknown) => e instanceof DvpError && e.code === 'REQUIRED_COLUMN_ALL_EMPTY',
      '输入整列缺 QNC 必须阻断',
    );
    assert.equal(existsSync(join(dir, 'blocked2.xlsx')), false);
    // 同一目录补齐合法值后重试成功（拒绝不消耗写簿配额）
    const ok = writeDvpWorkbook(dir, 'ok.xlsx', document([fieldRow('AETERM', true), fieldRow('AEDECOD', false)]));
    assert.equal(ok.template?.receipts[0]?.status, 'TRANSPLANTED');
    assert.equal(existsSync(join(dir, 'ok.xlsx')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R7 阻断：非移植生成对象字段级布尔编码列整列空同样拒绝落盘', () => {
  const dir = withTempDir();
  try {
    assert.throws(
      () => writeDvpWorkbook(dir, 'gen-empty.xlsx', JSON.stringify({
        fieldLevel: [fieldRow('AETERM', null), fieldRow('AEDECOD', null)],
      })),
      (e: unknown) => e instanceof DvpError && e.code === 'REQUIRED_COLUMN_ALL_EMPTY',
    );
    assert.equal(existsSync(join(dir, 'gen-empty.xlsx')), false);
    const ok = writeDvpWorkbook(dir, 'gen-ok.xlsx', JSON.stringify({
      fieldLevel: [fieldRow('AETERM', true), fieldRow('AEDECOD', false)],
    }));
    assert.equal(ok.issues.fieldLevel ?? 0, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R7 ManualReview：listing 级正例放行写盘；字段级方案条款型行阻断 RULE_VALIDATION_BLOCKED（preview 同口径）', () => {
  const dir = withTempDir();
  try {
    const listingDoc = JSON.stringify({
      manualReview: [{
        id: 'LISTING_LB_01', visits: 'All', formName: '实验室检查', relatedFields: '实验室检查\nAll field',
        reportDescription: '1.核查异常记录是否重复或与上次 listing 不一致。',
        discrepancyText: '1.异常记录与上次 listing 不一致，请核查。',
        logic: 'Raw data\n按受试者、访视排序',
      }],
    });
    const ok = writeDvpWorkbook(dir, 'listing-ok.xlsx', listingDoc);
    assert.equal(ok.issues.manualReview ?? 0, 0, 'listing 级行不应带诊断');
    assert.equal(existsSync(join(dir, 'listing-ok.xlsx')), true);

    const badDoc = JSON.stringify({
      manualReview: [{
        id: 'MR-001', visits: '全部访视（研究期间）', formName: '不良事件', relatedFields: 'AE.AESER',
        reportDescription: '方案§10.2.2：严重不良事件获知后 24 小时内填写报告表并上报，人工核对一致性。',
        discrepancyText: 'SAE 报告时限与报告表归档需人工核对，请核实。',
      }],
    });
    for (const preview of [true, false]) {
      assert.throws(
        () => writeDvpWorkbook(dir, 'mr-blocked.xlsx', badDoc, { preview }),
        (e: unknown) => e instanceof DvpError && e.code === 'RULE_VALIDATION_BLOCKED'
          && e.message.includes('MANUAL_REVIEW_FIELD_LEVEL_NOT_LISTING:MR-001'),
        `字段级方案条款型 MR 必须阻断 preview=${String(preview)}`,
      );
    }
    assert.equal(existsSync(join(dir, 'mr-blocked.xlsx')), false, '阻断发生在落盘前，零产物');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R7 Dynamic：Subject Status 合法放行写盘；Participant Status 按 Rave 越枚举阻断', () => {
  const dir = withTempDir();
  try {
    const base = { formName: 'VS', fieldName: 'VSPOS', visits: 'All', discrepancyText: 'Status driven display.' };
    const ok = writeDvpWorkbook(dir, 'dyn-ok.xlsx', JSON.stringify({
      dynamic: [{ id: 'DY-S01', ...base, type: 'Subject Status' }],
    }));
    assert.equal(ok.issues.dynamic ?? 0, 0, 'Subject Status 不得产生诊断');
    assert.equal(existsSync(join(dir, 'dyn-ok.xlsx')), true);

    for (const preview of [true, false]) {
      assert.throws(
        () => writeDvpWorkbook(dir, 'dyn-bad.xlsx', JSON.stringify({
          dynamic: [{ id: 'DY-P01', ...base, type: 'Participant Status' }],
        }), { preview }),
        (e: unknown) => e instanceof DvpError && e.code === 'RULE_VALIDATION_BLOCKED'
          && e.message.includes('DYNAMIC_TYPE_UNRECOGNIZED:Participant Status'),
        `Participant Status 不属 Rave 词表应阻断 preview=${String(preview)}`,
      );
    }
    assert.equal(existsSync(join(dir, 'dyn-bad.xlsx')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

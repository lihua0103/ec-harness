/** 母本移植（template-xlsx）验证：母本治理页逐字节保留、数据行克隆骨架逐格沿用 s=、
 *  表头语义自动对齐、显式映射覆盖、页缺失/表头未解析如实回报。不使用任何真实项目数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync, zipSync, strFromU8 } from 'fflate';
import { transplantToTemplate, TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS, TEMPLATE_FIELD_LEVEL_SHEET_CANDIDATES, TransplantError, workbookSheetRowValues, workbookSheetStats, resolveTemplateFieldLevelSheet, templateSheetNames } from '../src/template-xlsx.js';
import { writeDvpWorkbook } from '../src/write.js';
import { DvpError } from '../src/parse.js';
import { InputError } from '../src/input.js';
import { makeWorkbook } from './fixtures/make-xlsx.js';

function ecRow(id: string): Record<string, unknown> {
  return {
    id, changeMark: 'Add/V1.0', visits: 'All',
    formName: 'Adverse Event', targetField: 'AE End Date',
    relatedFields: ['AE Start Date'], queryType: 'Date',
    discrepancyText: 'End date precedes start date.',
    logic: 'fire when AE End Date < AE Start Date',
  };
}

/** 合成数据页 XML（表头 + 骨架行），供多页母本测试复用。 */
const dataPageXml = (rows: readonly string[]): string => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
  + rows.join('') + '</sheetData></worksheet>';

const headerRowXml = (headers: readonly string[]): string =>
  `<row r="1">${headers.map((h, i) => `<c r="${String.fromCharCode(65 + i)}1" s="1" t="inlineStr"><is><t>${h}</t></is></c>`).join('')}</row>`;

const skeletonRowXml = (cols: number): string =>
  `<row r="2">${Array.from({ length: cols }, (_, i) => `<c r="${String.fromCharCode(65 + i)}2" s="2"/>`).join('')}</row>`;

/** 构造一个带样式池与共享串的最小母本：2 页（Field Edit Checks 数据页 + Manual Review 治理页，
 *  表头前有说明行）。每数据页 1 行表头 + 1 行骨架数据（逐列不同 s=）。 */
function buildMother(): Buffer {
  const stylesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<fonts count="3"><font/><font><b/></font><font><i/></font></fonts>'
    + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
    + '<borders count="2"><border/><border><left style="thin"/></border></borders>'
    + '<cellXfs count="6"><xf/><xf fontId="1"/><xf fontId="2"/><xf borderId="1"/><xf applyAlignment="1"><alignment wrapText="1"/></xf><xf/></cellXfs>'
    + '</styleSheet>';
  const shared = ['Unique ID (provided by DBD)', 'Form Name', 'Logic'];
  const sheet1 = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<dimension ref="A1:C2"/><cols><col min="1" max="1" width="22" customWidth="1"/></cols>'
    + '<sheetData>'
    + '<row r="1" ht="20" customHeight="1"><c r="A1" s="1" t="s"><v>0</v></c><c r="B1" s="2" t="s"><v>1</v></c><c r="C1" s="2" t="s"><v>2</v></c></row>'
    + '<row r="2" ht="30" customHeight="1"><c r="A2" s="3"/><c r="B2" s="4"/><c r="C2" s="5"/></row>'
    + '</sheetData><mergeCells count="1"><mergeCell ref="A1:C1"/></mergeCells></worksheet>';
  const sheet2 = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetData>'
    + '<row r="1"><c r="A1" t="inlineStr"><is><t>Note for programmer</t></is></c></row>'
    + '<row r="2"><c r="A2" s="1" t="s"><v>0</v></c><c r="B2" s="2" t="s"><v>1</v></c></row>'
    + '<row r="3"><c r="A3" s="3"/><c r="B3" s="4"/></row>'
    + '</sheetData></worksheet>';
  const files: Record<string, Uint8Array> = {
    'xl/styles.xml': Buffer.from(stylesXml),
    'xl/sharedStrings.xml': Buffer.from(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">`
      + shared.map((s) => `<si><t>${s}</t></si>`).join('') + '</sst>'),
    'xl/workbook.xml': Buffer.from(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<sheets><sheet name="Field Edit Checks" sheetId="1" r:id="rId1"/><sheet name="Manual Review" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': Buffer.from(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>'
      + '</Relationships>'),
    'xl/worksheets/sheet1.xml': Buffer.from(sheet1),
    'xl/worksheets/sheet2.xml': Buffer.from(sheet2),
  };
  return Buffer.from(zipSync(files, { mtime: new Date('2020-01-01T00:00:00Z') }));
}

test('母本移植：Version History 保留母本历史行并追加本次运行记录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-version-history-'));
  try {
    // 在最小母本上追加 Version History 页（表头 + 一条母本历史行）。
    const files = unzipSync(new Uint8Array(buildMother()));
    files['xl/worksheets/sheet3.xml'] = Buffer.from(dataPageXml([
      headerRowXml(['Version\r\n版本', 'Version Date\r\n版本日期', 'Modified By\r\n更新者', 'Comments\r\n备注'])
      + '<row r="2"><c r="A2" t="inlineStr"><is><t>V9.9</t></is></c><c r="B2" t="inlineStr"><is><t>2001-01-01</t></is></c>'
      + '<c r="C2" t="inlineStr"><is><t>Mother History</t></is></c><c r="D2" t="inlineStr"><is><t>template lineage survives</t></is></c></row>',
    ]));
    files['xl/workbook.xml'] = Buffer.from(strFromU8(files['xl/workbook.xml'])
      .replace('</sheets>', '<sheet name="Version History" sheetId="3" r:id="rId3"/></sheets>'));
    files['xl/_rels/workbook.xml.rels'] = Buffer.from(strFromU8(files['xl/_rels/workbook.xml.rels'])
      .replace('</Relationships>', '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/></Relationships>'));
    writeFileSync(join(dir, 'mother.xlsx'), Buffer.from(zipSync(files, { mtime: new Date('2020-01-01T00:00:00Z') })));

    const result = writeDvpWorkbook(dir, 'out.xlsx', JSON.stringify({
      template: {
        templatePath: 'mother.xlsx',
        templateMapping: TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS.filter((m) => m.templateSheet === 'Version History'),
      },
      project: { dvpVersion: 'V2.0', dvpDate: '2026-12-06', createdBy: 'DM-R1' },
    }));
    const receipt = result.template?.receipts.find((r) => r.templateSheet === 'Version History');
    assert.equal(receipt?.status, 'TRANSPLANTED');
    assert.equal(receipt?.dataRows, 1, '只追加本次运行合成的一条历史行');
    assert.equal(receipt?.preservedRows, 1, '母本历史行保留一行');
    const rows = workbookSheetRowValues(new Uint8Array(readFileSync(join(dir, 'out.xlsx'))), 'Version History');
    const text = rows.map((r) => [...r.cells.values()].join('|')).join('\n');
    assert.ok(text.includes('V9.9') && text.includes('Mother History'), '母本历史行保留：' + text);
    assert.ok(text.includes('V2.0') && text.includes('2026-12-06') && text.includes('DM-R1'), text);
    assert.ok(text.indexOf('V9.9') < text.indexOf('V2.0'), '母本历史在前、本次运行行追加在后：' + text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('母本移植：治理页/表头逐字节保留，数据行克隆骨架逐格沿用 s=', () => {
  const mother = buildMother();
  const sheets = [
    {
      name: 'Edit Checks(Field Level)',
      rows: [
        ['Add/Delete/Update', 'Form Name', 'Logic'],
        ['Add/V2.0', 'Adverse Event', 'fire when X < Y'],
        ['Update/V2.0', 'Vitals', 'fire when Z is not missing'],
      ],
    },
  ];
  const result = transplantToTemplate(new Uint8Array(mother), sheets, [
    { templateSheet: 'Field Edit Checks', generatedSheet: 'Edit Checks(Field Level)' },
  ]);
  assert.equal(result.receipts.length, 1);
  assert.equal(result.receipts[0].status, 'TRANSPLANTED');
  assert.equal(result.receipts[0].dataRows, 2);
  assert.equal(result.receipts[0].mappedColumns, 2, 'Add/Delete/Update 在母本无语义匹配列，不落位');
  assert.deepEqual(result.receipts[0].unmappedGeneratedColumns, ['Add/Delete/Update']);

  const files = unzipSync(new Uint8Array(result.buffer));
  const sheet1 = strFromU8(files['xl/worksheets/sheet1.xml']);
  // 表头行逐字节保留（共享串引用、s=、行高）。
  assert.ok(sheet1.includes('<c r="A1" s="1" t="s"><v>0</v></c>'), '表头 A1 必须原样保留');
  assert.ok(sheet1.includes('<mergeCell ref="A1:C1"/>'), '合并区保留');
  // 数据行：骨架 s=（3/4/5）逐格沿用；行高沿用 ht=30 customHeight=1；未映射列保留样式空格。
  assert.ok(sheet1.includes('<row r="2" ht="30" customHeight="1">'));
  assert.ok(sheet1.includes('<c r="A2" s="3"/>'), '未映射列保留骨架样式空格');
  assert.ok(sheet1.includes('<c r="B2" s="4" t="inlineStr"><is><t xml:space="preserve">Adverse Event</t></is></c>'));
  assert.ok(sheet1.includes('<c r="C2" s="5" t="inlineStr"><is><t xml:space="preserve">fire when X &lt; Y</t></is></c>'));
  // styles.xml / workbook.xml（含 Manual Review 隐藏态）逐字节保留。
  assert.equal(strFromU8(files['xl/styles.xml']).includes('<font><b/></font>'), true);
  assert.equal(strFromU8(files['xl/workbook.xml']).includes('state="hidden"'), true);
  // 治理页（Manual Review）逐字节保留。
  const sheet2 = strFromU8(files['xl/worksheets/sheet2.xml']);
  assert.ok(sheet2.includes('Note for programmer'));
});

test('母本移植：Manual Review 说明行保留、表头语义探测、列对齐按表头不按位置', () => {
  const mother = buildMother();
  const sheets = [
    {
      name: 'Manual Review',
      rows: [
        ['Some note line'],
        ['Unique ID (provided by DBD)', 'Form Name'],
        ['MR-01', 'Adverse Event'],
      ],
    },
  ];
  const result = transplantToTemplate(new Uint8Array(mother), sheets, TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS.filter((m) => m.templateSheet === 'Manual Review'));
  const receipt = result.receipts[0];
  assert.equal(receipt.status, 'TRANSPLANTED');
  assert.equal(receipt.headerRow, 2);
  assert.equal(receipt.dataRows, 1);
  const files = unzipSync(new Uint8Array(result.buffer));
  const sheet2 = strFromU8(files['xl/worksheets/sheet2.xml']);
  assert.ok(sheet2.includes('Note for programmer'), '表头之上的说明行逐字节保留');
  assert.ok(sheet2.includes('<c r="A3" s="3" t="inlineStr"><is><t xml:space="preserve">MR-01</t></is></c>'));
});

test('母本移植：缺页/缺生成页如实回报，不整簿失败', () => {
  const mother = buildMother();
  const result = transplantToTemplate(new Uint8Array(mother), [
    { name: 'Dynamic', rows: [['Unique ID (provide by DBD)', 'Type'], ['DY-01', 'Dynamic Field']] },
  ], TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS);
  const bySheet = new Map(result.receipts.map((r) => [r.generatedSheet, r]));
  assert.equal(bySheet.get('Edit Checks')?.status, 'TEMPLATE_SHEET_MISSING');
  assert.equal(bySheet.get('Edit Checks(Field Level)')?.status, 'GENERATED_SHEET_MISSING');
  assert.equal(bySheet.get('Manual Review')?.status, 'GENERATED_SHEET_MISSING');
  assert.equal(bySheet.get('Dynamic')?.status, 'TEMPLATE_SHEET_MISSING');
  // 母本字节未损坏：仍能解包。
  assert.doesNotThrow(() => unzipSync(new Uint8Array(result.buffer)));
});

test('母本移植：坏字节拒绝（TEMPLATE_NOT_XLSX）', () => {
  assert.throws(() => transplantToTemplate(new Uint8Array([0, 1, 2, 3]), [], []), (e: unknown) =>
    e instanceof TransplantError && e.code === 'TEMPLATE_NOT_XLSX');
});

test('母本移植：同输入字节可复现（sha256 稳定）', () => {
  const mother = buildMother();
  const sheets = [{ name: 'Edit Checks(Field Level)', rows: [['Form Name'], ['Adverse Event']] }];
  const args = [new Uint8Array(mother), sheets, [{ templateSheet: 'Field Edit Checks', generatedSheet: 'Edit Checks(Field Level)' }]] as const;
  const a = transplantToTemplate(...args).buffer;
  const b = transplantToTemplate(...args).buffer;
  assert.deepEqual([...a], [...b]);
});

test('writeDvpWorkbook 母本移植模式：回执与 UNMAPPED_GENERATED_SHEET 通知', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-transplant-'));
  try {
    // 用默认两页母本（Field Edit Checks 数据页 + Manual Review 治理页），只提供字段级数据，
    // 其余生成页缺失如实回报；手动数据页残留旧行（HEADER_ROW_UNRESOLVED + 剔除）。
    writeFileSync(join(dir, 'mother.xlsx'), buildMother());
    const document = JSON.stringify({
      template: {
        templatePath: 'mother.xlsx',
        templateMapping: TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS
          .filter((m) => m.templateSheet === 'Field Edit Checks')
          .map((m) => ({ ...m, headerRows: 1, map: { 1: 0, 2: 1, 3: 2 } })),
      },
      fieldLevel: [{ changeMark: { action: 'Add', version: 'V2.0' }, formOid: 'AE', formName: 'Adverse Event', fieldOid: 'AEEND', preText: 'End Date', controlType: 'DateTime', dataFormat: 'dd MMM yyyy', isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false }],
    });
    const result = writeDvpWorkbook(dir, 'dvp-transplanted.xlsx', document);
    assert.ok(result.template, 'template 回执存在');
    const field = result.template.receipts.find((r) => r.templateSheet === 'Field Edit Checks');
    assert.equal(field?.status, 'TRANSPLANTED');
    assert.ok(result.notices.some((n) => n.startsWith('TEMPLATE_TRANSPLANT_SOURCE:')));
    assert.ok(result.notices.some((n) => n.startsWith('TEMPLATE_TRANSPLANT:TRANSPLANTED:Field Edit Checks<-Edit Checks(Field Level):')));
    assert.ok(result.notices.some((n) => n.startsWith('TEMPLATE_TRANSPLANT_UNMAPPED_GENERATED_SHEET:')), '未映射的生成页如实列出');
    const transplanted = unzipSync(new Uint8Array(readFileSync(join(dir, 'dvp-transplanted.xlsx'))));
    assert.ok(strFromU8(transplanted['xl/workbook.xml']).includes('state="hidden"'), '交付簿保留母本隐藏态');
    // 越界模板路径拒绝。
    assert.throws(() => writeDvpWorkbook(dir, 'dvp-escape.xlsx', JSON.stringify({
      template: { templatePath: '../mother.xlsx' },
    })));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('input 归一：templateMapping 非法形状硬拒（TEMPLATE_BAD_TEMPLATE_MAPPING）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-transplant-bad-'));
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildMother());
    assert.throws(() => writeDvpWorkbook(dir, 'out.xlsx', JSON.stringify({
      template: { templatePath: 'mother.xlsx', templateMapping: [{ templateSheet: 'A' }] },
    })), (e: unknown) => e instanceof InputError && e.code === 'TEMPLATE_BAD_TEMPLATE_MAPPING');
    assert.throws(() => writeDvpWorkbook(dir, 'out.xlsx', JSON.stringify({
      template: { templatePath: 'mother.xlsx', templateMapping: [{ templateSheet: 'A', generatedSheet: 'B', map: { x: 1 } }] },
    })), (e: unknown) => e instanceof InputError && e.code === 'TEMPLATE_BAD_TEMPLATE_MAPPING');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('KT-0c 回执=最终文件：页清单/行数从落盘文件读回，治理页与数据页未映射分列', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-receipt-final-'));
  try {
    // 默认两页母本（Field Edit Checks 数据页 + Manual Review 治理页），只提供字段级数据，
    // 其余生成页缺失如实回报；手动数据页残留旧行（HEADER_ROW_UNRESOLVED + 剔除）。
    writeFileSync(join(dir, 'mother.xlsx'), buildMother());
    const document = JSON.stringify({
      template: {
        templatePath: 'mother.xlsx',
        templateMapping: TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS
          .filter((m) => m.templateSheet === 'Field Edit Checks')
          .map((m) => ({ ...m, headerRows: 1, map: { 1: 0, 2: 1, 3: 2 } })),
      },
      fieldLevel: [{ changeMark: { action: 'Add', version: 'V2.0' }, formOid: 'AE', formName: 'Adverse Event', fieldOid: 'AEEND', preText: 'End Date', controlType: 'DateTime', dataFormat: 'dd MMM yyyy', isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false }],
    });
    const result = writeDvpWorkbook(dir, 'out.xlsx', document);
    const finalBytes = new Uint8Array(readFileSync(join(dir, 'out.xlsx')));
    const finalStats = workbookSheetStats(finalBytes);
    // 回执页清单 = 最终文件页清单（母本两页），不是移植前的 8 个生成页。
    assert.deepEqual(result.sheets.map((s) => s.name), finalStats.map((s) => s.name));
    assert.deepEqual(finalStats.map((s) => s.name), ['Field Edit Checks', 'Manual Review']);
    // 治理页与数据页未映射分列，不合并计数。
    const gov = result.notices.find((n) => n.startsWith('TEMPLATE_GOVERNANCE_SHEET_PRESERVED:'));
    const data = result.notices.find((n) => n.startsWith('TEMPLATE_DATA_SHEET_NOT_MAPPED:'));
    assert.ok(gov?.includes('Cover'), '治理页归入保留清单');
    assert.ok(!gov?.includes('Dynamic'), '数据页不得混入治理页清单');
    assert.ok(data?.includes('Dynamic'), '数据页未映射显式列出');
    // 保真度只报最终文件里存在的页；本测试生成侧 3 个字段级布尔编码义务列未在母本落位，
    // 按 FR-008 合成 ALL_EMPTY 条目（declared=false，不触发硬门禁），不再静默当作无义务列。
    assert.equal(result.columnFidelity.length, 3);
    for (const entry of result.columnFidelity) {
      assert.equal(entry.sheet, 'Field Edit Checks');
      assert.equal(entry.status, 'ALL_EMPTY');
      assert.equal(entry.declared, false, '母本未声明该列：合成条目 declared=false');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('KT-0c 失败映射页剔除旧母本数据行并汇总 templateIssues；DATA_ROWS_CLEAR_FAILED 时写簿拒绝落盘（D6 + DVP-04）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-clear-old-'));
  try {
    // Field Edit Checks 有 sheetData 但表头无法解析 → 映射失败 + 剔除失败（TEMPLATE_DATA_ROWS_CLEAR_FAILED）。
    // 用 buildMother 的两页母本 + 手动追加一个表头不可解析的 Field Edit Checks 页。
    const base = buildMother();
    const files = unzipSync(new Uint8Array(base));
    const fieldXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
      + '<row r="1"><c r="A1" t="inlineStr"><is><t>Form</t></is></c></row>'
      + '<row r="2"><c r="A2" t="inlineStr"><is><t>FIELD-OLD</t></is></c></row>'
      + '</sheetData></worksheet>';
    files['xl/worksheets/sheet3.xml'] = Buffer.from(fieldXml);
    const wb = strFromU8(files['xl/workbook.xml'])
      .replace('</sheets>', '<sheet name="Field Edit Checks" sheetId="3" r:id="rId3"/></sheets>');
    files['xl/workbook.xml'] = Buffer.from(wb);
    const rels = strFromU8(files['xl/_rels/workbook.xml.rels'])
      .replace('</Relationships>', '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/></Relationships>');
    files['xl/_rels/workbook.xml.rels'] = Buffer.from(rels);
    writeFileSync(join(dir, 'mother.xlsx'), Buffer.from(zipSync(files, { mtime: new Date('2020-01-01T00:00:00Z') })));
    const document = JSON.stringify({
      template: { templatePath: 'mother.xlsx' },
      crossField: [ecRow('EC-R01')],
      fieldLevel: [{ changeMark: { action: 'Add', version: 'V2.0' }, formOid: 'AE', formName: 'Adverse Event', fieldOid: 'AEEND', preText: 'End Date', controlType: 'DateTime', dataFormat: 'dd MMM yyyy', isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false }],
      manualReview: [{ id: 'LISTING_AE_01', visits: 'All', formName: 'AE', relatedFields: 'AE\nAll field', reportDescription: 'Listing raw data review.', discrepancyText: 'disc', logic: 'Raw data' }],
      dynamic: [{ id: 'DY-01', formName: 'AE', fieldName: 'FLD', type: 'Dynamic Field', visits: 'All' }],
    });
    // 剔除失败（DATA_ROWS_CLEAR_FAILED）即阻断写盘：绝不产出必需页不完整的候选件（零产物）。
    assert.throws(
      () => writeDvpWorkbook(dir, 'out.xlsx', document),
      (e: unknown) => e instanceof DvpError && e.code === 'TEMPLATE_DATA_RESIDUE_REFUSED',
    );
    assert.match(
      (() => { try { writeDvpWorkbook(dir, 'out.xlsx', document); } catch (e) { return (e as Error).message; } return ''; })(),
      /TEMPLATE_DATA_ROWS_CLEAR_FAILED|TEMPLATE_MAPPING_FAILED/,
      '阻断原因含剔除/映射失败',
    );
    assert.equal(existsSync(join(dir, 'out.xlsx')), false, '零产物：不得落盘');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('模板解压护栏：谎报 originalSize 的条目显式拒绝，不消费被截断的母本内容', () => {
  const big = new Uint8Array(2_000_000).fill(65);
  const bytes = Buffer.from(zipSync({ 'a.bin': [big, { level: 6 }] }));
  // 伪造中央目录(+24)与本地头(+22)的解压后长度为 1000（实际 2MB）；fflate 会按声明值静默截断。
  for (let i = 0; i < bytes.length - 4; i++) {
    if (bytes.readUInt32LE(i) === 0x02014b50) bytes.writeUInt32LE(1000, i + 24);
    if (bytes.readUInt32LE(i) === 0x04034b50) bytes.writeUInt32LE(1000, i + 22);
  }
  assert.throws(
    () => transplantToTemplate(new Uint8Array(bytes), [], []),
    (e: unknown) => e instanceof TransplantError && e.code === 'TEMPLATE_DECOMPRESSED_TOO_LARGE',
  );
});

// ── R13：字段级母本页名自动映射（注册表母本字段级页为 Edit Checks Rave，无 Field Edit Checks 页）──

/** DXP 实物 ALS 字段级 10 列表头（含损坏的 J 列头，与 r8 夹具同款）。 */
const ALS_FIELD_HEADERS = [
  'Add/Delete/Update\n (applicable for database amendment)', 'FormOID', 'Form Name', 'FieldOID', 'PreText',
  'ControlType', 'DataFormat', 'Is\nRequired\n(True/False)', 'Query\nFuture\nDate\n(True / False)',
  'Query\nNok;156a4g0e21h\n(True / False)',
];

const EC_HEADERS_SYNTH = ['Unique ID (provided by DBD)', 'Add/Delete/Update', 'Visit(s) Applied To', 'Form Name', 'Query Targeted Field', 'Related Field', 'Query Type', 'Discrepancy Text Message', 'Logic'];
const MR_HEADERS_SYNTH = ['Unique ID (provided by DBD)', 'Add/Delete/Update (applicable for database amendment)', 'Visits Applied To', 'Form Name', 'Query Targeted Field', 'Report Description', 'Discrepancy Text Message', 'Logic'];
const DYN_HEADERS_SYNTH = ['Unique ID (provide by DBD)', 'Add/Delete/Update (applicable for database amendment)', 'CRF Page / Domain Name', 'Field Name', 'Type', 'Visits Applied To', 'Discrepancy Text Message', 'Condition ( For internal use)'];

/** 合成母本：数据页用母本页名命名（fieldSheetName），每页表头 + 空骨架行（移植后零残留）。 */
function buildNamedMother(fieldSheetName: string): Buffer {
  return makeWorkbook([
    { name: 'Edit Checks', rows: [EC_HEADERS_SYNTH, new Array(EC_HEADERS_SYNTH.length).fill('')] },
    { name: fieldSheetName, rows: [ALS_FIELD_HEADERS, new Array(ALS_FIELD_HEADERS.length).fill('')] },
    { name: 'Manual Review', rows: [MR_HEADERS_SYNTH, new Array(MR_HEADERS_SYNTH.length).fill('')] },
    { name: 'Dynamic', rows: [DYN_HEADERS_SYNTH, new Array(DYN_HEADERS_SYNTH.length).fill('')] },
  ]);
}

const fieldRowSynth = (oid: string): Record<string, unknown> => ({
  changeMark: { action: 'Add', version: 'V2.0' }, formOid: 'AE', formName: 'Adverse Event', fieldOid: oid,
  preText: 'End Date', controlType: 'DateTime', dataFormat: 'dd MMM yyyy',
  isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false,
});
const fullDocument = (template: Record<string, unknown>): string => JSON.stringify({
  template,
  crossField: [{ id: 'EC-A1', visits: 'All', formName: 'Adverse Event', targetField: 'AE End Date', relatedFields: ['AE Start Date'], queryType: 'Date', discrepancyText: 'End date precedes start date.', logic: 'fire when AE End Date < AE Start Date' }],
  fieldLevel: [fieldRowSynth('AEEND'), fieldRowSynth('AESTDT')],
  manualReview: [{ id: 'LISTING_AE_01', visits: 'All', formName: 'AE', relatedFields: 'AE\nAll field', reportDescription: 'Listing raw data review.', discrepancyText: 'Review duplicates.', logic: 'Raw data' }],
  dynamic: [{ id: 'DY-01', formName: 'AE', fieldName: 'VSPOS', type: 'Dynamic Field', visits: 'All', discrepancyText: 'Position updates per visit.' }],
});

test('templateSheetNames/resolveTemplateFieldLevelSheet：按母本实际页名识别字段级页，识别不到返回 undefined 不猜名', () => {
  const rave = buildNamedMother('Edit Checks Rave');
  assert.deepEqual(templateSheetNames(new Uint8Array(rave)), ['Edit Checks', 'Edit Checks Rave', 'Manual Review', 'Dynamic']);
  assert.equal(resolveTemplateFieldLevelSheet(new Uint8Array(rave)), 'Edit Checks Rave', '母本无 Field Edit Checks 页时识别 Edit Checks Rave');
  assert.equal(resolveTemplateFieldLevelSheet(new Uint8Array(rave), 'Edit Checks Rave'), 'Edit Checks Rave', '显式 fieldLevelSheetName 命中母本页优先');
  const standard = buildNamedMother('Field Edit Checks');
  assert.equal(resolveTemplateFieldLevelSheet(new Uint8Array(standard)), 'Field Edit Checks', '标准名优先');
  const unknown = buildNamedMother('Field Level Checks');
  assert.equal(resolveTemplateFieldLevelSheet(new Uint8Array(unknown)), undefined, '候选名都不存在时返回 undefined（缺页由移植回执如实报）');
  assert.equal(resolveTemplateFieldLevelSheet(new Uint8Array([0, 1, 2, 3])), undefined, '坏字节返回 undefined，不抛错不猜名');
  assert.ok(TEMPLATE_FIELD_LEVEL_SHEET_CANDIDATES.includes('Edit Checks Rave'));
});

test('R13 缺省映射自动识别：母本页 Edit Checks Rave + 无 templateMapping → 按实际页名落位，不再 TEMPLATE_SHEET_MISSING', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-r13-autofec-'));
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildNamedMother('Edit Checks Rave'));
    // 不传 templateMapping/fieldLevelSheetName/fieldLevelLayout（R13 lead 的默认调用形态）。
    const result = writeDvpWorkbook(dir, 'out.xlsx', fullDocument({ templatePath: 'mother.xlsx' }));
    assert.ok(result.template, '走母本移植');
    const field = result.template.receipts.find((r) => r.generatedSheet === 'Edit Checks(Field Level)');
    assert.equal(field?.templateSheet, 'Edit Checks Rave', '缺省映射按母本实际字段级页名落位');
    assert.equal(field?.status, 'TRANSPLANTED');
    assert.equal(field?.dataRows, 2);
    assert.ok(result.template.receipts.filter((r) => r.templateSheet !== 'Version History').every((r) => r.status === 'TRANSPLANTED'), '四个数据页全部移植成功（Version History 母本缺页属 optional 不阻断）');
    assert.ok(result.templateIssues === undefined, '无映射失败问题');
    const rows = workbookSheetRowValues(new Uint8Array(readFileSync(join(dir, 'out.xlsx'))), 'Edit Checks Rave');
    assert.deepEqual(rows.slice(1).map((r) => r.cells.get(7)), ['TRUE', 'TRUE'], 'H=Is Required 落位');
    assert.deepEqual(rows.slice(1).map((r) => r.cells.get(9)), ['FALSE', 'FALSE'], 'J=Query Nok(QNC) 落位');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R13 显式 fieldLevelSheetName（V6.0 形态）：生成页名 Edit Checks Rave 与母本页同名自映射', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-r13-selfmap-'));
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildNamedMother('Edit Checks Rave'));
    const result = writeDvpWorkbook(dir, 'out.xlsx', fullDocument({
      templatePath: 'mother.xlsx', fieldLevelSheetName: 'Edit Checks Rave', fieldLevelLayout: 'als',
    }));
    const field = result.template?.receipts.find((r) => r.generatedSheet === 'Edit Checks Rave');
    assert.equal(field?.templateSheet, 'Edit Checks Rave', '同名页自映射');
    assert.equal(field?.status, 'TRANSPLANTED');
    assert.equal(field?.mappedColumns, 10, 'als 10 列全部落位');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R13 fail-closed：母本字段级页名不在候选集时缺省映射如实报缺页并拒绝落盘，不猜名', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-r13-unknown-'));
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildNamedMother('Field Level Checks'));
    assert.throws(
      () => writeDvpWorkbook(dir, 'out.xlsx', fullDocument({ templatePath: 'mother.xlsx' })),
      (e: unknown) => e instanceof DvpError && e.code === 'TEMPLATE_DATA_RESIDUE_REFUSED',
      '识别不到字段级母本页 → 缺页映射失败 → 拒绝落盘',
    );
    assert.equal(existsSync(join(dir, 'out.xlsx')), false, '零产物');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

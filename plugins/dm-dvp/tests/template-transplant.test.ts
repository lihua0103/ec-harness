/** 母本移植（template-xlsx）验证：母本治理页逐字节保留、数据行克隆骨架逐格沿用 s=、
 *  表头语义自动对齐、显式映射覆盖、页缺失/表头未解析如实回报。不使用任何真实项目数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync, zipSync, strFromU8 } from 'fflate';
import { transplantToTemplate, TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS, TransplantError, workbookSheetStats } from '../src/template-xlsx.js';
import { writeDvpWorkbook } from '../src/write.js';
import { InputError } from '../src/input.js';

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
    writeFileSync(join(dir, 'mother.xlsx'), buildMother());
    const document = JSON.stringify({
      template: { templatePath: 'mother.xlsx' },
      manualReview: [{
        id: 'MR-01', visits: 'All', formName: 'Adverse Event',
        relatedFields: 'AE Term', reportDescription: 'Reviewer inspects duplicates.',
        discrepancyText: 'Potential duplicate.', logic: 'fire when AE Term is not missing',
      }],
    });
    const result = writeDvpWorkbook(dir, 'dvp-transplanted.xlsx', document);
    assert.ok(result.template, 'template 回执存在');
    const manual = result.template.receipts.find((r) => r.templateSheet === 'Manual Review');
    assert.equal(manual?.status, 'TRANSPLANTED');
    assert.equal(manual?.dataRows, 1);
    assert.ok(result.notices.some((n) => n.startsWith('TEMPLATE_TRANSPLANT_SOURCE:')));
    assert.ok(result.notices.some((n) => n.startsWith('TEMPLATE_TRANSPLANT:TRANSPLANTED:Manual Review<-Manual Review:1rows/')));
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
    writeFileSync(join(dir, 'mother.xlsx'), buildMother());
    const document = JSON.stringify({
      template: { templatePath: 'mother.xlsx' },
      manualReview: [{
        id: 'MR-01', visits: 'All', formName: 'Adverse Event',
        relatedFields: 'AE Term', reportDescription: 'Reviewer inspects duplicates.',
        discrepancyText: 'Potential duplicate.', logic: 'fire when AE Term is not missing',
      }],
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
    // 保真度只报最终文件里存在的页。
    assert.deepEqual(result.columnFidelity.map((f) => f.sheet), ['Manual Review']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('KT-0c 失败映射页剔除旧母本数据行，回执汇总 templateIssues（D6）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-clear-old-'));
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildMother());
    // 只给字段级页一列表头：与母本 3 列表头匹配不足 2 列 → HEADER_ROW_UNRESOLVED。
    const document = JSON.stringify({
      template: { templatePath: 'mother.xlsx' },
      fieldLevel: [{ changeMark: { action: 'Add', version: 'V2.0' }, formOid: 'AE', formName: 'Adverse Event', fieldOid: 'AEEND', preText: 'End Date', controlType: 'DateTime', dataFormat: 'dd MMM yyyy', isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false }],
    });
    const result = writeDvpWorkbook(dir, 'out.xlsx', document);
    const receipt = result.template?.receipts.find((r) => r.templateSheet === 'Field Edit Checks');
    assert.equal(receipt?.status, 'HEADER_ROW_UNRESOLVED');
    assert.ok((receipt?.dataRowsCleared ?? 0) >= 1, '旧母本数据行被剔除');
    assert.ok(result.notices.some((n) => n.startsWith('TEMPLATE_DATA_ROWS_CLEARED:Field Edit Checks:')), '剔除动作如实回报');
    assert.ok(result.templateIssues?.some((n) => n.startsWith('TEMPLATE_MAPPING_FAILED:Field Edit Checks:')), '失败页进入汇总');
    // 最终文件里该母本页不再保留旧数据行（只剩 0 行；表头无法确认时清空而非猜）。
    const finalBytes = unzipSync(new Uint8Array(readFileSync(join(dir, 'out.xlsx'))));
    const sheet1 = strFromU8(finalBytes['xl/worksheets/sheet1.xml']);
    assert.equal([...sheet1.matchAll(/<row\b/g)].length, 0, '不残留旧母本行');
    assert.ok(sheet1.includes('<cols>'), '列宽等非 sheetData 内容保留');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

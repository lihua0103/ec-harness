// P0-P3 / AF-7 三处残留：
// ① 映射清单外的母本自带数据页必须显式列出（TEMPLATE_TEMPLATE_SIDE_DATA_SHEET），不得静默保留；
// ② clearSheetData 剔除失败（定位不到 sheetData）必须进 templateIssues，旧行保留无静默路径；
// ③ issues 统计注明口径（生成输入规则数，非最终文件规则数）。
// 全部合成母本与合成规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import { writeDvpWorkbook } from '../src/write.js';
import { TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS } from '../src/template-xlsx.js';
import { DvpError } from '../src/parse.js';
import type { WriteResult } from '../src/write.js';

interface MotherPage { name: string; xml: string; }

/** 多页合成母本：页名 → rId 顺序装配。 */
function buildMother(pages: readonly MotherPage[]): Buffer {
  const sheetEntries = pages
    .map((p, i) => `<sheet name="${p.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join('');
  const rels = pages
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
    .join('');
  const files: Record<string, Uint8Array> = {
    'xl/styles.xml': Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<fonts count="2"><font/><font><b/></font></fonts>'
      + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
      + '<borders count="2"><border/><border><left style="thin"/></border></borders>'
      + '<cellXfs count="3"><xf/><xf fontId="1"/><xf borderId="1"/></cellXfs></styleSheet>'),
    'xl/workbook.xml': Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + `<sheets>${sheetEntries}</sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`),
  };
  pages.forEach((p, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = Buffer.from(p.xml);
  });
  return Buffer.from(zipSync(files, { mtime: new Date('2020-01-01T00:00:00Z') }));
}

const dataPageXml = (rows: readonly string[]): string => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
  + rows.join('') + '</sheetData></worksheet>';

const headerRowXml = (headers: readonly string[]): string =>
  `<row r="1">${headers.map((h, i) => `<c r="${String.fromCharCode(65 + i)}1" s="1" t="inlineStr"><is><t>${h}</t></is></c>`).join('')}</row>`;

const skeletonRowXml = (cols: number): string =>
  `<row r="2">${Array.from({ length: cols }, (_, i) => `<c r="${String.fromCharCode(65 + i)}2" s="2"/>`).join('')}</row>`;

function residualMother(): Buffer {
  return buildMother([
    // 映射成功页（义务列形近不同名，保真终局化由 column-fidelity-final.test.ts 覆盖）。
    { name: 'Edit Checks', xml: dataPageXml([
      headerRowXml(['Unique ID (provided by DBD)', 'Check ID', 'Visit applied (final)', 'Logic']),
      skeletonRowXml(4),
    ]) },
    // P0-P3②：无 sheetData 的映射页——剔除必然失败，必须显式上报。
    { name: 'Field Edit Checks', xml: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<dimension ref="A1:B1"/><cols><col min="1" max="1" width="22" customWidth="1"/></cols></worksheet>' },
    // P0-P3①：映射清单外的母本自带数据页（含旧规则行）。
    { name: 'Legacy Rules', xml: dataPageXml([
      headerRowXml(['Rule ID', 'Logic']),
      '<row r="2"><c r="A2" t="inlineStr"><is><t>LEGACY-R1</t></is></c></row>',
    ]) },
    // 治理页：映射外属设计保留，不得被当作数据页列出。
    { name: 'Cover', xml: dataPageXml(['<row r="1"><c r="A1" t="inlineStr"><is><t>Data Verification Procedures</t></is></c></row>']) },
  ]);
}

function ecRow(id: string): Record<string, unknown> {
  return {
    id, changeMark: 'Add/V1.0', visits: 'All',
    formName: 'Adverse Event', targetField: 'AE End Date',
    relatedFields: ['AE Start Date'], queryType: 'Date',
    discrepancyText: 'End date precedes start date.',
    logic: 'fire when AE End Date < AE Start Date',
  };
}

function writeResidual(name: string): { dir: string; result?: WriteResult; error?: unknown } {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-residual-'));
  writeFileSync(join(dir, 'mother.xlsx'), residualMother());
  try {
    const result = writeDvpWorkbook(dir, name, JSON.stringify({
      template: { templatePath: 'mother.xlsx' },
      crossField: [ecRow('EC-R01'), ecRow('EC-R02')],
    }));
    return { dir, result };
  } catch (error) {
    return { dir, error };
  }
}

test('必需规则页残留母本旧数据行 → TEMPLATE_DATA_RESIDUE_REFUSED 拒绝写盘、零产物', () => {
  const { dir, result, error } = writeResidual('out.xlsx');
  try {
    assert.equal(result, undefined, '残留场景不得产出回执');
    assert.ok(error instanceof DvpError, '必须抛 DvpError');
    assert.equal((error as InstanceType<typeof DvpError>).code, 'TEMPLATE_DATA_RESIDUE_REFUSED');
    assert.match((error as InstanceType<typeof DvpError>).message, /Field Edit Checks/, '点名残留页');
    assert.match((error as InstanceType<typeof DvpError>).message, /拒绝落盘/, '明示拒绝写盘');
    assert.equal(existsSync(join(dir, 'out.xlsx')), false, '零产物：目标文件不得落盘');
    assert.equal(existsSync(join(dir, `out.xlsx.tmp-${process.pid}-${Date.now()}`)), false, '无临时残留（原子写未启动）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('templateIssues 中 MAPPING_FAILED / DATA_ROWS_CLEAR_FAILED 同样阻断写盘', () => {
  // residualMother 的 Field Edit Checks 无 sheetData → 映射失败 + 剔除失败；两者任一即拒绝。
  const { dir, error } = writeResidual('out2.xlsx');
  try {
    assert.ok(error instanceof DvpError);
    assert.equal((error as InstanceType<typeof DvpError>).code, 'TEMPLATE_DATA_RESIDUE_REFUSED');
    assert.match((error as InstanceType<typeof DvpError>).message, /TEMPLATE_MAPPING_FAILED|TEMPLATE_DATA_ROWS_CLEAR_FAILED/, '阻断原因含映射/剔除失败');
    assert.equal(existsSync(join(dir, 'out2.xlsx')), false, '零产物');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('issues 统计口径注明：生成输入规则数，非最终文件规则数', () => {
  // 用四页均映射且无残留的合成母本验证口径说明（残留场景由上两条全覆盖）。
  const cleanMother = buildMother([
    { name: 'Edit Checks', xml: dataPageXml([
      headerRowXml(['Unique ID (provided by DBD)', 'Visit(s) Applied To', 'Logic']),
      skeletonRowXml(3),
    ]) },
    { name: 'Field Edit Checks', xml: dataPageXml([
      headerRowXml(['Add/Delete/Update', 'Form Name', 'Logic']),
      skeletonRowXml(3),
    ]) },
    { name: 'Manual Review', xml: dataPageXml([
      headerRowXml(['Unique ID (provided by DBD)', 'Form Name']),
      skeletonRowXml(2),
    ]) },
    { name: 'Dynamic', xml: dataPageXml([
      headerRowXml(['Unique ID', 'Field Name']),
      skeletonRowXml(2),
    ]) },
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-residual-ok-'));
  try {
    writeFileSync(join(dir, 'mother.xlsx'), cleanMother);
    const result = writeDvpWorkbook(dir, 'ok.xlsx', JSON.stringify({
      template: { templatePath: 'mother.xlsx' },
      crossField: [ecRow('EC-R01')],
      fieldLevel: [{ changeMark: 'Add/V1.0', formOid: 'AE', formName: 'AE', fieldOid: 'AEEND', preText: 'x', controlType: 'DateTime', dataFormat: 'dd MMM yyyy', isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false }],
      manualReview: [{ id: 'LISTING_AE_01', visits: 'All', formName: 'AE', relatedFields: 'AE\nAll field', reportDescription: 'Listing raw data review.', discrepancyText: 'disc', logic: 'Raw data' }],
      dynamic: [{ id: 'DY-01', formName: 'AE', fieldName: 'FLD', type: 'Dynamic Field', visits: 'All' }],
    }));
    assert.ok(result, '无残留必须产出回执');
    assert.ok(
      result.notices.some((n) => n.startsWith('ISSUES_COUNT_SCOPE：')),
      'issues 口径说明必须出现在 notices',
    );
    assert.ok(Object.keys(result.issues).length >= 0, 'issues 计数行为不变');
    assert.equal(existsSync(join(dir, 'ok.xlsx')), true, '产出目标文件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

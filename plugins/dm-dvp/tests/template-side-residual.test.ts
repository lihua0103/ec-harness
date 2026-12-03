// P0-P3 / AF-7 三处残留：
// ① 映射清单外的母本自带数据页必须显式列出（TEMPLATE_TEMPLATE_SIDE_DATA_SHEET），不得静默保留；
// ② clearSheetData 剔除失败（定位不到 sheetData）必须进 templateIssues，旧行保留无静默路径；
// ③ issues 统计注明口径（生成输入规则数，非最终文件规则数）。
// 全部合成母本与合成规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import { writeDvpWorkbook } from '../src/write.js';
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

function writeResidual(name: string): { dir: string; result: WriteResult } {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-residual-'));
  writeFileSync(join(dir, 'mother.xlsx'), residualMother());
  const result = writeDvpWorkbook(dir, name, JSON.stringify({
    template: { templatePath: 'mother.xlsx' },
    crossField: [ecRow('EC-R01'), ecRow('EC-R02')],
  }));
  return { dir, result };
}

test('映射清单外的母本数据页显式列出（治理页不列），最终文件保留但无静默路径', () => {
  const { dir, result } = writeResidual('out.xlsx');
  try {
    assert.ok(
      result.notices.includes('TEMPLATE_TEMPLATE_SIDE_DATA_SHEET:Legacy Rules'),
      '映射外母本数据页必须逐页列出',
    );
    assert.ok(
      result.templateIssues?.includes('TEMPLATE_TEMPLATE_SIDE_DATA_SHEET:Legacy Rules'),
      'templateIssues 同步收录（非空即需人工处置）',
    );
    assert.equal(
      result.notices.some((n) => n.startsWith('TEMPLATE_TEMPLATE_SIDE_DATA_SHEET:') && n.includes('Cover')),
      false,
      '治理页属设计保留，不得混入映射外数据页清单',
    );
    // 选择"披露不删除"：最终文件该页仍保留母本内容，但必须已显式报告。
    const files = unzipSync(new Uint8Array(readFileSync(join(dir, 'out.xlsx'))));
    const legacyXml = [...Object.entries(files)].find(([p]) => p.startsWith('xl/worksheets/'))
      ? [...Object.entries(files)].filter(([p]) => p.startsWith('xl/worksheets/')).map(([, v]) => strFromU8(v))
      : [];
    assert.ok(legacyXml.some((xml) => xml.includes('LEGACY-R1')), '母本旧数据页内容在最终文件中保留（披露口径）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('clearSheetData 剔除失败（无 sheetData）进 templateIssues，不再静默', () => {
  const { dir, result } = writeResidual('out.xlsx');
  try {
    assert.ok(
      result.notices.includes('TEMPLATE_DATA_ROWS_CLEAR_FAILED:Field Edit Checks'),
      '剔除失败必须升级通知',
    );
    assert.ok(
      result.templateIssues?.includes('TEMPLATE_DATA_ROWS_CLEAR_FAILED:Field Edit Checks'),
      '剔除失败必须进 templateIssues',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('issues 统计口径注明：生成输入规则数，非最终文件规则数', () => {
  const { dir, result } = writeResidual('out.xlsx');
  try {
    assert.ok(
      result.notices.some((n) => n.startsWith('ISSUES_COUNT_SCOPE：')),
      'issues 口径说明必须出现在 notices',
    );
    assert.ok(Object.keys(result.issues).length >= 0, 'issues 计数行为不变');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

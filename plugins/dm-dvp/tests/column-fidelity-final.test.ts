// P0-P2 / AF-6：columnFidelity 终局化——移植模式下保真按最终 buffer 逐列重算，不再沿用生成页数值。
// 验收主用例（FR-008）：母本义务列名与生成侧形近但语义不同 → 语义映射丢列 → 最终文件该列整列空，
// 保真必须报 ALL_EMPTY 且 FILL_COLUMN_* 通知与最终文件一致；不允许"保真全绿 + 文件整列空"。
// 全部合成母本与合成规则，不指向任何真实项目。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, unzipSync, zipSync } from 'fflate';
import { writeDvpWorkbook } from '../src/write.js';
import type { WriteResult } from '../src/write.js';
import { workbookSheetRowValues } from '../src/template-xlsx.js';
import { DvpError } from '../src/parse.js';

/** 最小合成母本：单页 Edit Checks，表头行 + 1 行带样式的骨架行。表头 inlineStr，逐列可配。 */
function buildMother(headers: readonly string[]): Buffer {
  const cellsXml = (row: number, count: number, styled: boolean): string =>
    Array.from({ length: count }, (_, i) => {
      const ref = `${String.fromCharCode(65 + i)}${row}`;
      return styled ? `<c r="${ref}" s="${(i % 4) + 1}"/>` : `<c r="${ref}"/>`;
    }).join('');
  const headerCells = headers
    .map((h, i) => `<c r="${String.fromCharCode(65 + i)}1" s="1" t="inlineStr"><is><t>${h}</t></is></c>`)
    .join('');
  const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + `<dimension ref="A1:${String.fromCharCode(64 + headers.length)}2"/><sheetData>`
    + `<row r="1" ht="20" customHeight="1">${headerCells}</row>`
    + `<row r="2" ht="30" customHeight="1">${cellsXml(2, headers.length, true)}</row>`
    + '</sheetData></worksheet>';
  const stylesXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<fonts count="2"><font/><font><b/></font></fonts>'
    + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
    + '<borders count="2"><border/><border><left style="thin"/></border></borders>'
    + '<cellXfs count="5"><xf/><xf fontId="1"/><xf fontId="1" borderId="1"/><xf borderId="1"/><xf/></cellXfs>'
    + '</styleSheet>';
  const files: Record<string, Uint8Array> = {
    'xl/styles.xml': Buffer.from(stylesXml),
    'xl/workbook.xml': Buffer.from(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<sheets><sheet name="Edit Checks" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': Buffer.from(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': Buffer.from(sheet),
  };
  return Buffer.from(zipSync(files, { mtime: new Date('2020-01-01T00:00:00Z') }));
}

function ecRow(id: string, visits: unknown): Record<string, unknown> {
  return {
    id, changeMark: 'Add/V1.0', visits,
    formName: 'Adverse Event', targetField: 'AE End Date',
    relatedFields: ['AE Start Date'], queryType: 'Date',
    discrepancyText: 'End date precedes start date.',
    logic: 'fire when AE End Date < AE Start Date',
  };
}

function writeWithMother(dir: string, name: string, headers: readonly string[], crossField: Record<string, unknown>[]): WriteResult {
  writeFileSync(join(dir, 'mother.xlsx'), buildMother(headers));
  // 显式声明本测试的单页映射（母本仅 Edit Checks 页）：缺省四页映射会把其余缺失页记为
  // MAPPING_FAILED，与保真终局化用例无关。
  return writeDvpWorkbook(dir, name, JSON.stringify({
    template: {
      templatePath: 'mother.xlsx',
      templateMapping: [{ templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks' }],
    },
    crossField,
  }));
}

test('验收主用例：母本义务列形近但语义不同 → 生成列未落位 → 保真对最终文件报 ALL_EMPTY，通知一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-fidelity-final-'));
  try {
    // 「Visit applied (final)」满足义务列模式（visit…applied），但与生成侧「Visit(s) Applied To」
    // 语义匹配失败（归一不等、非前缀、编辑距离 >2）→ 生成访视列不落位，最终文件该列整列空。
    const result = writeWithMother(
      dir, 'out.xlsx',
      ['Unique ID (provided by DBD)', 'Check ID', 'Visit applied (final)', 'Logic'],
      [ecRow('EC-R01', 'All'), ecRow('EC-R02', 'All')],
    );
    const receipt = result.template?.receipts.find((r) => r.templateSheet === 'Edit Checks');
    assert.equal(receipt?.status, 'TRANSPLANTED');
    assert.ok(receipt?.unmappedGeneratedColumns?.includes('Visit(s) Applied To'), '生成侧访视列确实未映射');

    // 保真终局化：整列空的义务列必须报 ALL_EMPTY——旧实现此处按生成页报 FILLED（失真本体）。
    const entry = result.columnFidelity.find((f) => f.sheet === 'Edit Checks' && f.column === 'Visit applied (final)');
    assert.ok(entry, '最终文件义务列必须产出保真条目');
    assert.equal(entry.status, 'ALL_EMPTY');
    assert.equal(entry.filled, 0);
    assert.equal(entry.total, 2);
    assert.deepEqual(entry.emptyKeys, ['EC-R01', 'EC-R02'], 'emptyKeys 即待确认清单底稿（最终文件行键）');
    assert.ok(
      result.notices.includes('FILL_COLUMN_ALL_EMPTY:Edit Checks|Visit applied (final)|2/2 empty'),
      'FILL_COLUMN_* 通知必须与最终文件一致',
    );

    // 回执=最终文件读回复核：该列在落盘文件里确实逐行空，保真没有说谎。
    const finalBytes = new Uint8Array(readFileSync(join(dir, 'out.xlsx')));
    const rows = workbookSheetRowValues(finalBytes, 'Edit Checks');
    assert.equal(rows.length, 3, '表头 + 2 数据行');
    const header = rows[0];
    const visitCol = [...header.cells.entries()].find(([, t]) => t === 'Visit applied (final)')?.[0];
    assert.ok(visitCol !== undefined, '最终文件表头含义务列');
    for (const data of rows.slice(1)) {
      assert.equal(String(data.cells.get(visitCol ?? 2) ?? '').trim(), '', `第 ${data.num} 行义务列为空`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('映射成功路径：义务列同名落位，PARTIAL/emptyKeys 按最终文件重算且与通知一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-fidelity-mapped-'));
  try {
    const result = writeWithMother(
      dir, 'out.xlsx',
      ['Unique ID (provided by DBD)', 'Visit(s) Applied To', 'Logic'],
      [ecRow('EC-R01', 'All'), ecRow('EC-R02', ''), ecRow('EC-R03', 'All')],
    );
    const entry = result.columnFidelity.find((f) => f.sheet === 'Edit Checks' && f.column === 'Visit(s) Applied To');
    assert.ok(entry, '落位义务列仍须产出保真条目');
    assert.equal(entry.status, 'PARTIAL');
    assert.equal(entry.filled, 2);
    assert.equal(entry.total, 3);
    assert.deepEqual(entry.emptyKeys, ['EC-R02']);
    assert.ok(
      result.notices.includes('FILL_COLUMN_PARTIAL:Edit Checks|Visit(s) Applied To|1/3 empty'),
      'PARTIAL 通知按最终文件口径',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('最终页完全没有义务列：生成侧义务列合成 ALL_EMPTY 条目披露，不静默丢失', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-fidelity-synth-'));
  try {
    // 母本页只有两列（无任何义务列）：生成侧「Visit(s) Applied To」无语义落点，也无终局列可报——
    // 必须合成条目，否则列被静默丢弃而保真全绿。
    const result = writeWithMother(
      dir, 'out.xlsx',
      ['Unique ID (provided by DBD)', 'Form Name'],
      [ecRow('EC-R01', 'All'), ecRow('EC-R02', 'All')],
    );
    const entry = result.columnFidelity.find((f) => f.sheet === 'Edit Checks' && f.column === 'Visit(s) Applied To');
    assert.ok(entry, '未落位的生成侧义务列必须合成保真条目');
    assert.equal(entry.status, 'ALL_EMPTY');
    assert.equal(entry.filled, 0);
    assert.equal(entry.total, 2);
    assert.ok(
      result.notices.some((n) => n.startsWith('FILL_COLUMN_ALL_EMPTY:Edit Checks|Visit(s) Applied To|')),
      '合成条目同样升级 FILL_COLUMN_ALL_EMPTY',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('落盘字节独立复核：未落位义务列的单元格确无内联文本（不依赖同一读取器自证）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-fidelity-bytes-'));
  try {
    writeWithMother(
      dir, 'out.xlsx',
      ['Unique ID (provided by DBD)', 'Check ID', 'Visit applied (final)', 'Logic'],
      [ecRow('EC-R01', 'All')],
    );
    const files = unzipSync(new Uint8Array(readFileSync(join(dir, 'out.xlsx'))));
    const xml = strFromU8(files['xl/worksheets/sheet1.xml']);
    // C 列（义务列）数据行单元格必须是样式空格 <c r="C2" s="…"/>，不含 <is> 内联文本。
    assert.doesNotMatch(xml, /<c r="C2"[^>]*>[^<]*<is>/, 'C2 无内联文本');
    assert.doesNotMatch(xml, /<c r="C3"[^>]*>[^<]*<is>/, 'C3 无内联文本');
    assert.match(xml, /<c r="A2"[^>]*t="inlineStr">/, 'A2（映射列）确有生成值');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R6 回归：母本 Query Targeted Field 整列空 → REQUIRED_COLUMN_ALL_EMPTY，拒绝落盘且可重试', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-required-target-'));
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildMother([
      'Unique ID (provided by DBD)', 'Form Name', 'Query Targeted Field', 'Discrepancy Text Message', 'Logic',
    ]));
    const document = (targetField: string): string => JSON.stringify({
      template: { templatePath: 'mother.xlsx', templateMapping: [{ templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks' }] },
      crossField: [{
        id: 'EC-R01', formName: 'Adverse Event', targetField,
        relatedFields: ['AE Start Date'], queryType: 'Date',
        discrepancyText: 'End date precedes start date.', logic: 'fire when AE End Date < AE Start Date',
      }],
    });
    assert.throws(
      () => writeDvpWorkbook(dir, 'out.xlsx', document('')),
      (e: unknown) => e instanceof DvpError && e.code === 'REQUIRED_COLUMN_ALL_EMPTY',
      'Query Targeted Field 整列空必须拒绝落盘',
    );
    assert.equal(existsSync(join(dir, 'out.xlsx')), false, '拒绝发生在落盘前，零产物');
    // 同一目录补齐后重试成功：拒绝不消耗一次写簿配额。
    const result = writeDvpWorkbook(dir, 'out.xlsx', document('AE End Date'));
    assert.equal(result.template?.receipts[0]?.status, 'TRANSPLANTED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R6 回归：母本 Discrepancy Text Message 整列空 → REQUIRED_COLUMN_ALL_EMPTY，拒绝落盘', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-required-discrepancy-'));
  try {
    writeFileSync(join(dir, 'mother.xlsx'), buildMother([
      'Unique ID (provided by DBD)', 'Form Name', 'Query Targeted Field', 'Discrepancy Text Message', 'Logic',
    ]));
    const document = (discrepancyText: string): string => JSON.stringify({
      template: { templatePath: 'mother.xlsx', templateMapping: [{ templateSheet: 'Edit Checks', generatedSheet: 'Edit Checks' }] },
      crossField: [{
        id: 'EC-R01', formName: 'Adverse Event', targetField: 'AE End Date',
        relatedFields: ['AE Start Date'], queryType: 'Date',
        discrepancyText, logic: 'fire when AE End Date < AE Start Date',
      }],
    });
    assert.throws(
      () => writeDvpWorkbook(dir, 'out.xlsx', document('')),
      (e: unknown) => e instanceof DvpError && e.code === 'REQUIRED_COLUMN_ALL_EMPTY',
      'Discrepancy Text Message 整列空必须拒绝落盘',
    );
    assert.equal(existsSync(join(dir, 'out.xlsx')), false, '拒绝发生在落盘前，零产物');
    const result = writeDvpWorkbook(dir, 'out.xlsx', document('End date precedes start date.'));
    assert.equal(result.template?.receipts[0]?.status, 'TRANSPLANTED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

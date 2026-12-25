/** DVP 对照引擎解析回归：XLSX 自闭合空单元格不吞邻格；Form Name 与 FormOID 列语义分离。
 *  夹具全部合成于内存，不读真实项目数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readWorkbookGrids, buildFieldDictionary, extractRules } from '../src/compare/index.ts';
import type { SheetGrid } from '../src/compare/types.ts';
import { zipSync } from 'fflate';

function crc32(buf: Buffer): number {
  let crc = -1;
  for (const b of buf) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ -1) >>> 0;
}

/** 最小 STORED zip（reader 支持 method=0），用于构造含指定原始 sheet XML 的 xlsx。 */
function storedZip(files: Record<string, string>): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const entries = Object.entries(files);
  for (const [name, content] of entries) {
    const data = Buffer.from(content, 'utf8');
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    chunks.push(local, nameBytes, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt32LE(crc32(data), 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

test('readWorkbookGrids：自闭合空单元格 <c .../> 不吞下一格，既有取值形态不变', () => {
  const workbookXml = '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const relsXml = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
  const sharedXml = '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>SharedVal</t></si></sst>';
  const sheetXml = '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    + '<row r="1"><c r="A1" t="inlineStr"><is><t>ColA</t></is></c><c r="B1" t="inlineStr"><is><t>ColB</t></is></c></row>'
    + '<row r="2"><c r="A2" s="190"/><c r="B2" s="190" t="inlineStr"><is><t xml:space="preserve">AE</t></is></c><c r="C2" s="190"/>'
    + '<c r="D2" t="s"><v>0</v></c><c r="E2" t="inlineStr"><is><t>Rich</t><t>Text</t></is></c><c r="F2" s="1"></c><c r="G2"/></row>'
    + '</sheetData></worksheet>';
  const grids = readWorkbookGrids(storedZip({
    'xl/workbook.xml': workbookXml,
    'xl/_rels/workbook.xml.rels': relsXml,
    'xl/sharedStrings.xml': sharedXml,
    'xl/worksheets/sheet1.xml': sheetXml,
  }));
  const grid = grids.get('Data');
  assert.ok(grid);
  assert.deepEqual(grid[0], ['ColA', 'ColB']);
  // A2 自闭合空 → ''，B2 仍为 AE；C2 空、D2 共享串、E2 富文本多 t、F2 显式空、G2 末尾自闭合。
  assert.deepEqual(grid[1], ['', 'AE', '', 'SharedVal', 'RichText', '', '']);
});

test('readWorkbookGrids：自闭合空行 <row .../> 不吞下一行', () => {
  const workbookXml = '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const relsXml = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
  const sheetXml = '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    + '<row r="1"><c r="A1" t="inlineStr"><is><t>H</t></is></c></row>'
    + '<row r="2" ht="15"/>'
    + '<row r="3"><c r="A3" t="inlineStr"><is><t>R3</t></is></c></row>'
    + '<row r="4"><c r="A4" t="inlineStr"><is><t>R4</t></is></c></row>'
    + '</sheetData></worksheet>';
  const grids = readWorkbookGrids(storedZip({
    'xl/workbook.xml': workbookXml,
    'xl/_rels/workbook.xml.rels': relsXml,
    'xl/worksheets/sheet1.xml': sheetXml,
  }));
  const grid = grids.get('Data');
  assert.ok(grid);
  assert.deepEqual(grid[0], ['H']);
  assert.deepEqual(grid[1], [], '第 2 行自闭合空行保持为空，不吞第 3 行');
  assert.deepEqual(grid[2], ['R3']);
  assert.deepEqual(grid[3], ['R4']);
});

test('extractRules：Form Name 与 FormOID 列分离，优先 Form Name 经字典解析，FormOID 仅作回退', () => {
  const fieldHeader = ['Add/Delete/Update', 'FormOID', 'Form Name', 'FieldOID', 'PreText'];
  const dictGrid: SheetGrid = [
    fieldHeader,
    ['', 'AE_OID', 'AE Name', 'AE_STARTAT', 'Start Date'],
    ['', 'AE_OID', 'AE Name', 'AE_ENDAT', 'End Date'],
  ];
  const dict = buildFieldDictionary(new Map([['Field Edit Checks', dictGrid]]));
  assert.equal(dict.byForm.get('ae name'), 'ae_oid');

  const makeFieldRow = (formOid: string): string[] => ['', formOid, 'AE Name', 'AE_STARTAT', 'Start Date'];
  const fieldRules = extractRules([
    fieldHeader,
    makeFieldRow('AE_OID'),
    makeFieldRow(''),
    makeFieldRow('OTHER_OID'),
  ] as SheetGrid, 'FieldEditChecks', dict).rules;
  assert.equal(fieldRules.length, 3);
  for (const rule of fieldRules) {
    assert.equal(rule.ambiguous, false);
    assert.equal(rule.key, fieldRules[0]?.key, 'Form Name 相同则 FormOID 列空/异值仍归同一规则键');
  }

  const editHeader = ['Unique ID', 'FormOID', 'Form Name', 'Query Targeted Field', 'Logic'];
  const withFormOid = extractRules([editHeader, ['EC-1', 'AE_OID', 'AE Name', 'Start Date', 'x = 1']] as SheetGrid, 'EditChecks', dict).rules[0];
  assert.ok(withFormOid);
  const blankFormOid = extractRules([editHeader, ['EC-1', '', 'AE Name', 'Start Date', 'x = 1']] as SheetGrid, 'EditChecks', dict).rules[0];
  assert.ok(blankFormOid);
  assert.equal(blankFormOid.key, withFormOid.key, 'FormOID 为空时仍从第 3 列 Form Name 取表单');

  const reversed = extractRules(
    [['Unique ID', 'Form Name', 'FormOID', 'Query Targeted Field', 'Logic'], ['EC-1', 'AE Name', '', 'Start Date', 'x = 1']] as SheetGrid,
    'EditChecks', dict,
  ).rules[0];
  assert.equal(reversed?.key, withFormOid.key, 'Form Name 排在 FormOID 前也取 Form Name');

  const oidOnly = extractRules(
    [['Unique ID', 'FormOID', 'Query Targeted Field', 'Logic'], ['EC-1', 'AE_OID', 'Start Date', 'x = 1']] as SheetGrid,
    'EditChecks', dict,
  ).rules[0];
  assert.equal(oidOnly?.key, withFormOid.key, '无 Form Name 列时回退 FormOID');

  const cnForm = extractRules(
    [['Unique ID', '表单', 'Query Targeted Field', 'Logic'], ['EC-1', 'AE Name', 'Start Date', 'x = 1']] as SheetGrid,
    'EditChecks', dict,
  ).rules[0];
  assert.equal(cnForm?.key, withFormOid.key, '既有中文「表单」列谓词保持生效');
});

test('readWorkbookGrids：行/列引用越 Excel 上限显式拒绝，不做稀疏放大', () => {
  const workbookXml = '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const relsXml = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
  const rowXml = '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1048577"><c r="A1048577" t="inlineStr"><is><t>X</t></is></c></row></sheetData></worksheet>';
  const colXml = '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="XFE1" t="inlineStr"><is><t>X</t></is></c></row></sheetData></worksheet>';
  assert.throws(() => readWorkbookGrids(storedZip({ 'xl/workbook.xml': workbookXml, 'xl/_rels/workbook.xml.rels': relsXml, 'xl/worksheets/sheet1.xml': rowXml })), /XLSX_BAD_ZIP:row-ref-out-of-range/);
  assert.throws(() => readWorkbookGrids(storedZip({ 'xl/workbook.xml': workbookXml, 'xl/_rels/workbook.xml.rels': relsXml, 'xl/worksheets/sheet1.xml': colXml })), /XLSX_BAD_ZIP:col-ref-out-of-range/);
});

test('readWorkbookGrids：谎报本地偏移的 ZIP 条目显式拒绝，不越界读取', () => {
  const workbookXml = '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const relsXml = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
  const sheetXml = '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>H</t></is></c></row></sheetData></worksheet>';
  const bytes = Buffer.from(storedZip({ 'xl/workbook.xml': workbookXml, 'xl/_rels/workbook.xml.rels': relsXml, 'xl/worksheets/sheet1.xml': sheetXml }));
  for (let i = 0; i < bytes.length - 4; i++) {
    if (bytes.readUInt32LE(i) === 0x02014b50) bytes.writeUInt32LE(0xfffffff0, i + 42);
  }
  assert.throws(() => readWorkbookGrids(bytes), /XLSX_BAD_ZIP:local-offset/);
});

test('readWorkbookGrids：单条目解压超上限显式拒绝（解压炸弹封顶）', () => {
  // 160MB 恒定字节经 zipSync 压成极小条目，但声明解压值 160MB > 128MB 单条目上限 → 解压时显式拒绝。
  const bomb = Buffer.from(zipSync({ 'xl/bomb.bin': Buffer.alloc(160 * 1024 * 1024, 65) }));
  assert.throws(() => readWorkbookGrids(bomb), /XLSX_BAD_ZIP:inflate/);
});

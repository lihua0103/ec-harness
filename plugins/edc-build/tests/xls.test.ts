/** SpreadsheetML 解析/写出合同：ss:Index 位移（缺 Index=上一格+1、空 Cell 占位）、
 *  标准 sheet 名保全、写出与解析互逆、DOCTYPE 拒绝。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emitSpreadsheetML, parseSpreadsheetML, RAVE_STANDARD_SHEETS } from '../src/edc/rave/xls.ts';

const wrap = (rows: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">\n<Worksheet ss:Name="CRFDraft"><Table>${rows}</Table></Worksheet>\n</Workbook>`;

test('ss:Index displacement: explicit index, +1 fallback and empty-cell placeholder', () => {
  const grid = parseSpreadsheetML(Buffer.from(wrap(
    '<Row><Cell ss:Index="2"><Data ss:Type="String">B</Data></Cell>'
    + '<Cell><Data ss:Type="String">C</Data></Cell>'
    + '<Cell/>'
    + '<Cell ss:Index="5"><Data ss:Type="String">F</Data></Cell></Row>')));
  const row = grid['CRFDraft'][0];
  assert.equal(row[1], 'B');
  assert.equal(row[2], 'C');
  assert.equal(row[3], '');
  assert.equal(row[4], 'F');
});

test('missing ss:Index takes previous index + 1, not cell count + 1', () => {
  const grid = parseSpreadsheetML(Buffer.from(wrap(
    '<Row><Cell ss:Index="3"><Data ss:Type="String">X</Data></Cell>'
    + '<Cell><Data ss:Type="String">Y</Data></Cell></Row>')));
  const row = grid['CRFDraft'][0];
  // 只出现 2 个 Cell，但列位是 3 和 4，不是 1 和 2。
  assert.equal(row[2], 'X');
  assert.equal(row[3], 'Y');
  assert.equal(row.length, 4);
  assert.equal(row[0], undefined);
});

test('emit keeps every standard sheet and round-trips sparse rows through ss:Index', () => {
  const emitted = emitSpreadsheetML({ CRFDraft: [['H1', 'H2'], ['', 'b', 'c']], Extra: [['ignored']] });
  const text = emitted.toString('utf8');
  for (const name of RAVE_STANDARD_SHEETS) assert.ok(text.includes(`ss:Name="${name}"`), `missing sheet ${name}`);
  const grid = parseSpreadsheetML(emitted);
  // 全部标准 sheet 名都在；清单之外的 sheet（如真实导出的非标准名矩阵网格）追加保留，不丢弃。
  for (const name of RAVE_STANDARD_SHEETS) assert.ok(name in grid, `missing sheet ${name}`);
  assert.deepEqual(grid['Extra'], [['ignored']]);
  // 空 Cell 占位往返：第 1 列的空位解析回来仍是第 1 列（值 ''），b/c 落在第 2、3 列。
  const roundTripped = grid['CRFDraft'][1];
  assert.equal(roundTripped[0], '');
  assert.equal(roundTripped[1], 'b');
  assert.equal(roundTripped[2], 'c');
  assert.ok(text.includes('<Row><Cell/><Cell><Data ss:Type="String">b</Data></Cell><Cell><Data ss:Type="String">c</Data></Cell></Row>'));
});

test('DOCTYPE/ENTITY and non-XML input are rejected (fail closed)', () => {
  assert.throws(() => parseSpreadsheetML(Buffer.from(wrap('<Row/>').replace('<Workbook', '<!DOCTYPE Workbook><Workbook'))), /ALS_XML_INVALID/);
  assert.throws(() => parseSpreadsheetML(Buffer.from('not xml', 'utf8')), /ALS_XML_INVALID/);
});

test('special characters round-trip: & < > quotes are escaped once on emit and decoded once on parse', () => {
  const text = `A&B <x> "引号" '单引号'`;
  const grid = parseSpreadsheetML(emitSpreadsheetML({ Fields: [['PreText'], [text]] }));
  assert.equal(grid['Fields'][1][0], text);
  // 产物里不出现双重转义（&amp;amp;）。
  assert.ok(!emitSpreadsheetML({ Fields: [['PreText'], [text]] }).toString('utf8').includes('&amp;amp;'));
});

test('decreasing or duplicate ss:Index fails closed with ALS_CELL_INDEX_INVALID', () => {
  assert.throws(
    () => parseSpreadsheetML(Buffer.from(wrap('<Row><Cell ss:Index="3"><Data ss:Type="String">X</Data></Cell><Cell ss:Index="2"><Data ss:Type="String">Y</Data></Cell></Row>'))),
    /ALS_CELL_INDEX_INVALID/,
  );
  assert.throws(
    () => parseSpreadsheetML(Buffer.from(wrap('<Row><Cell ss:Index="2"><Data ss:Type="String">X</Data></Cell><Cell ss:Index="2"><Data ss:Type="String">Y</Data></Cell></Row>'))),
    /ALS_CELL_INDEX_INVALID/,
  );
});

// P-24：ss:Index 无上界会把稀疏行撑成巨数组——超列上限 fail-closed；上限内的合法列位照常解析。
test('ss:Index beyond the column ceiling fails closed instead of growing a sparse row (P-24)', () => {
  assert.throws(
    () => parseSpreadsheetML(Buffer.from(wrap('<Row><Cell ss:Index="1"><Data ss:Type="String">A</Data></Cell><Cell ss:Index="99999999"><Data ss:Type="String">X</Data></Cell></Row>'))),
    /ALS_CELL_INDEX_INVALID/,
  );
  const grid = parseSpreadsheetML(Buffer.from(wrap('<Row><Cell ss:Index="16384"><Data ss:Type="String">EDGE</Data></Cell></Row>')));
  assert.equal(grid['CRFDraft'][0][16383], 'EDGE');
});

/** CRF Matrix 解析合同：列识别（第 1 列表名、FormOID、访视区间、最新 Comments）、空行跳过、
 *  缺关键列 fail-closed。xlsx 夹具用 fflate 现场构造（最小 OOXML）。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { parseMatrix } from '../src/model/matrix.ts';

const cellXml = (ref: string, value: string): string =>
  `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
const rowXml = (row: number, cells: string[]): string =>
  `<row r="${row}">${cells}</row>`;

function makeMatrix(rows: string[][]): Buffer {
  const sheetRows = rows
    .map((cells, index) => rowXml(index + 1, cells.map((value, column) => cellXml(`${String.fromCharCode(65 + column)}${index + 1}`, value))))
    .join('');
  const zip = zipSync({
    'xl/workbook.xml': strToU8('<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="CRF Matrix" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': strToU8(`<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`),
  });
  return Buffer.from(zip);
}

const HEADER = ['Form', 'FormOID', 'Participant Identifier', 'Screening', 'Baseline', 'Unscheduled Visit', 'Comments', 'Comments-20261201'];

test('parseMatrix identifies visit range, latest dated comments column and skips blank rows', async () => {
  const matrix = await parseMatrix(makeMatrix([
    HEADER,
    ['AE', 'AE', 'X', 'X', '', 'X', 'old comment', 'latest comment'],
    ['', '', '', '', '', '', '', ''],
    ['VS', 'VS', 'X', '', '', '', '', 'dated note'],
  ]));
  assert.deepEqual(matrix.headers, HEADER);
  assert.equal(matrix.latestCommentsColumn, 'Comments-20261201');
  assert.deepEqual(matrix.visitColumns, ['Participant Identifier', 'Screening', 'Baseline', 'Unscheduled Visit']);
  assert.equal(matrix.rows.length, 2);
  assert.deepEqual(
    matrix.rows[0],
    { row: 2, formName: 'AE', formOid: 'AE', comments: 'latest comment', visits: ['Participant Identifier', 'Screening', 'Unscheduled Visit'] },
  );
  assert.deepEqual(matrix.rows[1], { row: 4, formName: 'VS', formOid: 'VS', comments: 'dated note', visits: ['Participant Identifier'] });
});

test('parseMatrix falls back to the undated Comments column when no dated column exists', async () => {
  const matrix = await parseMatrix(makeMatrix([
    ['Form', 'FormOID', 'Participant Identifier', 'Unscheduled Visit', 'Comments'],
    ['AE', 'AE', 'X', '', 'only comment'],
  ]));
  assert.equal(matrix.latestCommentsColumn, 'Comments');
  assert.equal(matrix.rows[0].comments, 'only comment');
});

test('parseMatrix fails closed on missing FormOID or visit columns', async () => {
  await assert.rejects(
    parseMatrix(makeMatrix([['Form', 'Other'], ['AE', 'X']])),
    /MATRIX_FORMOID_COLUMN_MISSING/,
  );
  await assert.rejects(
    parseMatrix(makeMatrix([['Form', 'FormOID', 'Screening'], ['AE', 'AE', 'X']])),
    /MATRIX_VISIT_COLUMNS_MISSING/,
  );
});

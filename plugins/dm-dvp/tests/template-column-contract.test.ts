/** 母本列映射契约：实物母本的 FEC J 列头可能乱码、MR E 列名为 Query Targeted Field。
 *  默认映射必须按生成列位显式落位，否则 H/I/J 与 MR E 会被静默丢列。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeWorkbook } from './fixtures/make-xlsx.js';
import { transplantToTemplate, TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS, defaultTemplateMappings } from '../src/template-xlsx.js';
import { readInputWorkbook } from '../src/inputs.js';

const FEC_HEADERS = [
  'Add/Delete/Update (applicable for database amendment)', 'FormOID', 'Form Name', 'FieldOID', 'PreText',
  'ControlType', 'DataFormat', 'Is Required (True/False)', 'Query Future Date (True / False)',
  'Query Nok;156a4g0e21h (True / False)', 'DM Comments', '', '', '',
];
const MR_HEADERS = [
  'Unique ID (provided by DBD)', 'Add/Delete/Update (applicable for database amendment)', 'Visits Applied To',
  'Form Name', 'Query Targeted Field', 'Report Description', 'Discrepancy Text Message', 'DM Comments', 'DBD Comments',
];

test('默认 11 列布局：跳过生成侧 IsLog（母本无此列），IsRequired/QFD/QNC 落位 H/I/J', async () => {
  const mother = makeWorkbook([
    { name: 'Field Edit Checks', rows: [FEC_HEADERS, new Array(14).fill('')] },
  ]);
  const sheets = [{
    name: 'Edit Checks(Field Level)',
    rows: [
      ['Add/Delete/Update', 'FormOID', 'Form Name', 'FieldOID', 'PreText', 'ControlType', 'DataFormat', 'IsLog', 'IsRequired', 'QueryFutureDate', 'QueryNonConformance'],
      ['', 'AE', 'Adverse Event', 'AEEND', 'End Date', 'DateTime', 'dd MMM yyyy', 'TRUE', 'FALSE', 'TRUE', 'FALSE'],
    ],
  }];
  const { buffer } = transplantToTemplate(new Uint8Array(mother), sheets, defaultTemplateMappings({ fieldLevelLayout: 'default' }));
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-colmap-11-'));
  try {
    writeFileSync(join(dir, 'out.xlsx'), buffer);
    const inventory = await readInputWorkbook(dir, 'out.xlsx');
    assert.equal(inventory.kind, 'inventory');
    if (inventory.kind !== 'inventory') return;
    const fec = inventory.sheets.find((s) => s.name === 'Field Edit Checks');
    assert.ok(fec);
    const read = await readInputWorkbook(dir, 'out.xlsx', fec!.sheetId, { startRow: 2, endRow: 2 });
    assert.equal(read.kind, 'sheet');
    if (read.kind !== 'sheet') return;
    const cells = new Map(read.cells.map((c) => [c.ref, c.value]));
    assert.equal(cells.get('H2'), 'FALSE', 'H=Is Required');
    assert.equal(cells.get('I2'), 'TRUE', 'I=Query Future Date');
    assert.equal(cells.get('J2'), 'FALSE', 'J=Query Non-Conformance');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('默认母本映射：FEC J 乱码列与 MR E 列按位落位，不被语义对齐丢弃', async () => {
  const mother = makeWorkbook([
    { name: 'Field Edit Checks', rows: [FEC_HEADERS, new Array(14).fill('')] },
    { name: 'Manual Review', rows: [['NOTE: synthetic'], MR_HEADERS, new Array(9).fill('')] },
  ]);
  const sheets = [
    {
      name: 'Edit Checks(Field Level)',
      rows: [
        FEC_HEADERS.slice(0, 10),
        ['', 'AE', 'Adverse Event', 'AEEND', 'End Date', 'DateTime', 'dd MMM yyyy', 'TRUE', 'FALSE', 'TRUE'],
      ],
    },
    {
      name: 'Manual Review',
      rows: [
        ['NOTE: synthetic'],
        ['Unique ID (provided by DBD)', 'Add/Delete/Update (applicable for database amendment)', 'Visits Applied To', 'Form Name', 'Field Name', 'Report Description', 'Discrepancy Text Message', 'Logic'],
        ['MR-01', '', 'All', 'Adverse Event', 'AE Term', 'Review AE term', 'Please review', 'synthetic'],
      ],
    },
  ];
  const { buffer } = transplantToTemplate(new Uint8Array(mother), sheets, TEMPLATE_TRANSPLANT_DEFAULT_MAPPINGS);
  const dir = mkdtempSync(join(tmpdir(), 'dm-dvp-colmap-'));
  try {
    writeFileSync(join(dir, 'out.xlsx'), buffer);
    const inventory = await readInputWorkbook(dir, 'out.xlsx');
    assert.equal(inventory.kind, 'inventory');
    if (inventory.kind !== 'inventory') return;
    const fec = inventory.sheets.find((s) => s.name === 'Field Edit Checks');
    const mr = inventory.sheets.find((s) => s.name === 'Manual Review');
    assert.ok(fec && mr);

    const fecRead = await readInputWorkbook(dir, 'out.xlsx', fec!.sheetId, { startRow: 1, endRow: 3 });
    assert.equal(fecRead.kind, 'sheet');
    if (fecRead.kind === 'sheet') {
      const cells = new Map(fecRead.cells.map((c) => [c.ref, c.value]));
      assert.equal(cells.get('H2'), 'TRUE', 'FEC H 列必须落位');
      assert.equal(cells.get('I2'), 'FALSE', 'FEC I 列必须落位');
      assert.equal(cells.get('J2'), 'TRUE', 'FEC J 列（乱码列头）必须落位');
    }

    const mrRead = await readInputWorkbook(dir, 'out.xlsx', mr!.sheetId, { startRow: 1, endRow: 4 });
    assert.equal(mrRead.kind, 'sheet');
    if (mrRead.kind === 'sheet') {
      const cells = new Map(mrRead.cells.map((c) => [c.ref, c.value]));
      assert.equal(cells.get('E3'), 'AE Term', 'MR E 列（Query Targeted Field）必须落位');
      assert.equal(cells.get('H3') ?? '', '', '生成侧 Logic 不得误写进 DM Comments');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

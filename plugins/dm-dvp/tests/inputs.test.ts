/** 输入发现与通用工作簿读取（2026-11-24）：目录扫描的分类、取舍与上限；任意工作簿（含 DVP 模板）
 *  与 Cover/Approval 的原值读取、行窗口与路径越界。夹具全部人工合成，禁止来自临床数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readInputWorkbook, scanInputs, deriveAlsInputExpectation } from '../src/inputs.js';
import { AlsDialectError } from '../src/als-input-dialect.js';
import { DvpError } from '../src/parse.js';
import { makeWorkbook } from './fixtures/make-xlsx.js';

const ALS_SHEETS = [
  { name: 'Cover', rows: [['ALS_COVER_CANARY']] },
  { name: 'Datasets', rows: [['DATASET', 'LABEL'], ['AE', 'Adverse Events'], ['DM', 'Demography']] },
  { name: 'Variables', rows: [
    ['DATASET', 'VARIABLE', 'LABEL', 'TYPE'],
    ['AE', 'AETERM', 'Reported Term', 'CHAR'],
    ['AE', 'AESTDT', 'Start Date', 'NUM'],
    ['DM', 'AGE', 'Age', 'NUM'],
  ] },
  { name: 'Hidden Notes', rows: [['NOTE']], state: 'hidden' as const },
];

function withFiles(layout: Record<string, string | Buffer>): string {
  const directory = mkdtempSync(join(tmpdir(), 'dm-dvp-inputs-'));
  for (const [relative, content] of Object.entries(layout)) {
    const target = join(directory, relative);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
  return directory;
}

const codeOf = (error: unknown): string => (error instanceof DvpError ? error.code : String(error));
const isCode = (code: string) => (error: unknown): boolean => codeOf(error) === code;

test('scan lists protocols and workbooks recursively, counts the rest, and reports properties only', async () => {
  const als = makeWorkbook(ALS_SHEETS);
  const directory = withFiles({
    '1-Protocal/study.pdf': '%PDF-1.4 synthetic',
    '2-ALS/als.xlsx': als,
    '2-ALS/legacy.xls': 'legacy-bytes',
    '3-DVP/dvp.xlsm': 'xlsm-bytes',
    'notes/README.md': 'readme',
    'notes/requirements.docx': 'docx-bytes',
    'notes/data.csv': 'a,b',
    'noext': '',
  });
  const scan = await scanInputs(directory);
  assert.equal(scan.files.map((file) => file.path).join('|'), '1-Protocal/study.pdf|2-ALS/als.xlsx|2-ALS/legacy.xls|3-DVP/dvp.xlsm|notes/requirements.docx', 'sorted by relative path with / separators');
  assert.equal(scan.files.map((file) => file.kind).join(','), 'protocol,workbook,unsupportedWorkbook,workbook,protocol');
  assert.equal(JSON.stringify(scan.summary), JSON.stringify({ protocol: 2, workbook: 2, unsupportedWorkbook: 1 }));
  assert.equal(JSON.stringify(scan.other), JSON.stringify({ '(none)': 1, csv: 1, md: 1 }), 'other types are counted per extension in key order, not listed');
  assert.equal(JSON.stringify(scan.scanned), JSON.stringify({ files: 8, directories: 4, truncated: false }));
  assert.equal(scan.files[1]?.bytes, als.length, 'size is the real file size');
  assert.ok(scan.files.every((file) => Number.isSafeInteger(file.bytes) && !Number.isNaN(Date.parse(file.modifiedAt))), 'size and ISO modified time for every listed file');
  assert.equal(scan.notices.length, 1, 'only the legacy-workbook notice applies');
  assert.match(scan.notices[0] ?? '', /LEGACY_WORKBOOK_NOT_READABLE/);
  // Presence only: no file content reaches the result.
  assert.equal(JSON.stringify(scan).includes('ALS_COVER_CANARY'), false);
  assert.equal(JSON.stringify(scan).includes('Adverse Events'), false);
});

test('scan honours recursion and depth, skips tooling state, and never follows links', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'dm-dvp-inputs-outside-'));
  writeFileSync(join(outside, 'linked.pdf'), '%PDF-linked');
  const directory = withFiles({
    'top.pdf': '%PDF-top',
    // Depth 1 files: listed as soon as recursion reaches one level — unless their directory is skipped.
    'nested/inner.pdf': '%PDF-inner',
    '.platform/state.pdf': '%PDF-dot-directory',
    'node_modules/dep.pdf': '%PDF-node-modules',
    // Depth 2: beyond maxDepth 1.
    'nested/deeper/deep.pdf': '%PDF-deep',
    'plain.txt': 'text',
  });
  try {
    symlinkSync(outside, join(directory, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir');
    const paths = (scan: Awaited<ReturnType<typeof scanInputs>>): string => scan.files.map((file) => file.path).join(',');
    assert.equal(paths(await scanInputs(directory, { recursive: false })), 'top.pdf', 'recursive=false reads the top level only');
    const depth0 = await scanInputs(directory, { maxDepth: 0 });
    assert.equal(paths(depth0), 'top.pdf', 'maxDepth=0 reads the top level only');
    assert.match(depth0.notices.join('\n'), /DEPTH_REACHED/, 'unvisited depth is announced, not silently dropped');
    const depth1 = await scanInputs(directory, { maxDepth: 1 });
    assert.equal(paths(depth1), 'nested/inner.pdf,top.pdf', 'depth 1 is read; deeper files and skipped directories are not');
    assert.match(depth1.notices.join('\n'), /DEPTH_REACHED/);
    assert.equal(JSON.stringify(depth1).includes('linked.pdf'), false, 'a linked directory is not followed');
    assert.equal(JSON.stringify(depth1.other), JSON.stringify({ txt: 1 }));
    const full = await scanInputs(directory);
    assert.equal(paths(full), 'nested/deeper/deep.pdf,nested/inner.pdf,top.pdf', 'the default recursion reaches depth 2 and keeps skipping tooling state');
    assert.equal(full.notices.length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('an oversized directory is truncated and says so', async () => {
  const layout: Record<string, string> = {};
  for (let index = 0; index < 501; index += 1) layout[`f${String(index).padStart(4, '0')}.pdf`] = 'x';
  const scan = await scanInputs(withFiles(layout));
  assert.equal(scan.files.length, 500, 'the list stops at the cap');
  assert.equal(scan.summary.protocol, 501, 'the summary still counts every file that was seen');
  assert.equal(scan.scanned.truncated, true);
  assert.match(scan.notices.join('\n'), /SCAN_TRUNCATED/);
});

test('scan refuses what is not a directory and an invalid depth', async () => {
  const directory = withFiles({ 'file.pdf': 'x' });
  await assert.rejects(() => scanInputs(join(directory, 'missing')), isCode('DIRECTORY_NOT_FOUND'));
  await assert.rejects(() => scanInputs(join(directory, 'file.pdf')), isCode('NOT_A_DIRECTORY'));
  await assert.rejects(() => scanInputs(directory, { maxDepth: -1 }), isCode('SCAN_DEPTH_INVALID'));
  await assert.rejects(() => scanInputs(directory, { maxDepth: 1.5 }), isCode('SCAN_DEPTH_INVALID'));
});

test('an ALS workbook yields an inventory, then a whole sheet or a row window', async () => {
  const directory = withFiles({ 'als.xlsx': makeWorkbook(ALS_SHEETS) });
  const inventory = await readInputWorkbook(directory, 'als.xlsx');
  assert.ok(inventory.kind === 'inventory');
  assert.equal(
    inventory.sheets.map((sheet) => `${sheet.sheetId}:${sheet.name}:${sheet.role}`).join(' | '),
    'sheet-1:Cover:cover | sheet-2:Datasets:unknown | sheet-3:Variables:unknown | sheet-4:Hidden Notes:unknown',
    'roles are classified by name; hidden state is reported, not hidden',
  );
  assert.match(inventory.sha256, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(inventory).includes('ALS_COVER_CANARY'), false, 'an inventory carries sheet names only');

  const whole = await readInputWorkbook(directory, 'als.xlsx', 'sheet-3');
  assert.ok(whole.kind === 'sheet');
  assert.equal(whole.window, null);
  assert.equal(whole.rowCount, 4);
  assert.equal(
    whole.cells.slice(0, 4).map((cell) => `${cell.ref}=${cell.value}(${cell.type})`).join(' | '),
    'A1=DATASET(inlineStr) | B1=VARIABLE(inlineStr) | C1=LABEL(inlineStr) | D1=TYPE(inlineStr)',
  );

  const window = await readInputWorkbook(directory, 'als.xlsx', 'sheet-3', { startRow: 2, endRow: 3 });
  assert.ok(window.kind === 'sheet');
  assert.equal(JSON.stringify(window.window), JSON.stringify({ startRow: 2, endRow: 3 }));
  assert.equal(window.cells.map((cell) => cell.ref).join(','), 'A2,B2,C2,D2,A3,B3,C3,D3', 'the window is inclusive on both ends');
});

test('Cover and Approval sheets are read with their original values in any workbook, and bad references are refused', async () => {
  const directory = withFiles({ 'als.xlsx': makeWorkbook([...ALS_SHEETS, { name: 'Approval Form', rows: [['SIGNATURE_CANARY']] }]) });
  const cover = await readInputWorkbook(directory, 'als.xlsx', 'sheet-1');
  assert.ok(cover.kind === 'sheet');
  assert.equal(JSON.stringify(cover.cells).includes('ALS_COVER_CANARY'), true, 'Cover cell values come back verbatim');
  const approval = await readInputWorkbook(directory, 'als.xlsx', 'sheet-5');
  assert.ok(approval.kind === 'sheet');
  assert.equal(JSON.stringify(approval.cells).includes('SIGNATURE_CANARY'), true, 'Approval cell values come back verbatim');
  await assert.rejects(readInputWorkbook(directory, 'als.xlsx', 'sheet-99'), isCode('UNKNOWN_SHEET'));
  await assert.rejects(readInputWorkbook(directory, 'als.xlsx', 'sheet-2', { startRow: 0, endRow: 3 }), isCode('WINDOW_INVALID'));
  await assert.rejects(readInputWorkbook(directory, 'als.xlsx', 'sheet-2', { startRow: 5, endRow: 3 }), isCode('WINDOW_INVALID'));
});

test('a DVP template workbook is read through the generic tool too, including its Cover and unknown sheets', async () => {
  const directory = withFiles({
    'template.xlsx': makeWorkbook([
      { name: 'Cover', rows: [['COVER_CANARY']] },
      { name: 'Edit Checks', rows: [['Unique ID', 'Logic'], ['EC-1', 'fire when A > B']] },
      { name: 'Manual Review', rows: [['Unique ID'], ['MR-1']] },
      { name: 'Extra Notes', rows: [['UNKNOWN_CANARY']] },
    ]),
  });
  const inventory = await readInputWorkbook(directory, 'template.xlsx');
  assert.ok(inventory.kind === 'inventory');
  assert.deepEqual(
    inventory.sheets.map((sheet) => sheet.role),
    ['cover', 'crossField', 'manualReview', 'unknown'],
    'roles are reported for template sheets as well',
  );
  const cover = await readInputWorkbook(directory, 'template.xlsx', 'sheet-1');
  assert.ok(cover.kind === 'sheet');
  assert.equal(JSON.stringify(cover.cells).includes('COVER_CANARY'), true, 'the template Cover content is readable verbatim');
  const unknown = await readInputWorkbook(directory, 'template.xlsx', 'sheet-4');
  assert.ok(unknown.kind === 'sheet');
  assert.equal(JSON.stringify(unknown.cells).includes('UNKNOWN_CANARY'), true);
});

test('dynamic / version-history sheet names alone do not make a workbook a DVP template', async () => {
  const directory = withFiles({
    'spec.xlsx': makeWorkbook([
      { name: 'Version History', rows: [['Version'], ['1.0']] },
      { name: 'Dynamic', rows: [['Unique ID', 'Field Name'], ['DY-1', 'SPEC_VALUE']] },
    ]),
  });
  const read = await readInputWorkbook(directory, 'spec.xlsx', 'sheet-2');
  assert.ok(read.kind === 'sheet');
  assert.equal(read.cells.map((cell) => cell.value).join(','), 'Unique ID,Field Name,DY-1,SPEC_VALUE');
});

test('reads stay inside the operator directory and explain legacy formats', async () => {
  const sibling = withFiles({ 'outside.xlsx': makeWorkbook([{ name: 'Data', rows: [['OUTSIDE_CANARY']] }]) });
  const directory = withFiles({ 'legacy.xls': 'legacy-bytes', 'notes.txt': 'not a workbook' });
  try {
    await assert.rejects(readInputWorkbook(directory, join(sibling, 'outside.xlsx')), isCode('WORKBOOK_OUTSIDE_DIRECTORY'));
    await assert.rejects(readInputWorkbook(directory, 'legacy.xls'), (error: unknown) => {
      assert.ok(error instanceof DvpError);
      assert.equal(error.code, 'WORKBOOK_NOT_XLSX');
      assert.match(error.message, /\.xls/, 'the legacy format is named so the caller knows to convert');
      return true;
    });
    await assert.rejects(readInputWorkbook(directory, 'notes.txt'), isCode('WORKBOOK_NOT_XLSX'));
    await assert.rejects(readInputWorkbook(directory, 'missing.xlsx'), isCode('WORKBOOK_NOT_FOUND'));
  } finally {
    rmSync(sibling, { recursive: true, force: true });
  }
});

test('inputPlan ranks inputs by named role: ALS/protocol first, aCRF on-demand, blank CRF not read', async () => {
  const directory = withFiles({
    '1-Protocal/study.pdf': '%PDF-1.4 synthetic',
    '2-ALS/ALS_export.xlsx': makeWorkbook(ALS_SHEETS),
    '4-aCRF/aCRF_annotated.pdf': '%PDF-annotated',
    '5-BlankCRF/Blank_CRF.pdf': '%PDF-blank',
    '3-DVP/DVP_v2.xlsx': makeWorkbook([{ name: 'Cover', rows: [['X']] }]),
  });
  const scan = await scanInputs(directory);
  const plan = scan.inputPlan;
  // Priority order first, then by path: the main-basis documents come before on-demand, and unread files come last.
  // 文件名带 DVP 的交付件不再判为模板（DVP-04）：与 ALS/方案同为参考工作簿，不作生成模板。
  assert.deepEqual(
    plan.map((entry) => [entry.role, entry.priority]),
    [
      ['protocol', 1],
      ['als', 1],
      ['workbook', 2],
      ['aCRF', 3],
      ['blankCRF', null],
    ],
  );
  const acrf = plan.find((entry) => entry.role === 'aCRF');
  assert.match(acrf?.advice ?? '', /on-demand/, 'aCRF is marked on-demand, not a default read');
  const blank = plan.find((entry) => entry.role === 'blankCRF');
  assert.equal(blank?.priority, null, 'blank CRF is not read');
  // Roles come from the file name only: no file content reaches the plan.
  assert.equal(JSON.stringify(plan).includes('ALS_COVER_CANARY'), false);
  rmSync(directory, { recursive: true, force: true });
});

test('模板注册表缓存不是可读输入：read_workbook 拒绝 .dvp-template-cache/registry-*.xlsx', async () => {
  const cache = makeWorkbook([{ name: 'Edit Checks', rows: [['Unique ID', 'Logic'], ['EC-01', 'fire when A > B']] }]);
  const directory = withFiles({
    '.dvp-template-cache/registry-v1-0d714be6d300.xlsx': cache,
    '2-ALS/als.xlsx': makeWorkbook(ALS_SHEETS),
  });
  await assert.rejects(
    readInputWorkbook(directory, '.dvp-template-cache/registry-v1-0d714be6d300.xlsx'),
    isCode('TEMPLATE_CACHE_READ_FORBIDDEN'),
  );
  await assert.rejects(
    readInputWorkbook(directory, '.dvp-template-cache/registry-v1-0d714be6d300.xlsx', '1'),
    isCode('TEMPLATE_CACHE_READ_FORBIDDEN'),
  );
});

test('a workbook whose name contains DVP is a reference workbook, never a template (DVP-04)', async () => {
  const directory = withFiles({
    '3-DVP/DVP_delivered.xlsx': makeWorkbook([{ name: 'Cover', rows: [['X']] }]),
    '3-DVP/dvp.xlsm': 'xlsm-bytes',
    '4-Other/notes.xlsx': makeWorkbook([{ name: 'Data', rows: [['Y']] }]),
  });
  const scan = await scanInputs(directory);
  assert.deepEqual(
    scan.inputPlan.map((entry) => [entry.path, entry.role]),
    [
      ['3-DVP/DVP_delivered.xlsx', 'workbook'],
      ['3-DVP/dvp.xlsm', 'workbook'],
      ['4-Other/notes.xlsx', 'workbook'],
    ],
    '文件名含 DVP 的工作簿一律 workbook，不得判为模板',
  );
  rmSync(directory, { recursive: true, force: true });
});

test('includeAlsSummary reads only sheet inventory plus the row-1 header per sheet', async () => {
  const directory = withFiles({ '2-ALS/ALS_export.xlsx': makeWorkbook(ALS_SHEETS) });
  const scan = await scanInputs(directory, { includeAlsSummary: true });
  assert.equal(scan.alsSummaries.length, 1);
  const summary = scan.alsSummaries[0] ?? { sheets: [] };
  const names = summary.sheets.map((sheet) => sheet.name).join(',');
  assert.ok(names.includes('Datasets') && names.includes('Variables'), 'visible sheets are inventoried');
  const variables = summary.sheets.find((sheet) => sheet.name === 'Variables');
  assert.deepEqual(variables?.headers ?? [], ['DATASET', 'VARIABLE', 'LABEL', 'TYPE'], 'headers come from row 1 only');
  assert.ok(!JSON.stringify(summary).includes('AETERM'), 'data rows beyond the header are not read');
  // Default stays content-free.
  const plain = await scanInputs(directory);
  assert.equal(plain.alsSummaries.length, 0);
  rmSync(directory, { recursive: true, force: true });
});

test('ALS 独立计数跨空窗继续：空窗不终止、单次开簿复用（P-11 回归）', async () => {
  const gap = Array.from({ length: 2000 }, () => [] as string[]);
  const directory = withFiles({
    'als.xlsx': makeWorkbook([
      {
        name: 'Fields',
        rows: [
          ['FieldOID', 'FormOID', 'FieldActive'],
          ['F1', 'FORM_A', 'true'],
          ...gap,
          ['F2', 'FORM_A', 'true'],
        ],
      },
    ]),
  });
  const expectation = await deriveAlsInputExpectation(directory);
  assert.ok(expectation);
  assert.deepEqual(expectation.sources, ['als.xlsx']);
  assert.equal(expectation.activeFields, 2, '第 1001–2000 行整窗为空也不终止扫描；第 2003 行仍被独立计数');
});

test('r10-L：Rave 已提供表缺必需键结构拒（不再静默空集）', async () => {
  const directory = withFiles({
    'als.xlsx': makeWorkbook([
      { name: 'Fields', rows: [['FormOID', 'FieldActive'], ['FORM_A', 'true']] },
    ]),
  });
  await assert.rejects(
    deriveAlsInputExpectation(directory),
    (error: unknown): boolean => error instanceof AlsDialectError && error.code === 'ALS_EXPECTATION_KEY_MISSING' && error.message.includes('fieldoid'),
  );
  rmSync(directory, { recursive: true, force: true });
});

test('r10-L：Rave 活动标志——明确假值与空值跳过（真零合法），陌生非空值整簿结构拒', async () => {
  const skipFalsy = withFiles({
    'als.xlsx': makeWorkbook([
      { name: 'Fields', rows: [
        ['FormOID', 'FieldOID', 'FieldActive'],
        ['FORM_A', 'F.OFF0', '0'],
        ['FORM_A', 'F.OFFNO', '否'],
        ['FORM_A', 'F.OFFF', 'f'],
        ['FORM_A', 'F.OFFEMPTY', ''],
        ['FORM_A', 'F.ON', 'true'],
      ] },
    ]),
  });
  const expectation = await deriveAlsInputExpectation(skipFalsy);
  assert.deepEqual(expectation?.fieldIds, ['FORM_A.F.ON'], '假值词表 {false,0,no,n,f,否} 与空值跳过，truthy 保持');
  rmSync(skipFalsy, { recursive: true, force: true });

  const directory = withFiles({
    'als.xlsx': makeWorkbook([
      { name: 'Fields', rows: [
        ['FormOID', 'FieldOID', 'FieldActive'],
        ['FORM_A', 'F.WILD', 'maybe'],
      ] },
    ]),
  });
  await assert.rejects(
    deriveAlsInputExpectation(directory),
    (error: unknown): boolean => error instanceof AlsDialectError && error.code === 'ALS_EXPECTATION_ACTIVE_FLAG_INVALID',
  );
  rmSync(directory, { recursive: true, force: true });
});

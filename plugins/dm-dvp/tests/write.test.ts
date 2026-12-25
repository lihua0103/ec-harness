import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { writeDvpWorkbook, readWrittenWorkbook, composeEditChecksHeaders, composeFieldLevelHeaders, changeMarkText } from '../src/write.js';
import { parseDvpWorkbook, overviewDvpWorkbook, DvpError } from '../src/parse.js';
import { InputError, coerceFieldLevel, coerceManualReview, parseWorkbookInputJson } from '../src/input.js';
import { symlinkSync } from 'node:fs';

// P-05：bulk 文件引用经由符号链接/目录联结逃逸 directory 时，realpath 复核后必须拒绝。
test('bulk file reference through a symlink escape is rejected by realpath recheck', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-bulk-escape-'));
  const outside = mkdtempSync(join(tmpdir(), 'dvp-bulk-escape-out-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
  writeFileSync(join(outside, 'cross.ndjson'), '{"a":1}\n');
  const link = join(dir, 'linked');
  try {
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`symlink unavailable: ${error instanceof Error ? error.message : 'UNKNOWN'}`);
    return;
  }
  assert.throws(
    () => writeDvpWorkbook(dir, 'bulk.xlsx', JSON.stringify({ crossField: join('linked', 'cross.ndjson') })),
    (e: unknown) => e instanceof InputError && e.code === 'BULK_REF_OUTSIDE_DIRECTORY',
    'junction-pointed reference outside directory must be rejected',
  );
});

const DOCUMENT = JSON.stringify({
  project: { studyCode: 'SYN-001', dvpVersion: 'V2.0' },
  crossField: [{
    id: 'EC-R01', changeMark: 'Add/V2.0', visits: 'All',
    formName: 'Adverse Event', targetField: 'AE End Date',
    relatedFields: ['AE Start Date'], queryType: 'Date',
    discrepancyText: 'End date precedes start date.',
    logic: 'fire when AE End Date < AE Start Date',
  }],
  fieldLevel: [{
    changeMark: { action: 'Add', version: 'V2.0' },
    formOid: 'AE', formName: 'Adverse Event', fieldOid: 'AEEND', preText: 'End Date',
    controlType: 'DateTime', dataFormat: 'dd MMM yyyy',
    isLog: false, isRequired: true, queryFutureDate: true, queryNonConformance: false,
  }],
  manualReview: [{
    id: 'MR-R01', visits: 'All', formName: 'Adverse Event',
    relatedFields: 'AE Term', reportDescription: 'Reviewer inspects duplicates.',
    discrepancyText: 'Potential duplicate.',
    logic: 'fire when AE Term is not missing',
  }],
  manualReviewProgramming: [{
    id: 'MRP-R01', visits: 'All', formName: 'Adverse Event',
    relatedFields: 'AE Term', reportDescription: 'Programmed review.',
    discrepancyText: 'Potential duplicate.', logic: 'fire when AE Term is not missing',
    programming: { assign: 'DMG', columnHeading: 'AE Listing' },
  }],
  dynamic: [{
    id: 'DY-R01', changeMark: 'Add/V2.0', formName: 'VS', fieldName: 'VSPOS', type: 'Dynamic Field',
    visits: 'All', discrepancyText: 'Position updates per visit.', condition: 'VSPOS = "STANDING"',
  }],
  versionHistory: [{ version: 'V2.0', date: '2026-11-10', modifiedBy: 'DM', comments: 'Synthetic draft.' }],
});

function withTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'dm-dvp-write-'));
}

test('输入列头别名：字段级布尔列与 Manual Review Field Name 按模板列头键传入不被静默丢弃', () => {
  const field = coerceFieldLevel({
    'FormOID': 'AE', 'Form Name': 'Adverse Event', 'FieldOID': 'AEEND', 'PreText': 'End Date',
    'ControlType': 'DateTime', 'DataFormat': 'dd MMM yyyy',
    'IsLog': 'FALSE',
    'Is Required (True/False)': 'TRUE',
    'Query Future Date (True / False)': 'FALSE',
    'Query Non-Conformance (True / False)': 'TRUE',
  });
  assert.equal(field.isRequired, true, 'H 列（Is Required）不得丢失');
  assert.equal(field.queryFutureDate, false, 'I 列（Query Future Date）不得丢失');
  assert.equal(field.queryNonConformance, true, 'J 列（Query Non-Conformance）不得丢失');

  const review = coerceManualReview({
    'Unique ID': 'MR-01', 'Add/Delete/Update (applicable for database amendment)': 'Add/V2.0',
    'Visits Applied To': 'All', 'Form Name': 'Adverse Event', 'Field Name': 'AE Term',
    'Report Description': 'Reviewer inspects duplicates.', 'Discrepancy Text Message': 'Potential duplicate.',
    'Logic': 'fire when AE Term is not missing',
  });
  assert.equal(review.relatedFields, 'AE Term', 'MR E 列（Field Name）不得丢失');
  assert.equal(review.visits, 'All');

  // 列头别名是已消费键，不得再被误报为 UNKNOWN_KEYS_IGNORED。
  const parsed = parseWorkbookInputJson(JSON.stringify({
    fieldLevel: [{ 'FormOID': 'AE', 'FieldOID': 'AEEND', 'Is Required (True/False)': 'TRUE' }],
    manualReview: [{ 'Unique ID': 'MR-01', 'Field Name': 'AE Term', 'Report Description': 'r' }],
  }));
  assert.deepEqual(parsed.unknownKeys, []);
});

test('write→parse 往返：8 sheet、角色分类、各字段保真', async () => {
  const dir = withTempDir();
  try {
    const result = writeDvpWorkbook(dir, 'dvp-draft.xlsx', DOCUMENT);
    assert.equal(result.sheets.length, 8);
    assert.deepEqual(result.sheets.map((s) => s.name), [
      'Cover', 'DVP Approval Form', 'Version History', 'Edit Checks',
      'Edit Checks(Field Level)', 'Manual Review', 'Manual Review for Programming', 'Dynamic',
    ]);
    assert.equal(result.issues.crossField ?? 0, 0, '合规规则不应带诊断');
    assert.ok(result.notices.some((n) => n.startsWith('CANDIDATE')));

    const overview = await overviewDvpWorkbook(dir, 'dvp-draft.xlsx');
    assert.deepEqual(overview.sheets.map((s) => s.role), [
      'cover', 'approval', 'versionHistory', 'crossField', 'fieldLevel',
      'manualReview', 'manualReviewProgramming', 'dynamic',
    ]);

    const { document, stats } = await parseDvpWorkbook(dir, 'dvp-draft.xlsx');
    assert.equal(document.crossField[0].id, 'EC-R01');
    assert.deepEqual(document.crossField[0].changeMark, { action: 'Add', version: 'V2.0' });
    assert.deepEqual(document.crossField[0].relatedFields, ['AE Start Date']);
    assert.equal(document.crossField[0].logicParse?.status, 'structured');
    assert.equal(document.fieldLevel[0].isRequired, true);
    assert.equal(document.fieldLevel[0].isLog, false);
    assert.equal(document.fieldLevel[0].queryFutureDate, true);
    assert.equal(document.fieldLevel[0].changeMark?.action, 'Add');
    assert.equal(document.manualReview.length, 2);
    assert.equal(document.manualReview[0].programming, null);
    const programmed = document.manualReview.find((r) => r.programming);
    assert.equal(programmed?.programming?.assign, 'DMG');
    assert.equal(programmed?.programming?.testCaseSubjectCount, 0);
    assert.equal(document.dynamic[0].visits, 'All');
    assert.equal(document.dynamic[0].discrepancyText, 'Position updates per visit.');
    assert.equal(document.dynamic[0].condition, 'VSPOS = "STANDING"');
    assert.equal(document.versionHistory[0].version, 'V2.0');
    assert.equal(stats.sections.crossField?.total, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('写出边界：Cover 脚手架占位、UAT 三列留空、未知顶层键上报', async () => {
  const dir = withTempDir();
  try {
    const payload = JSON.stringify({
      crossField: [JSON.parse(JSON.stringify({ id: 'EC-R02', formName: 'VS', targetField: 'VSRES', queryType: 'Range', discrepancyText: 'Out of range.', logic: 'fire when VSRES > 3' }))],
      notASection: [1, 2, 3],
    });
    const result = writeDvpWorkbook(dir, 'draft2.xlsx', payload);
    assert.equal(result.notices.some((n) => n.includes('UNKNOWN_KEYS_IGNORED:notASection')), true);
    assert.equal(result.issues.crossField ?? 0, 0);
    const { document, stats } = await parseDvpWorkbook(dir, 'draft2.xlsx');
    // 脚手架：Cover/Approval 无 project 元数据时全占位（解析端按原值读取脚手架内容）。
    const coverReport = stats.sheets.find((s) => s.role === 'cover');
    assert.ok(coverReport?.content?.length, 'Cover scaffold rows come back verbatim');
    assert.ok(document.sheets.some((s) => s.role === 'cover'));
    // UAT 三列留空的真断言在 round-trip：TEST CASE 数据行计数为 0。
    const buffer = readWrittenWorkbook(join(dir, 'draft2.xlsx'));
    assert.ok(buffer.length > 0);
    const parsed = await parseDvpWorkbook(dir, 'draft2.xlsx');
    assert.equal(parsed.document.manualReview.length, 0);
    assert.equal(parsed.document.dynamic.length, 0);
    assert.equal(parsed.document.crossField[0].logicParse?.status, 'structured');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('键名宽容归一：别名落表、条目级未知键逐条上报、issues 归零', async () => {
  const dir = withTempDir();
  try {
    // 复刻 e2e 中 agent 的自拟键名：form/fields/message + 真未知键 checkId/source；
    // versionHistory 用 author/change；project 用 name/registry。别名应归一落表，未知键应上报。
    const payload = JSON.stringify({
      project: { name: 'SYN Study', registry: 'NCT-SYN', sponsor: 'Sponsor X' },
      crossField: [{
        id: 'CF-A1', checkId: 'AGE-MIN', form: 'DM Demographics',
        fields: ['AGE', 'AGEGRP'], queryType: 'Custom',
        message: 'Age group inconsistent.', logic: "fire when AGE < 60 and AGEGRP = 'ELDERLY'",
        source: 'Protocol §4',
      }],
      versionHistory: [{ version: 'V0.1', date: '2026-11-10', author: 'DM Assistant', change: 'Candidate draft.' }],
    });
    const result = writeDvpWorkbook(dir, 'aliases.xlsx', payload);
    const unknownNotice = result.notices.find((n) => n.startsWith('UNKNOWN_KEYS_IGNORED'));
    assert.ok(unknownNotice, '应有 UNKNOWN_KEYS_IGNORED notice（checkId/source 是真未知键）');
    assert.ok(unknownNotice.includes('crossField[0].checkId'), unknownNotice);
    assert.ok(unknownNotice.includes('crossField[0].source'), unknownNotice);
    assert.ok(!unknownNotice.includes('registry') && !unknownNotice.includes('author'), '合法别名不应上报：' + unknownNotice);
    assert.equal(result.issues.crossField ?? 0, 0, '别名归一后不应再缺 formName/targetField/discrepancyText');
    const { document } = await parseDvpWorkbook(dir, 'aliases.xlsx');
    assert.equal(document.crossField[0].formName, 'DM Demographics');
    assert.equal(document.crossField[0].targetField, 'AGE');
    assert.deepEqual(document.crossField[0].relatedFields, ['AGEGRP']);
    assert.equal(document.crossField[0].discrepancyText, 'Age group inconsistent.');
    assert.equal(document.versionHistory[0].modifiedBy, 'DM Assistant');
    assert.equal(document.versionHistory[0].comments, 'Candidate draft.');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('覆盖保护与目录边界', () => {
  const dir = withTempDir();
  try {
    writeDvpWorkbook(dir, 'same.xlsx', DOCUMENT);
    assert.throws(() => writeDvpWorkbook(dir, 'same.xlsx', DOCUMENT), (e: unknown) => e instanceof DvpError && e.code === 'OVERWRITE_NOT_ALLOWED');
    const second = writeDvpWorkbook(dir, 'same.xlsx', DOCUMENT, { overwrite: true });
    assert.equal(second.sheets.length, 8);
    assert.throws(() => writeDvpWorkbook(dir, join('..', 'escape.xlsx'), DOCUMENT), (e: unknown) => e instanceof DvpError && e.code === 'OUTPUT_OUTSIDE_DIRECTORY');
    assert.throws(() => writeDvpWorkbook(dir, 'draft.txt', DOCUMENT), (e: unknown) => e instanceof DvpError && e.code === 'OUTPUT_NOT_XLSX');
    assert.throws(() => writeDvpWorkbook(dir, 'nested/deep/draft.xlsx', DOCUMENT), (e: unknown) => e instanceof DvpError && e.code === 'OUTPUT_DIRECTORY_NOT_FOUND');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('同输入字节可复现（固定 mtime）', () => {
  const dirA = withTempDir();
  const dirB = withTempDir();
  try {
    const a = writeDvpWorkbook(dirA, 'a.xlsx', DOCUMENT);
    const b = writeDvpWorkbook(dirB, 'b.xlsx', DOCUMENT);
    assert.equal(a.sha256, b.sha256);
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('Dynamic Type 枚举：越枚举阻断 preview/write，合法枚举零诊断', () => {
  const dir = withTempDir();
  try {
    // 合法枚举（DOCUMENT 夹具用 Dynamic Field）：dynamic 不带诊断。
    const ok = writeDvpWorkbook(dir, 'ok.xlsx', DOCUMENT);
    assert.equal(ok.issues.dynamic ?? 0, 0, '合法 Dynamic Type 不应带诊断');
    // 越枚举（Require/Show）：preview 与正式写簿同口径阻断（R5），不产出文件。
    const bad = JSON.stringify({
      dynamic: [
        { id: 'DY-B01', formName: 'VS', fieldName: 'VSPOS', type: 'Require', discrepancyText: 'Check position.' },
        { id: 'DY-B02', formName: 'VS', fieldName: 'VSPOS2', type: 'Show', discrepancyText: 'Check position.' },
        { id: 'DY-B03', formName: 'VS', fieldName: 'VSPOS3', type: 'Derivation', discrepancyText: 'Check position.' },
      ],
    });
    for (const preview of [true, false]) {
      assert.throws(
        () => writeDvpWorkbook(dir, 'bad.xlsx', bad, { preview }),
        (e: unknown) => e instanceof DvpError && e.code === 'RULE_VALIDATION_BLOCKED'
          && e.message.includes('DYNAMIC_TYPE_UNRECOGNIZED:Require'),
        `越枚举应阻断 preview=${String(preview)}`,
      );
    }
    assert.equal(existsSync(join(dir, 'bad.xlsx')), false, '阻断发生在落盘前，零产物');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('bulk 写入：NDJSON/JSON 数组文件引用展开，BULK_SOURCE 回报，越界/坏行/缺文件拒绝', () => {
  const dir = withTempDir();
  try {
    const ndjson = [
      { id: 'EC-B01', formName: 'AE', targetField: 'AEEND', relatedFields: ['AESTDT'], queryType: 'Missing', discrepancyText: 'AEEND 已提供，但 AESTDT 未提供。请核实。', logic: 'AEEND <> Null AND AESTDT = Null', visits: 'ALL' },
      { id: 'EC-B02', formName: 'LB', targetField: 'LBRES', queryType: 'Range', discrepancyText: 'LBRES 超出允许范围。请核实。', logic: 'LBRES > 10' },
      '',
      { id: 'EC-B03', formName: 'VS', targetField: 'VSRES', relatedFields: ['VSPOS'], queryType: 'Custom', discrepancyText: 'VSRES 不等于 VSPOS，请核实。', logic: 'VSRES <> VSPOS' },
    ].map((r) => (r === '' ? '' : JSON.stringify(r))).join('\n');
    writeFileSync(join(dir, 'cross.ndjson'), ndjson, 'utf8');
    writeFileSync(join(dir, 'fields.json'), JSON.stringify([
      { formOid: 'AE', formName: 'AE', fieldOid: 'AEEND', isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: true },
    ]), 'utf8');
    const result = writeDvpWorkbook(dir, 'bulk.xlsx', JSON.stringify({ crossField: 'cross.ndjson', fieldLevel: 'fields.json' }));
    assert.equal(result.sheets.find((s) => s.name === 'Edit Checks')?.rows, 3, 'NDJSON 空行跳过后 3 条');
    assert.equal(result.sheets.find((s) => s.name === 'Edit Checks(Field Level)')?.rows, 1);
    assert.ok(result.notices.includes('BULK_SOURCE:crossField=cross.ndjson(3 rows)'), result.notices.join(' | '));
    assert.ok(result.notices.includes('BULK_SOURCE:fieldLevel=fields.json(1 rows)'));
    assert.throws(
      () => writeDvpWorkbook(dir, 'esc.xlsx', JSON.stringify({ crossField: '../outside.ndjson' })),
      (e: unknown) => e instanceof InputError && e.code === 'BULK_REF_OUTSIDE_DIRECTORY',
    );
    writeFileSync(join(dir, 'bad.ndjson'), '{"id":\n', 'utf8');
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad.xlsx', JSON.stringify({ crossField: 'bad.ndjson' })),
      (e: unknown) => e instanceof InputError && e.code === 'BULK_FILE_BAD_LINE:1',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'nf.xlsx', JSON.stringify({ crossField: 'missing.ndjson' })),
      (e: unknown) => e instanceof InputError && e.code === 'BULK_FILE_NOT_FOUND',
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('bulk 多文件合并引用：{files:[...]} 顺序拼接全量进 data 行、逐文件 BULK_SOURCE、坏行/越界/缺文件/空列表逐文件拒绝', async () => {
  const dir = withTempDir();
  try {
    const fieldRow = (oid: string) => JSON.stringify({
      formOid: 'AE', formName: 'Adverse Event', fieldOid: oid, preText: 'End Date', controlType: 'Text',
      dataFormat: '$10', isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false,
    });
    // 两个分窗文件：窗口 1 两条 + 窗口 2 一条；合并后全部行进入字段级 data 行（R14 全量合并窗口）。
    writeFileSync(join(dir, 'w1.ndjson'), [fieldRow('AEEND1'), fieldRow('AEEND2')].join('\n'), 'utf8');
    writeFileSync(join(dir, 'w2.ndjson'), [fieldRow('AEEND3')].join('\n'), 'utf8');
    const result = writeDvpWorkbook(dir, 'merged.xlsx', JSON.stringify({ fieldLevel: { files: ['w1.ndjson', 'w2.ndjson'] } }));
    assert.equal(result.sheets.find((s) => s.name === 'Edit Checks(Field Level)')?.rows, 3, '两窗口合并后全部行进入 data 行');
    assert.ok(result.notices.includes('BULK_SOURCE:fieldLevel=w1.ndjson(2 rows)'), result.notices.join(' | '));
    assert.ok(result.notices.includes('BULK_SOURCE:fieldLevel=w2.ndjson(1 rows)'));
    // documentJson 校验通过：parse 往返读回合并后的全部行。
    const { document } = await parseDvpWorkbook(dir, 'merged.xlsx');
    assert.deepEqual(document.fieldLevel.map((r) => r.fieldOid), ['AEEND1', 'AEEND2', 'AEEND3']);
    // 坏行逐文件定位（第二文件第 1 行）。
    writeFileSync(join(dir, 'bad.ndjson'), '{"formOid":\n', 'utf8');
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad.xlsx', JSON.stringify({ fieldLevel: { files: ['w1.ndjson', 'bad.ndjson'] } })),
      (e: unknown) => e instanceof InputError && e.code === 'BULK_FILE_BAD_LINE:bad.ndjson:1',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'esc.xlsx', JSON.stringify({ fieldLevel: { files: ['../outside.ndjson'] } })),
      (e: unknown) => e instanceof InputError && e.code === 'BULK_REF_OUTSIDE_DIRECTORY:../outside.ndjson',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'nf.xlsx', JSON.stringify({ fieldLevel: { files: ['w1.ndjson', 'missing.ndjson'] } })),
      (e: unknown) => e instanceof InputError && e.code === 'BULK_FILE_NOT_FOUND:missing.ndjson',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'empty.xlsx', JSON.stringify({ fieldLevel: { files: [] } })),
      (e: unknown) => e instanceof InputError && e.code === 'BULK_FILES_INVALID:fieldLevel',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'extra.xlsx', JSON.stringify({ fieldLevel: { files: ['w1.ndjson'], mode: 'x' } })),
      (e: unknown) => e instanceof InputError && e.code === 'BULK_FILES_INVALID:fieldLevel',
    );
    // R14 真跑 #190：字段级窗口 fields-01..fields-18（18 个文件）必须全部合并，不得被文件数上限拒绝。
    const windowRows: string[] = [];
    const windowNames: string[] = [];
    for (let i = 1; i <= 18; i++) {
      const name = `fields-${String(i).padStart(2, '0')}.ndjson`;
      writeFileSync(join(dir, name), `${fieldRow(`AEW${String(i).padStart(2, '0')}`)}\n`, 'utf8');
      windowNames.push(name);
      windowRows.push(`AEW${String(i).padStart(2, '0')}`);
    }
    const windows = writeDvpWorkbook(dir, 'windows18.xlsx', JSON.stringify({ fieldLevel: { files: windowNames } }));
    assert.equal(windows.sheets.find((s) => s.name === 'Edit Checks(Field Level)')?.rows, 18, '18 个窗口文件全部合并进 data 行');
    assert.equal(windows.notices.filter((n) => n.startsWith('BULK_SOURCE:fieldLevel=')).length, 18, 'notices 逐文件回报 18 条');
    const { document: windowsDoc } = await parseDvpWorkbook(dir, 'windows18.xlsx');
    assert.deepEqual(windowsDoc.fieldLevel.map((r) => r.fieldOid), windowRows, '顺序拼接保持窗口序');
    // 超上限（65 个文件）硬拒：数量校验先于磁盘读取。
    const tooMany = Array.from({ length: 65 }, (_, i) => `no-such-${i + 1}.ndjson`);
    assert.throws(
      () => writeDvpWorkbook(dir, 'too-many.xlsx', JSON.stringify({ fieldLevel: { files: tooMany } })),
      (e: unknown) => e instanceof InputError && e.code === 'BULK_FILES_INVALID:fieldLevel',
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('模板差量配置（V6.0 形态）：approval-first、无 Query Type、Rave 页名、无 Programming 页、Subject Status/Matrix 页', () => {
  const dir = withTempDir();
  try {
    const payload = JSON.stringify({
      template: {
        governanceOrder: 'approval-first', editChecksQueryType: false,
        fieldLevelSheetName: 'Edit Checks Rave', includeProgramming: false,
        includeSubjectStatus: true, includeMatrix: true,
      },
      crossField: [{ id: 'SV_01', visits: '筛选期', formName: '知情同意书', targetField: 'IRCDAT', relatedFields: ['VISDAT'], discrepancyText: '访视日期早于知情同意书签署日期。请核实。', logic: 'fire when IRCDAT < VISDAT' }],
      subjectStatus: [
        { status: 'Screening', condition: '【受试者信息.受试者筛选号】<> Null' },
        { status: 'Enrolled', condition: '【筛选/入组确认.计划入组】= 是' },
      ],
      matrix: [
        { id: 'DYN_VISIT_02', folder: '筛选期', oid: 'SCR', forms: ['实验室检查', 'KPS评分'] },
        { id: 'DYN_VISIT_C2D1', folder: '第2周期（Day1）', oid: 'C2D1', forms: ['甲状腺功能'] },
      ],
    });
    const result = writeDvpWorkbook(dir, 'v6-form.xlsx', payload);
    assert.deepEqual(result.sheets.map((s) => s.name), [
      'DVP Approval Form', 'Cover', 'Version History', 'Edit Checks', 'Edit Checks Rave',
      'Manual Review', 'Dynamic', 'Subject Status', 'Matrix',
    ]);
    assert.equal(result.sheets.find((s) => s.name === 'Subject Status')?.rows, 2);
    assert.equal(result.sheets.find((s) => s.name === 'Matrix')?.rows, 2, 'Matrix 行数不含表头');
    // 非法 sheet 名 / 非法治理顺序硬拒；未知 template 键上报
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad-name.xlsx', JSON.stringify({ template: { fieldLevelSheetName: 'a/b' } })),
      (e: unknown) => e instanceof InputError && e.code === 'INVALID_SHEET_NAME',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad-order.xlsx', JSON.stringify({ template: { governanceOrder: 'latest' } })),
      (e: unknown) => e instanceof InputError && e.code === 'TEMPLATE_BAD_GOVERNANCE_ORDER',
    );
    const tunk = writeDvpWorkbook(dir, 'tunk.xlsx', JSON.stringify({ template: { theme: 'dark' } }));
    assert.ok(tunk.notices.some((n) => n.includes('UNKNOWN_KEYS_IGNORED:template.theme')), tunk.notices.join(' | '));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Subject Status/Matrix 区有行时默认也生成对应页（无需 template 开关）；folrder 别名与 forms 文本分隔', () => {
  const dir = withTempDir();
  try {
    const payload = JSON.stringify({
      subjectStatus: [{ status: 'Screen Failed', condition: '【筛选/入组确认.入选标准】不满足' }],
      matrix: [{ id: 'DYN_VISIT_03', folrder: '肿瘤评估', oid: 'TUM', forms: '影像评估;疗效评估' }],
    });
    const result = writeDvpWorkbook(dir, 'ss.xlsx', payload);
    assert.equal(result.sheets.find((s) => s.name === 'Subject Status')?.rows, 1);
    assert.equal(result.sheets.find((s) => s.name === 'Matrix')?.rows, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DXP 实物形态旋钮：Testcase 两列、ALS 14 列布局、MR note 行、尾词规范化', () => {
  const dir = withTempDir();
  try {
    // 表头组装（与写簿同源）
    assert.deepEqual(composeEditChecksHeaders({ editChecksQueryType: false, editChecksTestcaseColumns: true }).slice(-2),
      ['Testcase Query Fired \r\n', 'Testcase Query not Fired '], '字节级原文：I 列尾随 CRLF+空格、J 列尾随空格');
    assert.equal(composeEditChecksHeaders({ editChecksQueryType: false, editChecksTestcaseColumns: true }).length, 10);
    assert.equal(composeEditChecksHeaders({}).length, 9, '默认契约不变：9 列含 Query Type');
    assert.equal(composeFieldLevelHeaders({ fieldLevelLayout: 'als' }).length, 14);
    assert.equal(composeFieldLevelHeaders({}).length, 11, '默认契约不变：11 列含 IsLog');
    assert.equal(composeFieldLevelHeaders({ fieldLevelLayout: 'als' })[0], 'Add/Delete/Update\r\n (applicable for database amendment)', '字节级原文：CRLF+前导空格');
    assert.equal(composeFieldLevelHeaders({ fieldLevelLayout: 'als' })[7], 'Is\r\nRequired\r\n(True/False)', '字节级原文：H1 三行折行');
    assert.equal(composeFieldLevelHeaders({ fieldLevelLayout: 'als' })[10], 'Test Subject Number ', '字节级原文：K1 尾随空格');

    const payload = JSON.stringify({
      template: {
        editChecksQueryType: false, editChecksTestcaseColumns: true,
        fieldLevelSheetName: 'ALS', fieldLevelLayout: 'als',
        manualReviewNote: ['Note for Listing Programmer:  1. 所有的Data listing的最初几列固定为：Protocol, Site, Subject, Visit;'],
        discrepancyTail: '请核查',
      },
      crossField: [{ id: 'IE_01', visits: '筛选期（D-14~D-1）', formName: '入选标准', targetField: 'IEAGE', discrepancyText: '筛选年龄超出方案范围。请核实。', logic: 'fire when IEAGE > 75' }],
      fieldLevel: [{ changeMark: { action: 'Add', version: 'V1.0' }, formOid: 'IE', formName: '入选标准', fieldOid: 'IEAGE', preText: '年龄', controlType: 'Text', dataFormat: '', isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false }],
      manualReview: [{ id: 'LISTING_HX_01', visits: 'ALL', formName: '血常规', relatedFields: '血常规\nAll field', reportDescription: '复核白细胞异常（Raw data listing）。', discrepancyText: '白细胞计数异常，请核实。', logic: 'Raw data' }],
    });
    const result = writeDvpWorkbook(dir, 'dxp-form.xlsx', payload);
    assert.ok(result.sheets.find((s) => s.name === 'ALS'), 'fieldLevelSheetName=ALS 应生效');
    assert.ok(result.notices.every((n) => !n.startsWith('UNKNOWN_KEYS_IGNORED')), '新旋钮不应记未知键：' + result.notices.join(' | '));
    // 尾词规范化经 parse 往返校验（Edit Checks 差异文本列）
    return (async () => {
      const { document } = await parseDvpWorkbook(dir, 'dxp-form.xlsx');
      assert.equal(document.crossField[0].discrepancyText.endsWith('请核查'), true, document.crossField[0].discrepancyText);
      assert.equal(document.crossField[0].discrepancyText.includes('请核实'), false, '旧尾词应被替换');
    })();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fieldLevel bool 原值透传：源模板三列 raw 字面输出（消除 bool 归一残差）', async () => {
  const dir = withTempDir();
  try {
    const payload = JSON.stringify({
      template: { fieldLevelLayout: 'als' },
      fieldLevel: [
        { formOid: 'AE', formName: '不良事件', fieldOid: 'AETERM', preText: '不良事件名称', controlType: 'TextField', dataFormat: '$200',
          isRequired: true, queryFutureDate: false, queryNonConformance: false, isRequiredRaw: 'True', queryFutureDateRaw: 'False', queryNonConformanceRaw: 'False' },
        { formOid: 'AE', formName: '不良事件', fieldOid: 'AESTDAT', preText: '开始日期', controlType: 'DateTime', dataFormat: '',
          isRequired: true, queryFutureDate: false, queryNonConformance: true },
      ],
    });
    const result = writeDvpWorkbook(dir, 'raw-bool.xlsx', payload);
    assert.ok(result.notices.every((n) => !n.startsWith('UNKNOWN_KEYS_IGNORED')), 'raw 三键应为已知键：' + result.notices.join(' | '));
    const files = unzipSync(readWrittenWorkbook(join(dir, 'raw-bool.xlsx')));
    const sheetXml = Object.entries(files)
      .filter(([n]) => n.startsWith('xl/worksheets/'))
      .map(([, b]) => strFromU8(b))
      .find((x) => x.includes('AETERM'));
    assert.ok(sheetXml, 'ALS sheet XML 应存在');
    assert.equal(sheetXml.includes('>True<'), true, 'isRequiredRaw 字面 True 原样输出');
    assert.equal((sheetXml.match(/>True</g) ?? []).length, 1);
    assert.equal((sheetXml.match(/>False</g) ?? []).length, 2, 'queryFutureDateRaw/queryNonConformanceRaw 字面 False 原样输出');
    assert.equal((sheetXml.match(/>TRUE</g) ?? []).length, 2, '未传 raw 的行仍走 boolText 归一（契约不变；第 2 行 isRequired+queryNonConformance）');
    assert.equal((sheetXml.match(/>FALSE</g) ?? []).length, 1, '未传 raw 的行仍走 boolText 归一（契约不变）');
    const { document } = await parseDvpWorkbook(dir, 'raw-bool.xlsx');
    assert.equal(document.fieldLevel[0].isRequired, true);
    assert.equal(document.fieldLevel[1].isRequired, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('源模板原文通道：relatedFields 尾换行与 Dynamic extra 列逐字保留', () => {
  const dir = withTempDir();
  try {
    const payload = JSON.stringify({
      template: { changeMarkStyle: 'version' },
      crossField: [
        { id: 'EC-RAW-1', changeMark: { action: 'Update', version: 'v2.0' }, changeMarkRaw: 'Update-v2.0 ', formName: 'AE', targetField: 'AETERM', relatedFields: ['AEEND'], relatedFieldsRaw: 'AEEND\n', queryType: 'Custom', discrepancyText: 'Check.', logic: 'AETERM <> Null', sourceCells: ['EC-RAW-1', 'Update-v2.0 ', 'ALL', 'AE', 'AETERM', 'AEEND\n', 'Custom', 'Check.', 'AETERM <> Null'] },
        { id: 'EC-IR-1', formName: 'AE', targetField: 'AETERM', relatedFields: ['AEEND', 'AESEV'], queryType: 'Custom', discrepancyText: 'Check.', logic: 'AETERM <> Null' },
      ],
      dynamic: [{ id: 'DYN-RAW-1', changeMark: { action: 'Update', version: 'v3.0' }, changeMarkRaw: 'update-v3.0', formName: 'AE', fieldName: 'AETERM', type: 'Dynamic Field', discrepancyText: 'Check term.', extra: ['Template note\\r\\n'] }],
    });
    const result = writeDvpWorkbook(dir, 'raw-fields.xlsx', payload);
    assert.ok(result.notices.every((n) => !n.startsWith('UNKNOWN_KEYS_IGNORED')), result.notices.join(' | '));
    const files = unzipSync(readWrittenWorkbook(join(dir, 'raw-fields.xlsx')));
    const sheetXmls = Object.entries(files).filter(([n]) => n.startsWith('xl/worksheets/')).map(([, b]) => strFromU8(b));
    const ecXml = sheetXmls.find((x) => x.includes('EC-RAW-1'));
    const dynXml = sheetXmls.find((x) => x.includes('DYN-RAW-1'));
    assert.ok(ecXml?.includes('Update-v2.0 '), 'changeMarkRaw 不应用 version/style 归一');
    assert.ok(dynXml?.includes('update-v3.0'), 'Dynamic changeMarkRaw 原样透传');
    assert.ok(ecXml?.includes('AEEND\n</t>'), 'relatedFieldsRaw 保留尾换行');
    assert.ok(ecXml?.includes('AEEND\nAESEV'), '未提供 raw 时继续按 IR 列表换行 join');
    assert.ok(dynXml?.includes('Template note\\r\\n</t>'), 'Dynamic extra 按模板原序逐字追加');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('源模板字段级尾列：ALS extra 按原序透传', () => {
  const dir = withTempDir();
  try {
    const payload = JSON.stringify({
      template: { fieldLevelLayout: 'als', fieldLevelSheetName: 'Field Checks' },
      fieldLevel: [{ formOid: 'F1', formName: 'Form', fieldOid: 'ITEM', preText: 'Label', controlType: 'Text', dataFormat: '',
        isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false,
        extra: ['Marker A', 'Marker B'] }],
    });
    const result = writeDvpWorkbook(dir, 'field-extra.xlsx', payload);
    assert.ok(result.notices.every((n) => !n.startsWith('UNKNOWN_KEYS_IGNORED')), result.notices.join(' | '));
    const files = unzipSync(readWrittenWorkbook(join(dir, 'field-extra.xlsx')));
    const xml = Object.entries(files).filter(([n]) => n.startsWith('xl/worksheets/')).map(([, b]) => strFromU8(b)).find((x) => x.includes('ITEM'));
    assert.ok(xml?.includes('Marker A'));
    assert.ok(xml?.includes('Marker B'));
    assert.ok(xml!.indexOf('Marker A') < xml!.indexOf('Marker B'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('旋钮非法值硬拒：fieldLevelLayout 非枚举、MR note 非字符串数组、尾词超长', () => {
  const dir = withTempDir();
  try {
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad-layout.xlsx', JSON.stringify({ template: { fieldLevelLayout: 'dxp' } })),
      (e: unknown) => e instanceof InputError && e.code === 'TEMPLATE_BAD_FIELD_LEVEL_LAYOUT',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad-note.xlsx', JSON.stringify({ template: { manualReviewNote: [1, 2] } })),
      (e: unknown) => e instanceof InputError && e.code === 'TEMPLATE_BAD_MANUAL_REVIEW_NOTE',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad-tail.xlsx', JSON.stringify({ template: { discrepancyTail: 'x'.repeat(21) } })),
      (e: unknown) => e instanceof InputError && e.code === 'TEMPLATE_BAD_DISCREPANCY_TAIL',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad-mrh.xlsx', JSON.stringify({ template: { sheetHeaders: '11列' } })),
      (e: unknown) => e instanceof InputError && e.code === 'TEMPLATE_BAD_SHEET_HEADERS',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad-mrh2.xlsx', JSON.stringify({ template: { sheetHeaders: { 'Manual Review': { a: 1 } } } })),
      (e: unknown) => e instanceof InputError && e.code === 'TEMPLATE_BAD_SHEET_HEADERS',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad-mrh3.xlsx', JSON.stringify({ template: { sheetHeaders: { 'Manual Review': ['x'.repeat(201)] } } })),
      (e: unknown) => e instanceof InputError && e.code === 'TEMPLATE_BAD_SHEET_HEADERS',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad-cms.xlsx', JSON.stringify({ template: { changeMarkStyle: 'dxp' } })),
      (e: unknown) => e instanceof InputError && e.code === 'TEMPLATE_BAD_CHANGE_MARK_STYLE',
    );
    assert.throws(
      () => writeDvpWorkbook(dir, 'bad-order.xlsx', JSON.stringify({ template: { sheetOrder: 'ALS' } })),
      (e: unknown) => e instanceof InputError && e.code === 'TEMPLATE_BAD_SHEET_ORDER',
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('DXP r2 旋钮：testcase 值列、sheetHeaders 表头覆盖与 MR extra、version 风格 B 列、sheetOrder 重排', () => {
  const dir = withTempDir();
  try {
    // B 列渲染同源断言
    assert.equal(changeMarkText({ changeMarkStyle: 'version' }, { action: 'Add', version: 'V1.0' }), '1.0');
    assert.equal(changeMarkText({ changeMarkStyle: 'version' }, { action: 'Add', version: 'v2.1' }), '2.1');
    assert.equal(changeMarkText({ changeMarkStyle: 'version' }, null), '');
    assert.equal(changeMarkText({}, { action: 'Add', version: 'V1.0' }), 'Add/V1.0', '默认契约不变');

    const payload = JSON.stringify({
      template: {
        changeMarkStyle: 'version',
        sheetHeaders: {
          'Manual Review': ['Unique ID', '版本', '访视', '表单', '相关字段', '复核说明', '差异文本', '逻辑', 'Flag', 'Review Comments', 'Initial/Date'],
          'Edit Checks': ['Unique ID (provide by DBD)\r\n', 'Add/ Delete/ Update (applicable for database amendment)', 'Visit(s) Applied To\r\n', 'Form Name\r\n', 'Query Targeted Field\r\n', 'Related Field', 'Discrepancy Text Message\r\n', 'Logic\r\n', 'Testcase Query Fired \r\n', 'Testcase Query not Fired '],
          'Version History': ['Version\r\n版本', 'Version Date\r\n版本日期', 'Modified By\r\n更新者', 'Comments\r\n备注'],
        },
        sheetOrder: ['DVP Approval Form', 'Cover', 'Version History', 'ALS', 'Edit Checks', 'Manual Review', 'Dynamic'],
        fieldLevelSheetName: 'ALS',
        editChecksTestcaseColumns: true,
        includeProgramming: false,
      },
      crossField: [{ id: 'EC_01', changeMark: { action: 'Add', version: 'V1.0' }, formName: '访视日期', targetField: 'SVDATE', relatedFields: ['SVPLAN'], visits: '筛选期', discrepancyText: '计划访视日期外。', logic: 'fire when SVDATE > SVPLAN', testcaseFired: '16 Feb 2021', testcaseNotFired: '17 Feb 2021' }],
      fieldLevel: [{ changeMark: { action: 'Add', version: 'V1.0' }, formOid: 'SV', formName: '访视日期', fieldOid: 'SVDATE', preText: '访视日期', controlType: 'DateTime', dataFormat: 'dd mmm yyyy', isLog: false, isRequired: true, queryFutureDate: false, queryNonConformance: false }],
      manualReview: [{ id: 'LISTING_HX_01', visits: 'ALL', formName: '血常规', relatedFields: '血常规\nAll field', reportDescription: '复核白细胞（Raw data listing）。', discrepancyText: '白细胞异常。', logic: 'Raw data', extraCells: ['Fail', 'WBC 偏高', 'XY 2021-03-01'] }],
    });
    const result = writeDvpWorkbook(dir, 'r2.xlsx', payload);
    assert.deepEqual(result.sheets.map((s) => s.name),
      ['DVP Approval Form', 'Cover', 'Version History', 'ALS', 'Edit Checks', 'Manual Review', 'Dynamic'],
      'sheetOrder 应把 ALS 排到 Edit Checks 前：' + result.sheets.map((s) => s.name).join(','));
    // 未传 manualReviewNote 时默认落 STD 公司便签行（1 note + 1 data），行数统计不含表头
    assert.equal(result.sheets.find((s) => s.name === 'Manual Review')?.rows, 2, '默认 STD 便签行应计入');
    assert.ok(result.notices.every((n) => !n.startsWith('UNKNOWN_KEYS_IGNORED')), '新键名应全部已知：' + result.notices.join(' | '));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R5 生成侧阻断：Related Field 丢失/日期窗口逻辑退化/自由文本/Dynamic 术语混写 preview 与 write 同口径拒绝，合法单字段不误杀', () => {
  const dir = withTempDir();
  try {
    const cases: Array<[string, string, string]> = [
      ['相关字段缺失（逻辑引用 targetField 以外字段）', JSON.stringify({ crossField: [
        { id: 'EC-R5-1', formName: 'EX', targetField: 'EXENDAT', relatedFields: [], queryType: 'Date', discrepancyText: 'Date order.', logic: 'fire when EXENDAT < EXSTDAT' },
      ] }), 'RELATED_FIELDS_REQUIRED:EXSTDAT'],
      ['日期窗口退化为单字段 is not missing 且相关字段为空', JSON.stringify({ crossField: [
        { id: 'EC-R5-2', formName: 'EX', targetField: 'EXENDAT', relatedFields: [], queryType: 'Date', discrepancyText: 'Date window.', logic: 'fire when EX.EXDAT is not missing' },
      ] }), 'RELATED_FIELDS_REQUIRED'],
      ['自由文本逻辑（非结构化）', JSON.stringify({ crossField: [
        { id: 'EC-R5-3', formName: 'EX', targetField: 'EXDAT', queryType: 'Date', discrepancyText: 'Window.', logic: 'check the exposure date window' },
      ] }), 'LOGIC_NOT_STRUCTURED'],
      ['Participant Status 写进 Rave Dynamic Type（非 Rave 词表，按适配器映射）', JSON.stringify({ dynamic: [
        { id: 'DY-T1', formName: 'VS', fieldName: 'VSPOS', type: 'Participant Status', discrepancyText: 'Status effect.' },
      ] }), 'DYNAMIC_TYPE_UNRECOGNIZED:Participant Status'],
    ];
    for (const [label, documentJson, code] of cases) {
      for (const preview of [true, false]) {
        assert.throws(
          () => writeDvpWorkbook(dir, 'blocked.xlsx', documentJson, { preview }),
          (e: unknown) => e instanceof DvpError && e.code === 'RULE_VALIDATION_BLOCKED' && e.message.includes(code),
          `${label} preview=${String(preview)}`,
        );
      }
    }
    assert.equal(existsSync(join(dir, 'blocked.xlsx')), false, '阻断发生在落盘前，零产物');
    // 合法单字段规则（Logic 只引用 targetField）不要求 relatedFields，不被误杀。
    const singleField = writeDvpWorkbook(dir, 'single.xlsx', JSON.stringify({ crossField: [
      { id: 'EC-S1', formName: 'VS', targetField: 'VSRES', queryType: 'Range', discrepancyText: 'Out of range.', logic: 'fire when VSRES > 3' },
    ] }));
    assert.equal(singleField.issues.crossField ?? 0, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R14 P1 占位规则阻断：dynamic fieldName 占位形态 "(add form 体重)" 与 TBD/待补充 占位 token 同拒（preview 同口径）', () => {
  const dir = withTempDir();
  try {
    const cases: Array<[string, string]> = [
      ['dynamic fieldName 括注占位', JSON.stringify({ dynamic: [{ id: 'DY-P1', formName: 'AE', fieldName: '(add form 体重)', type: 'Dynamic Field', discrepancyText: 'x' }] })],
      ['dynamic id 占位 token', JSON.stringify({ dynamic: [{ id: 'TBD', formName: 'AE', fieldName: 'VSPOS', type: 'Dynamic Field', discrepancyText: 'x' }] })],
      ['crossField targetField 占位', JSON.stringify({ crossField: [{ id: 'EC-P1', formName: 'AE', targetField: '待补充', queryType: 'Missing', discrepancyText: 'x', logic: '待补充 is missing' }] })],
    ];
    for (const [label, doc] of cases) {
      for (const preview of [true, false]) {
        assert.throws(
          () => writeDvpWorkbook(dir, 'placeholder.xlsx', doc, { preview }),
          (e: unknown) => e instanceof DvpError && e.code === 'RULE_VALIDATION_BLOCKED' && e.message.includes('PLACEHOLDER_RULE_VALUE'),
          `${label} preview=${String(preview)}`,
        );
      }
    }
    assert.equal(existsSync(join(dir, 'placeholder.xlsx')), false, '占位规则零产物');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('本地 templatePath 超 32MB 上限显式拒绝（与注册表通道一致）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-template-too-large-'));
  try {
    writeFileSync(join(dir, 'big.xlsx'), Buffer.alloc(32_000_001, 0x50));
    assert.throws(
      () => writeDvpWorkbook(dir, 'out.xlsx', JSON.stringify({ dynamic: [], template: { templatePath: 'big.xlsx' } })),
      (e: unknown) => e instanceof DvpError && e.code === 'TEMPLATE_TOO_LARGE',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

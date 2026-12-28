/** tools.test.ts — 三工具出口合同（P0）：notes/parseNotes 透传、各 fail-closed code、
 *  ALS_OUTPUT_TOO_LARGE 分支（阈值注入）。用最小假 ctx 捕获 defineTool 注册并直调 execute。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { emitSpreadsheetML } from '../src/edc/rave/xls.ts';
import { apply, setAlsOutputLimitForTests } from '../src/index.ts';

const registered: Array<{ name: string; execute: (args: never, exec: never) => Promise<unknown> }> = [];
const knowledge = {
  registerAgentManifest: () => () => {},
  registerValidator: () => () => {},
  importSeeds: () => ({ accepted: 0 }),
};
const fakeCtx = {
  tools: { register: (tool: { name: string; execute: unknown }) => registered.push(tool as never) },
  effect: () => {},
  clinicalKnowledge: knowledge,
} as unknown as Parameters<typeof apply>[0];
apply(fakeCtx);

const call = (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> =>
  registered.find((tool) => tool.name === name)!.execute(args as never, { signal: new AbortController().signal } as never) as Promise<Record<string, unknown>>;
const b64 = (buffer: Buffer) => buffer.toString('base64');

function makeMatrixXlsx(): Buffer {
  const cell = (ref: string, value: string) => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`;
  const rowXml = (row: number, cells: string[]) => `<row r="${row}">${cells.join('')}</row>`;
  const rows = [
    ['Form', 'FormOID', 'Participant Identifier', 'Unscheduled Visit'],
    ['AE', 'AE', 'X', ''],
  ];
  const sheetRows = rows
    .map((cells, index) => rowXml(index + 1, cells.map((value, column) => cell(`${String.fromCharCode(65 + column)}${index + 1}`, value))))
    .join('');
  const zip = zipSync({
    'xl/workbook.xml': strToU8('<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="CRF Matrix" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': strToU8(`<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`),
  });
  return Buffer.from(zip);
}

function makeReferenceAls(withLogic: boolean, blankMatrixRows = 0): Buffer {
  const blanks = Array.from({ length: blankMatrixRows }, () => ['', '']);
  return emitSpreadsheetML({
    Forms: [['OID', 'DraftFormName', 'DraftFormActive'], ['AE', 'Adverse Event', 'TRUE']],
    Fields: [['FormOID', 'FieldOID', 'VariableOID', 'PreText', 'SASLabel', 'ControlType'], ['AE', 'AETERM', 'AETERM', 'term', 'TERM', 'Text']],
    Folders: [['OID', 'FolderName'], ['SUBJ', 'Subject']],
    Matrices: [['MatrixName', 'OID'], ['All_CRF', 'ALLCRF'], ...blanks],
    'Matrix1#ALLCRF': [['Matrix: All_CRF', 'SUBJ'], ['AE', 'X']],
    ...(withLogic
      ? { Checks: [['CheckName', 'CheckActive', 'BypassDuringMigration', 'Infix', 'CopySource', 'NeedsRetesting', 'RetestingReason', 'OID'], ['CK1', 'TRUE', 'TRUE', '', '', '', '', 'CK1']] }
      : {}),
  });
}

test('tools register the business tools', () => {
  assert.deepEqual(registered.map((tool) => tool.name), [
    'edc_build_als_evidence_verify',
    'edc_build_compile', 'edc_build_reconcile', 'edc_build_benchmark',
    'edc_build_als_diff', 'edc_build_from_design', 'edc_build_als_normalize',
    'edc_build_attribute_round', 'edc_build_als_dictionary_rebind', 'edc_build_knowledge_capture',
  ]);
});

test('compile passes notes and reference parseNotes through to the output (P0)', async () => {
  const response = await call('edc_build_compile', {
    matrixBase64: b64(makeMatrixXlsx()),
    referenceAlsBase64: b64(makeReferenceAls(false, 2)),
    edcFamily: 'rave',
    project: 'DEMO',
  });
  assert.equal(response.ok, true);
  assert.ok((response.notes as string[]).some((note) => note.includes('DraftName')));
  assert.deepEqual(response.parseNotes, ['Matrices: 2 blank rows ignored']);
});

test('compile fails closed per family/oid/date/logic (P0 codes)', async () => {
  const matrix = b64(makeMatrixXlsx());
  const reference = b64(makeReferenceAls(true));
  assert.equal((await call('edc_build_compile', { matrixBase64: matrix, referenceAlsBase64: reference, edcFamily: 'taimei', project: 'DEMO' })).code, 'EDC_ADAPTER_NOT_IMPLEMENTED');
  assert.equal(
    (await call('edc_build_compile', { matrixBase64: matrix, referenceAlsBase64: b64(makeReferenceAls(false)), edcFamily: 'rave', project: 'DEMO', rulings: JSON.stringify([{ row: 2, oid: 'TOOLONG12', kind: 'N', ops: [] }]) })).code,
    'OID_TOO_LONG',
  );
  assert.equal(
    (await call('edc_build_compile', { matrixBase64: matrix, referenceAlsBase64: reference, edcFamily: 'rave', project: 'DEMO', date: '16Dec2026' })).code,
    'DRAFT_META_INVALID',
  );
  assert.equal(
    (await call('edc_build_compile', { matrixBase64: matrix, referenceAlsBase64: reference, edcFamily: 'rave', project: 'DEMO', logicMode: 'full' })).code,
    'LOGIC_MIGRATION_NOT_IMPLEMENTED',
  );
});

test('input decoding fails closed with INPUT_EMPTY / INPUT_BASE64_INVALID (P0)', async () => {
  const reference = b64(makeReferenceAls(false));
  assert.equal((await call('edc_build_compile', { matrixBase64: '', referenceAlsBase64: reference, edcFamily: 'rave', project: 'DEMO' })).code, 'INPUT_EMPTY');
  assert.equal((await call('edc_build_compile', { matrixBase64: '%%not-base64', referenceAlsBase64: reference, edcFamily: 'rave', project: 'DEMO' })).code, 'INPUT_BASE64_INVALID');
});

test('ALS_OUTPUT_TOO_LARGE branch returns summary without inline artifact (injectable limit)', async () => {
  setAlsOutputLimitForTests(64);
  try {
    const response = await call('edc_build_compile', {
      matrixBase64: b64(makeMatrixXlsx()),
      referenceAlsBase64: b64(makeReferenceAls(false)),
      edcFamily: 'rave',
      project: 'DEMO',
      date: '2026-12-16',
    });
    assert.equal(response.ok, false);
    assert.equal(response.code, 'ALS_OUTPUT_TOO_LARGE');
    assert.ok(typeof response.sha256 === 'string' && response.sha256.length > 0);
    assert.equal(response.alsBase64, undefined);
  } finally {
    setAlsOutputLimitForTests(32 * 1024 * 1024);
  }
});

test('reconcile reports compared/notCompared, parseNotes, and self-compare notice without reference (P1)', async () => {
  const als = b64(makeReferenceAls(false));
  const withoutReference = await call('edc_build_reconcile', { matrixBase64: b64(makeMatrixXlsx()), alsBase64: als, edcFamily: 'rave' });
  assert.equal(withoutReference.ok, true);
  assert.ok(Array.isArray(withoutReference.compared) && withoutReference.compared.length > 0);
  assert.ok(Array.isArray(withoutReference.notCompared) && withoutReference.notCompared.length > 0);
  assert.equal(withoutReference.selfCompared, withoutReference.same);
  assert.match(String(withoutReference.notice), /未提供参考库/);
  const withReference = await call('edc_build_reconcile', {
    matrixBase64: b64(makeMatrixXlsx()), alsBase64: als, referenceAlsBase64: als, edcFamily: 'rave',
  });
  assert.equal(withReference.ok, true);
  assert.equal(withReference.selfCompared, 0);
  assert.deepEqual(withReference.parseNotes, { actual: [], reference: [] });
});

test('benchmark passes both sides\u2019 parseNotes through (P0)', async () => {
  const als = b64(makeReferenceAls(false));
  const response = await call('edc_build_benchmark', { alsBase64: als, baselineBase64: als, edcFamily: 'rave' });
  assert.equal(response.ok, true);
  assert.deepEqual(response.parseNotes, { current: [], baseline: [] });
  assert.ok((response.dimensions as unknown[]).length > 0);
});

test('managed method review is advisory on all three tools and the model cannot select another run', async () => {
  const tools: typeof registered = [];
  const calls: string[][] = [];
  const item = {
    knowledgeId: 'edc-build.rave.pretext-only', revision: 1, contentDigest: 'c'.repeat(64),
    method: 'Check the draft', preconditions: ['draft'], notApplicable: ['final'],
  };
  apply({
    tools: { register: (tool: { name: string; execute: unknown }) => tools.push(tool as never) },
    effect: () => {},
    clinicalKnowledge: knowledge,
    get: (key: string) => key === 'clinicalWorkerKnowledge' ? {
      read: (plugin: string, topics: string[]) => {
        calls.push([plugin, ...topics]);
        return [{ ...item, edcFamilies: ['rave'], debug: 'hidden' }];
      },
    } : undefined,
  } as unknown as Parameters<typeof apply>[0]);
  const als = b64(makeReferenceAls(false));
  const matrix = b64(makeMatrixXlsx());
  const inputs = [
    { matrixBase64: matrix, referenceAlsBase64: als, edcFamily: 'rave', project: 'UNTRUSTED' },
    { matrixBase64: matrix, alsBase64: als, edcFamily: 'rave' },
    { alsBase64: als, baselineBase64: als, edcFamily: 'rave' },
  ];
  const reviewed = ['edc_build_compile', 'edc_build_reconcile', 'edc_build_benchmark'];
  for (const [i, name] of reviewed.entries()) {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, `缺失受管方法复核工具 ${name}`);
    const original = await call(name, inputs[i]!);
    const managed = await tool.execute(inputs[i] as never, { signal: new AbortController().signal } as never) as Record<string, unknown>;
    const { knowledge: source, ...a } = original;
    const { knowledge: review, ...b } = managed;
    assert.equal(a.ok, true);
    assert.deepEqual(a, b, 'knowledge lookup cannot change compiled bytes, reconciliation or benchmark');
    assert.equal((source as { review: { status: string } }).review.status, 'UNAVAILABLE');
    assert.deepEqual((review as { review: { items: unknown[] } }).review.items, [item]);
  }
  assert.deepEqual(calls, [
    ['edc-build', 'edc-build', 'database-design', 'als'],
    ['edc-build', 'edc-build', 'database-design', 'convention'],
    ['edc-build', 'edc-build', 'convention'],
  ]);
});

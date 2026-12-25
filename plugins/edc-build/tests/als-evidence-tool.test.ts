/** EL14ALS3B1 工具测试：真实注册 edc_build_als_evidence_verify，纯手写 SpreadsheetML 合成
 *  正反例、差异截断、畸形/超限脱敏拒与取消；不调用任何库生成器或产品写出器。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { apply } from '../src/index.js';
import {
  MAX_EVIDENCE_DIFFERENCES,
  MAX_EVIDENCE_UNVERIFIED,
  MAX_EXPECTATION_JSON_BYTES,
} from '../src/edc/rave/als-evidence-tool.js';
import type { AlsEvidenceExpectation } from '../src/edc/rave/als-evidence-types.js';

interface SyntheticSheet {
  name: string;
  rows: string[][];
}

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 纯手写 SpreadsheetML 字节：不使用任何库/产品写出器/生成器。 */
function workbookXml(sheets: readonly SyntheticSheet[]): Buffer {
  const body = sheets.map((sheet) => {
    const rows = sheet.rows.map((row) => `<Row>${row.map((cell) => (cell === ''
      ? '<Cell/>'
      : `<Cell><Data ss:Type="String">${esc(cell)}</Data></Cell>`)).join('')}</Row>`).join('');
    return `<Worksheet ss:Name="${esc(sheet.name)}"><Table>${rows}</Table></Worksheet>`;
  }).join('');
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">${body}</Workbook>`,
    'utf8',
  );
}

function baseSheets(): SyntheticSheet[] {
  return [
    {
      name: 'CRFDraft',
      rows: [
        ['DraftName', 'DraftMode', 'ProjectName'],
        ['SYN_DRAFT', 'draft', 'P1'],
      ],
    },
    {
      name: 'Forms',
      rows: [
        ['OID', 'DraftFormActive', 'DraftFormName'],
        ['F1', 'Yes', 'Form One'],
      ],
    },
    {
      name: 'Folders',
      rows: [
        ['OID', 'FolderName'],
        ['V1', 'Visit 1'],
      ],
    },
    {
      name: 'DataDictionaries',
      rows: [
        ['DataDictionaryName', 'OID'],
        ['D1', 'OD1'],
      ],
    },
    {
      name: 'DataDictionaryEntries',
      rows: [
        ['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify'],
        ['D1', 'E', '1', 'One', 'No'],
      ],
    },
    {
      name: 'Fields',
      rows: [
        ['FormOID', 'FieldOID', 'Ordinal', 'DraftFieldActive', 'IsLog', 'ViewRestrictions', 'EntryRestrictions', 'DataDictionaryName'],
        ['F1', 'A', '1', 'Yes', 'No', 'R1', '', 'D1'],
      ],
    },
    {
      name: 'Matrix1#M1',
      rows: [
        ['Matrix: M CRF', 'V1'],
        ['F1', 'X'],
      ],
    },
  ];
}

function baseExpectation(): AlsEvidenceExpectation {
  return {
    sheetId: 'SYN-1',
    draft: { name: 'SYN_DRAFT', mode: 'draft' },
    forms: [{ oid: 'F1', draftFormActive: true }],
    folders: ['V1'],
    matrices: [{ oid: 'M1', sheetName: 'Matrix1#M1', visits: ['V1'], forms: ['F1'], present: ['V1/F1'] }],
    fields: [{
      fieldId: 'F1/A',
      draftFieldActive: true,
      isLog: false,
      restrictions: ['ViewRestrictions=R1'],
      dictionaryName: 'D1',
    }],
    dictionaries: [{
      name: 'D1',
      oid: 'OD1',
      entries: [{ codedData: 'E', ordinal: 1, userDataString: 'One', specify: false }],
    }],
  };
}

function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

type RegisteredTool = {
  name?: string;
  execute?: (args: Record<string, unknown>, exec: { signal: AbortSignal }) => Promise<Record<string, unknown>>;
};

function registerPlugin(): RegisteredTool[] {
  const tools: RegisteredTool[] = [];
  const knowledge = {
    registerAgentManifest: () => undefined,
    registerValidator: () => undefined,
    importSeeds: () => ({ ok: true }),
    review: {},
  };
  const ctx = {
    clinicalKnowledge: knowledge,
    effect: (fn: () => unknown) => fn(),
    skills: { register: () => undefined },
    tools: { register: (tool: unknown) => { tools.push(tool as RegisteredTool); } },
    get: () => undefined,
  };
  apply(ctx as never);
  return tools;
}

async function callTool(
  args: Record<string, unknown>,
  signal: AbortSignal = new AbortController().signal,
): Promise<Record<string, unknown>> {
  const tools = registerPlugin();
  const tool = tools.find((entry) => entry.name === 'edc_build_als_evidence_verify');
  assert.ok(tool, 'edc_build_als_evidence_verify 必须真实注册');
  assert.equal(typeof tool.execute, 'function');
  return tool.execute!(args, { signal });
}

test('真实注册执行正例：只读对账一致，formalAcceptance=false，逐sheet保留OID五数一致率', async () => {
  const xml = workbookXml(baseSheets());
  const expectationJson = JSON.stringify(baseExpectation());
  const result = await callTool({ alsBase64: xml.toString('base64'), expectationJson });
  assert.equal(result.ok, true);
  assert.equal(result.formalAcceptance, false);
  assert.match(String(result.notice), /外部期望来源未核/);
  assert.deepEqual(result.source, { bytes: xml.length, sha256: sha256(xml) });
  assert.deepEqual(result.expectation, {
    bytes: Buffer.byteLength(expectationJson, 'utf8'),
    sha256: sha256(expectationJson),
  });
  assert.equal(result.sheetId, 'SYN-1');
  const sheets = result.sheets as Array<Record<string, unknown>>;
  assert.equal(sheets.length, 7);
  const matrix = sheets.find((sheet) => sheet.sheet === 'Matrix1#M1')!;
  assert.equal(matrix.matrixOid, 'M1');
  assert.deepEqual({
    total: matrix.total, matched: matrix.matched, mismatched: matrix.mismatched,
    missing: matrix.missing, extra: matrix.extra, unverified: matrix.unverified,
  }, { total: 3, matched: 3, mismatched: 0, missing: 0, extra: 0, unverified: 0 });
  assert.equal(matrix.consistencyRate, 1);
  assert.equal(result.differencesTotal, 0);
  assert.equal(result.unverifiedTotal, 0);
  assert.deepEqual(result.truncated, { differences: false, unverified: false, sheets: false });
});

test('真实注册执行反例：差异不得报对账成功，差异超限截断并附总数', async () => {
  const xmlBase64 = workbookXml(baseSheets()).toString('base64');
  const negative = baseExpectation();
  negative.draft = { ...negative.draft, name: 'WRONG_DRAFT' };
  negative.fields = [{ ...negative.fields[0]!, isLog: true }];
  const negativeResult = await callTool({ alsBase64: xmlBase64, expectationJson: JSON.stringify(negative) });
  assert.equal(negativeResult.ok, false);
  assert.equal(negativeResult.formalAcceptance, false);
  assert.match(String(negativeResult.notice), /不得报对账成功/);
  const negativeDiffs = negativeResult.differences as Array<Record<string, unknown>>;
  assert.ok(negativeDiffs.length > 0);
  assert.equal(negativeResult.differencesTotal, negativeDiffs.length);
  const draftSheet = (negativeResult.sheets as Array<Record<string, unknown>>)
    .find((sheet) => sheet.sheet === 'CRFDraft')!;
  assert.deepEqual({ total: draftSheet.total, matched: draftSheet.matched, mismatched: draftSheet.mismatched }, {
    total: 3, matched: 2, mismatched: 1,
  });

  const truncatedExpectation = baseExpectation();
  const extraCount = MAX_EVIDENCE_DIFFERENCES + 100;
  truncatedExpectation.fields = [
    ...truncatedExpectation.fields,
    ...Array.from({ length: extraCount }, (_, index) => ({
      fieldId: `F1/X${index}`,
      draftFieldActive: true,
      isLog: false,
      restrictions: [],
      dictionaryName: null,
    })),
  ];
  const truncatedResult = await callTool({ alsBase64: xmlBase64, expectationJson: JSON.stringify(truncatedExpectation) });
  assert.equal(truncatedResult.ok, false);
  const truncatedDiffs = truncatedResult.differences as Array<Record<string, unknown>>;
  assert.equal(truncatedDiffs.length, MAX_EVIDENCE_DIFFERENCES);
  assert.equal(truncatedResult.differencesTotal, extraCount);
  const fieldsSheet = (truncatedResult.sheets as Array<Record<string, unknown>>)
    .find((sheet) => sheet.sheet === 'Fields')!;
  assert.equal(fieldsSheet.missing, extraCount);
  assert.equal((fieldsSheet.differences as unknown[]).length, MAX_EVIDENCE_DIFFERENCES);
  assert.equal(fieldsSheet.differencesTotal, extraCount);
  assert.deepEqual(truncatedResult.truncated, { differences: true, unverified: false, sheets: true });
});

test('畸形/超限脱敏拒与取消：不回显原文，取消为 AbortError', async () => {
  const xml = workbookXml(baseSheets());
  const xmlBase64 = xml.toString('base64');
  const validJson = JSON.stringify(baseExpectation());

  const malformedJson = await callTool({ alsBase64: xmlBase64, expectationJson: '{"broken":' });
  assert.equal(malformedJson.ok, false);
  assert.equal(malformedJson.code, 'ALS_EVIDENCE_EXPECTATION_JSON_INVALID');
  assert.ok(!String(malformedJson.detail).includes('broken'));

  const malformedShape = await callTool({
    alsBase64: xmlBase64,
    expectationJson: '{"draft":{"name":"x","mode":"draft"}}',
  });
  assert.equal(malformedShape.ok, false);
  assert.equal(malformedShape.code, 'ALS_EVIDENCE_EXPECTATION_INVALID');
  assert.ok(!String(malformedShape.detail).includes('draft'));

  const oversized = await callTool({
    alsBase64: xmlBase64,
    expectationJson: JSON.stringify({ pad: 'a'.repeat(MAX_EXPECTATION_JSON_BYTES) }),
  });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.code, 'ALS_EVIDENCE_EXPECTATION_TOO_LARGE');

  const badBase64 = await callTool({ alsBase64: '%%%', expectationJson: validJson });
  assert.equal(badBase64.ok, false);
  assert.equal(badBase64.code, 'INPUT_BASE64_INVALID');

  const badXml = await callTool({
    alsBase64: Buffer.from('not xml', 'utf8').toString('base64'),
    expectationJson: validJson,
  });
  assert.equal(badXml.ok, false);
  assert.ok(!String(badXml.detail).includes('not xml'));

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => callTool({ alsBase64: xmlBase64, expectationJson: validJson }, controller.signal),
    (error: unknown) => (error as { name?: string } | null)?.name === 'AbortError',
  );
});

// EL14ALS3B2 补测：仅未核无差异、501 未核截断预算与完整总数、空/重复期望与 badXml 实码脱敏。

test('EL14ALS3B2 补测：仅未核无差异 ok=false 且 formalAcceptance=false，缺证不计通过', async () => {
  const sheets = baseSheets();
  const dictEntriesSheet = sheets.find((sheet) => sheet.name === 'DataDictionaryEntries')!;
  dictEntriesSheet.rows = [...dictEntriesSheet.rows, ['D1', 'F', '2', 'Two', 'No']];
  const base = baseExpectation();
  const baseDict = base.dictionaries[0]!;
  const expectation: AlsEvidenceExpectation = {
    ...base,
    dictionaries: [{ ...baseDict, entries: [...baseDict.entries, { codedData: 'F', ordinal: 2, userDataString: 'Two', specify: false }] }],
  };
  expectation.fields[0]!.dictionaryEntryId = 'D1#E';
  const result = await callTool({ alsBase64: workbookXml(sheets).toString('base64'), expectationJson: JSON.stringify(expectation) });
  assert.equal(result.ok, false);
  assert.equal(result.formalAcceptance, false);
  assert.equal(result.differencesTotal, 0);
  assert.equal(result.unverifiedTotal, 1);
  assert.deepEqual(result.truncated, { differences: false, unverified: false, sheets: false });
  const fieldsSheet = (result.sheets as Array<Record<string, unknown>>).find((sheet) => sheet.sheet === 'Fields')!;
  assert.deepEqual({
    total: fieldsSheet.total, matched: fieldsSheet.matched, mismatched: fieldsSheet.mismatched,
    missing: fieldsSheet.missing, extra: fieldsSheet.extra, unverified: fieldsSheet.unverified,
  }, { total: 1, matched: 0, mismatched: 0, missing: 0, extra: 0, unverified: 1 });
  assert.match(String((fieldsSheet.unverifiedItems as readonly string[])[0]), /dictionaryEntryId/);
  assert.match(String(result.notice), /不得报对账成功/);
});

test('EL14ALS3B2 补测：501 未核项按预算截断为 500 并附完整总数与 truncated 标记', async () => {
  const sheets = baseSheets();
  const dictEntriesSheet = sheets.find((sheet) => sheet.name === 'DataDictionaryEntries')!;
  dictEntriesSheet.rows = [...dictEntriesSheet.rows, ['D1', 'F', '2', 'Two', 'No']];
  const fieldsSheet = sheets.find((sheet) => sheet.name === 'Fields')!;
  fieldsSheet.rows = [
    ...fieldsSheet.rows,
    ...Array.from({ length: 500 }, (_, index) => ['F1', `X${index}`, String(index + 2), 'Yes', 'No', '', '', 'D1']),
  ];
  const base = baseExpectation();
  const baseDict = base.dictionaries[0]!;
  const expectation: AlsEvidenceExpectation = {
    ...base,
    dictionaries: [{ ...baseDict, entries: [...baseDict.entries, { codedData: 'F', ordinal: 2, userDataString: 'Two', specify: false }] }],
  };
  expectation.fields[0]!.dictionaryEntryId = 'D1#E';
  expectation.fields = [
    ...expectation.fields,
    ...Array.from({ length: 500 }, (_, index) => ({
      fieldId: `F1/X${index}`,
      draftFieldActive: true,
      isLog: false,
      restrictions: [],
      dictionaryName: 'D1',
      dictionaryEntryId: 'D1#E',
    })),
  ];
  const result = await callTool({ alsBase64: workbookXml(sheets).toString('base64'), expectationJson: JSON.stringify(expectation) });
  assert.equal(result.ok, false);
  assert.equal(result.formalAcceptance, false);
  assert.equal(result.differencesTotal, 0);
  assert.equal(result.unverifiedTotal, 501);
  assert.equal((result.unverified as readonly unknown[]).length, MAX_EVIDENCE_UNVERIFIED);
  assert.deepEqual(result.truncated, { differences: false, unverified: true, sheets: true });
  const fields = (result.sheets as Array<Record<string, unknown>>).find((sheet) => sheet.sheet === 'Fields')!;
  assert.equal(fields.unverified, 501);
  assert.equal((fields.unverifiedItems as readonly unknown[]).length, MAX_EVIDENCE_UNVERIFIED);
  assert.equal(fields.unverifiedItemsTotal, 501);
  assert.equal(fields.differencesTotal, 0);
});

test('EL14ALS3B2 补测：空分区/重复键/badXml 实码均脱敏拒，不回显原文', async () => {
  const xmlBase64 = workbookXml(baseSheets()).toString('base64');
  const validJson = JSON.stringify(baseExpectation());

  const emptyPartition = await callTool({
    alsBase64: xmlBase64,
    expectationJson: JSON.stringify({ ...baseExpectation(), forms: [] }),
  });
  assert.equal(emptyPartition.ok, false);
  assert.equal(emptyPartition.code, 'ALS_EVIDENCE_EXPECTATION_EMPTY');
  assert.ok(!String(emptyPartition.detail).includes('F1'));

  const duplicateOid = await callTool({
    alsBase64: xmlBase64,
    expectationJson: JSON.stringify({
      ...baseExpectation(),
      forms: [{ oid: 'F1', draftFormActive: true }, { oid: 'F1', draftFormActive: true }],
    }),
  });
  assert.equal(duplicateOid.ok, false);
  assert.equal(duplicateOid.code, 'ALS_EVIDENCE_EXPECTATION_INVALID');
  assert.ok(!String(duplicateOid.detail).includes('F1'));

  const badXml = await callTool({
    alsBase64: Buffer.from('not xml', 'utf8').toString('base64'),
    expectationJson: validJson,
  });
  assert.equal(badXml.ok, false);
  assert.equal(badXml.code, 'ALS_XML_INVALID');
  assert.ok(!String(badXml.detail).includes('not xml'));
  assert.match(String(badXml.detail), /脱敏拒绝/);
});

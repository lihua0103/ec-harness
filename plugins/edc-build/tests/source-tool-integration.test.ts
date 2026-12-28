/** REV-DSH r3-C CR01/CR05：edc-build 真实注册工具 execute 正反例（不再只测纯函数）。
 *  用假 ctx.tools.register 收集工具定义并直调 execute；全部合成夹具，不触真实业务数据。
 *  注：工具 execute 经 run() 包装，规则异常以 { ok:false, code/detail 含原因码 } 返回，不抛出到调用方。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../src/index.ts';
import { emitSpreadsheetML, parseSpreadsheetML, type SheetGrid } from '../src/edc/rave/xls.ts';
import { parseRaveSharedDictionary } from '../src/edc/rave/shared-dictionary.ts';

interface Tool {
  name: string;
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>;
}

const exec = { signal: new AbortController().signal };
const noop = (): unknown => undefined;

function setupPlugin(): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const knowledge = {
    registerAgentManifest: noop,
    registerValidator: noop,
    importSeeds: () => ({ accepted: 0 }),
    templateBySha: () => null,
    unifiedCaptureSafeAbstract: noop,
  };
  const ctx = {
    tools: { register: (tool: Tool) => tools.set(tool.name, tool) },
    effect: noop,
    skills: { register: noop },
    userQuestions: { register: noop },
    clinicalKnowledge: knowledge,
  };
  apply(ctx as unknown as Parameters<typeof apply>[0]);
  return tools;
}

async function callTool(tools: Map<string, Tool>, name: string, args: unknown): Promise<Record<string, unknown>> {
  const tool = tools.get(name);
  assert.ok(tool, `${name} is registered`);
  return tool.execute(args, exec);
}

const baseSheets = (): SheetGrid => ({
  Fields: [
    ['FormOID', 'FieldOID', 'Ordinal', 'DataDictionaryName'],
    ['F_A', 'F1', '1', 'DICT_A'],
    ['F_A', 'F2', '2', 'DICT_A'],
    ['F_B', 'F3', '1', 'DICT_B'],
  ],
  DataDictionaries: [
    ['DataDictionaryName', 'OID'],
    ['DICT_A', 'DICT_A'],
    ['DICT_B', 'DICT_B'],
  ],
  DataDictionaryEntries: [
    ['DataDictionaryName', 'CodedData', 'Ordinal', 'UserDataString', 'Specify'],
    ['DICT_A', 'MILD', '1', '', ''],
    ['DICT_A', 'MODERATE', '2', '', ''],
    ['DICT_B', 'YES', '1', '', ''],
  ],
});

const patchJson = JSON.stringify({
  changedFields: ['F1'],
  newEntries: [{ entryId: 'DICT_A_V2', values: ['MILD', 'MODERATE', 'SEVERE'] }],
  rebind: { F1: 'DICT_A_V2' },
});

test('真实注册：edc_build_als_dictionary_rebind 已接线且开关默认关 fail-closed（CR01 真实 execute）', async () => {
  const tools = setupPlugin();
  assert.ok(tools.get('edc_build_als_dictionary_rebind'), 'rebind tool registered');
  const result = await callTool(tools, 'edc_build_als_dictionary_rebind', {
    alsBase64: emitSpreadsheetML(baseSheets()).toString('base64'),
    patchJson,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'EDC_ALS_PARTIAL_REBIND_DISABLED');
});

test('真实 execute 正例：开关开启后仅目标字段重绑，未变更字段绑定/引用计数/旧条目摘要不变', async (t) => {
  process.env.EDC_ALS_PARTIAL_REBIND_V1 = '1';
  t.after(() => { delete process.env.EDC_ALS_PARTIAL_REBIND_V1; });
  const tools = setupPlugin();
  const result = await callTool(tools, 'edc_build_als_dictionary_rebind', {
    alsBase64: emitSpreadsheetML(baseSheets()).toString('base64'),
    patchJson,
  });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
  const report = result.report as Record<string, unknown>;
  assert.deepEqual(report.changedFields, ['F1']);
  assert.equal(report.untouchedFieldCount, 2);
  assert.equal(report.dictionaryDigestAfterOldEntries, report.dictionaryDigestBefore);
  assert.equal(report.untouchedBindingDigestAfter, report.untouchedBindingDigestBefore);
  assert.deepEqual(report.untouchedRefCounts, { DICT_A: 1, DICT_B: 1 });
  // 产物可回读：绑定与条目与报告一致（非目标字段不动）。
  const after = parseRaveSharedDictionary(parseSpreadsheetML(Buffer.from(String(result.alsBase64), 'base64')));
  assert.equal(after.bindings.F1, 'DICT_A_V2');
  assert.equal(after.bindings.F2, 'DICT_A');
  assert.equal(after.bindings.F3, 'DICT_B');
});

test('真实 execute 反例：越界重绑未声明字段被拒（REBIND_SCOPE_VIOLATION）', async (t) => {
  process.env.EDC_ALS_PARTIAL_REBIND_V1 = '1';
  t.after(() => { delete process.env.EDC_ALS_PARTIAL_REBIND_V1; });
  const tools = setupPlugin();
  const scopeViolation = JSON.stringify({
    changedFields: ['F1'],
    newEntries: [{ entryId: 'DICT_A_V2', values: ['MILD', 'MODERATE', 'SEVERE'] }],
    rebind: { F1: 'DICT_A_V2', F2: 'DICT_A_V2' },
  });
  const result = await callTool(tools, 'edc_build_als_dictionary_rebind', {
    alsBase64: emitSpreadsheetML(baseSheets()).toString('base64'),
    patchJson: scopeViolation,
  });
  assert.equal(result.ok, false, JSON.stringify(result).slice(0, 200));
  assert.ok(JSON.stringify(result).includes('REBIND_SCOPE_VIOLATION:F2'), JSON.stringify(result).slice(0, 200));
});

test('真实 execute 反例：patchJson 非法 JSON 显式报错不静默', async (t) => {
  process.env.EDC_ALS_PARTIAL_REBIND_V1 = '1';
  t.after(() => { delete process.env.EDC_ALS_PARTIAL_REBIND_V1; });
  const tools = setupPlugin();
  const result = await callTool(tools, 'edc_build_als_dictionary_rebind', {
    alsBase64: emitSpreadsheetML(baseSheets()).toString('base64'),
    patchJson: '{broken',
  });
  assert.equal(result.ok, false, JSON.stringify(result).slice(0, 200));
  assert.ok(JSON.stringify(result).includes('ALS_REBIND_PATCH_INVALID'), JSON.stringify(result).slice(0, 200));
});

test('真实 execute 反例：空补丁 fail-closed（CHANGED_FIELDS_EMPTY），不产生新版本', async (t) => {
  process.env.EDC_ALS_PARTIAL_REBIND_V1 = '1';
  t.after(() => { delete process.env.EDC_ALS_PARTIAL_REBIND_V1; });
  const tools = setupPlugin();
  const emptyPatch = JSON.stringify({ changedFields: [], newEntries: [], rebind: {} });
  const result = await callTool(tools, 'edc_build_als_dictionary_rebind', {
    alsBase64: emitSpreadsheetML(baseSheets()).toString('base64'),
    patchJson: emptyPatch,
  });
  assert.equal(result.ok, false, JSON.stringify(result).slice(0, 200));
  assert.ok(JSON.stringify(result).includes('CHANGED_FIELDS_EMPTY'), JSON.stringify(result).slice(0, 200));
  // 拒空不产生新版本：不得回传任何重绑产物。
  assert.equal(result.alsBase64, undefined, JSON.stringify(Object.keys(result)));
});

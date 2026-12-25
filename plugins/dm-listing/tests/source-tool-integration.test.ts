/** REV-DSH r7-C7：dm-listing 来源 case 守卫真实工具链正反例；runId 来自真实 openClinicalConsumer(reader)（非 Proxy 伪造）；
 *  宿主每次调用 callId=rootCallId 各不相同（pipeline.js:109），不是 run；同摘要不同 sheet 分桶互不覆盖。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/index.ts';
import { makeWorkbook } from '../src/demo.ts';
import { overviewProject } from '../src/workflow.ts';
import { apply as applyKnowledgeCordis } from '@ec-clinical/platform-knowledge/cordis';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import {
  buildListingSourceCase,
  independentDenominator,
  listingRunBindingViolation,
  listingSourceCaseDigestOf,
  listingTrustedBindingViolation,
  PLUGIN_SOURCE_CASE_GATE_FLAG,
  type ListingGuardCore,
  type ListingGuardReference,
  type ListingRunBinding,
  type ListingTrustedBinding,
} from '../src/source-guard.ts';

interface Tool {
  name: string;
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>;
}

const noop = (): unknown => noop;

const PLUGIN_DEMO_ID = 'dm-listing';
const BINDING_CONTEXT = { pluginId: PLUGIN_DEMO_ID, projectId: 'P-1', orgId: 'acme', region: 'eu' };
const BINDING_RECORDS = [{ knowledgeId: 'demo.k1', revision: 1, contentDigest: 'a'.repeat(64) }];
const CONSUMER_CONFIG = {
  knowledgePluginId: PLUGIN_DEMO_ID,
  principal: { actorId: 'svc:worker', orgId: 'acme', region: 'eu' },
  baseUrl: 'http://127.0.0.1:1',
  token: 'svc-token',
};
const SCOPES = [{ pluginId: PLUGIN_DEMO_ID, orgId: 'acme', region: 'eu', projectIds: ['P-1'] }];
/** 真实 consume reader（非 Proxy 伪造）：经 PK 公开入口 cordis apply（consume 模式）装配，
 *  ctx.provide('clinicalKnowledge', job.reader)（cordis.ts:1064-1065）即 openClinicalConsumer 的 reader；runId 来自已校验绑定文件。 */
function realReader(dir: string, runId: string): { reader: unknown; bindingPath: string } {
  const bindingPath = join(dir, `binding-${runId}.json`);
  writeFileSync(bindingPath, JSON.stringify({
    runId,
    context: BINDING_CONTEXT,
    bindId: 'bind-1',
    bindDigest: 'b'.repeat(64),
    bindingEpoch: 0,
    snapshotDigest: digest({ context: BINDING_CONTEXT, records: BINDING_RECORDS }),
    records: BINDING_RECORDS,
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  }));
  const ports = new Map<string, unknown>();
  const knowledgeCtx = {
    get: (key: string) => ports.get(key),
    provide: (key: string, value: unknown) => ports.set(key, value),
    tools: { register: noop },
  };
  applyKnowledgeCordis(knowledgeCtx as unknown as Parameters<typeof applyKnowledgeCordis>[0], {
    runBindingFile: bindingPath,
    scopes: SCOPES,
    consume: CONSUMER_CONFIG,
  } as unknown as Parameters<typeof applyKnowledgeCordis>[1]);
  const reader = ports.get('clinicalKnowledge');
  assert.ok(reader, '真实 consume reader 由公开入口 cordis apply 提供');
  return { reader, bindingPath };
}

function setupPlugin(knowledge: unknown): Map<string, Tool> {
  const tools = new Map<string, Tool>();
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

let callSeq = 0;
/** 宿主 pipeline.js:109：每次调用 rootCallId=callId 且调用间不同（不是 run）；run 来自真实 reader。 */
function makeExec(session: object): Record<string, unknown> {
  const id = `call-${++callSeq}`;
  return { signal: new AbortController().signal, agent: { session }, callId: id, rootCallId: id };
}

async function callTool(tools: Map<string, Tool>, name: string, args: unknown, exec: unknown): Promise<Record<string, unknown>> {
  const tool = tools.get(name);
  assert.ok(tool, `${name} is registered`);
  return tool.execute(args, exec);
}

const trace = { sourceEventId: 'evt-i1', caseId: 'case-i1', sourceVersion: 'v5', projectScope: 'P-002' };
const detailRows = [
  { subject: 'S1', visit: 'V1' },
  { subject: 'S1', visit: 'V2' },
  { subject: 'S2', visit: 'V1' },
];
const core: ListingGuardCore = {
  ...trace,
  denominator: 3,
  dedupeKey: 'subject+visit',
  aggregationLevel: 'subject+visit',
  detailRows,
  fieldVisitMapping: { SBP: 'V1', DBP: 'V1' },
  specVersion: 'spec-2026-12',
};
const reference: ListingGuardReference = {
  sourceVersion: 'v5',
  denominator: 3,
  dedupeKey: 'subject+visit',
  aggregationLevel: 'subject+visit',
  detailRowCount: 3,
  fieldVisitMapping: { SBP: 'V1', DBP: 'V1' },
  specVersion: 'spec-2026-12',
};

test('CR02 回归：复合键无分隔拼接不再碰撞；含分隔符键值显式拒绝', () => {
  const collision = independentDenominator([
    { a: 'ab', b: 'c' },
    { a: 'a', b: 'bc' },
  ], 'a+b');
  assert.equal(collision.reason, null);
  assert.equal(collision.denominator, 2, '(ab,c) 与 (a,bc) 不得再碰撞为同一键');
  const ambiguous = independentDenominator([{ a: 'x\u001fy', b: 'z' }], 'a+b');
  assert.equal(ambiguous.reason, 'DEDUPE_KEY_AMBIGUOUS:a');
});

test('CR03 单元：无绑定/错版/未绑摘要一律拒绝；绑定摘要与自算摘要不同', () => {
  const trusted: ListingTrustedBinding = { sourceVersion: 'sha-abc', dataDigest: 'sha-abc' };
  assert.equal(listingTrustedBindingViolation(undefined, undefined), 'SOURCE_BINDING_MISSING');
  const unboundVersion = buildListingSourceCase({ ...trace, sourceVersion: 'v4' }, trusted);
  assert.equal(listingTrustedBindingViolation(unboundVersion, trusted), 'SOURCE_VERSION_UNBOUND');
  const fabricated = buildListingSourceCase({ ...trace, sourceVersion: 'sha-abc' });
  assert.equal(listingTrustedBindingViolation(fabricated, trusted), 'SOURCE_CASE_UNBOUND', '模型自算摘要不能通过绑定校验');
  const bound = buildListingSourceCase({ ...trace, sourceVersion: 'sha-abc' }, trusted);
  assert.equal(listingTrustedBindingViolation(bound, trusted), null);
  assert.notEqual(bound.sourceDigest, listingSourceCaseDigestOf({ ...trace, sourceVersion: 'sha-abc' }));
});

test('CR02 单元（r7-C7）：同摘要不同 sheet 分桶互不覆盖；未实读 sheet 拒绝；run 不符拒绝', () => {
  const trusted: ListingTrustedBinding = { sourceVersion: 'sha-same', dataDigest: 'sha-same' };
  const sourceCase = buildListingSourceCase({ ...trace, sourceVersion: 'sha-same' }, trusted);
  const bucketA = new Map<string, ListingRunBinding>([
    ['docs/spec.xlsx#s1', { ...trusted, sheetKey: 'docs/spec.xlsx#s1', runId: 'run-1' }],
    ['docs/spec.xlsx#s2', { ...trusted, sheetKey: 'docs/spec.xlsx#s2', runId: 'run-1' }],
  ]);
  const runBindings = new Map<string, Map<string, ListingRunBinding>>([['sha-same', bucketA]]);
  assert.equal(listingRunBindingViolation(sourceCase, runBindings, 'docs/spec.xlsx#s1', 'run-1'), null, '同摘要 sheet1 不因 sheet2 写入而失效');
  assert.equal(listingRunBindingViolation(sourceCase, runBindings, 'docs/spec.xlsx#s2', 'run-1'), null, '同摘要 sheet2 独立成桶可验');
  assert.equal(listingRunBindingViolation(sourceCase, runBindings, 'docs/spec.xlsx#s3', 'run-1'), 'SOURCE_SHEET_MISMATCH', '未实读 sheet 拒绝');
  assert.equal(listingRunBindingViolation(sourceCase, runBindings, 'docs/spec.xlsx#s1', 'run-2'), 'SOURCE_VERSION_UNBOUND', '绑定记录的 run 不符拒绝');
  assert.equal(listingRunBindingViolation(sourceCase, runBindings, 'docs/spec.xlsx#s1', ''), 'SOURCE_RUN_MISSING', '缺 run 源拒绝');
});

test('真实工具链反例：开关关 fail-closed；开关开无实读绑定拒绝；绑定失效后缺 run 源拒绝（不得回退 callId）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'listing-binding-c7-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { reader, bindingPath } = realReader(dir, 'run-1');
  const session = {};
  const tools = setupPlugin(reader);
  const args = {
    sourceCaseJson: JSON.stringify(buildListingSourceCase(trace)),
    coreJson: JSON.stringify(core),
    referenceJson: JSON.stringify(reference),
    sheetKey: 'docs/spec.xlsx#s1',
  };
  const off = await callTool(tools, 'dm_listing_source_case_check', args, makeExec(session));
  assert.equal(off.ok, false);
  assert.equal(off.code, 'PLUGIN_SOURCE_CASE_GATE_OFF');
  process.env[PLUGIN_SOURCE_CASE_GATE_FLAG] = '1';
  t.after(() => { delete process.env[PLUGIN_SOURCE_CASE_GATE_FLAG]; });
  const noBinding = await callTool(tools, 'dm_listing_source_case_check', args, makeExec(session));
  assert.equal(noBinding.ok, false);
  assert.equal(noBinding.code, 'SOURCE_BINDING_MISSING');
  // 绑定文件被改动（失效）→ 真实 reader.runId getter 返回空串 → 缺 run 源 fail-closed。
  writeFileSync(bindingPath, '{"tampered":true}');
  const noRun = await callTool(tools, 'dm_listing_source_case_check', args, makeExec(session));
  assert.equal(noRun.ok, false);
  assert.equal(noRun.code, 'SOURCE_RUN_MISSING', '缺真实 run 源必须 fail-closed，不得回退 callId');
});

test('真实跨调用链：同 run 多 sheet 各自绑定互不串用；换 sheet/run/session/版本/自算摘要均拒', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'listing-source-c7-'));
  const bindDir = mkdtempSync(join(tmpdir(), 'listing-bind-c7-'));
  const session = {};
  const otherSession = {};
  const { reader } = realReader(bindDir, 'run-1');
  const tools = setupPlugin(reader);
  process.env[PLUGIN_SOURCE_CASE_GATE_FLAG] = '1';
  process.env.DM_WORKSPACE_ROOTS = root;
  t.after(() => {
    delete process.env[PLUGIN_SOURCE_CASE_GATE_FLAG];
    delete process.env.DM_WORKSPACE_ROOTS;
    rmSync(bindDir, { recursive: true, force: true });
    return rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'spec.xlsx'), makeWorkbook([
    { name: 'Manual Review', rows: [['ID', 'Rule'], ['1', 'x'], ['2', 'y']] },
    { name: 'Duplicate Sheet', rows: [['ID', 'Rule'], ['1', 'x'], ['2', 'y']] },
    { name: 'Third Sheet', rows: [['ID', 'Rule'], ['3', 'z']] },
  ]));
  const overview = await overviewProject(root);
  const sheets = overview.workbooks[0].sheets;
  assert.equal(sheets.length, 3, '工作簿需含三张 sheet 验证多 sheet 隔离');
  const sheetIdA = sheets[0].sheetId as string;
  const sheetIdB = sheets[1].sheetId as string;
  const sheetIdC = sheets[2].sheetId as string;
  const readA = { directory: root, workbookPath: 'docs/spec.xlsx', sheetId: sheetIdA };
  const readB = { directory: root, workbookPath: 'docs/spec.xlsx', sheetId: sheetIdB };
  const readC = { directory: root, workbookPath: 'docs/spec.xlsx', sheetId: sheetIdC };
  const sheetA = await callTool(tools, 'dm_listing_read_sheet', readA, makeExec(session));
  const sheetB = await callTool(tools, 'dm_listing_read_sheet', readB, makeExec(session));
  const sheetC = await callTool(tools, 'dm_listing_read_sheet', readC, makeExec(session));
  const digestA = createHash('sha256').update(JSON.stringify(sheetA ?? null)).digest('hex');
  const digestB = createHash('sha256').update(JSON.stringify(sheetB ?? null)).digest('hex');
  const digestC = createHash('sha256').update(JSON.stringify(sheetC ?? null)).digest('hex');
  assert.notEqual(digestA, digestC, 'A/C 内容不同 → 异摘要');
  const sheetKeyA = `docs/spec.xlsx#${sheetIdA}`;
  const sheetKeyB = `docs/spec.xlsx#${sheetIdB}`;
  const sheetKeyC = `docs/spec.xlsx#${sheetIdC}`;
  const trustedA: ListingTrustedBinding = { sourceVersion: digestA, dataDigest: digestA };
  const boundA = buildListingSourceCase({ ...trace, sourceVersion: digestA }, trustedA);
  const argsA = {
    sourceCaseJson: JSON.stringify(boundA),
    coreJson: JSON.stringify({ ...core, sourceVersion: digestA }),
    referenceJson: JSON.stringify({ ...reference, sourceVersion: digestA }),
    sheetKey: sheetKeyA,
  };
  // 正例：同 run 不同调用（callId=rootCallId 各异）可通；A/B/C 各自绑定互不串用（先读 B/C 不覆盖 A）。
  const okA = await callTool(tools, 'dm_listing_source_case_check', argsA, makeExec(session));
  assert.equal(okA.ok, true, JSON.stringify(okA.reasonCodes ?? okA).slice(0, 200));
  const okB = await callTool(tools, 'dm_listing_source_case_check', {
    sourceCaseJson: JSON.stringify(buildListingSourceCase({ ...trace, sourceVersion: digestB }, { sourceVersion: digestB, dataDigest: digestB })),
    coreJson: JSON.stringify({ ...core, sourceVersion: digestB }),
    referenceJson: JSON.stringify({ ...reference, sourceVersion: digestB }),
    sheetKey: sheetKeyB,
  }, makeExec(session));
  assert.equal(okB.ok, true, JSON.stringify(okB.reasonCodes ?? okB).slice(0, 200));
  const okC = await callTool(tools, 'dm_listing_source_case_check', {
    sourceCaseJson: JSON.stringify(buildListingSourceCase({ ...trace, sourceVersion: digestC }, { sourceVersion: digestC, dataDigest: digestC })),
    coreJson: JSON.stringify({ ...core, sourceVersion: digestC }),
    referenceJson: JSON.stringify({ ...reference, sourceVersion: digestC }),
    sheetKey: sheetKeyC,
  }, makeExec(session));
  assert.equal(okC.ok, true, JSON.stringify(okC.reasonCodes ?? okC).slice(0, 200));
  // 反例：A 的版本摘要配 B 的 sheetKey → 错配拒绝（即使 A/B 内容相同）。
  const wrongSheet = await callTool(tools, 'dm_listing_source_case_check', { ...argsA, sheetKey: sheetKeyB }, makeExec(session));
  assert.equal(wrongSheet.ok, false);
  assert.equal(wrongSheet.code, 'SOURCE_SHEET_MISMATCH');
  // 反例：缺 sheetKey → 拒。
  const noSheet = await callTool(tools, 'dm_listing_source_case_check', {
    sourceCaseJson: argsA.sourceCaseJson,
    coreJson: argsA.coreJson,
    referenceJson: argsA.referenceJson,
  }, makeExec(session));
  assert.equal(noSheet.ok, false);
  assert.equal(noSheet.code, 'SOURCE_SHEET_MISSING');
  // 反例：换 session（同 run）→ 绑定不可见。
  const crossSession = await callTool(tools, 'dm_listing_source_case_check', argsA, makeExec(otherSession));
  assert.equal(crossSession.ok, false);
  assert.equal(crossSession.code, 'SOURCE_BINDING_MISSING');
  // 反例：版本不符（sourceVersion 不在本 run 实读集合）。
  const wrongVersionCase = buildListingSourceCase({ ...trace, sourceVersion: 'v9' });
  const wrongVersion = await callTool(tools, 'dm_listing_source_case_check', {
    sourceCaseJson: JSON.stringify(wrongVersionCase),
    coreJson: JSON.stringify({ ...core, sourceVersion: 'v9' }),
    referenceJson: JSON.stringify({ ...reference, sourceVersion: 'v9' }),
    sheetKey: sheetKeyA,
  }, makeExec(session));
  assert.equal(wrongVersion.ok, false);
  assert.equal(wrongVersion.code, 'SOURCE_VERSION_UNBOUND');
  // 反例：模型自算摘要（无绑定摘要）被拒。
  const fabricated = buildListingSourceCase({ ...trace, sourceVersion: digestA });
  const unbound = await callTool(tools, 'dm_listing_source_case_check', {
    sourceCaseJson: JSON.stringify(fabricated),
    coreJson: JSON.stringify({ ...core, sourceVersion: digestA }),
    referenceJson: JSON.stringify({ ...reference, sourceVersion: digestA }),
    sheetKey: sheetKeyA,
  }, makeExec(session));
  assert.equal(unbound.ok, false);
  assert.equal(unbound.code, 'SOURCE_CASE_UNBOUND');
  // 反例（同 session 切 run，不用换 session 掩盖）：真实 reader 换到 run-2 的另一绑定文件、新插件实例，
  // 仍用同一 session 对象 → 旧 run 绑定不可见。
  const run2 = realReader(bindDir, 'run-2');
  const toolsRun2 = setupPlugin(run2.reader);
  const crossRun = await callTool(toolsRun2, 'dm_listing_source_case_check', argsA, makeExec(session));
  assert.equal(crossRun.ok, false);
  assert.equal(crossRun.code, 'SOURCE_BINDING_MISSING');
  // 同一 session 在新 run 重读后恢复（同版本摘要同 sheetKey 可通；run-1 状态已被新 run 取代）。
  const rereadA = await callTool(toolsRun2, 'dm_listing_read_sheet', readA, makeExec(session));
  assert.equal(createHash('sha256').update(JSON.stringify(rereadA ?? null)).digest('hex'), digestA);
  const okRun2 = await callTool(toolsRun2, 'dm_listing_source_case_check', argsA, makeExec(session));
  assert.equal(okRun2.ok, true, JSON.stringify(okRun2.reasonCodes ?? okRun2).slice(0, 200));
});

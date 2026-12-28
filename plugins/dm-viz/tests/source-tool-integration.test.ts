/** REV-DSH r7-C7：dm-viz 来源 case 守卫真实工具链正反例；runId 来自真实 openClinicalConsumer(reader)（非 Proxy 伪造）；
 *  宿主每次调用 callId=rootCallId 各不相同（pipeline.js:109），不是 run；intake 只认当次真实导入与绑定摘要。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildXlsx } from '@ec-clinical/platform-viz';
import { apply } from '../src/index.ts';
import { apply as applyKnowledgeCordis } from '@ec-clinical/platform-knowledge/cordis';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import {
  buildVizSourceCase,
  PLUGIN_SOURCE_CASE_GATE_FLAG,
  validateVizSourceGuard,
  vizTrustedBindingViolation,
  type VizGuardCore,
  type VizGuardGrid,
  type VizTrustedBinding,
} from '../src/source-guard.ts';

interface Tool {
  name: string;
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>;
}

const noop = (): unknown => noop;

const PLUGIN_DEMO_ID = 'ec-clinical-dm-viz';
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

const trace = { sourceEventId: 'evt-v1', caseId: 'case-v1', sourceVersion: 'v9', projectScope: 'P-004' };
const points = [
  { centerId: 'C1', centerName: '中心一', x: 1, y: 2, value: 10 },
  { centerId: 'C2', centerName: '中心二', x: 3, y: 4, value: 20 },
];
const core: VizGuardCore = {
  ...trace,
  chartId: 'chart-1',
  dimension: 'center',
  encode: { x: 'value', y: 'visit' },
  points,
};
const grid: VizGuardGrid = {
  dimension: 'center',
  encode: { x: 'value', y: 'visit' },
  centers: [
    { centerId: 'C1', centerName: '中心一' },
    { centerId: 'C2', centerName: '中心二' },
  ],
  cells: [
    { x: 1, y: 2, value: 10 },
    { x: 3, y: 4, value: 20 },
  ],
};

test('CR02 回归：重复格点显式拒绝不再静默覆盖', () => {
  const duplicated: VizGuardGrid = { ...grid, cells: [...grid.cells, { x: 1, y: 2, value: 99 }] };
  const result = validateVizSourceGuard({
    sourceCase: buildVizSourceCase(trace),
    core,
    chart: { dimension: 'center', encode: core.encode, points },
    grid: duplicated,
  });
  assert.equal(result.ok, false);
  assert.ok(result.reasonCodes.includes('VIZ_GRID_CELL_DUPLICATE:[1,2]'), result.reasonCodes.join(','));
});

test('CR03 单元：无绑定/错版/未绑摘要拒绝；绑定摘要与自算摘要不同', () => {
  const trusted: VizTrustedBinding = { sourceVersion: 'sha-viz', dataDigest: 'sha-viz' };
  assert.equal(vizTrustedBindingViolation(undefined, null), 'SOURCE_BINDING_MISSING');
  const fabricated = buildVizSourceCase({ ...trace, sourceVersion: 'sha-viz' });
  assert.equal(vizTrustedBindingViolation(fabricated, trusted), 'SOURCE_CASE_UNBOUND');
  const bound = buildVizSourceCase({ ...trace, sourceVersion: 'sha-viz' }, trusted);
  assert.equal(vizTrustedBindingViolation(bound, trusted), null);
});

test('真实工具链反例：开关关 fail-closed；开关开无实读数据集拒绝；绑定失效后缺 run 源拒绝（不得回退 callId）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'viz-binding-c7-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { reader, bindingPath } = realReader(dir, 'run-1');
  const session = {};
  const tools = setupPlugin(reader);
  const args = {
    sourceCaseJson: JSON.stringify(buildVizSourceCase(trace)),
    coreJson: JSON.stringify(core),
    chartJson: JSON.stringify({ dimension: 'center', encode: core.encode, points }),
    gridJson: JSON.stringify(grid),
  };
  const off = await callTool(tools, 'dm_viz_source_case_check', args, makeExec(session));
  assert.equal(off.ok, false);
  assert.equal(off.code, 'PLUGIN_SOURCE_CASE_GATE_OFF');
  process.env[PLUGIN_SOURCE_CASE_GATE_FLAG] = '1';
  t.after(() => { delete process.env[PLUGIN_SOURCE_CASE_GATE_FLAG]; });
  const noBinding = await callTool(tools, 'dm_viz_source_case_check', args, makeExec(session));
  assert.equal(noBinding.ok, false);
  assert.equal(noBinding.code, 'SOURCE_BINDING_MISSING');
  // 绑定文件被改动（失效）→ 真实 reader.runId getter 返回空串 → 缺 run 源 fail-closed。
  writeFileSync(bindingPath, '{"tampered":true}');
  const noRun = await callTool(tools, 'dm_viz_source_case_check', args, makeExec(session));
  assert.equal(noRun.ok, false);
  assert.equal(noRun.code, 'SOURCE_RUN_MISSING', '缺真实 run 源必须 fail-closed，不得回退 callId');
});

test('真实跨调用链：import→check 签发服务端凭据→build 消费；跨 run/session/数据变更/自算凭据与自报 intake 均拒', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'viz-source-c7-'));
  const bindDir = mkdtempSync(join(tmpdir(), 'viz-bind-c7-'));
  const path = join(dir, 'data.xlsx');
  const session = {};
  const otherSession = {};
  const { reader } = realReader(bindDir, 'run-1');
  process.env[PLUGIN_SOURCE_CASE_GATE_FLAG] = '1';
  t.after(() => {
    delete process.env[PLUGIN_SOURCE_CASE_GATE_FLAG];
    rmSync(bindDir, { recursive: true, force: true });
    return rm(dir, { recursive: true, force: true });
  });
  await writeFile(path, buildXlsx([['visit', 'value'], ['V1', 10], ['V2', 20]], 'data'));
  const tools = setupPlugin(reader);
  const chartJson = JSON.stringify({ dimension: 'center', encode: core.encode, points });
  // 反例：define_dataset 模型自报 rowsJson 不构成实读绑定。
  const defined = await callTool(tools, 'dm_viz_define_dataset', {
    id: 'ds-self',
    name: '自报数据集',
    columnsJson: JSON.stringify([{ key: 'visit', label: '访视', type: 'text' }, { key: 'value', label: '数值', type: 'number' }]),
    rowsJson: JSON.stringify([['V1', 10], ['V2', 20]]),
  }, makeExec(session));
  assert.equal(defined.ok, true, JSON.stringify(defined).slice(0, 200));
  const selfDigest = String(defined.digest);
  const noRealRead = await callTool(tools, 'dm_viz_source_case_check', {
    sourceCaseJson: JSON.stringify(buildVizSourceCase({ ...trace, sourceVersion: selfDigest }, { sourceVersion: selfDigest, dataDigest: selfDigest })),
    coreJson: JSON.stringify({ ...core, sourceVersion: selfDigest }),
    chartJson,
    gridJson: JSON.stringify(grid),
  }, makeExec(session));
  assert.equal(noRealRead.ok, false);
  assert.equal(noRealRead.code, 'SOURCE_BINDING_MISSING', '自报 rowsJson 不得作为服务端实读绑定');
  // 正例：import（call 1）→ check（call 2）→ build（call 3），每条 callId=rootCallId 不同但同 run 可通。
  const imported = await callTool(tools, 'dm_viz_import_xlsx', { path, datasetId: 'ds-1', name: '实读数据集' }, makeExec(session));
  assert.equal(imported.ok, true, JSON.stringify(imported).slice(0, 300));
  const digestHex = String(imported.digest);
  assert.ok(digestHex !== '' && digestHex !== selfDigest, 'import_xlsx 必须返回服务端实读摘要');
  const trusted: VizTrustedBinding = { sourceVersion: digestHex, dataDigest: digestHex };
  const bound = buildVizSourceCase({ ...trace, sourceVersion: digestHex }, trusted);
  const checkArgs = {
    sourceCaseJson: JSON.stringify(bound),
    coreJson: JSON.stringify({ ...core, sourceVersion: digestHex }),
    chartJson,
    gridJson: JSON.stringify(grid),
  };
  const ok = await callTool(tools, 'dm_viz_source_case_check', checkArgs, makeExec(session));
  assert.equal(ok.ok, true, JSON.stringify(ok.reasonCodes ?? ok).slice(0, 200));
  const credential = ok.checkCredential as { datasetId: string; dataDigest: string; checkDigest: string };
  assert.equal(credential.datasetId, 'ds-1', '凭据绑定 spec 实际引用的 datasetId（不是 datasets[0] 顶替）');
  assert.equal(credential.dataDigest, digestHex);
  // 反例：模型自算摘要（无绑定）被拒。
  const unbound = await callTool(tools, 'dm_viz_source_case_check', {
    sourceCaseJson: JSON.stringify(buildVizSourceCase({ ...trace, sourceVersion: digestHex })),
    coreJson: JSON.stringify({ ...core, sourceVersion: digestHex }),
    chartJson,
    gridJson: JSON.stringify(grid),
  }, makeExec(session));
  assert.equal(unbound.ok, false);
  assert.equal(unbound.code, 'SOURCE_CASE_UNBOUND');
  const specs = JSON.stringify([{
    id: 'c1', title: '实读图表', type: 'bar', mode: 'data', datasetId: 'ds-1',
    slots: { category: 'visit', values: [{ column: 'value' }] },
  }]);
  const layout = JSON.stringify({
    pageId: 'p-source', columns: 24, rowHeight: 36,
    items: [{ kind: 'chart', i: 'c1', specId: 'c1', x: 0, y: 0, w: 12, h: 8 }],
  });
  const buildArgs = { specsJson: specs, layoutJson: layout, sourceCaseJson: JSON.stringify(bound) };
  const noCredential = await callTool(tools, 'dm_viz_build', buildArgs, makeExec(session));
  assert.equal(noCredential.ok, false);
  assert.equal(noCredential.code, 'SOURCE_CHECK_CREDENTIAL_MISSING', '漏 check 的数据集不得进入构建');
  // 反例：模型自算凭据（伪造 checkDigest）被拒——凭据必须服务端签发。
  const forged = await callTool(tools, 'dm_viz_build', {
    ...buildArgs,
    checkCredentialsJson: JSON.stringify([{ datasetId: 'ds-1', dataDigest: digestHex, checkDigest: 'f'.repeat(64) }]),
  }, makeExec(session));
  assert.equal(forged.ok, false);
  assert.equal(forged.code, 'SOURCE_CHECK_CROSS_RUN', '自算凭据无法匹配 session+run 签名');
  const built = await callTool(tools, 'dm_viz_build', {
    ...buildArgs,
    checkCredentialsJson: JSON.stringify([credential]),
  }, makeExec(session));
  assert.equal(built.ok, true, JSON.stringify(built).slice(0, 300));
  // 反例（CR02）：凭据有效但来源 case 为模型自算摘要（未绑定）→ intake 拒，不得借凭据 dataDigest 放行。
  const selfCaseForBuild = await callTool(tools, 'dm_viz_build', {
    specsJson: specs,
    layoutJson: layout,
    sourceCaseJson: JSON.stringify(buildVizSourceCase({ ...trace, sourceVersion: digestHex })),
    checkCredentialsJson: JSON.stringify([credential]),
  }, makeExec(session));
  assert.equal(selfCaseForBuild.ok, false);
  assert.equal(selfCaseForBuild.code, 'SOURCE_CASE_UNBOUND', 'intake 只认绑定摘要，自算摘要不得放行');
  // 反例：跨 run（真实 reader 换到 run-2 的另一绑定文件，新插件实例；同 session）→ 旧凭据拒、旧绑定不可见。
  const run2 = realReader(bindDir, 'run-2');
  const toolsRun2 = setupPlugin(run2.reader);
  const crossRunBuild = await callTool(toolsRun2, 'dm_viz_build', {
    ...buildArgs,
    checkCredentialsJson: JSON.stringify([credential]),
  }, makeExec(session));
  assert.equal(crossRunBuild.ok, false);
  assert.equal(crossRunBuild.code, 'SOURCE_CHECK_CROSS_RUN', 'check 凭据不得跨 run 复用');
  const crossRunCheck = await callTool(toolsRun2, 'dm_viz_source_case_check', checkArgs, makeExec(session));
  assert.equal(crossRunCheck.ok, false);
  assert.equal(crossRunCheck.code, 'SOURCE_BINDING_MISSING', '新 run 未实读导入，旧 run 绑定不可见');
  // 跨 run 同数据（同文件同摘要）也不行：run-2 重新 import 后旧凭据仍拒；run-2 自身 check+build 可通。
  const importedRun2 = await callTool(toolsRun2, 'dm_viz_import_xlsx', { path, datasetId: 'ds-1', name: '实读数据集' }, makeExec(session));
  assert.equal(importedRun2.ok, true, JSON.stringify(importedRun2).slice(0, 300));
  assert.equal(String(importedRun2.digest), digestHex, '同文件重导入摘要相同（跨 run 不能只靠摘要判同）');
  const crossRunSameData = await callTool(toolsRun2, 'dm_viz_build', {
    ...buildArgs,
    checkCredentialsJson: JSON.stringify([credential]),
  }, makeExec(session));
  assert.equal(crossRunSameData.ok, false);
  assert.equal(crossRunSameData.code, 'SOURCE_CHECK_CROSS_RUN', '跨 run 同数据旧凭据仍拒');
  const okRun2 = await callTool(toolsRun2, 'dm_viz_source_case_check', checkArgs, makeExec(session));
  assert.equal(okRun2.ok, true, JSON.stringify(okRun2.reasonCodes ?? okRun2).slice(0, 200));
  const credentialRun2 = okRun2.checkCredential as { datasetId: string; dataDigest: string; checkDigest: string };
  const builtRun2 = await callTool(toolsRun2, 'dm_viz_build', {
    ...buildArgs,
    checkCredentialsJson: JSON.stringify([credentialRun2]),
  }, makeExec(session));
  assert.equal(builtRun2.ok, true, JSON.stringify(builtRun2).slice(0, 300));
  // 反例：跨 session（同 run 另一会话对象）→ check 拒。
  const crossSession = await callTool(tools, 'dm_viz_source_case_check', checkArgs, makeExec(otherSession));
  assert.equal(crossSession.ok, false);
  assert.equal(crossSession.code, 'SOURCE_BINDING_MISSING');
  // 反例：数据变更（同 datasetId 重新导入不同内容）后旧凭据被拒（同 run → DATA_CHANGED）。
  const path2 = join(dir, 'data2.xlsx');
  await writeFile(path2, buildXlsx([['visit', 'value'], ['V1', 10], ['V2', 20], ['V3', 30]], 'data'));
  const reimported = await callTool(tools, 'dm_viz_import_xlsx', { path: path2, datasetId: 'ds-1', name: '实读数据集v2' }, makeExec(session));
  assert.equal(reimported.ok, true, JSON.stringify(reimported).slice(0, 300));
  const changed = await callTool(tools, 'dm_viz_build', {
    ...buildArgs,
    checkCredentialsJson: JSON.stringify([credential]),
  }, makeExec(session));
  assert.equal(changed.ok, false);
  assert.equal(changed.code, 'SOURCE_CHECK_DATA_CHANGED', '数据变更后旧凭据失效，必须重新导入并重新 check');
});

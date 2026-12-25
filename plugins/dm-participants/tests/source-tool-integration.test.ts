/** REV-DSH r7-C7：dm-participants 来源 case 守卫真实工具链正反例；runId 来自真实 openClinicalConsumer(reader)（非 Proxy 伪造）；
 *  宿主每次调用 callId=rootCallId 各不相同（pipeline.js:109），不是 run。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/index.ts';
import { buildWorkbookXlsx, type FixtureSheet } from './xlsx-fixture.ts';
import { apply as applyKnowledgeCordis } from '@ec-clinical/platform-knowledge/cordis';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import {
  buildParticipantsSourceCase,
  participantsSourceCaseDigestOf,
  participantsTrustedBindingViolation,
  PLUGIN_SOURCE_CASE_GATE_FLAG,
  type ParticipantsGuardCore,
  type ParticipantsTrustedBinding,
} from '../src/source-guard.ts';

interface Tool {
  name: string;
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>;
}

const noop = (): unknown => noop;

const PLUGIN_DEMO_ID = 'ec-clinical-dm-participants';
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

const trace = { sourceEventId: 'evt-p1', caseId: 'case-p1', sourceVersion: 'v7', projectScope: 'P-003' };
const participantsRows: FixtureSheet = {
  name: 'participants',
  rows: [
    ['participantId', 'site', 'cohort', 'arm', 'weeks', 'status', 'consentGapDays', 'adherencePct'],
    ['P-1', 'S1', 'C1', 'A', 6, 'ACTIVE', 0, 95],
    ['P-2', 'S1', 'C1', 'B', 8, 'ACTIVE', 2, 88],
  ],
};

test('CR03 单元：无绑定/错版/未绑摘要拒绝；绑定摘要与自算摘要不同', () => {
  const trusted: ParticipantsTrustedBinding = { sourceVersion: 'sha-pt', dataDigest: 'sha-pt' };
  assert.equal(participantsTrustedBindingViolation(null, null), 'SOURCE_BINDING_MISSING');
  const fabricated = buildParticipantsSourceCase({ ...trace, sourceVersion: 'sha-pt' });
  assert.equal(participantsTrustedBindingViolation(fabricated, trusted), 'SOURCE_CASE_UNBOUND');
  const wrongVersion = buildParticipantsSourceCase(trace, trusted);
  assert.equal(participantsTrustedBindingViolation(wrongVersion, trusted), 'SOURCE_VERSION_UNBOUND');
  const bound = buildParticipantsSourceCase({ ...trace, sourceVersion: 'sha-pt' }, trusted);
  assert.notEqual(bound.sourceDigest, participantsSourceCaseDigestOf({ ...trace, sourceVersion: 'sha-pt' }));
});

test('真实工具链反例：开关关 fail-closed；开关开未导入拒绝；绑定失效后缺 run 源拒绝（不得回退 callId）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-binding-c7-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { reader, bindingPath } = realReader(dir, 'run-1');
  const session = {};
  const tools = setupPlugin(reader);
  const sourceCase = buildParticipantsSourceCase(trace);
  const core: ParticipantsGuardCore = {
    ...trace,
    inventory: [{ domainId: 'participants', recordCount: 2 }],
  };
  const args = {
    sourceCaseJson: JSON.stringify(sourceCase),
    coreJson: JSON.stringify(core),
    dataDomainsJson: JSON.stringify([{ domainId: 'participants', source: 'project', recordCount: 2 }]),
  };
  const off = await callTool(tools, 'pt_viz_source_case_check', args, makeExec(session));
  assert.equal(off.ok, false);
  assert.equal(off.code, 'PLUGIN_SOURCE_CASE_GATE_OFF');
  process.env[PLUGIN_SOURCE_CASE_GATE_FLAG] = '1';
  t.after(() => { delete process.env[PLUGIN_SOURCE_CASE_GATE_FLAG]; });
  const noBinding = await callTool(tools, 'pt_viz_source_case_check', args, makeExec(session));
  assert.equal(noBinding.ok, false);
  assert.equal(noBinding.code, 'SOURCE_BINDING_MISSING');
});

test('真实跨调用链：import→check 签发服务端凭据→build 消费；缺 run 源/跨 run/session/数据变更/自算凭据均拒', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pt-source-c7-'));
  const bindDir = mkdtempSync(join(tmpdir(), 'pt-bind-c7-'));
  const path = join(dir, 'participants.xlsx');
  const session = {};
  const otherSession = {};
  const { reader, bindingPath } = realReader(bindDir, 'run-1');
  process.env[PLUGIN_SOURCE_CASE_GATE_FLAG] = '1';
  t.after(() => {
    delete process.env[PLUGIN_SOURCE_CASE_GATE_FLAG];
    rmSync(bindDir, { recursive: true, force: true });
    return rm(dir, { recursive: true, force: true });
  });
  await writeFile(path, buildWorkbookXlsx([participantsRows]));
  const tools = setupPlugin(reader);
  // 实读导入（call 1）。
  const imported = await callTool(tools, 'pt_viz_import_xlsx', { path }, makeExec(session));
  assert.equal(imported.ok, true, JSON.stringify(imported).slice(0, 300));
  const sheets = imported.sheets as Array<{ name: string; sha256: string }>;
  const sha = sheets?.find((s) => s.name === 'participants')?.sha256;
  assert.ok(typeof sha === 'string' && sha !== '', '导入回执必须携带 participants provenance sha256');
  const trusted: ParticipantsTrustedBinding = { sourceVersion: sha, dataDigest: sha };
  const bound = buildParticipantsSourceCase({ ...trace, sourceVersion: sha }, trusted);
  const core2 = { ...trace, sourceVersion: sha, inventory: [{ domainId: 'participants', recordCount: 2 }] };
  const domains2 = JSON.stringify([{ domainId: 'participants', source: 'project', recordCount: 2 }]);
  // check（call 2，callId=rootCallId 与 call 1 不同）→ 同 run 可通并签发服务端凭据。
  const ok = await callTool(tools, 'pt_viz_source_case_check', {
    sourceCaseJson: JSON.stringify(bound),
    coreJson: JSON.stringify(core2),
    dataDomainsJson: domains2,
  }, makeExec(session));
  assert.equal(ok.ok, true, JSON.stringify(ok.reasonCodes ?? ok).slice(0, 200));
  const credential = ok.checkCredential as { dataDigest: string; checkDigest: string };
  assert.equal(credential.dataDigest, sha, 'check 成功必须签发绑定当版 provenance sha256 的凭据');
  // 反例：模型自算 trace+摘要（无绑定）被拒。
  const unbound = await callTool(tools, 'pt_viz_source_case_check', {
    sourceCaseJson: JSON.stringify(buildParticipantsSourceCase({ ...trace, sourceVersion: sha })),
    coreJson: JSON.stringify(core2),
    dataDomainsJson: domains2,
  }, makeExec(session));
  assert.equal(unbound.ok, false);
  assert.equal(unbound.code, 'SOURCE_CASE_UNBOUND');
  // 反例：清点虚报（自报 5 条 vs 服务端实读 2 条）被拒为借域/不一致。
  const inflated = await callTool(tools, 'pt_viz_source_case_check', {
    sourceCaseJson: JSON.stringify(bound),
    coreJson: JSON.stringify({ ...trace, sourceVersion: sha, inventory: [{ domainId: 'participants', recordCount: 5 }] }),
    dataDomainsJson: JSON.stringify([{ domainId: 'participants', source: 'project', recordCount: 5 }]),
  }, makeExec(session));
  assert.equal(inflated.ok, false);
  assert.ok(
    (inflated.reasonCodes as string[])?.some((code) => code.startsWith('PARTICIPANT_INVENTORY_MISMATCH') || code === 'PARTICIPANT_BORROWED_DOMAIN'),
    JSON.stringify(inflated.reasonCodes),
  );
  // pt_viz_build（守卫开启）必须消费服务端签发的同版 check 凭据。
  const buildCore = JSON.stringify(core2);
  const buildArgs = { mode: 'imported', sourceCaseJson: JSON.stringify(bound), coreJson: buildCore };
  const noCredential = await callTool(tools, 'pt_viz_build', buildArgs, makeExec(session));
  assert.equal(noCredential.ok, false);
  assert.equal(noCredential.code, 'SOURCE_CHECK_CREDENTIAL_MISSING', '漏 check 不得进入生产构建');
  // 反例：模型自算凭据（伪造 checkDigest）被拒——凭据必须服务端签发。
  const forged = await callTool(tools, 'pt_viz_build', {
    ...buildArgs,
    checkCredentialJson: JSON.stringify({ dataDigest: sha, checkDigest: 'e'.repeat(64) }),
  }, makeExec(session));
  assert.equal(forged.ok, false);
  assert.equal(forged.code, 'SOURCE_CHECK_CROSS_RUN', '自算凭据无法匹配 session+run 签名');
  const built = await callTool(tools, 'pt_viz_build', {
    ...buildArgs,
    checkCredentialJson: JSON.stringify(credential),
  }, makeExec(session));
  assert.equal(built.ok, true, JSON.stringify(built).slice(0, 300));
  // 反例：跨 run（真实 reader 换到 run-2 的另一绑定文件，新插件实例；同 session）→ 旧凭据拒、旧绑定不可见。
  const run2 = realReader(bindDir, 'run-2');
  const toolsRun2 = setupPlugin(run2.reader);
  const crossRunCheck = await callTool(toolsRun2, 'pt_viz_source_case_check', {
    sourceCaseJson: JSON.stringify(bound),
    coreJson: buildCore,
    dataDomainsJson: domains2,
  }, makeExec(session));
  assert.equal(crossRunCheck.ok, false);
  assert.equal(crossRunCheck.code, 'SOURCE_BINDING_MISSING', '新 run 未实读导入，旧 run 绑定不可见');
  const crossRunNoImport = await callTool(toolsRun2, 'pt_viz_build', {
    ...buildArgs,
    checkCredentialJson: JSON.stringify(credential),
  }, makeExec(session));
  assert.equal(crossRunNoImport.ok, false);
  assert.equal(crossRunNoImport.code, 'IMPORT_REQUIRED', '新 run 未导入必须重新导入（旧 run 凭据不能放行）');
  // 跨 run 同数据（同文件同 sha）也不行：run-2 重新导入后旧凭据仍拒；run-2 自身 check+build 可通。
  const importedRun2 = await callTool(toolsRun2, 'pt_viz_import_xlsx', { path }, makeExec(session));
  assert.equal(importedRun2.ok, true, JSON.stringify(importedRun2).slice(0, 300));
  const crossRunSameData = await callTool(toolsRun2, 'pt_viz_build', {
    ...buildArgs,
    checkCredentialJson: JSON.stringify(credential),
  }, makeExec(session));
  assert.equal(crossRunSameData.ok, false);
  assert.equal(crossRunSameData.code, 'SOURCE_CHECK_CROSS_RUN', '跨 run 同数据旧凭据仍拒');
  const okRun2 = await callTool(toolsRun2, 'pt_viz_source_case_check', {
    sourceCaseJson: JSON.stringify(bound),
    coreJson: buildCore,
    dataDomainsJson: domains2,
  }, makeExec(session));
  assert.equal(okRun2.ok, true, JSON.stringify(okRun2.reasonCodes ?? okRun2).slice(0, 200));
  const credentialRun2 = okRun2.checkCredential as { dataDigest: string; checkDigest: string };
  const builtRun2 = await callTool(toolsRun2, 'pt_viz_build', {
    ...buildArgs,
    checkCredentialJson: JSON.stringify(credentialRun2),
  }, makeExec(session));
  assert.equal(builtRun2.ok, true, JSON.stringify(builtRun2).slice(0, 300));
  // 反例：跨 session（同 run 另一会话对象）→ check 拒。
  const crossSession = await callTool(tools, 'pt_viz_source_case_check', {
    sourceCaseJson: JSON.stringify(bound),
    coreJson: buildCore,
    dataDomainsJson: domains2,
  }, makeExec(otherSession));
  assert.equal(crossSession.ok, false);
  assert.equal(crossSession.code, 'SOURCE_BINDING_MISSING');
  // 反例：模型自算摘要（无绑定）在 build 同样被拒。
  const unboundBuild = await callTool(tools, 'pt_viz_build', {
    ...buildArgs,
    sourceCaseJson: JSON.stringify(buildParticipantsSourceCase({ ...trace, sourceVersion: sha })),
    checkCredentialJson: JSON.stringify(credential),
  }, makeExec(session));
  assert.equal(unboundBuild.ok, false);
  assert.equal(unboundBuild.code, 'SOURCE_CASE_UNBOUND', 'build 不得接受模型自算摘要的来源 case');
  // 反例：数据变更（participants 表新增一条后重新导入）后旧凭据被拒（同 run → DATA_CHANGED）。
  await writeFile(path, buildWorkbookXlsx([{
    ...participantsRows,
    rows: [...participantsRows.rows, ['P-3', 'S2', 'C1', 'A', 4, 'ACTIVE', 1, 91]],
  }]));
  const reimported = await callTool(tools, 'pt_viz_import_xlsx', { path }, makeExec(session));
  assert.equal(reimported.ok, true, JSON.stringify(reimported).slice(0, 300));
  const dataChanged = await callTool(tools, 'pt_viz_build', {
    ...buildArgs,
    checkCredentialJson: JSON.stringify(credential),
  }, makeExec(session));
  assert.equal(dataChanged.ok, false);
  assert.equal(dataChanged.code, 'SOURCE_CHECK_DATA_CHANGED', '数据变更后旧凭据失效，必须重新导入并重新 check');
  // 反例：缺 run 源（绑定文件改动后真实 reader.runId 空串）→ 重新建立 reader 前的旧 reader 已失效，check 拒。
  writeFileSync(bindingPath, '{"tampered":true}');
  const noRun = await callTool(tools, 'pt_viz_source_case_check', {
    sourceCaseJson: JSON.stringify(bound),
    coreJson: buildCore,
    dataDomainsJson: domains2,
  }, makeExec(session));
  assert.equal(noRun.ok, false);
  assert.equal(noRun.code, 'SOURCE_RUN_MISSING', '缺真实 run 源必须 fail-closed，不得回退 callId');
});

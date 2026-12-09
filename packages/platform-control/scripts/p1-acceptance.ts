// @ts-nocheck
/**
 * P1 隔离验收：Run 知识固定绑定（service 模式）+ 同卡两项目参数采用 + 负例 + 四类经验学习链路 + 候选隔离。
 * 仅使用合成知识卡与合成项目参数；不读取任何临床资料或真实知识库。
 * 运行：node --import tsx scripts/p1-acceptance.ts
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';
import { InProcessKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import { PlatformControlService } from '../src/service.js';
import { attachInProcessKnowledgeBinder } from '../src/bootstrap.js';
import { LocalOperatorPolicy } from '../src/policy.js';
import { devPrincipal } from '../src/dev-accounts.js';
import { startWorkbenchServer } from '../src/http.js';
import { readDeployment } from '../src/deployment.js';
import { resolveIdentityAuthenticator } from '@ec-clinical/platform-identity';
import { apply } from '../../../plugins/dm-dvp/src/index.ts';

const ROOT = 'D:/project/company/ec-clinical-dsh';
const ISO = `${ROOT}/.runtime/acc-verify-20261206/p1`;
const DEPLOYMENT = `${ROOT}/.runtime/acc-verify-20261206/deployment.json`;
const PORT = Number(process.env.P1_PORT ?? 3201);

const results = [];
const observations = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}\t${name}\t${detail ?? ''}`);
};
const observe = (name, detail) => {
  observations.push({ name, detail });
  console.log(`OBSERVE\t${name}\t${detail ?? ''}`);
};

rmSync(ISO, { recursive: true, force: true });
mkdirSync(join(ISO, 'knowledge'), { recursive: true });
mkdirSync(join(ISO, 'runs'), { recursive: true });

// ── 合成知识卡（封闭合成文本；不来自任何真实项目）──────────────────────────
const CARD_ID = 'synthetic.dvp.date-window';
const CARD_ABS = {
  applicability: ['Synthetic date-window materialization fixture'],
  method: 'Map a synthetic protocol date window onto a synthetic DVP rule.',
  validationStrategy: 'synthetic date-window claim',
  limitations: ['Not a clinical or production claim.'],
  syntheticCases: [{ input: 'window.v1', expected: 'window.v1' }],
  version: '1.0.0',
};
const CARD_ABS_V2 = { ...CARD_ABS, version: '2.0.0', method: 'Revision two of the synthetic date-window mapping.' };
const UNAPPROVED_ABS = { ...CARD_ABS, version: '0.1.0', method: 'Captured but never validated.' };
const checker = createApprovedAbstractionChecker([
  { abstraction: CARD_ABS, topics: ['synthetic.dvp.window'] },
  { abstraction: CARD_ABS_V2, topics: ['synthetic.dvp.window'] },
  { abstraction: UNAPPROVED_ABS, topics: ['synthetic.dvp.window'] },
]);
const validator = { actorId: 'exec:acceptance-suite', kind: 'validator' };
const servicePrincipal = { actorId: 'service:knowledge-binding', kind: 'service' };

const knowledge = new KnowledgeService(join(ISO, 'knowledge', 'knowledge.sqlite'), { safetyChecker: checker });
// 企业模式：service 模式绑定要求可信 org/region（与部署范围逐字一致）。
const TENANT = { orgId: 'acme', region: 'acceptance' };
const context = { pluginId: 'dm-dvp', ...TENANT };

async function activate(abstraction, version, expectedRevision = 0) {
  const captured = knowledge.capture(context, {
    knowledgeId: CARD_ID,
    topics: ['synthetic.dvp.window'],
    cardMeta: null,
    abstraction,
  }, expectedRevision);
  const suiteId = `suite-window-${version}`;
  knowledge.registerValidator('dm-dvp', {
    id: suiteId,
    version: '1',
    knowledgeIds: [CARD_ID],
    coverage: [{ knowledgeId: CARD_ID, candidateDigest: captured.contentDigest, claims: [...(captured.claims ?? [])] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_r, c) => c.input,
  });
  const receipt = await knowledge.validate(context, CARD_ID, captured.revision, suiteId, validator);
  if (receipt.state !== 'ACTIVE') throw new Error(`card not active: ${receipt.state}`);
  return { revision: captured.revision, contentDigest: captured.contentDigest };
}
const rev1 = await activate(CARD_ABS, 'v1');
// 未批准的卡：只 capture，不 validate。
const unapproved = knowledge.capture(context, {
  knowledgeId: 'synthetic.dvp.unapproved',
  topics: ['synthetic.dvp.window'],
  cardMeta: null,
  abstraction: UNAPPROVED_ABS,
});

// ── 控制面（同进程权威知识服务 + 同步绑定器 = service 模式）──────────────────
const principal = { actorId: 'dev:admin', kind: 'operator', role: 'admin', ...TENANT };
const storePath = join(ISO, 'control.sqlite');
const service = new PlatformControlService(storePath, null, new LocalOperatorPolicy(), {
  requireArtifacts: false,
  requireReleaseApproval: false,
});
service.setKnowledgeScope({ mode: 'enterprise', ...TENANT });
service.setKnowledgeBindingPolicy('unconfigured');
service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
const attached = attachInProcessKnowledgeBinder(service, knowledge);
record('KT-0e in-process binder assembled (service mode)', attached === true && service.knowledgeBindingPolicyOf() === 'service', `policy=${service.knowledgeBindingPolicyOf()}`);

const deployment = await readDeployment(resolve(DEPLOYMENT));
for (const application of deployment.applications) service.registerApp(application, principal);
service.seedModelCatalogFromDeployment(deployment.catalog, principal);
service.setDefaultRelease('ec.dvp', '0.3.23', { expectedRevision: null }, principal);

// 对话路径同源解析：Run 绑定以控制面存储为准。
knowledge.setRunSnapshotResolver((runId) => {
  try {
    const runRecord = service.getRun(runId, servicePrincipal);
    const k = runRecord.knowledge;
    if (!k) return undefined;
    const ctx = {
      pluginId: k.pluginId,
      ...(k.projectId !== undefined ? { projectId: k.projectId } : {}),
      ...(k.orgId !== undefined ? { orgId: k.orgId } : {}),
      ...(k.region !== undefined ? { region: k.region } : {}),
    };
    return {
      snapshot: { context: ctx, records: (k.records ?? []).map((r) => ({ ...r })), snapshotDigest: k.snapshotDigest },
      context: ctx,
      ...(runRecord.inputManifest ? { inputManifest: runRecord.inputManifest } : {}),
    };
  } catch {
    return undefined;
  }
});

const identity = resolveIdentityAuthenticator({ mode: 'local-operator', developmentDouble: principal });
const server = await startWorkbenchServer({ service, authenticate: identity.authenticate, port: PORT });
const base = `http://127.0.0.1:${PORT}`;
const api = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
};

async function newRun(projectCode, title, inputArtifacts) {
  const project = await api('POST', '/api/projects', { name: `合成项目 ${projectCode}`, code: projectCode });
  const wsDir = join(ISO, 'ws', projectCode);
  mkdirSync(wsDir, { recursive: true });
  const workspace = await api('POST', `/api/projects/${project.body.projectId}/workspaces`, { name: '合成工作区', directory: wsDir });
  const work = await api('POST', '/api/works', {
    projectId: project.body.projectId, appId: 'ec.dvp', appVersion: '0.3.23', title, workspaceId: workspace.body.workspaceId,
  });
  const run = await api('POST', `/api/works/${work.body.workId}/runs`, {
    input: { goal: 'P1 合成绑定验收：不产生业务输出。' },
    modelSelectionId: 'model.glm-5.4',
    inputArtifacts,
  });
  if (run.status !== 201) throw new Error(`run create ${run.status}: ${JSON.stringify(run.body).slice(0, 300)}`);
  return { projectId: project.body.projectId, workId: work.body.workId, run: run.body };
}

// ── 1. 两次 Run 的固定绑定（同卡、不同项目）──────────────────────────────
const A = await newRun('SYN-P1-A', '合成项目 A', ['protocol_schedule_table', 'als_form_visit_matrix']);
const B = await newRun('SYN-P1-B', '合成项目 B', ['protocol_schedule_table', 'als_form_visit_matrix']);
const kA = A.run.knowledge;
const kB = B.run.knowledge;
record('service binding mode recorded', kA?.bindingMode === 'service' && kB?.bindingMode === 'service', `A=${kA?.bindingMode} B=${kB?.bindingMode}`);
record('binding carries the trusted tenant scope', kA?.orgId === TENANT.orgId && kA?.region === TENANT.region, `org=${kA?.orgId} region=${kA?.region}`);
record('binding pins the ACTIVE card revision+digest', kA?.records?.some((r) => r.knowledgeId === CARD_ID && r.revision === rev1.revision && r.contentDigest === rev1.contentDigest), JSON.stringify(kA?.records ?? []).slice(0, 200));
record('two projects pin the same card revision+digest', JSON.stringify(kA?.records) === JSON.stringify(kB?.records) && (kA?.records?.length ?? 0) === 1, JSON.stringify(kA?.records ?? []).slice(0, 200));
record('snapshot digests are project-scoped and well-formed', kA?.snapshotDigest !== kB?.snapshotDigest && /^[a-f0-9]{64}$/.test(kA?.snapshotDigest ?? ''), `${kA?.snapshotDigest?.slice(0, 12)} vs ${kB?.snapshotDigest?.slice(0, 12)}`);
record('unapproved card is not bound', !kA?.records?.some((r) => r.knowledgeId === unapproved.knowledgeId) && !kB?.records?.some((r) => r.knowledgeId === unapproved.knowledgeId), `unapproved=${unapproved.knowledgeId}`);

// ── 2. 工具层：同卡、两种合成参数 → 不同参数被采用 ──────────────────────
const tools = new Map();
// 真实宿主形态：插件拿到的是原始 KnowledgeService；租户由服务端按 runId 还原的绑定提供，
// 调用方只给 pluginId/projectId（不注入、不自报租户）。
const toolCtx = {
  clinicalKnowledge: knowledge,
  effect: () => {},
  inject: () => {},
  skills: { register: () => {} },
  tools: { register: (tool) => { tools.set(tool.name, tool); } },
};
apply(toolCtx);
const materialize = tools.get('dm_dvp_materialize_card');
record('materialize tool registered', !!materialize, materialize ? 'ok' : 'missing');

const evidenceA = { artifacts: ['PROTOCOL'], forms: [], dateWindows: [{ windowId: 'window.a1', anchorVisit: 'V1', from: -7, to: 3, unit: 'day', includeEndpoints: true }] };
const evidenceB = { artifacts: ['PROTOCOL'], forms: [], dateWindows: [{ windowId: 'window.b1', anchorVisit: 'V2', from: -14, to: 7, unit: 'hour', includeEndpoints: false }] };
const refJson = JSON.stringify({ knowledgeId: CARD_ID, revision: rev1.revision, contentDigest: rev1.contentDigest });
const execStub = { signal: new AbortController().signal };
const mkArgs = (runId, projectId, evidence, ref = refJson) => ({
  scenarioFamily: 'date-window',
  evidenceJson: JSON.stringify(evidence),
  runId,
  projectId,
  knowledgeRefJson: ref,
  availableArtifactsJson: '["PROTOCOL"]',
});
const outA = await materialize.execute(mkArgs(A.run.runId, A.projectId, evidenceA), execStub);
const outB = await materialize.execute(mkArgs(B.run.runId, B.projectId, evidenceB), execStub);
const ruleA = outA?.rules?.[0];
const ruleB = outB?.rules?.[0];
record('two evidence sets materialize from the same card', !!ruleA && !!ruleB, `A=${ruleA?.ruleId ?? 'none'} B=${ruleB?.ruleId ?? 'none'}`);
record('project-specific parameters adopted (A: -7..3 day inclusive)', /-7\.\.3 day inclusive/.test(ruleA?.logic ?? '') && ruleA?.targetField === 'V1', ruleA?.logic);
record('project-specific parameters adopted (B: -14..7 hour exclusive)', /-14\.\.7 hour exclusive/.test(ruleB?.logic ?? '') && ruleB?.targetField === 'V2', ruleB?.logic);
record('materialized rules carry the pinned knowledgeRef', ruleA?.knowledgeRef?.knowledgeId === CARD_ID && ruleA?.knowledgeRef?.revision === rev1.revision && ruleA?.knowledgeRef?.contentDigest === rev1.contentDigest, JSON.stringify(ruleA?.knowledgeRef ?? null));
record('materialized rules carry evidenceRefs', Array.isArray(ruleA?.evidenceRefs) && ruleA.evidenceRefs.length >= 2, `refs=${ruleA?.evidenceRefs?.length ?? 0}`);
record('rule sets differ between the two projects', JSON.stringify(outA?.rules) !== JSON.stringify(outB?.rules), 'diff');

// ── 3. 负例 ─────────────────────────────────────────────────────────────
const negRef = async (name, args, expected) => {
  const out = await materialize.execute(args, execStub);
  record(name, out?.ok === false && out?.code === expected, `code=${out?.code ?? 'none'}`);
};
await negRef('unknown knowledgeRef rejected', mkArgs(A.run.runId, A.projectId, evidenceA, JSON.stringify({ knowledgeId: 'synthetic.dvp.unknown', revision: 1, contentDigest: 'a'.repeat(64) })), 'KNOWLEDGE_REF_NOT_IN_SNAPSHOT');
await negRef('tampered digest rejected', mkArgs(A.run.runId, A.projectId, evidenceA, JSON.stringify({ knowledgeId: CARD_ID, revision: rev1.revision, contentDigest: 'b'.repeat(64) })), 'KNOWLEDGE_REF_DIGEST_MISMATCH');
await negRef('blank runId rejected without touching service', { ...mkArgs('', A.projectId, evidenceA) }, 'KNOWLEDGE_RUN_ID_REQUIRED');
await negRef('cross-project context rejected', mkArgs(A.run.runId, B.projectId, evidenceA), 'KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH');
await negRef('unknown runId rejected', mkArgs('00000000-0000-4000-8000-000000000000', A.projectId, evidenceA), 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE');

// ── 4. 新修订不漂移旧 Run ───────────────────────────────────────────────
const rev2 = await activate(CARD_ABS_V2, 'v2', rev1.revision);
const C = await newRun('SYN-P1-C', '合成项目 C', ['protocol_schedule_table', 'als_form_visit_matrix']);
const kC = C.run.knowledge;
const runAStill = await api('GET', `/api/runs/${A.run.runId}`);
record('new ACTIVE revision appears in the new Run binding', kC?.records?.some((r) => r.knowledgeId === CARD_ID && r.revision === rev2.revision && r.contentDigest === rev2.contentDigest), JSON.stringify(kC?.records ?? []).slice(0, 200));
record('in-flight Run binding does not drift', runAStill.body?.knowledge?.records?.some((r) => r.knowledgeId === CARD_ID && r.revision === rev1.revision), JSON.stringify(runAStill.body?.knowledge?.records ?? []).slice(0, 200));

// ── 5. 四类经验进入自动学习链路（captureSafeAbstract + sourceCaseId）+ 候选隔离 ──
const categories = ['信息获取', '报告解读', '复述环境', '业务解析'];
const cases = [];
for (const [index, category] of categories.entries()) {
  const opened = await api('POST', '/api/learning/cases/open', {
    pluginId: 'dm-dvp',
    projectId: A.projectId,
    category,
    hypothesisKey: 'PENDING_ANALYSIS',
    sourceEvent: {
      eventId: `synthetic-event-${index + 1}`,
      contributor: 'synthetic-acceptance',
      projectionVersion: '1',
      kind: 'business.clarified',
      runId: A.run.runId,
    },
  });
  cases.push({ category, status: opened.status, caseId: opened.body?.case?.caseId, state: opened.body?.case?.status });
}
record('four categories open as PENDING learning cases', cases.every((c) => c.status === 201 && c.state === 'PENDING'), cases.map((c) => `${c.category}:${c.state}`).join(', '));
const listed = await api('GET', `/api/learning/cases?pluginId=dm-dvp&projectId=${A.projectId}&status=PENDING`);
record('learning case list shows all four', listed.status === 200 && listed.body?.items?.length === 4, `items=${listed.body?.items?.length}`);

// ADR-0005 D3：候选只能经 captureSafeAbstract + sourceCaseId 写入（不是 HTTP propose）。
const learningContext = { pluginId: 'dm-dvp', projectId: A.projectId, ...TENANT };
const learnAbs = (index) => ({
  applicability: [`Synthetic ${categories[index]} experience`],
  method: `Synthetic method ${index + 1} for ${categories[index]}`,
  validationStrategy: `synthetic learning claim ${index + 1}`,
  limitations: ['Not real clinical knowledge.'],
  syntheticCases: [{ input: `s${index + 1}`, expected: `s${index + 1}` }],
  version: '1.0.0',
});
const captureKeys = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
];
const negKeys = ['55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666'];
const captureInput = (index) => ({
  schemaVersion: 1,
  idempotencyKey: captureKeys[index],
  abstraction: learnAbs(index),
  sourceCaseId: cases[index].caseId,
});
const proposals = [];
for (const [index, entry] of cases.entries()) {
  const captured = knowledge.captureSafeAbstract(learningContext, captureInput(index), 'synthetic-acceptance');
  proposals.push({ category: entry.category, status: captured.status, code: captured.code, knowledgeId: captured.knowledgeId, revision: captured.revision, duplicate: captured.duplicate });
}
record('four categories capture CANDIDATE knowledge via the learning write path', proposals.every((p) => p.status === 'DELIVERED' && typeof p.knowledgeId === 'string'), proposals.map((p) => `${p.category}:${p.status}`).join(', '));
const proposedList = await api('GET', `/api/learning/cases?pluginId=dm-dvp&projectId=${A.projectId}&status=PROPOSED`);
record('cases transition to PROPOSED', proposedList.status === 200 && proposedList.body?.items?.length === 4, `items=${proposedList.body?.items?.length}`);

const replay = knowledge.captureSafeAbstract(learningContext, captureInput(0), 'synthetic-acceptance');
record('learning capture is idempotent', replay.duplicate === true && replay.knowledgeId === proposals[0].knowledgeId, `duplicate=${replay.duplicate}`);
let unknownSource = false;
try {
  knowledge.captureSafeAbstract(learningContext, { ...captureInput(0), idempotencyKey: negKeys[0], sourceCaseId: '00000000-0000-4000-8000-000000000000' }, 'synthetic-acceptance');
} catch (error) { unknownSource = /LEARNING_CASE_NOT_FOUND/.test(error.message); }
record('unknown source case rejected', unknownSource, 'LEARNING_CASE_NOT_FOUND');
let missingSource = false;
try {
  const withoutSource = captureInput(0); delete withoutSource.sourceCaseId;
  knowledge.captureSafeAbstract(learningContext, { ...withoutSource, idempotencyKey: negKeys[1] }, 'synthetic-acceptance');
} catch (error) { missingSource = /KNOWLEDGE_SOURCE_CASE_REQUIRED/.test(error.message); }
record('capture without source case rejected', missingSource, 'KNOWLEDGE_SOURCE_CASE_REQUIRED');

const D = await newRun('SYN-P1-D', '合成项目 D', ['protocol_schedule_table', 'als_form_visit_matrix']);
const candidateIds = new Set(proposals.map((p) => p.knowledgeId));
record('candidate knowledge is not bound into new Runs', !D.run.knowledge?.records?.some((r) => candidateIds.has(r.knowledgeId)), `bound=${JSON.stringify(D.run.knowledge?.records ?? [])}`);

// 原始 KnowledgeService（worker bundle 的真实 provide 形态）在调用方不提供租户时，
// 应以服务端 runId 还原的绑定租户为准，正常检索且不扩大集合。
let rawOk = false;
let rawItems = 0;
try {
  const page = knowledge.searchPinnedForRun({ pluginId: 'dm-dvp', projectId: A.projectId }, A.run.runId, {});
  rawItems = page.items.length;
  rawOk = page.items.some((item) => item.knowledgeId === CARD_ID);
} catch { rawOk = false; }
record('raw KnowledgeService resolves binding without caller-supplied tenant', rawOk, `items=${rawItems}`);

// ── 汇总 ────────────────────────────────────────────────────────────────
const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
writeFileSync(join(ISO, 'p1-result.json'), JSON.stringify({
  startedAt: new Date().toISOString(),
  port: PORT,
  card: { knowledgeId: CARD_ID, rev1, rev2 },
  tenant: TENANT,
  runs: { A: A.run.runId, B: B.run.runId, C: C.run.runId, D: D.run.runId },
  probes: { contextA: A.projectId, contextB: B.projectId },
  results,
  observations,
  summary: { passed, failed, total: results.length },
}, null, 1));
console.log(`\nSUMMARY passed=${passed} failed=${failed} total=${results.length}`);
console.log(`EVIDENCE ${join(ISO, 'p1-result.json')}`);

await server.close();
service.close();
knowledge.close();
process.exit(failed === 0 ? 0 : 1);

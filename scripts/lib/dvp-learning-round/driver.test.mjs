import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_APP_VERSION,
  DEFAULT_CONCURRENCY,
  DEFAULT_CONTROL,
  DEFAULT_KNOWLEDGE,
  DEFAULT_REGISTRY,
  DEFAULT_TIMEOUT_MIN,
  DEFAULT_TOKEN_ENV,
  parseArgs,
  resolveAppVersion,
} from './args.mjs';
import { deadlineOf, effectiveConcurrency, isPastDeadline, remainingMs, runPool } from './limits.mjs';
import { buildGoalText } from './goal.mjs';
import { createClient } from './client.mjs';
import { ensureBaselineTemplate } from './baseline.mjs';
import { classifyJudgments, parseClaimMarker } from './judgments.mjs';
import { countCandidatesByRole, readCandidateManifest, readCompareManifest, summarizeCompareManifest } from './candidates.mjs';
import { activateCandidates, buildAcceptanceSpec } from './acceptance.mjs';
import { findReviewStepRun, isFormationTerminal, waitFormationTerminal } from './formation.mjs';
import { runProject } from './project.mjs';
import { candidateEvidenceDigest } from '../learning-acceptance/evidence-binder.mjs';
import { locateProjectFiles } from './resolve.mjs';
import { readOperatorToken } from './token.mjs';
import { mergeRoundSummary } from './summary.mjs';

// QA01 夹具：受信激活上下文为激活硬前置——起受控本地回环服务（不访问外网），
// 校验 run/knowledgeId 必填且 run 非占位，健康返回空撤回历史；拒绝类反例由专用测试自建。
import { after } from 'node:test';
import { createServer } from 'node:http';
const contextServer = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/knowledge/feedback/activation-context') { res.statusCode = 404; res.end('{}'); return; }
  if (req.headers.authorization !== 'Bearer unit-fixture-credential' || req.headers['x-dsh-subject'] !== 'operator:local-workbench') { res.statusCode = 401; res.end('{"ok":false,"error":"KNOWLEDGE_AUTH_REQUIRED"}'); return; }
  const knowledgeId = url.searchParams.get('knowledgeId') ?? '';
  const runId = url.searchParams.get('runId') ?? '';
  if (!knowledgeId || !runId || runId === 'scoring') { res.statusCode = 400; res.end('{}'); return; }
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ ok: true, result: { knowledgeId, runId, revokedHistory: [], activePatterns: [] } }));
});
await new Promise((resolve) => contextServer.listen(0, '127.0.0.1', resolve));
process.env.DSH_KNOWLEDGE_BASE = `http://127.0.0.1:${contextServer.address().port}`;
after(() => {
  const port = contextServer.address().port;
  delete process.env.DSH_KNOWLEDGE_BASE;
  return new Promise((resolve) => contextServer.close(() => resolve(port)));
});

// EL-05/A5：正式链开关开启后，学习只在控制面授权消费 + 独立 QC 封存 + 摘要一致 + 实时撤回
// 全部通过后才发生；本文件驱动测试在正式链开态下运行，关态零正式 POST 由
// scripts/tests/learning-formal-isolation.test.mjs 覆盖。
const AUTHORITY_ARTIFACT = 'authoritative-final';
const AUTHORITY_SHA = createHash('sha256').update(AUTHORITY_ARTIFACT).digest('hex');
// R3、存储流水 5、知识修订 2 三条独立轴（旧夹具把审定 R/流水写成 1 且缺父ID，导致验收伪通过/错版）。
const FINAL_RECEIPT_FIXTURE = {
  schemaVersion: 'final-receipt/v1',
  receiptId: 'rcpt-learning-1',
  state: 'ACTIVE',
  terminalState: 'COMPLETE',
  receiptType: 'final',
  revision: 5,
  artifactId: 'artifact-learning-1',
  parentReceiptId: 'audited-learning-1',
  identity: { tenantId: 't-1', projectId: 'proj-1', artifactId: 'artifact-learning-1', revision: 5 },
  eligibility: { state: 'ELIGIBLE' },
  producerRunId: 'run-lead',
  formationId: 'formation-1',
  reviewAttemptId: 'attempt-1',
  artifact: { path: '4-DVP/authoritative-final.xlsx', sha256: AUTHORITY_SHA },
  consumer: { consumerRunId: null, purpose: 'learning', authorized: false },
};
function authorityEnv() {
  return {
    SCORING_RECEIPT_AUTHORITY: '1',
    DSH_CONTROL_BASE: 'http://control.test/api',
    DSH_KNOWLEDGE_BASE: process.env.DSH_KNOWLEDGE_BASE,
    DSH_EXPECTED_DIGEST: AUTHORITY_SHA,
  };
}
function formalInputFixture() {
  return {
    mode: 'authoritative',
    receiptId: FINAL_RECEIPT_FIXTURE.receiptId,
    revision: 3,
    auditedRevision: 3,
    serialRevision: 5,
    parentReceiptId: 'audited-learning-1',
    sha256: AUTHORITY_SHA,
    auditedSha256: AUTHORITY_SHA,
    verifiedArtifact: { artifactId: 'artifact-learning-1', revision: 3, sha256: AUTHORITY_SHA },
    receipt: FINAL_RECEIPT_FIXTURE,
    currentRoundId: 'R3',
    trustedEvidencePort: makeTrustedPort({ receiptId: FINAL_RECEIPT_FIXTURE.receiptId }),
  };
}
const TEST_RECORDS = new Map();
function decisionEvidenceOf({ knowledgeId = "k-1", revision = 2, evidenceId = "decision:run-qc:" + knowledgeId + ":r" + revision, runId = "run-qc", overrides = {} } = {}) {
  return {
    schemaVersion: "decision-evidence/v1",
    evidenceId,
    idempotencyKey: "idem:" + evidenceId,
    runId,
    projectId: "proj-1",
    scenarioId: "scene-1",
    roleId: "clinical.qc",
    target: { objectType: "artifact", businessObjectId: knowledgeId, version: "v1", revision: 3, sha256: AUTHORITY_SHA },
    knowledgeRef: { entryId: knowledgeId, revision, contentDigest: AUTHORITY_SHA, scope: "plugin" },
    decision: "ADOPTED",
    reasonCode: "APPLICABLE",
    rationale: "历史评审采纳记录",
    nextRoundCheck: { plannedRoundId: "next-round:r" + revision, criterionId: "review-run-succeeded", status: "PASSED" },
    usageEvents: [],
    observedAt: "2026-12-22T01:00:00.000Z",
    sourceEventId: "event:" + evidenceId,
    state: "ACTIVE",
    ...overrides,
  };
}
// KENG-01 r1：知识权威独立当前版表——当前有效版只由本表显式给定，不按候选构造，
// 绝不回显决策记录自报；历史精确可读不等于当前有效，空读/摘要缺/错版/scope 不符由 binder 判 MISMATCH 拒绝。
const KNOWLEDGE_AUTHORITY = new Map([
  ['k-1', { revision: 2, contentDigest: AUTHORITY_SHA, scope: 'plugin' }],
  ['k-2', { revision: 1, contentDigest: AUTHORITY_SHA, scope: 'plugin' }],
  ['k-3', { revision: 1, contentDigest: AUTHORITY_SHA, scope: 'plugin' }],
  ['k-4', { revision: 1, contentDigest: AUTHORITY_SHA, scope: 'plugin' }],
]);
function makeTrustedPort({ receiptId = FINAL_RECEIPT_FIXTURE.receiptId, records = TEST_RECORDS, receipts = {}, retracted = {}, knowledge = KNOWLEDGE_AUTHORITY, links = {}, overrides = {} } = {}) {
  const get = (id) => (records instanceof Map ? records.get(id) : records?.[id]);
  const port = {
    decisionEvidenceGet: (id) => get(id),
    decisionEvidenceRetracted: (id) => retracted[id] === true,
    nextRoundReceiptsFor: (id) => {
      if (Object.prototype.hasOwnProperty.call(receipts, id)) return receipts[id];
      const rec = get(id);
      if (!rec) return [];
      return [{ evidenceId: id, plannedRoundId: rec.nextRoundCheck.plannedRoundId, criterionId: rec.nextRoundCheck.criterionId, outcome: "IMPROVED", receiptId: "next-rcpt:" + id, observedAt: "2026-12-22T03:00:00.000Z" }];
    },
    knowledgeRevisionGet: (entryId) => {
      // KENG-01 r1：只读显式独立权威当前版表，空读返回 undefined 由 binder 拒绝，绝不回显决策记录自报。
      if (knowledge instanceof Map) return knowledge.get(entryId);
      return Object.prototype.hasOwnProperty.call(knowledge, entryId) ? knowledge[entryId] : undefined;
    },
    evidenceReceiptLinkGet: (id) => (Object.prototype.hasOwnProperty.call(links, id) ? links[id] : { evidenceId: id, receiptId }),
    ...overrides,
  };
  return port;
}
function contentRefsOf({ knowledgeId, revision, runId = "run-qc" }) {
  const idA = "decision:" + runId + ":" + knowledgeId + ":r" + revision;
  const idB = idA + ":b";
  const a = decisionEvidenceOf({ knowledgeId, revision, evidenceId: idA, runId });
  const b = decisionEvidenceOf({ knowledgeId, revision, evidenceId: idB, runId });
  TEST_RECORDS.set(idA, a); TEST_RECORDS.set(idB, b);
  return [{ evidenceId: idA, digest: candidateEvidenceDigest(a) }, { evidenceId: idB, digest: candidateEvidenceDigest(b) }];
}
function contentOf({ knowledgeId, revision, claims = ["候选 claim"], runId = "run-qc" } = {}) {
  return {
    knowledgeId,
    revision,
    claims,
    state: "CANDIDATE",
    riskLevel: "LOW",
    counterexamples: ["反例"],
    invalidWhen: ["失效条件"],
    topic: "topic-1",
    pattern: patternOf({ knowledgeId, revision, runId, refs: contentRefsOf({ knowledgeId, revision, runId }) }),
  };
}
function patternOf({ knowledgeId = "k-1", revision = 2, runId = "run-qc", refs = null, overrides = {} } = {}) {
  const evidenceRefs = refs ?? contentRefsOf({ knowledgeId, revision, runId });
  return {
    schemaVersion: "experience-pattern/v1",
    patternId: "pat:" + knowledgeId + ":r" + revision,
    revision,
    sourceCaseIds: ["case-1"],
    scope: { orgId: "org-1", regionId: "region-1", projectId: "proj-1", shared: false, sceneId: "scene-1", roleScope: ["clinical.dm"] },
    riskLevel: "LOW",
    condition: { edc: "edc-1" },
    why: "why-1",
    how: "how-1",
    counterexamples: ["反例-1"],
    invalidWhen: ["失效条件-1"],
    validFrom: "2026-12-01T00:00:00Z",
    expiresAt: "2027-12-01T00:00:00Z",
    evidenceRefs,
    conflictsWith: [],
    correctionMapping: { field: "field-1", from: "a", to: "b", reasonCode: "APPLICABLE", evidenceRef: evidenceRefs[0].evidenceId },
    validationStrategy: "suite-default",
    limitations: ["limitation-1"],
    syntheticCases: [{ input: "in-1", expected: "out-1" }],
    status: "CANDIDATE",
    ...overrides,
  };
}
function authorityFetchImpl({ activePatterns = [] } = {}) {
  return async (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname.includes('/delivery/final-receipts/consume')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          receipt: FINAL_RECEIPT_FIXTURE,
          verdict: { authorized: true, consumerRunId: parsed.searchParams.get('consumerRunId') },
          verifiedArtifact: { artifactId: 'artifact-learning-1', revision: 3, sha256: AUTHORITY_SHA },
        }),
      };
    }
    if (parsed.pathname === '/knowledge/feedback/activation-context') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          result: {
            knowledgeId: parsed.searchParams.get('knowledgeId'),
            runId: parsed.searchParams.get('runId'),
            revokedHistory: [],
            activePatterns,
          },
        }),
      };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
}


const withTempDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-learning-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const fakeResponse = (status, body) => ({
  status,
  text: async () => JSON.stringify(body),
});

test('目标文本包含全部绝对路径与四类步骤指令且不含任何 token', () => {
  const token = 'unit-fixture-credential-should-not-appear';
  const baselinePath = 'D:\\tmp\\p1\\baseline\\base.xlsx';
  const generatedPath = 'D:\\tmp\\p1\\workspace\\4-DVP\\P1_DVP_R3_TemplateMatched.xlsx';
  const workspaceDir = 'D:\\tmp\\p1\\workspace';
  const outputDir = 'D:\\tmp\\p1\\workspace\\learning\\R3';
  const candidatesPath = join(outputDir, 'round-R3-candidates.json');
  const goal = buildGoalText({
    shortName: 'P1',
    roundId: 'R3',
    projectId: 'proj-1',
    baselinePath,
    generatedPath,
    outputDir,
    candidatesPath,
    topics: ['template', 'design'],
  });
  for (const expected of [
    baselinePath,
    generatedPath,
    workspaceDir,
    outputDir,
    candidatesPath,
    'roundId=R3',
    'dm_dvp_compare_round',
    'dm_dvp_attribute_round',
    `directory: '${workspaceDir}'`,
    `directory 填 '${workspaceDir}'`,
    '不传 sourceCaseId、不传 roleId',
    '返回 ok 且 status 为 DELIVERED 才算沉淀成功',
    '不设条数上限',
    'applicability 写明适用维度',
    '平台会按项目档案自动写入维度标签',
    'T2 为 0',
    '不沉淀',
    '禁止整文件读入',
    'dm_dvp_knowledge_capture',
    '三分账',
    '禁止逐条枚举',
    '不少于 40 字',
    '为什么人工这样做',
    '不得照抄字段名',
    'T2 子差异集',
    "scenario 填 'dvp.distill'",
    'topics 从 dm-dvp 已有 topic 集合里选',
    'round-R3-candidates.json',
    '```json',
    '"protocol":"clinical-role-judgment/1"',
    '"id":"clinical.qc"',
    '[ENDORSE]',
    '[CONCERN]',
    '[OBJECT]',
    'review-verdict.json',
    '不能替代',
    '禁止读取或改写人工交付件以外的项目数据',
    '禁止向人提问',
    '禁止读取输出目录中的 learning-round-summary.json',
  ]) {
    assert.ok(goal.includes(expected), `目标文本缺少: ${expected}`);
  }
  const fenced = /```json\s*([\s\S]*?)\s*```/.exec(goal);
  assert.ok(fenced, '目标文本必须包含 ```json 代码块示例');
  const example = JSON.parse(fenced[1]);
  assert.equal(example.protocol, 'clinical-role-judgment/1');
  assert.equal(example.roles[0].id, 'clinical.qc');
  assert.ok(['endorse', 'concern', 'object'].includes(example.roles[0].verdict));
  assert.ok(example.roles[0].claims[0].claim.startsWith('[ENDORSE] '));
  assert.deepEqual(Object.keys(example.roles[0].claims[0]).sort(),
    ['claim', 'conflicts', 'evidence', 'openQuestions', 'suggestedActions']);
  assert.ok(!goal.includes('dm_dvp_learning_case'), '不再要求先调 dm_dvp_learning_case');
  assert.ok(!goal.includes('不超过 5 条'), '沉淀不再设每角色 5 条上限');
  assert.ok(!goal.includes('不超过 20 项'), '候选清单不再设 20 项上限');
  assert.ok(!goal.includes('最多 20 条'), '评审不再设 20 条上限');
  assert.ok(!goal.includes('directory, attribution'), 'dm_dvp_attribute_round 的 directory 必须插值');
  assert.ok(!goal.includes(token));
  assert.ok(!/Bearer\s+\S/i.test(goal));
  assert.ok(!goal.includes('Authorization'));
});

test('参数默认值与 appVersion 回落顺序', () => {
  const args = parseArgs(['--round', 'R3']);
  assert.deepEqual(args, {
    registry: DEFAULT_REGISTRY,
    round: 'R3',
    projects: undefined,
    limit: undefined,
    concurrency: DEFAULT_CONCURRENCY,
    control: DEFAULT_CONTROL,
    knowledge: DEFAULT_KNOWLEDGE,
    appVersion: undefined,
    timeoutMin: DEFAULT_TIMEOUT_MIN,
    dryRun: false,
    tokenEnv: DEFAULT_TOKEN_ENV,
    help: false,
  });
  assert.equal(args.concurrency, 2);
  assert.equal(args.timeoutMin, 240);
  assert.equal(args.tokenEnv, 'DSH_KNOWLEDGE_OPERATOR_TOKEN');
  assert.equal(resolveAppVersion(undefined, {}), DEFAULT_APP_VERSION);
  assert.equal(DEFAULT_APP_VERSION, '0.3.30');
  assert.equal(resolveAppVersion(undefined, { appVersion: '0.9.1' }), '0.9.1');
  assert.equal(resolveAppVersion('1.2.3', { appVersion: '0.9.1' }), '1.2.3');
  const parsed = parseArgs([
    '--round', 'R4', '--projects', 'a, b', '--limit', '1', '--concurrency', '3',
    '--control', 'http://127.0.0.1:4000/api/', '--knowledge', 'http://127.0.0.1:4001/',
    '--timeout-min', '5', '--app-version', '0.4.0', '--dry-run', '--token-env', 'ALT_TOKEN',
  ]);
  assert.deepEqual(parsed.projects, ['a', 'b']);
  assert.equal(parsed.limit, 1);
  assert.equal(parsed.concurrency, 3);
  assert.equal(parsed.control, 'http://127.0.0.1:4000/api');
  assert.equal(parsed.knowledge, 'http://127.0.0.1:4001');
  assert.equal(parsed.timeoutMin, 5);
  assert.equal(parsed.appVersion, '0.4.0');
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.tokenEnv, 'ALT_TOKEN');
  assert.throws(() => parseArgs([]), /ARGUMENT_REQUIRED/);
  assert.throws(() => parseArgs(['--round', 'R3', '--unknown']), /ARGUMENT_UNKNOWN/);
});

test('基线未注册时才调用 /templates/register', async () => {
  await withTempDir(async (dir) => {
    const baselinePath = join(dir, 'baseline.xlsx');
    const bytes = Buffer.from('synthetic-xlsx-bytes', 'utf8');
    writeFileSync(baselinePath, bytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const credential = 'unit-fixture-credential';

    const missingCalls = [];
    const clientMissing = createClient({
      controlBase: 'http://ctl/api',
      knowledgeBase: 'http://kn',
      token: credential,
      fetchImpl: async (url, init) => {
        missingCalls.push({ url, init });
        if (url.endsWith('/templates/by-sha')) return fakeResponse(200, { ok: true, result: { template: null } });
        return fakeResponse(200, { ok: true, result: { pluginId: 'dm-dvp', version: 1, sha256: digest } });
      },
    });
    const first = await ensureBaselineTemplate({ client: clientMissing, baselinePath, sourceProject: 'SYN' });
    assert.equal(first.registered, true);
    assert.equal(first.sha256, digest);
    assert.equal(missingCalls.length, 2);
    assert.equal(missingCalls[0].url, 'http://kn/templates/by-sha');
    assert.deepEqual(JSON.parse(missingCalls[0].init.body), { pluginId: 'dm-dvp', sha256: digest });
    assert.equal(missingCalls[1].url, 'http://kn/templates/register');
    const registerBody = JSON.parse(missingCalls[1].init.body);
    assert.equal(registerBody.pluginId, 'dm-dvp');
    assert.equal(registerBody.sourceProject, 'SYN');
    assert.equal(registerBody.sha256, digest);
    assert.equal(registerBody.assetBase64, bytes.toString('base64'));
    assert.equal(missingCalls[1].init.headers.Authorization, `Bearer ${credential}`);
    assert.equal(missingCalls[1].init.headers['x-dsh-kind'], 'operator');

    const existingCalls = [];
    const clientExisting = createClient({
      controlBase: 'http://ctl/api',
      knowledgeBase: 'http://kn',
      token: credential,
      fetchImpl: async (url, init) => {
        existingCalls.push({ url, init });
        return fakeResponse(200, { ok: true, result: { template: { pluginId: 'dm-dvp', version: 1, sha256: digest } } });
      },
    });
    const second = await ensureBaselineTemplate({ client: clientExisting, baselinePath, sourceProject: 'SYN' });
    assert.equal(second.registered, false);
    assert.equal(existingCalls.length, 1);
    assert.equal(existingCalls[0].url, 'http://kn/templates/by-sha');
  });
});

test('逐条 claim 标记决定分类：[ENDORSE] 不受角色 verdict 限制', () => {
  const document = {
    protocol: 'clinical-role-judgment/1',
    roles: [
      {
        id: 'clinical.qc',
        version: '1',
        verdict: 'endorse',
        claims: [
          { claim: '[ENDORSE] k-1@2 可迁移且是角色推理' },
          { claim: '普通总结没有标记' },
        ],
      },
      {
        id: 'clinical.qc',
        version: '2',
        verdict: 'concern',
        claims: [
          { claim: '[ENDORSE] k-2@1 判断有疑虑时不激活' },
          { claim: '[CONCERN] k-3@1 与已有知识重复' },
        ],
      },
      {
        id: 'clinical.dm',
        version: '1',
        verdict: 'endorse',
        claims: [{ claim: '[ENDORSE] k-9@1 非评审角色不认' }],
      },
    ],
  };
  const result = classifyJudgments(document);
  assert.equal(result.valid, true);
  assert.equal(result.reviewerFound, true);
  assert.deepEqual(result.endorse.map((item) => `${item.knowledgeId}@${item.revision}`), ['k-1@2', 'k-2@1']);
  assert.ok(result.endorse.every((item) => item.marker === 'ENDORSE'));
  assert.equal(result.endorse.find((item) => item.knowledgeId === 'k-2').verdict, 'concern');
  assert.ok(result.concern.some((item) => item.knowledgeId === 'k-3'));
  assert.ok(!result.endorse.some((item) => item.knowledgeId === 'k-9'));
  const invalid = classifyJudgments({ protocol: 'other', roles: [] });
  assert.equal(invalid.valid, false);
  assert.deepEqual(invalid.endorse, []);
});

test('claim 标记三种各能识别，非标记或畸形不识别', () => {
  const endorse = parseClaimMarker('[ENDORSE] k-1@2 角色推理可迁移');
  assert.deepEqual(
    { marker: endorse.marker, knowledgeId: endorse.knowledgeId, revision: endorse.revision, reason: endorse.reason },
    { marker: 'ENDORSE', knowledgeId: 'k-1', revision: 2, reason: '角色推理可迁移' },
  );
  assert.equal(parseClaimMarker('[CONCERN] k-2@3 重复度高').marker, 'CONCERN');
  assert.equal(parseClaimMarker('[OBJECT] k-3@1 照抄字段名').marker, 'OBJECT');
  assert.equal(parseClaimMarker('无标记 claim'), null);
  assert.equal(parseClaimMarker('[ENDORSE] k-4@0 修订非法'), null);
  assert.equal(parseClaimMarker('[OTHER] k-5@1 非三类标记'), null);
});

test('候选清单文件解析与缺文件/畸形处理', async () => {
  await withTempDir(async (dir) => {
    const missing = readCandidateManifest({ outputDir: dir, roundId: 'R3' });
    assert.deepEqual(missing, { items: [], error: 'CANDIDATES_FILE_MISSING' });
    const listPath = join(dir, 'round-R3-candidates.json');
    writeFileSync(listPath, JSON.stringify([
      { knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm', method: '摘要一' },
      { knowledgeId: '', revision: 1 },
      { knowledgeId: 'k-2', revision: 0 },
      { knowledgeId: 'k-3', revision: 1, title: '经验三', roleId: 'clinical.dbd', method: '摘要三' },
    ]));
    const parsed = readCandidateManifest({ outputDir: dir, roundId: 'R3' });
    assert.equal(parsed.error, null);
    assert.deepEqual(parsed.items.map((item) => item.knowledgeId), ['k-1', 'k-3']);
    assert.deepEqual(countCandidatesByRole(parsed.items), { 'clinical.dm': 1, 'clinical.dbd': 1 });
    writeFileSync(listPath, '{not-json');
    assert.deepEqual(readCandidateManifest({ outputDir: dir, roundId: 'R3' }), { items: [], error: 'CANDIDATES_FILE_INVALID' });
  });
});

test('AP17i：dvp 驱动共享覆盖不足扣留受控码，真冲突/高风险不误判、非共享 AUTO 不变', async () => {
  const run = (content, activePatterns = []) => {
    const accepts = [];
    return activateCandidates({
      client: {
        readKnowledge: async () => ({ status: 200, json: content }),
        acceptOperator: async (input) => { accepts.push(input); return { status: 200, json: { result: { outcome: 'ACTIVATED' } } }; },
      },
      endorse: [{ knowledgeId: content.knowledgeId, revision: content.revision, marker: 'ENDORSE', verdict: 'endorse' }],
      manifestItems: [{ knowledgeId: content.knowledgeId, revision: content.revision, title: '经验一', roleId: 'clinical.dm' }],
      reviewRun: { runId: 'run-qc', workId: 'work-1', roleId: 'clinical.qc', state: 'SUCCEEDED' },
      artifacts: { roundId: 'R3', projectId: 'proj-1' },
      formalInput: formalInputFixture(),
      fetchImpl: authorityFetchImpl({ activePatterns }),
      token: 'unit-fixture-credential',
      env: authorityEnv(),
    }).then((results) => ({ results, accepts }));
  };
  const base = contentOf({ knowledgeId: 'k-1', revision: 2, claims: ['候选 claim 逐字'] });
  const shared = { ...base, pattern: { ...base.pattern, scope: { ...base.pattern.scope, shared: true } } };
  const sharedRun = await run(shared);
  assert.equal(sharedRun.accepts.length, 0);
  assert.equal(sharedRun.results[0].outcome, 'NOT_ACTIVATED');
  assert.equal(sharedRun.results[0].code, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  assert.notEqual(sharedRun.results[0].code, 'ACTIVATION_CONFLICT_HELD');
  assert.equal(sharedRun.results[0].evidence.route, 'HOLD_CANDIDATE');
  assert.equal(sharedRun.results[0].evidence.event, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  assert.equal(sharedRun.results[0].evidence.reason, 'SHARED_DOMAIN_COVERAGE_INCOMPLETE');
  const active = { patternId: 'pat-live', revision: 1, state: 'ACTIVE', scope: base.pattern.scope, condition: { edc: 'edc-1' }, conflictsWith: [] };
  const conflictRun = await run(base, [active]);
  assert.equal(conflictRun.accepts.length, 0);
  assert.equal(conflictRun.results[0].code, 'ACTIVATION_CONFLICT_HELD');
  assert.equal(conflictRun.results[0].evidence.event, 'KNOWLEDGE_CONFLICT_SUSPECTED');
  assert.equal(conflictRun.results[0].evidence.reason, undefined);
  const high = contentOf({ knowledgeId: 'k-3', revision: 1, claims: ['候选 claim 逐字'] });
  const highRun = await run({ ...high, riskLevel: 'HIGH', pattern: { ...high.pattern, riskLevel: 'HIGH' } });
  assert.equal(highRun.accepts.length, 0);
  assert.equal(highRun.results[0].code, 'ACTIVATION_WITHHELD_RISK');
  assert.equal(highRun.results[0].evidence.event, 'AUTO_VALIDATION_WITHHELD_RISK');
  assert.equal(highRun.results[0].evidence.reason, undefined);
  const autoRun = await run(contentOf({ knowledgeId: 'k-4', revision: 1, claims: ['候选 claim 逐字'] }));
  assert.equal(autoRun.results[0].outcome, 'ACTIVATED');
  assert.equal(autoRun.accepts.length, 1);
});

test('KENG-01 r1：知识权威独立表为当前版唯一来源——空读/摘要缺/错版/scope不符/自报/异常全拒且零激活', async () => {
  const runWith = async ({ knowledge = KNOWLEDGE_AUTHORITY, content = null } = {}) => {
    const accepts = [];
    const candidate = content ?? contentOf({ knowledgeId: 'k-1', revision: 2, claims: ['候选 claim 逐字'] });
    const results = await activateCandidates({
      client: {
        readKnowledge: async () => ({ status: 200, json: candidate }),
        acceptOperator: async (input) => { accepts.push(input); return { status: 200, json: { result: { outcome: 'ACTIVATED' } } }; },
      },
      endorse: [{ knowledgeId: candidate.knowledgeId, revision: candidate.revision, marker: 'ENDORSE', verdict: 'endorse' }],
      manifestItems: [{ knowledgeId: candidate.knowledgeId, revision: candidate.revision, title: '经验一', roleId: 'clinical.dm' }],
      reviewRun: { runId: 'run-qc', workId: 'work-1', roleId: 'clinical.qc', state: 'SUCCEEDED' },
      artifacts: { roundId: 'R3', projectId: 'proj-1' },
      formalInput: { ...formalInputFixture(), trustedEvidencePort: makeTrustedPort({ receiptId: FINAL_RECEIPT_FIXTURE.receiptId, knowledge }) },
      fetchImpl: authorityFetchImpl(),
      token: 'unit-fixture-credential',
      env: authorityEnv(),
    });
    return { results, accepts };
  };
  const rejectedBlockers = async (label, authority, content = contentOf({ knowledgeId: 'k-1', revision: 2, claims: ['候选 claim 逐字'] })) => {
    const bad = await runWith({ knowledge: authority, content });
    assert.equal(bad.results[0].outcome, 'NOT_ACTIVATED', label);
    assert.equal(bad.accepts.length, 0, label);
    assert.ok(Array.isArray(bad.results[0].evidence?.blockers), label);
    return bad.results[0].evidence.blockers;
  };
  // 同链正例对照：独立权威表给出当前版（k-1@2 同摘要同 scope）时原链放行激活。
  const control = await runWith();
  assert.equal(control.results[0].outcome, 'ACTIVATED');
  assert.equal(control.accepts.length, 1);
  // 反例只换权威侧一项，决策记录与正例逐字段相同：
  assert.ok((await rejectedBlockers('空读', new Map())).includes('DECISION_EVIDENCE_KNOWLEDGE_MISMATCH'), '空读');
  assert.ok((await rejectedBlockers('摘要缺', new Map([['k-1', { revision: 2, scope: 'plugin' }]]))).includes('DECISION_EVIDENCE_KNOWLEDGE_MISMATCH'), '摘要缺');
  assert.ok((await rejectedBlockers('错版', new Map([['k-1', { revision: 3, contentDigest: AUTHORITY_SHA, scope: 'plugin' }]]))).includes('DECISION_EVIDENCE_KNOWLEDGE_MISMATCH'), '错版');
  assert.ok((await rejectedBlockers('scope不符', new Map([['k-1', { revision: 2, contentDigest: AUTHORITY_SHA, scope: 'workflow' }]]))).includes('DECISION_EVIDENCE_KNOWLEDGE_MISMATCH'), 'scope不符');
  // 权威查询异常：TRUSTED_PORT_ERROR 直拒，不重试不 park、零正式接受。
  assert.ok((await rejectedBlockers('异常', { get 'k-1'() { throw new Error('AUTHORITY_TRANSIENT'); } })).includes('ACCEPTANCE_TRUSTED_PORT_ERROR'), '异常');
  // 自报不得激活：决策记录伪造摘要、权威表仍持真实当前版 → 拒（旧回显替身会按自报放行）。
  const forgedContent = contentOf({ knowledgeId: 'k-1', revision: 2, claims: ['候选 claim 逐字'] });
  const forgedIds = contentRefsOf({ knowledgeId: 'k-1', revision: 2 }).map((ref) => ref.evidenceId);
  const savedRecords = forgedIds.map((id) => [id, TEST_RECORDS.get(id)]);
  for (const [id, rec] of savedRecords) {
    TEST_RECORDS.set(id, { ...rec, knowledgeRef: { ...rec.knowledgeRef, contentDigest: 'f'.repeat(64) } });
  }
  try {
    const blockers = await rejectedBlockers('自报', KNOWLEDGE_AUTHORITY, forgedContent);
    assert.ok(blockers.includes('DECISION_EVIDENCE_KNOWLEDGE_MISMATCH'), '自报');
  } finally {
    for (const [id, rec] of savedRecords) TEST_RECORDS.set(id, rec);
  }
});

test('A8R1 回合级共同材料逐件缺失/非法阻断激活，三件齐全时原候选零差异透传', async () => {
  await withTempDir(async (dir) => {
    const { activateWithRoundMaterials } = await import('./project.mjs');
    const { readCandidateManifest, readCompareManifest, readAttributionTotals } = await import('./candidates.mjs');
    const roundId = 'R3';
    const files = {
      candidates: [`round-${roundId}-candidates.json`, JSON.stringify([
        { knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm', method: '摘要' },
      ])],
      compare: [`round-${roundId}-diff.json`, JSON.stringify({ roundId, pages: [] })],
      attribution: [`round-${roundId}-attribution.json`, JSON.stringify({ totals: { t1: 1, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 } })],
    };
    const writeAll = () => { for (const [file, body] of Object.values(files)) writeFileSync(join(dir, file), body); };
    const readAll = () => ({
      candidateManifest: readCandidateManifest({ outputDir: dir, roundId }),
      compare: readCompareManifest({ outputDir: dir, roundId }),
      attribution: readAttributionTotals({ outputDir: dir, roundId }),
    });
    const endorse = [{ knowledgeId: 'k-1', revision: 2, marker: 'ENDORSE', verdict: 'endorse' }];
    const received = [];
    const activate = async (input) => {
      received.push(input);
      return [{ knowledgeId: 'k-1', revision: 2, outcome: 'ACTIVATED' }];
    };
    writeAll();
    // 三件分别缺失：逐件阻断，激活调用 0 次
    for (const [file] of Object.values(files)) {
      rmSync(join(dir, file), { force: true });
      assert.deepEqual(await activateWithRoundMaterials({ ...readAll(), endorse, activate }), []);
      assert.equal(received.length, 0);
      writeAll();
    }
    // 三件分别非法：逐件阻断，激活调用 0 次
    for (const [file] of Object.values(files)) {
      writeFileSync(join(dir, file), '{bad');
      assert.deepEqual(await activateWithRoundMaterials({ ...readAll(), endorse, activate }), []);
      assert.equal(received.length, 0);
      writeAll();
    }
    // error 字段缺省（非生产 reader 形态）不放行
    const complete = readAll();
    assert.deepEqual(await activateWithRoundMaterials({ ...complete, attribution: { totals: {} }, endorse, activate }), []);
    assert.equal(received.length, 0);
    // 三件齐全：原 endorse 与 manifestItems 原样透传，结果原样返回
    const results = await activateWithRoundMaterials({ ...complete, endorse, activate });
    assert.equal(received.length, 1);
    assert.equal(received[0].endorse, endorse);
    assert.equal(received[0].manifestItems, complete.candidateManifest.items);
    assert.deepEqual(received[0].manifestItems.map((item) => `${item.knowledgeId}@${item.revision}`), ['k-1@2']);
    assert.deepEqual(results, [{ knowledgeId: 'k-1', revision: 2, outcome: 'ACTIVATED' }]);
  });
});

test('acceptance spec 的 claim 逐字等于候选内容里的 claim 且证据带路径', () => {
  const claims = ['人工在同类差异上先查模板漂移，再判是否可迁移', '验证前必须用同页差异样例对照'];
  const content = { knowledgeId: 'k-1', revision: 2, title: '经验一', claims };
  const artifacts = {
    roundId: 'R3',
    projectId: 'proj-1',
    baselinePath: 'D:\\tmp\\p1\\baseline\\base.xlsx',
    generatedPath: 'D:\\tmp\\p1\\workspace\\4-DVP\\P1_DVP_R3_TemplateMatched.xlsx',
    reviewJudgmentPath: 'D:\\tmp\\p1\\learning\\R3\\round-R3-review-judgment.json',
    diffManifestPath: 'D:\\tmp\\p1\\learning\\R3\\round-R3-diff.json',
    attributionPath: 'D:\\tmp\\p1\\learning\\R3\\round-R3-attribution.json',
    t2ManifestPath: 'D:\\tmp\\p1\\learning\\R3\\round-R3-diff.t2.json',
  };
  const judgment = { knowledgeId: 'k-1', revision: 2, verdict: 'endorse', marker: 'ENDORSE', roleId: 'clinical.qc' };
  const { spec, evidence } = buildAcceptanceSpec({
    candidateContent: content,
    reviewRun: { runId: 'run-qc-1', workId: 'work-1', roleId: 'clinical.qc' },
    judgment,
    artifacts,
  });
  assert.equal(spec.checks.length, claims.length);
  spec.checks.forEach((check, index) => assert.equal(check.claim, claims[index]));
  assert.deepEqual(spec.guards.map((guard) => guard.group).sort(), ['boundary', 'negative']);
  const reviewDocument = evidence.documents['review-judgment.json'];
  assert.equal(reviewDocument.runId, 'run-qc-1');
  assert.equal(reviewDocument.verdict, 'endorse');
  assert.equal(reviewDocument.endorsed, true);
  assert.equal(reviewDocument.judgmentPath, artifacts.reviewJudgmentPath);
  assert.deepEqual(reviewDocument.claims, claims);
  const concernRole = buildAcceptanceSpec({
    candidateContent: content,
    reviewRun: { runId: 'run-qc-1', workId: 'work-1', roleId: 'clinical.qc' },
    judgment: { ...judgment, verdict: 'concern' },
    artifacts,
  });
  assert.equal(concernRole.evidence.documents['review-judgment.json'].verdict, 'concern');
  assert.equal(concernRole.evidence.documents['review-judgment.json'].endorsed, true);
  assert.throws(
    () => buildAcceptanceSpec({ candidateContent: content, reviewRun: { runId: 'run-qc-1' }, artifacts }),
    (error) => error.code === 'ENDORSE_JUDGMENT_MISSING',
  );
  assert.throws(
    () => buildAcceptanceSpec({
      candidateContent: content,
      reviewRun: { runId: 'run-qc-1' },
      judgment: { ...judgment, verdict: 'concern', marker: 'CONCERN' },
      artifacts,
    }),
    (error) => error.code === 'ENDORSE_JUDGMENT_INVALID',
  );
  const diffDocument = evidence.documents['diff-artifact.json'];
  assert.equal(diffDocument.diffManifestPath, artifacts.diffManifestPath);
  assert.equal(diffDocument.attributionPath, artifacts.attributionPath);
  assert.equal(diffDocument.t2ManifestPath, artifacts.t2ManifestPath);
  assert.equal(diffDocument.reviewJudgmentPath, artifacts.reviewJudgmentPath);
});

test('concern 角色里的 [ENDORSE] 候选可激活，[CONCERN] 不激活', async () => {
  const document = {
    protocol: 'clinical-role-judgment/1',
    roles: [
      {
        id: 'clinical.qc',
        version: '1',
        verdict: 'endorse',
        claims: [{ claim: '[ENDORSE] k-1@2 可迁移' }],
      },
      {
        id: 'clinical.qc',
        version: '2',
        verdict: 'concern',
        claims: [
          { claim: '[ENDORSE] k-2@1 角色有疑虑但逐条认可' },
          { claim: '[CONCERN] k-3@1 与已有知识重复不激活' },
        ],
      },
    ],
  };
  const judgment = classifyJudgments(document);
  const calls = [];
  const client = {
    readKnowledge: async (input) => {
      calls.push(['read', input]);
      return {
        status: 200,
        json: contentOf({
          knowledgeId: input.knowledgeId, revision: input.revision, claims: ['候选 claim 逐字'],
          evidenceId: 'decision:run-qc-1:' + input.knowledgeId + ':r' + input.revision, runId: 'run-qc-1',
        }),
      };
    },
    acceptOperator: async (input) => {
      calls.push(['accept', input]);
      return { status: 200, json: { result: { outcome: 'ACTIVATED' } } };
    },
  };
  const results = await activateCandidates({
    client,
    endorse: judgment.endorse,
    manifestItems: [
      { knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' },
      { knowledgeId: 'k-2', revision: 1, title: '经验二', roleId: 'clinical.stats' },
    ],
    reviewRun: { runId: 'run-qc-1', workId: 'work-1', roleId: 'clinical.qc', state: 'SUCCEEDED' },
    artifacts: { roundId: 'R3', projectId: 'proj-1' },
    formalInput: formalInputFixture(),
    fetchImpl: authorityFetchImpl(),
    token: 'unit-fixture-credential',
    env: authorityEnv(),
  });
  assert.ok(judgment.concern.some((item) => item.knowledgeId === 'k-3'));
  assert.deepEqual(results.map((item) => `${item.knowledgeId}@${item.revision}:${item.outcome}`), [
    'k-1@2:ACTIVATED',
    'k-2@1:ACTIVATED',
  ]);
  assert.deepEqual(calls.map((call) => call[0]), ['read', 'accept', 'read', 'accept']);
  assert.equal(calls[3][1].knowledgeId, 'k-2');
  assert.equal(calls[3][1].evidence.documents['review-judgment.json'].verdict, 'concern');
  assert.equal(calls[3][1].evidence.documents['review-judgment.json'].endorsed, true);
});

test('dry-run 只打印步骤与目标文本，不调用 fetch、不创建输出目录', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    const baselineDir = join(projectDir, 'baseline', '4-Data Validation Plan');
    const workspaceDvp = join(projectDir, 'workspace', '4-DVP');
    mkdirSync(baselineDir, { recursive: true });
    mkdirSync(workspaceDvp, { recursive: true });
    writeFileSync(join(baselineDir, 'manual.xlsx'), 'base');
    writeFileSync(join(workspaceDvp, 'P1_DVP_R3_TemplateMatched.xlsx'), 'gen');
    let fetchCalls = 0;
    const client = createClient({
      controlBase: 'http://ctl/api',
      knowledgeBase: 'http://kn',
      token: 'unit-fixture-credential',
      fetchImpl: async () => { fetchCalls += 1; throw new Error('dry-run 不应调用 fetch'); },
    });
    const logs = [];
    const result = await runProject({
      ctx: {
        root: dir,
        roundId: 'R3',
        timeoutMin: 240,
        dryRun: true,
        topics: ['template'],
        client,
        pollIntervalMs: 0,
        log: (line) => logs.push(line),
      },
      project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
    });
    assert.equal(result.dryRun, true);
    assert.equal(fetchCalls, 0);
    assert.equal(existsSync(join(projectDir, 'workspace', 'learning')), false);
    const output = logs.join('\n');
    const workspaceDir = join(projectDir, 'workspace');
    const outputDir = join(workspaceDir, 'learning', 'R3');
    assert.ok(output.includes(join(baselineDir, 'manual.xlsx')));
    assert.ok(output.includes(join(workspaceDvp, 'P1_DVP_R3_TemplateMatched.xlsx')));
    assert.ok(output.includes(join(outputDir, 'round-R3-candidates.json')));
    assert.ok(output.includes(`directory: '${workspaceDir}'`));
    assert.ok(output.includes(`directory 填 '${workspaceDir}'`));
    assert.equal(result.outputDir, outputDir);
    assert.ok(output.includes('scenarioId=\'dvp.distill\''));
    assert.ok(output.includes('dm_dvp_compare_round'));
    assert.ok(output.includes('[ENDORSE]'));
    assert.ok(inputHasNoCredential(output));
  });
});

function inputHasNoCredential(text) {
  return !/Bearer\s+\S|unit-fixture-credential/i.test(text);
}

test('超时截止时刻与并发上限计算', async () => {
  assert.equal(deadlineOf(1000, 2), 121000);
  assert.equal(isPastDeadline(121000, 121000), true);
  assert.equal(isPastDeadline(121000, 120999), false);
  assert.equal(remainingMs(121000, 120000), 1000);
  assert.equal(remainingMs(121000, 130000), 0);
  assert.equal(effectiveConcurrency(2, 5), 2);
  assert.equal(effectiveConcurrency(10, 3), 3);
  assert.equal(effectiveConcurrency(2, 0), 0);
  assert.equal(effectiveConcurrency(0, 5), 1);

  let active = 0;
  let maxActive = 0;
  const results = await runPool([1, 2, 3, 4, 5], 2, async (value) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return value * 2;
  });
  assert.equal(maxActive, 2);
  assert.deepEqual(results, [2, 4, 6, 8, 10]);

  const mixed = await runPool([1, 2], 2, async (value) => {
    if (value === 2) throw new Error('boom');
    return value * 2;
  });
  assert.equal(mixed[0], 2);
  assert.ok(mixed[1] instanceof Error);
});

test('队形终态轮询与评审步骤 Run 定位，超时如实返回', async () => {
  const terminalView = {
    steps: [
      { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'DONE', runId: 'run-lead' },
      { stepId: 'review', roleId: 'clinical.qc', state: 'DONE', runId: 'run-qc' },
    ],
  };
  let polls = 0;
  const terminalClient = {
    getFormation: async () => { polls += 1; return { status: 200, json: terminalView }; },
  };
  const done = await waitFormationTerminal({
    client: terminalClient, workId: 'w1', timeoutMs: 1000, pollIntervalMs: 1, now: () => 0, sleep: async () => {},
  });
  assert.equal(done.timedOut, false);
  assert.equal(polls, 1);
  assert.equal(findReviewStepRun(done.view).runId, 'run-qc');

  let clock = 0;
  let timeoutPolls = 0;
  const pendingClient = {
    getFormation: async () => {
      timeoutPolls += 1;
      return { status: 200, json: { steps: [{ stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'RUNNING' }] } };
    },
  };
  const timeout = await waitFormationTerminal({
    client: pendingClient,
    workId: 'w2',
    timeoutMs: 50,
    pollIntervalMs: 20,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  });
  assert.equal(timeout.timedOut, true);
  assert.ok(timeoutPolls >= 2);
  assert.equal(findReviewStepRun(timeout.view), null);

  const failedView = {
    steps: [
      { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'FAILED', runId: 'run-lead', lastReason: '生成脚本异常' },
      { stepId: 'review', roleId: 'clinical.qc', state: 'PENDING', runId: null, lastReason: null },
    ],
  };
  assert.equal(isFormationTerminal(failedView), false);
  let failedPolls = 0;
  const failed = await waitFormationTerminal({
    client: { getFormation: async () => { failedPolls += 1; return { status: 200, json: failedView }; } },
    workId: 'w3',
    timeoutMs: 1000,
    pollIntervalMs: 1,
    now: () => 0,
    sleep: async () => {},
  });
  assert.equal(failed.failed, true);
  assert.equal(failed.timedOut, false);
  assert.equal(failedPolls, 1);
  assert.equal(failed.failedSteps.length, 1);
  assert.equal(failed.failedSteps[0].stepId, 'lead');
  assert.equal(findReviewStepRun(failed.view).runId, null);
});

test('operator 凭据只从指定环境变量读取，错误不回显值', () => {
  assert.equal(readOperatorToken('OP_TOKEN', { OP_TOKEN: '  unit-fixture-credential  ' }), 'unit-fixture-credential');
  assert.throws(() => readOperatorToken('MISSING_TOKEN', {}), /OPERATOR_TOKEN_MISSING/);
  try {
    readOperatorToken('MISSING_TOKEN', {});
  } catch (error) {
    assert.ok(!error.message.includes('unit-fixture-credential'));
    assert.ok(error.message.includes('MISSING_TOKEN'));
  }
});

function seedLearningProject(dir, {
  shortName = 'P1', roundId = 'R3', omitRoundMaterial = null, invalidRoundMaterial = null,
} = {}) {
  const projectDir = join(dir, shortName);
  const baselineDir = join(projectDir, 'baseline', '4-Data Validation Plan');
  mkdirSync(baselineDir, { recursive: true });
  writeFileSync(join(baselineDir, 'manual.xlsx'), 'baseline-bytes');
  mkdirSync(join(projectDir, 'workspace', '2-ALS'), { recursive: true });
  writeFileSync(join(projectDir, 'workspace', '2-ALS', 'manual.xls'), 'manual-als');
  mkdirSync(join(projectDir, 'workspace', '4-DVP'), { recursive: true });
  writeFileSync(join(projectDir, 'workspace', '4-DVP', `${shortName}_DVP_${roundId}_TemplateMatched.xlsx`), 'generated');
  writeFileSync(join(projectDir, 'workspace', '4-DVP', 'authoritative-final.xlsx'), AUTHORITY_ARTIFACT);
  const outputDir = join(projectDir, 'workspace', 'learning', roundId);
  mkdirSync(outputDir, { recursive: true });
  if (omitRoundMaterial !== 'diff') {
    writeFileSync(join(outputDir, `round-${roundId}-diff.json`),
      invalidRoundMaterial === 'diff' ? '{bad' : JSON.stringify({ roundId, pages: [] }));
  }
  if (omitRoundMaterial !== 'attribution') {
    writeFileSync(join(outputDir, `round-${roundId}-attribution.json`), invalidRoundMaterial === 'attribution' ? '{bad' : JSON.stringify({
      totals: { t1: 0, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 },
    }));
  }
  return {
    projectDir,
    outputDir,
    project: { dir: shortName, shortName, projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
  };
}

function makeLearningClient({
  runState = 'SUCCEEDED', document, claims = ['候选 claim'], acceptOutcome = 'ACTIVATED', reviewResponse,
  contributionEvidence, startFormationResponse,
  formationId = 'formation-1', viewFormationId, planId = 'plan-round', planVersion = 7,
} = {}) {
  const calls = { read: 0, accept: 0, acceptInputs: [], review: 0, reviewInputs: [], evidence: 0, start: 0 };
  // KENG-01/F1→F2：正例 fixture 补权威 HTTP 形状（受理/视图/证据同源 formationId、计划标识键）。
  const view = {
    formationId: viewFormationId ?? formationId,
    scenarioId: 'scenario-dvp-learning',
    planId,
    planVersion,
    steps: [
      { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'DONE', runId: 'run-lead' },
      { stepId: 'review', roleId: 'clinical.qc', state: 'DONE', runId: 'run-qc' },
    ],
  };
  const client = {
    templateBySha: async () => ({ status: 200, json: { ok: true, result: { template: { sha256: 'x' } } } }),
    registerTemplate: async () => { throw new Error('不应注册'); },
    createWork: async () => ({ status: 201, json: { workId: 'work-1' } }),
    startFormation: async () => {
      calls.start += 1;
      return startFormationResponse ?? { status: 201, json: { ok: true, formationId } };
    },
    getFormation: async () => ({ status: 200, json: view }),
    getContributionEvidence: async () => {
      calls.evidence += 1;
      if (typeof contributionEvidence === 'function') return contributionEvidence();
      return contributionEvidence ?? {
        status: 200,
        json: {
          workId: 'work-1',
          formationId: 'formation-1',
          scenarioId: 'scenario-dvp-learning',
          planId: 'plan-round',
          planVersion: 7,
          ok: true,
          code: 'CONTRIBUTION_EVIDENCE_OK',
          roles: [
            { roleId: 'clinical.medical', verdict: 'CONTRIBUTED', code: null },
            { roleId: 'clinical.stats', verdict: 'CONTRIBUTED', code: null },
          ],
        },
      };
    },
    getRun: async () => ({ status: 200, json: { snapshot: { state: runState } } }),
    getClinicalJudgments: async () => ({ status: 200, json: { document } }),
    readKnowledge: async (input) => {
      calls.read += 1;
      return {
        status: 200,
        json: contentOf({ knowledgeId: input.knowledgeId, revision: input.revision, claims }),
      };
    },
    acceptOperator: async (input) => {
      calls.accept += 1;
      calls.acceptInputs.push(input);
      return { status: 200, json: { result: { outcome: acceptOutcome } } };
    },
    acceptReviewCandidate: async (input) => {
      calls.review += 1;
      calls.reviewInputs.push(input);
      return reviewResponse ?? { status: 200, json: { ok: true, result: { lifecycle: 'ACTIVE' } } };
    },
  };
  return { client, calls };
}

const endorseDocument = (knowledgeId = 'k-1', revision = 2) => ({
  protocol: 'clinical-role-judgment/1',
  roles: [{
    id: 'clinical.qc',
    version: '1',
    verdict: 'endorse',
    claims: [{ claim: `[ENDORSE] ${knowledgeId}@${revision} 可迁移` }],
  }],
});

const concernDocument = {
  protocol: 'clinical-role-judgment/1',
  roles: [{
    id: 'clinical.qc',
    version: '1',
    verdict: 'concern',
    claims: [{ claim: '[CONCERN] k-1@2 有疑虑不激活' }],
  }],
};

function writeCandidates(outputDir, roundId, items) {
  writeFileSync(join(outputDir, `round-${roundId}-candidates.json`), JSON.stringify(items));
}

async function runLearningRound({ project, client, roundId = 'R3', log = () => {} }) {
  return runProject({
    ctx: {
      root: project.projectDir,
      roundId,
      timeoutMin: 1,
      pollIntervalMs: 1,
      client,
      token: 'unit-fixture-credential',
      topics: ['template'],
      env: authorityEnv(),
      fetchImpl: authorityFetchImpl(),
      // 测试替身：生产未注入端口时证据门明确 BLOCKED，不以测试替身替代真实接线。
      trustedEvidencePort: makeTrustedPort({ receiptId: FINAL_RECEIPT_FIXTURE.receiptId }),
      log,
    },
    project,
  });
}

test('worker 契约格式（五键 claim 的 JSON 块）可被解析并进入 endorse', () => {
  const judgment = classifyJudgments({
    protocol: 'clinical-role-judgment/1',
    roles: [{
      id: 'clinical.qc',
      version: '1',
      verdict: 'endorse',
      claims: [{
        claim: '[ENDORSE] k-1@2 可迁移',
        evidence: ['round-R3-candidates.json'],
        conflicts: [],
        openQuestions: [],
        suggestedActions: [],
      }],
    }],
  });
  assert.equal(judgment.valid, true);
  assert.equal(judgment.reviewerFound, true);
  assert.equal(judgment.endorse.length, 1);
  assert.equal(judgment.endorse[0].knowledgeId, 'k-1');
  assert.equal(judgment.endorse[0].revision, 2);
});

test('缺 clinical-role-judgment/1 JSON 块或 clinical.qc 角色时给出可观测失败码与“写文件不算”诊断', async () => {
  await withTempDir(async (dir) => {
    const missing = seedLearningProject(dir);
    writeCandidates(missing.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const missingClient = makeLearningClient({ document: null });
    const missingSummary = await runLearningRound({ project: missing.project, client: missingClient.client });
    assert.equal(missingClient.calls.accept, 0);
    assert.ok(missingSummary.failureCodes.includes('JUDGMENT_MISSING'));
    const missingDetail = missingSummary.failureDetails.find((item) => item.code === 'JUDGMENT_MISSING');
    assert.ok(missingDetail && missingDetail.message.includes('最终回复缺少 clinical-role-judgment/1 JSON 块（写文件不算）'));

    const wrongRole = seedLearningProject(dir, { shortName: 'P2' });
    writeCandidates(wrongRole.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const versionedDocument = {
      protocol: 'clinical-role-judgment/1',
      roles: [{ id: 'clinical.qc@1.0.0', verdict: 'endorse', claims: [{ claim: '[ENDORSE] k-1@2 可迁移' }] }],
    };
    const wrongRoleClient = makeLearningClient({ document: versionedDocument });
    const wrongRoleSummary = await runLearningRound({ project: wrongRole.project, client: wrongRoleClient.client });
    assert.equal(wrongRoleClient.calls.accept, 0);
    assert.ok(wrongRoleSummary.failureCodes.includes('REVIEWER_ROLE_MISSING'));
    const roleDetail = wrongRoleSummary.failureDetails.find((item) => item.code === 'REVIEWER_ROLE_MISSING');
    assert.ok(roleDetail && roleDetail.message.includes('最终回复缺少 clinical-role-judgment/1 JSON 块（写文件不算）'));
    assert.ok(roleDetail.message.includes('clinical.qc'));
  });
});

test('评审未成功结束、候选不在 manifest、没有 endorse 判断时都不调用激活接口；正常情形调用一次', async () => {
  await withTempDir(async (dir) => {
    const failedReview = seedLearningProject(dir);
    writeCandidates(failedReview.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const failedClient = makeLearningClient({ runState: 'FAILED', document: endorseDocument() });
    const failedSummary = await runLearningRound({ project: failedReview.project, client: failedClient.client });
    assert.equal(failedClient.calls.accept, 0);
    assert.equal(failedClient.calls.read, 0);
    assert.equal(failedSummary.activation.attempted, 0);
    assert.ok(failedSummary.failureCodes.includes('REVIEW_RUN_NOT_SUCCEEDED'));

    const missingManifest = seedLearningProject(dir, { shortName: 'P2' });
    writeCandidates(missingManifest.outputDir, 'R3', []);
    const manifestClient = makeLearningClient({ document: endorseDocument() });
    const manifestSummary = await runLearningRound({ project: missingManifest.project, client: manifestClient.client });
    assert.equal(manifestClient.calls.accept, 0);
    assert.equal(manifestSummary.activation.results[0].outcome, 'MANIFEST_ITEM_MISSING');
    assert.ok(manifestSummary.failureCodes.includes('ACTIVATION_MANIFEST_ITEM_MISSING'));

    const noEndorse = seedLearningProject(dir, { shortName: 'P3' });
    writeCandidates(noEndorse.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const noEndorseClient = makeLearningClient({ document: concernDocument });
    const noEndorseSummary = await runLearningRound({ project: noEndorse.project, client: noEndorseClient.client });
    assert.equal(noEndorseClient.calls.accept, 0);
    assert.equal(noEndorseSummary.activation.attempted, 0);

    const normal = seedLearningProject(dir, { shortName: 'P4' });
    writeCandidates(normal.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const normalClient = makeLearningClient({ document: endorseDocument() });
    const normalSummary = await runLearningRound({ project: normal.project, client: normalClient.client });
    assert.equal(normalClient.calls.accept, 1);
    assert.equal(normalClient.calls.read, 1);
    assert.equal(normalSummary.activation.activated, 1);
    assert.equal(normalClient.calls.acceptInputs[0].evidence.documents['review-judgment.json'].verdict, 'endorse');
    assert.equal(normalClient.calls.acceptInputs[0].evidence.documents['review-judgment.json'].endorsed, true);

    const missingCompare = seedLearningProject(dir, { shortName: 'P5', omitRoundMaterial: 'diff' });
    writeCandidates(missingCompare.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const missingCompareClient = makeLearningClient({ document: endorseDocument() });
    const missingCompareSummary = await runLearningRound({ project: missingCompare.project, client: missingCompareClient.client });
    assert.equal(missingCompareClient.calls.accept, 0);
    assert.equal(missingCompareClient.calls.read, 0);
    assert.equal(missingCompareSummary.activation.attempted, 0);
    assert.equal(missingCompareSummary.status, 'PARTIAL');
    assert.ok(missingCompareSummary.failureCodes.includes('COMPARE_MANIFEST_MISSING'));

    const invalidAttribution = seedLearningProject(dir, { shortName: 'P6', invalidRoundMaterial: 'attribution' });
    writeCandidates(invalidAttribution.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const invalidAttributionClient = makeLearningClient({ document: endorseDocument() });
    const invalidAttributionSummary = await runLearningRound({ project: invalidAttribution.project, client: invalidAttributionClient.client });
    assert.equal(invalidAttributionClient.calls.accept, 0);
    assert.equal(invalidAttributionClient.calls.read, 0);
    assert.equal(invalidAttributionSummary.activation.attempted, 0);
    assert.equal(invalidAttributionSummary.status, 'PARTIAL');
    assert.ok(invalidAttributionSummary.failureCodes.includes('ATTRIBUTION_INVALID'));
  });
});

test('队形步骤 FAILED 时立即结束等待并记 FORMATION_FAILED，不再超时空等', async () => {
  await withTempDir(async (dir) => {
    const seeded = seedLearningProject(dir);
    const { client } = makeLearningClient({ document: endorseDocument() });
    let polls = 0;
    const failedView = {
      formationId: 'formation-1',
      steps: [
        { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'FAILED', runId: 'run-lead', lastReason: '生成脚本异常' },
        { stepId: 'review', roleId: 'clinical.qc', state: 'PENDING', runId: null, lastReason: null },
      ],
    };
    client.getFormation = async () => { polls += 1; return { status: 200, json: failedView }; };
    const summary = await runLearningRound({ project: seeded.project, client });
    assert.equal(polls, 1);
    assert.ok(summary.failureCodes.includes('FORMATION_FAILED'));
    assert.ok(!summary.failureCodes.includes('FORMATION_TIMEOUT'));
    assert.equal(summary.status, 'PARTIAL');
    assert.equal(summary.formation.failedSteps[0].stepId, 'lead');
    assert.ok(summary.failureReason.includes('lead'));
  });
});

test('单个项目抛错时整轮仍产出汇总且其余项目结果保留', async () => {
  await withTempDir(async (dir) => {
    const good = seedLearningProject(dir, { shortName: 'P1' });
    writeCandidates(good.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const goodClient = makeLearningClient({ document: endorseDocument() });
    const broken = { dir: 'Broken', shortName: 'Broken', projectId: 'proj-2', workspaceId: 'ws-2', projectDir: join(dir, 'Broken') };
    const summaries = await runPool([good.project, broken], 2, (project) => runLearningRound({
      project,
      client: goodClient.client,
    }));
    assert.equal(summaries[0].status, 'SUCCEEDED');
    assert.equal(summaries[1].status, 'FAILED');
    assert.ok(summaries[1].failureCodes.includes('BASELINE_NOT_FOUND'));
    const path = mergeRoundSummary({ root: dir, roundId: 'R3', summaries });
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(stored.projects.map((item) => item.project), ['Broken', 'P1']);
    assert.equal(stored.projects.find((item) => item.project === 'P1').activation.activated, 1);
  });
});


test('baselineFile 指定时选中该文件，即使基线目录里有多个 xlsx', async () => {
  await withTempDir(async (dir) => {
    const seeded = seedLearningProject(dir, { shortName: 'P1' });
    const baselineDir = join(seeded.projectDir, 'baseline', '4-Data Validation Plan');
    writeFileSync(join(baselineDir, 'other.xlsx'), 'other-bytes');
    const locations = locateProjectFiles(seeded.projectDir, 'P1', 'R3', 'other.xlsx');
    assert.equal(locations.baselinePath, join(baselineDir, 'other.xlsx'));
  });
});

test('baselineFile 指定但文件不存在时抛 BASELINE_FILE_NOT_FOUND', async () => {
  await withTempDir(async (dir) => {
    const seeded = seedLearningProject(dir, { shortName: 'P1' });
    assert.throws(
      () => locateProjectFiles(seeded.projectDir, 'P1', 'R3', 'missing.xlsx'),
      (error) => error.code === 'BASELINE_FILE_NOT_FOUND',
    );
  });
});

test('复用输出目录时轮前清理旧摘要，建工作前已不存在且其它产物保留', async () => {
  await withTempDir(async (dir) => {
    const seeded = seedLearningProject(dir, { shortName: 'P1' });
    const staleSummaryPath = join(seeded.outputDir, 'learning-round-summary.json');
    writeFileSync(staleSummaryPath, JSON.stringify({ stale: true }), 'utf8');
    writeCandidates(seeded.outputDir, 'R3', []);
    let summaryMissingAtCreateWork = false;
    const built = makeLearningClient({ document: concernDocument });
    const client = {
      ...built.client,
      createWork: async () => {
        summaryMissingAtCreateWork = !existsSync(staleSummaryPath);
        return { status: 201, json: { workId: 'work-1' } };
      },
    };
    await runLearningRound({ project: seeded.project, client });
    assert.equal(summaryMissingAtCreateWork, true);
    assert.equal(existsSync(join(seeded.outputDir, 'round-R3-candidates.json')), true);
    const stored = JSON.parse(readFileSync(staleSummaryPath, 'utf8'));
    assert.equal(stored.stale, undefined);
    assert.equal(stored.roundId, 'R3');
  });
});

test('baselineFile 含路径分隔符或为 . / .. 时抛 BASELINE_FILE_INVALID', async () => {
  await withTempDir(async (dir) => {
    const seeded = seedLearningProject(dir, { shortName: 'P1' });
    const backsep = 'sub' + String.fromCharCode(92) + 'manual.xlsx';
    for (const bad of ['sub/manual.xlsx', backsep, '.', '..']) {
      assert.throws(
        () => locateProjectFiles(seeded.projectDir, 'P1', 'R3', bad),
        (error) => error.code === 'BASELINE_FILE_INVALID',
        '应拒绝: ' + bad,
      );
    }
  });
});

test('acceptOperator 返回 NOT_ACTIVATED 后，用同一候选/修订和项目 ID 调复核接受并映射 ACTIVE→ACTIVATED，失败保留错误码', async () => {
  await withTempDir(async (dir) => {
    const reviewed = seedLearningProject(dir, { shortName: 'PR' });
    writeCandidates(reviewed.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const reviewClient = makeLearningClient({ document: endorseDocument(), acceptOutcome: 'NOT_ACTIVATED' });
    const reviewSummary = await runLearningRound({ project: reviewed.project, client: reviewClient.client });
    assert.equal(reviewClient.calls.accept, 1);
    assert.equal(reviewClient.calls.review, 1);
    assert.deepEqual(reviewClient.calls.reviewInputs[0], {
      pluginId: 'dm-dvp', candidateId: 'k-1', expectedRevision: 2, projectId: 'proj-1',
    });
    assert.equal(reviewSummary.activation.results[0].outcome, 'ACTIVATED');
    assert.equal(reviewSummary.activation.activated, 1);
    assert.ok(!reviewSummary.failureCodes.includes('ACTIVATION_NOT_ACTIVATED'));

    const denied = seedLearningProject(dir, { shortName: 'PD' });
    writeCandidates(denied.outputDir, 'R3', [{ knowledgeId: 'k-2', revision: 1, title: '经验二', roleId: 'clinical.dm' }]);
    const deniedClient = makeLearningClient({
      document: endorseDocument('k-2', 1),
      acceptOutcome: 'NOT_ACTIVATED',
      reviewResponse: { status: 403, json: { ok: false, error: 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED' } },
    });
    const deniedSummary = await runLearningRound({ project: denied.project, client: deniedClient.client });
    assert.equal(deniedClient.calls.review, 1);
    assert.equal(deniedSummary.activation.results[0].outcome, 'NOT_ACTIVATED');
    assert.equal(deniedSummary.activation.results[0].code, 'KNOWLEDGE_SERVICE_PRESENTATION_DENIED');
    assert.ok(deniedSummary.failureCodes.includes('ACTIVATION_NOT_ACTIVATED'));
  });
});

test('review accept 客户端用独立复核凭据与 Ed25519 服务呈现签名，签名绑定实际 body 字节', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const reviewToken = 'unit-review-token-should-not-be-logged';
  const reviewCredentials = {
    keyId: 'unit-key',
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    token: reviewToken,
    actorId: 'operator:independent-reviewer',
    orgId: 'default',
    region: 'default',
    pluginId: 'dm-dvp',
    projectId: 'proj-1',
    subjectService: 'local-unit-review',
    audience: 'knowledge',
    purpose: 'knowledge.review.accept',
  };
  const calls = [];
  const client = createClient({
    controlBase: 'http://ctl/api',
    knowledgeBase: 'http://kn',
    token: 'operator-channel-token',
    reviewCredentials,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return fakeResponse(200, { ok: true, result: { lifecycle: 'ACTIVE' } });
    },
  });
  const response = await client.acceptReviewCandidate({
    candidateId: 'k-1', expectedRevision: 2, projectId: 'proj-1',
  });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, 'http://kn/review/candidates/accept');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.Authorization, `Bearer ${reviewToken}`);
  assert.equal(init.headers['x-dsh-subject'], undefined);
  assert.equal(init.headers['x-dsh-purpose'], 'knowledge.review.accept');
  const body = JSON.parse(init.body);
  assert.deepEqual(body, {
    context: { pluginId: 'dm-dvp', projectId: 'proj-1', orgId: 'default', region: 'default' },
    candidateId: 'k-1', expectedRevision: 2,
  });
  const presentationText = init.headers['x-dsh-service-presentation'];
  const presentation = JSON.parse(presentationText);
  assert.equal(presentation.keyId, 'unit-key');
  assert.equal(presentation.subjectService, 'local-unit-review');
  assert.equal(presentation.audience, 'knowledge');
  assert.deepEqual(presentation.purposes, ['knowledge.review.accept']);
  assert.deepEqual(presentation.delegation, {
    subject: 'operator:independent-reviewer', kind: 'operator', projectId: 'proj-1',
  });
  assert.equal(Date.parse(presentation.notAfter) - Date.parse(presentation.notBefore), 60_000);
  const bodySha256 = createHash('sha256').update(init.body).digest('hex');
  const payload = JSON.stringify([
    presentationText, 'knowledge.review.accept', 'POST', '/review/candidates/accept',
    bodySha256, 'operator:independent-reviewer', 'operator',
  ]);
  const signatureOk = verify(null, Buffer.from(payload), publicKey, Buffer.from(init.headers['x-dsh-service-signature'], 'base64'));
  assert.equal(signatureOk, true);
  assert.ok(!JSON.stringify(response).includes(reviewToken));

  const disabled = createClient({
    controlBase: 'http://ctl/api', knowledgeBase: 'http://kn', token: 'operator-channel-token',
    reviewCredentials: null, fetchImpl: async () => { throw new Error('no fetch'); },
  });
  await assert.rejects(
    () => disabled.acceptReviewCandidate({ candidateId: 'k-1', expectedRevision: 1, projectId: 'proj-1' }),
    (error) => error.code === 'REVIEW_CREDENTIALS_UNAVAILABLE',
  );
});

test('review accept 客户端凭据从默认文件路径加载时缺少文件不回显凭据且返回稳定错误码', async () => {
  const client = createClient({
    controlBase: 'http://ctl/api', knowledgeBase: 'http://kn', token: 'operator-channel-token',
    reviewCredentials: undefined,
    fetchImpl: async () => { throw new Error('no fetch'); },
  });
  const previous = process.env.DSH_KNOWLEDGE_REVIEW_CREDENTIALS_FILE;
  process.env.DSH_KNOWLEDGE_REVIEW_CREDENTIALS_FILE = join(tmpdir(), `missing-review-${Date.now()}.json`);
  try {
    await assert.rejects(
      () => client.acceptReviewCandidate({ candidateId: 'k-1', expectedRevision: 1, projectId: 'proj-1' }),
      (error) => error.code === 'REVIEW_CREDENTIALS_UNAVAILABLE',
    );
  } finally {
    if (previous === undefined) delete process.env.DSH_KNOWLEDGE_REVIEW_CREDENTIALS_FILE;
    else process.env.DSH_KNOWLEDGE_REVIEW_CREDENTIALS_FILE = previous;
  }
});

test('AP14/CR03：dvp 成功报告带完整去重 evidenceIds', async () => {
  await withTempDir(async (dir) => {
    const seeded = seedLearningProject(dir, { shortName: 'P1' });
    writeCandidates(seeded.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const { client } = makeLearningClient({ document: endorseDocument() });
    const summary = await runLearningRound({ project: seeded.project, client });
    assert.equal(summary.activation.results[0].outcome, 'ACTIVATED');
    assert.equal(summary.activation.results[0].evidence.evidenceId, 'decision:run-qc:k-1:r2');
    assert.deepEqual(summary.activation.results[0].evidence.evidenceIds, ['decision:run-qc:k-1:r2', 'decision:run-qc:k-1:r2:b']);
  });
});

test('PROD02 对照 manifest 读取：空页与有效 0 通过，顶层数组/坏页/缺计数/负小数/溢出拒为 INVALID', async () => {
  await withTempDir(async (dir) => {
    const write = (value) => writeFileSync(join(dir, 'round-R3-diff.json'), JSON.stringify(value));
    const missing = readCompareManifest({ outputDir: join(dir, 'none'), roundId: 'R3' });
    assert.equal(missing.error, 'COMPARE_MANIFEST_MISSING');

    write({ roundId: 'R3', pages: [] });
    const empty = readCompareManifest({ outputDir: dir, roundId: 'R3' });
    assert.equal(empty.error, null);
    assert.deepEqual(empty.metrics.totals, { baselineRows: 0, generatedRows: 0, matched: 0, differing: 0, union: 0 });
    assert.equal(empty.metrics.matchRate, null);
    assert.equal(empty.metrics.diffRate, null);

    write({ roundId: 'R3', pages: [{ page: 1, baselineRows: 0, generatedRows: 0, matched: 0, differing: 0 }] });
    const zero = readCompareManifest({ outputDir: dir, roundId: 'R3' });
    assert.equal(zero.error, null);
    assert.equal(zero.metrics.matchRate, null);
    assert.equal(zero.metrics.diffRate, null);

    write({ roundId: 'R3', pages: [{ page: 1, baselineRows: 2, generatedRows: 2, matched: 1, differing: 1 }] });
    const counted = readCompareManifest({ outputDir: dir, roundId: 'R3' });
    assert.equal(counted.error, null);
    assert.equal(counted.metrics.totals.union, 2);
    assert.equal(counted.metrics.matchRate, 0.5);

    const invalidCases = [
      [],
      { roundId: 'R3' },
      { roundId: 'R3', pages: {} },
      { roundId: 'R3', pages: [null] },
      { roundId: 'R3', pages: [[]] },
      { roundId: 'R3', pages: [{ page: 1, matched: 0 }] },
      { roundId: 'R3', pages: [{ page: 1, differing: 0 }] },
      { roundId: 'R3', pages: [{ page: 1, matched: '0', differing: 0 }] },
      { roundId: 'R3', pages: [{ page: 1, matched: -1, differing: 0 }] },
      { roundId: 'R3', pages: [{ page: 1, matched: 0.5, differing: 0 }] },
      { roundId: 'R3', pages: [{ page: 1, matched: 0, differing: 0, baselineRows: -1 }] },
      { roundId: 'R3', pages: [{ page: 1, matched: 0, differing: 0, generatedRows: 1.5 }] },
      { roundId: 'R3', pages: [{ page: 1, matched: 0, differing: 0, baselineRows: '2' }] },
      { roundId: 'R3', pages: [{ page: 1, matched: Number.MAX_SAFE_INTEGER, differing: 0 }, { page: 2, matched: 1, differing: 0 }] },
      { roundId: 'R3', pages: [{ page: 1, matched: Number.MAX_SAFE_INTEGER, differing: 1 }] },
    ];
    for (const value of invalidCases) {
      write(value);
      const result = readCompareManifest({ outputDir: dir, roundId: 'R3' });
      assert.equal(result.error, 'COMPARE_MANIFEST_INVALID', JSON.stringify(value));
      assert.equal(result.metrics, null, JSON.stringify(value));
    }
  });
});

test('PROD02 对照 manifest 页缺 differing 判 INVALID，整轮 PARTIAL 且不调用激活', async () => {
  await withTempDir(async (dir) => {
    const seeded = seedLearningProject(dir, { shortName: 'P7' });
    writeCandidates(seeded.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    writeFileSync(join(seeded.outputDir, 'round-R3-diff.json'), JSON.stringify({
      roundId: 'R3', pages: [{ page: 1, matched: 0 }],
    }));
    const built = makeLearningClient({ document: endorseDocument() });
    const summary = await runLearningRound({ project: seeded.project, client: built.client });
    assert.equal(built.calls.accept, 0);
    assert.equal(built.calls.read, 0);
    assert.equal(summary.activation.attempted, 0);
    assert.equal(summary.status, 'PARTIAL');
    assert.ok(summary.failureCodes.includes('COMPARE_MANIFEST_INVALID'));
  });
});

test('A8R4 直调 summarizeCompareManifest 复用校验：空/零/缺列区分，畸形抛固定码', async () => {
  await withTempDir(async (dir) => {
    const write = (value) => writeFileSync(join(dir, 'round-R3-diff.json'), JSON.stringify(value));
    const empty = summarizeCompareManifest({ roundId: 'R3', pages: [] });
    assert.deepEqual(empty.totals, { baselineRows: 0, generatedRows: 0, matched: 0, differing: 0, union: 0 });
    assert.equal(empty.matchRate, null);
    assert.equal(empty.diffRate, null);

    const zero = summarizeCompareManifest({ roundId: 'R3', pages: [{ page: 1, baselineRows: 0, generatedRows: 0, matched: 0, differing: 0 }] });
    assert.equal(zero.totals.baselineRows, 0);
    assert.equal(zero.totals.generatedRows, 0);
    assert.equal(zero.matchRate, null);

    const partial = { roundId: 'R3', pages: [
      { page: 1, baselineRows: 5, matched: 4, differing: 1 },
      { page: 2, generatedRows: 0, matched: 0, differing: 0 },
    ] };
    const partialSummary = summarizeCompareManifest(partial);
    assert.equal(partialSummary.totals.baselineRows, null);
    assert.equal(partialSummary.totals.generatedRows, null);
    assert.equal(partialSummary.totals.matched, 4);
    assert.equal(partialSummary.totals.differing, 1);
    assert.equal(partialSummary.matchRate, 0.8);
    assert.equal(partialSummary.pages[0].baselineRows, 5);
    assert.equal(partialSummary.pages[0].generatedRows, null);
    assert.equal(partialSummary.pages[1].baselineRows, null);
    assert.equal(partialSummary.pages[1].generatedRows, 0);

    write(partial);
    const partialRead = readCompareManifest({ outputDir: dir, roundId: 'R3' });
    assert.equal(partialRead.error, null);
    assert.equal(partialRead.metrics.totals.baselineRows, null);
    assert.equal(partialRead.metrics.totals.generatedRows, null);
    assert.equal(partialRead.metrics.matchRate, 0.8);

    write({ roundId: 'R3', pages: [{ page: 1, matched: 0, differing: 0 }] });
    const noRows = readCompareManifest({ outputDir: dir, roundId: 'R3' });
    assert.equal(noRows.error, null);
    assert.equal(noRows.metrics.totals.baselineRows, null);
    assert.equal(noRows.metrics.totals.generatedRows, null);
    assert.equal(noRows.metrics.matchRate, null);

    const malformed = [
      [],
      { roundId: 'R3' },
      { roundId: 'R3', pages: [null] },
      { roundId: 'R3', pages: [{ page: 1, matched: 1 }] },
      { roundId: 'R3', pages: [{ page: 1, matched: 1, differing: 1, baselineRows: '5' }] },
      { roundId: 'R3', pages: [{ page: 1, matched: Number.MAX_SAFE_INTEGER, differing: 1 }] },
    ];
    for (const value of malformed) {
      assert.throws(
        () => summarizeCompareManifest(value),
        (error) => error.code === 'COMPARE_MANIFEST_INVALID' && error.message === 'COMPARE_MANIFEST_INVALID',
      );
      write(value);
      const result = readCompareManifest({ outputDir: dir, roundId: 'R3' });
      assert.equal(result.error, 'COMPARE_MANIFEST_INVALID');
      assert.equal(result.metrics, null);
    }
  });
});

test('KENG-01：供稿证据门——权威正例放行；缺回执/错轮/未知重复角色/端口失败在 AP12 开时仍零激活', async () => {
  await withTempDir(async (dir) => {
    const seed = (shortName) => {
      const seeded = seedLearningProject(dir, { shortName });
      writeCandidates(seeded.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
      return seeded;
    };

    const okSeeded = seed('E1');
    const okClient = makeLearningClient({ document: endorseDocument() });
    const okSummary = await runLearningRound({ project: okSeeded.project, client: okClient.client });
    // KENG-01 CR-02：证据门 PASS 且激活成功端到端正例——不再因陈旧 lib 降级断言（lib 与 src 已同源）。
    assert.equal(okClient.calls.evidence, 1);
    assert.equal(okSummary.evidence.verdict, 'PASS');
    assert.deepEqual(okSummary.evidence.candidates, []);
    assert.ok(!okSummary.failureCodes.some((code) => String(code).startsWith('CONTRIBUTION_EVIDENCE_')));
    assert.equal(okClient.calls.read, 1);
    assert.equal(okClient.calls.accept, 1);
    assert.equal(okSummary.activation.attempted, 1);
    assert.equal(okSummary.activation.activated, 1);
    assert.equal(okSummary.status, 'SUCCEEDED');
    assert.deepEqual(okSummary.failureCodes, []);

    const noReceiptSeeded = seed('E2');
    const noReceiptClient = makeLearningClient({
      document: endorseDocument(),
      contributionEvidence: { status: 200, json: {
        workId: 'work-1', formationId: 'formation-1', scenarioId: 'scenario-dvp-learning',
        planId: 'plan-round', planVersion: 7, ok: false,
        code: 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE',
        roles: [
          { roleId: 'clinical.medical', verdict: 'BLOCKED', code: 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE' },
          { roleId: 'clinical.stats', verdict: 'CONTRIBUTED', code: null },
        ],
      } },
    });
    const noReceiptSummary = await runLearningRound({ project: noReceiptSeeded.project, client: noReceiptClient.client });
    assert.equal(noReceiptClient.calls.accept, 0);
    assert.ok(noReceiptSummary.failureCodes.includes('CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE'));
    assert.equal(noReceiptSummary.evidence.verdict, 'BLOCKED');
    assert.equal(noReceiptSummary.evidence.candidates.length, 1);
    assert.equal(noReceiptSummary.evidence.candidates[0].outcome, 'NOT_ACTIVATED');
    assert.equal(noReceiptSummary.evidence.candidates[0].code, 'CONTRIBUTION_EVIDENCE_NO_VALID_CANDIDATE');
    assert.deepEqual(noReceiptSummary.evidence.candidates[0].missingRoles, ['clinical.medical']);

    const wrongRoundSeeded = seed('E3');
    const wrongRoundClient = makeLearningClient({
      document: endorseDocument(),
      contributionEvidence: { status: 200, json: {
        workId: 'work-1', formationId: 'formation-1', scenarioId: 'scenario-dvp-learning',
        planId: 'plan-round', planVersion: 8, ok: true, code: 'CONTRIBUTION_EVIDENCE_OK',
        roles: [
          { roleId: 'clinical.medical', verdict: 'CONTRIBUTED', code: null },
          { roleId: 'clinical.stats', verdict: 'CONTRIBUTED', code: null },
        ],
      } },
    });
    const wrongRoundSummary = await runLearningRound({ project: wrongRoundSeeded.project, client: wrongRoundClient.client });
    assert.equal(wrongRoundClient.calls.accept, 0);
    assert.ok(wrongRoundSummary.failureCodes.includes('CONTRIBUTION_EVIDENCE_MISMATCH'));
    assert.equal(wrongRoundSummary.evidence.verdict, 'INDETERMINATE');

    const unknownRoleSeeded = seed('E4');
    const unknownRoleClient = makeLearningClient({
      document: endorseDocument(),
      contributionEvidence: { status: 200, json: {
        workId: 'work-1', formationId: 'formation-1', scenarioId: 'scenario-dvp-learning',
        planId: 'plan-round', planVersion: 7, ok: true, code: 'CONTRIBUTION_EVIDENCE_OK',
        roles: [
          { roleId: 'clinical.medical', verdict: 'CONTRIBUTED', code: null },
          { roleId: 'clinical.medical', verdict: 'CONTRIBUTED', code: null },
          { roleId: 'clinical.other', verdict: 'CONTRIBUTED', code: null },
        ],
      } },
    });
    const unknownRoleSummary = await runLearningRound({ project: unknownRoleSeeded.project, client: unknownRoleClient.client });
    assert.equal(unknownRoleClient.calls.accept, 0);
    assert.ok(unknownRoleSummary.failureCodes.includes('CONTRIBUTION_EVIDENCE_MISMATCH'));

    const portFailSeeded = seed('E5');
    const portFailClient = makeLearningClient({
      document: endorseDocument(),
      contributionEvidence: async () => { throw new Error('端点端口失败原始文本不得回显'); },
    });
    const portFailSummary = await runLearningRound({ project: portFailSeeded.project, client: portFailClient.client });
    assert.equal(portFailClient.calls.accept, 0);
    assert.ok(portFailSummary.failureCodes.includes('CONTRIBUTION_EVIDENCE_UNAVAILABLE'));
    assert.equal(portFailSummary.evidence.code, 'CONTRIBUTION_EVIDENCE_UNAVAILABLE');
    assert.ok(!JSON.stringify(portFailSummary).includes('端口失败原始文本'));
    assert.equal(portFailSummary.evidence.candidates.length, 1);
    assert.equal(portFailSummary.evidence.candidates[0].outcome, 'NOT_ACTIVATED');
    assert.equal(portFailSummary.evidence.candidates[0].code, 'CONTRIBUTION_EVIDENCE_UNAVAILABLE');
  });
});

test('F1→F2：受理id锁定——POST缺id/GET换id立即受控PARTIAL；异证据id拒；同id合法修订过门；未知错码不透传', async () => {
  await withTempDir(async (dir) => {
    const seed = (shortName) => {
      const seeded = seedLearningProject(dir, { shortName });
      writeCandidates(seeded.outputDir, 'R3', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
      return seeded;
    };

    const missingAcceptSeeded = seed('F1');
    const missingAcceptClient = makeLearningClient({
      document: endorseDocument(),
      startFormationResponse: { status: 201, json: { ok: true } },
    });
    const missingAcceptLogs = [];
    const missingAcceptSummary = await runLearningRound({
      project: missingAcceptSeeded.project,
      client: missingAcceptClient.client,
      log: (line) => missingAcceptLogs.push(line),
    });
    assert.equal(missingAcceptClient.calls.start, 1);
    assert.equal(missingAcceptClient.calls.evidence, 0);
    assert.ok(missingAcceptSummary.failureCodes.includes('FORMATION_ID_MISSING'));
    assert.equal(missingAcceptSummary.failureCodes.filter((code) => code === 'FORMATION_ID_MISSING').length, 1);
    assert.equal(missingAcceptLogs.filter((line) => line.includes('FORMATION_ID_MISSING')).length, 1, '缺受理 id 只记一次受控失败，不得与 formationIdFault 分支重复');
    assert.equal(missingAcceptSummary.status, 'PARTIAL');
    assert.equal(missingAcceptSummary.formation, null);
    assert.equal(missingAcceptSummary.evidence.verdict, 'SKIPPED');

    const changedSeeded = seed('F2');
    const changedClient = makeLearningClient({ document: endorseDocument(), viewFormationId: 'formation-2' });
    const changedSummary = await runLearningRound({ project: changedSeeded.project, client: changedClient.client });
    assert.equal(changedClient.calls.start, 1);
    assert.equal(changedClient.calls.evidence, 0);
    assert.ok(changedSummary.failureCodes.includes('FORMATION_ID_CHANGED'));
    assert.equal(changedSummary.formation, null);
    assert.equal(changedSummary.evidence.verdict, 'SKIPPED');

    const foreignEvidenceSeeded = seed('F3');
    const foreignEvidenceClient = makeLearningClient({
      document: endorseDocument(),
      contributionEvidence: { status: 200, json: {
        workId: 'work-1', formationId: 'formation-9', scenarioId: 'scenario-dvp-learning',
        planId: 'plan-round', planVersion: 7, ok: true, code: 'CONTRIBUTION_EVIDENCE_OK',
        roles: [
          { roleId: 'clinical.medical', verdict: 'CONTRIBUTED', code: null },
          { roleId: 'clinical.stats', verdict: 'CONTRIBUTED', code: null },
        ],
      } },
    });
    const foreignEvidenceSummary = await runLearningRound({ project: foreignEvidenceSeeded.project, client: foreignEvidenceClient.client });
    assert.equal(foreignEvidenceClient.calls.accept, 0);
    assert.ok(foreignEvidenceSummary.failureCodes.includes('CONTRIBUTION_EVIDENCE_MISMATCH'));
    assert.equal(foreignEvidenceSummary.evidence.candidates.length, 1);
    assert.equal(foreignEvidenceSummary.evidence.candidates[0].outcome, 'NOT_ACTIVATED');

    // 合法计划修订：以末次已接受计划为准（视图即权威口径），同一 formationId、计划标识前进、
    // 证据与视图一致即过门；CR-02：恢复对激活下游（accept/activated/status）的完整断言。
    const revisionSeeded = seed('F4');
    const revisionClient = makeLearningClient({
      document: endorseDocument(),
      planId: 'plan-round-next', planVersion: 9,
      contributionEvidence: { status: 200, json: {
        workId: 'work-1', formationId: 'formation-1', scenarioId: 'scenario-dvp-learning',
        planId: 'plan-round-next', planVersion: 9, ok: true, code: 'CONTRIBUTION_EVIDENCE_OK',
        roles: [
          { roleId: 'clinical.medical', verdict: 'CONTRIBUTED', code: null },
          { roleId: 'clinical.stats', verdict: 'CONTRIBUTED', code: null },
        ],
      } },
    });
    const revisionSummary = await runLearningRound({ project: revisionSeeded.project, client: revisionClient.client });
    assert.equal(revisionClient.calls.evidence, 1);
    assert.equal(revisionSummary.evidence.verdict, 'PASS');
    assert.ok(!revisionSummary.failureCodes.some((code) => String(code).startsWith('CONTRIBUTION_EVIDENCE_')));
    assert.equal(revisionClient.calls.read, 1);
    assert.equal(revisionClient.calls.accept, 1);
    assert.equal(revisionSummary.activation.attempted, 1);
    assert.equal(revisionSummary.activation.activated, 1);
    assert.equal(revisionSummary.status, 'SUCCEEDED');

    const unknownCodeSeeded = seed('F5');
    const unknownCodeClient = makeLearningClient({
      document: endorseDocument(),
      contributionEvidence: { status: 200, json: {
        workId: 'work-1', formationId: 'formation-1', scenarioId: 'scenario-dvp-learning',
        planId: 'plan-round', planVersion: 7, ok: false, code: 'TOTALLY_UNKNOWN_CODE',
        roles: [{ roleId: 'clinical.medical', verdict: 'BLOCKED', code: 'TOTALLY_UNKNOWN_CODE' }],
      } },
    });
    const unknownCodeSummary = await runLearningRound({ project: unknownCodeSeeded.project, client: unknownCodeClient.client });
    assert.equal(unknownCodeClient.calls.accept, 0);
    assert.ok(unknownCodeSummary.failureCodes.includes('CONTRIBUTION_EVIDENCE_MISMATCH'));
    assert.ok(!unknownCodeSummary.failureCodes.includes('TOTALLY_UNKNOWN_CODE'));
    assert.ok(!JSON.stringify(unknownCodeSummary).includes('TOTALLY_UNKNOWN_CODE'));
    assert.equal(unknownCodeSummary.evidence.code, 'CONTRIBUTION_EVIDENCE_MISMATCH');
  });
});

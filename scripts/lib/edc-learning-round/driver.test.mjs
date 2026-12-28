import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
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
import { buildGoalText } from './goal.mjs';
import { ensureEdcBaseline } from './baseline.mjs';
import { classifyJudgments, parseClaimMarker } from './judgments.mjs';
import { buildAcceptanceSpec, activateCandidates } from './acceptance.mjs';
import { locateLearningDraft, prepareLearningOutput } from './resolve.mjs';
import { runProject } from './project.mjs';
import { readDiffSummary } from './artifacts.mjs';
import { candidateEvidenceDigest } from '../learning-acceptance/evidence-binder.mjs';
import { createClient } from './client.mjs';
import { mergeRoundSummary, summaryCollectionPath } from './summary.mjs';
import { runPool } from '../dvp-learning-round/limits.mjs';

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
const AUTHORITY_ARTIFACT = 'edc-authoritative-final';
const AUTHORITY_SHA = createHash('sha256').update(AUTHORITY_ARTIFACT).digest('hex');
// R3、存储流水 5、知识修订 2 三条独立轴（旧夹具把审定 R/流水写成 1 且缺父ID，导致验收伪通过/错版）。
const FINAL_RECEIPT_FIXTURE = {
  schemaVersion: 'final-receipt/v1',
  receiptId: 'rcpt-learning-edc-1',
  state: 'ACTIVE',
  terminalState: 'COMPLETE',
  receiptType: 'final',
  revision: 5,
  artifactId: 'artifact-learning-edc-1',
  parentReceiptId: 'audited-learning-edc-1',
  identity: { tenantId: 't-1', projectId: 'proj-1', artifactId: 'artifact-learning-edc-1', revision: 5 },
  eligibility: { state: 'ELIGIBLE' },
  producerRunId: 'run-lead',
  formationId: 'formation-1',
  reviewAttemptId: 'attempt-1',
  artifact: { path: 'authoritative-final.xml', sha256: AUTHORITY_SHA },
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
    parentReceiptId: 'audited-learning-edc-1',
    sha256: AUTHORITY_SHA,
    auditedSha256: AUTHORITY_SHA,
    verifiedArtifact: { artifactId: 'artifact-learning-edc-1', revision: 3, sha256: AUTHORITY_SHA },
    receipt: FINAL_RECEIPT_FIXTURE,
    currentRoundId: 'E1',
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
    contentDigest: AUTHORITY_SHA,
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
          verifiedArtifact: { artifactId: 'artifact-learning-edc-1', revision: 3, sha256: AUTHORITY_SHA },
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
  const dir = mkdtempSync(join(tmpdir(), 'edc-learning-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const fakeResponse = (status, body) => ({ status, text: async () => JSON.stringify(body) });

test('参数默认值、--build-round 缺省同 --round 与 appVersion 回落', () => {
  const args = parseArgs(['--round', 'E1']);
  assert.deepEqual(args, {
    registry: DEFAULT_REGISTRY,
    round: 'E1',
    buildRound: 'E1',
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
  assert.equal(args.timeoutMin, 300);
  assert.equal(args.tokenEnv, 'DSH_KNOWLEDGE_OPERATOR_TOKEN');
  const parsed = parseArgs([
    '--round', 'E2', '--build-round', 'E1', '--projects', 'a, b', '--limit', '1', '--concurrency', '3',
    '--control', 'http://127.0.0.1:4000/api/', '--knowledge', 'http://127.0.0.1:4001/',
    '--timeout-min', '5', '--app-version', '0.4.0', '--dry-run', '--token-env', 'ALT_TOKEN',
  ]);
  assert.equal(parsed.buildRound, 'E1');
  assert.deepEqual(parsed.projects, ['a', 'b']);
  assert.equal(parsed.limit, 1);
  assert.equal(parsed.concurrency, 3);
  assert.equal(parsed.control, 'http://127.0.0.1:4000/api');
  assert.equal(parsed.knowledge, 'http://127.0.0.1:4001');
  assert.equal(parsed.timeoutMin, 5);
  assert.equal(parsed.appVersion, '0.4.0');
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.tokenEnv, 'ALT_TOKEN');
  assert.equal(resolveAppVersion(undefined, {}), DEFAULT_APP_VERSION);
  assert.throws(() => parseArgs([]), /ARGUMENT_REQUIRED/);
  assert.throws(() => parseArgs(['--round', 'E1', '--build-round', 'bad/round']), /ARGUMENT_INVALID/);
  assert.throws(() => parseArgs(['--round', 'E1', '--unknown']), /ARGUMENT_UNKNOWN/);
});

test('学习轮目标文本含关键约束与绝对路径且不含 token', () => {
  const token = 'unit-fixture-credential-should-not-appear';
  const manualAlsPath = 'D:\\tmp\\p1\\workspace\\2-ALS\\manual.xls';
  const draftPath = 'D:\\tmp\\p1\\workspace\\learning\\E1\\draft.xml';
  const originalDraftPath = 'D:\\tmp\\p1\\workspace-edc\\4-EDC-BUILD\\edc-build\\draft.xml';
  const workspaceDir = 'D:\\tmp\\p1\\workspace';
  const outputDir = 'D:\\tmp\\p1\\workspace\\learning\\E1';
  const candidatesPath = join(outputDir, 'round-E1-candidates.json');
  const goal = buildGoalText({
    shortName: 'P1',
    roundId: 'E1',
    buildRound: 'E0',
    projectId: 'proj-1',
    manualAlsPath,
    draftPath,
    originalDraftPath,
    workspaceDir,
    outputDir,
    candidatesPath,
    topics: ['edc-build', 'als'],
  });
  for (const expected of [
    manualAlsPath,
    draftPath,
    originalDraftPath,
    workspaceDir,
    outputDir,
    candidatesPath,
    'roundId=E1',
    'buildRound=E0',
    'edc_build_als_normalize',
    `outDir: '${outputDir}'`,
    'edc_build_benchmark',
    'edc_build_als_diff',
    'edc_build_attribute_round',
    '三分账',
    '不少于 20 字',
    '为什么人工这样设计、什么条件下应这样设计、怎样验证',
    '不得照抄 OID、字段名与原文',
    'T2 子差异集',
    'learning/E1/round-E1-diff.t2.json',
    'edc_build_knowledge_capture',
    `directory 填 '${workspaceDir}'`,
    `directory: '${workspaceDir}'`,
    '不传 sourceCaseId、不传 roleId',
    '返回 ok 且 status 为 DELIVERED 才算沉淀成功',
    'runId 不用填，工具自动取本次 Run 的真实 runId',
    "scenario 填 'edc.distill'",
    'topics 从 edc-build 的 topic 集合里选',
    'round-E1-candidates.json',
    '```json',
    '"protocol":"clinical-role-judgment/1"',
    '"id":"clinical.qc"',
    '[ENDORSE]',
    '[CONCERN]',
    '[OBJECT]',
    'review-verdict.json',
    '不能替代',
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
  assert.ok(!goal.includes("runId: '<当前 Run 的 runId>'"), 'runId 参数不再让模型填写');
  assert.ok(!goal.includes('PENDING 个案'), '不再要求由平台预先开个案');
  assert.ok(!goal.includes('directory, attribution'), 'edc_build_attribute_round 的 directory 必须插值');
  assert.ok(!goal.includes(token));
  assert.ok(!/Bearer\s+\S/i.test(goal));
  assert.ok(!goal.includes('Authorization'));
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
  assert.equal(parseClaimMarker('[ENDORSE] k-1@2 可迁移').marker, 'ENDORSE');
  assert.equal(parseClaimMarker('无标记 claim'), null);
});

test('基线未注册时才调用 /templates/register，插件固定为 edc-build', async () => {
  await withTempDir(async (dir) => {
    const baselinePath = join(dir, 'manual.xls');
    const bytes = Buffer.from('synthetic-xls-bytes', 'utf8');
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
        return fakeResponse(200, { ok: true, result: { pluginId: 'edc-build', version: 1, sha256: digest } });
      },
    });
    const first = await ensureEdcBaseline({ client: clientMissing, baselinePath, sourceProject: 'SYN' });
    assert.equal(first.registered, true);
    assert.equal(first.sha256, digest);
    assert.equal(missingCalls.length, 2);
    assert.equal(missingCalls[0].url, 'http://kn/templates/by-sha');
    assert.deepEqual(JSON.parse(missingCalls[0].init.body), { pluginId: 'edc-build', sha256: digest });
    assert.equal(missingCalls[1].url, 'http://kn/templates/register');
    const registerBody = JSON.parse(missingCalls[1].init.body);
    assert.equal(registerBody.pluginId, 'edc-build');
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
        return fakeResponse(200, { ok: true, result: { template: { pluginId: 'edc-build', version: 1, sha256: digest } } });
      },
    });
    const second = await ensureEdcBaseline({ client: clientExisting, baselinePath, sourceProject: 'SYN' });
    assert.equal(second.registered, false);
    assert.equal(existingCalls.length, 1);
    assert.equal(existingCalls[0].url, 'http://kn/templates/by-sha');
  });
});

test('acceptance spec 的 claim 逐字等于候选内容里的 claim 且证据带路径', () => {
  const claims = ['人工在同类差异上先核对模板漂移，再判是否可迁移', '验证前必须用同页差异样例对照'];
  const content = { knowledgeId: 'k-1', revision: 2, title: '经验一', claims };
  const artifacts = {
    roundId: 'E1',
    buildRound: 'E0',
    projectId: 'proj-1',
    baselinePath: 'D:\\tmp\\p1\\workspace\\2-ALS\\manual.xls',
    generatedPath: 'D:\\tmp\\p1\\workspace\\learning\\E1\\draft.xml',
    reviewJudgmentPath: 'D:\\tmp\\p1\\workspace\\learning\\E1\\round-E1-review-judgment.json',
    diffManifestPath: 'D:\\tmp\\p1\\workspace\\learning\\E1\\round-E1-diff.json',
    attributionPath: 'D:\\tmp\\p1\\workspace\\learning\\E1\\round-E1-attribution.json',
    t2ManifestPath: 'D:\\tmp\\p1\\workspace\\learning\\E1\\round-E1-diff.t2.json',
  };
  const judgment = { knowledgeId: 'k-1', revision: 2, verdict: 'endorse', marker: 'ENDORSE', roleId: 'clinical.qc' };
  const { spec, evidence } = buildAcceptanceSpec({
    candidateContent: content,
    reviewRun: { runId: 'run-qc-1', workId: 'work-1', roleId: 'clinical.qc' },
    judgment,
    artifacts,
  });
  assert.equal(spec.suiteId.startsWith('accept.edc.distill.'), true);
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
  assert.equal(diffDocument.buildRound, 'E0');
  assert.equal(diffDocument.diffManifestPath, artifacts.diffManifestPath);
  assert.equal(diffDocument.t2ManifestPath, artifacts.t2ManifestPath);
});

test('AP17i：edc 驱动共享覆盖不足扣留受控码，真冲突/高风险不误判、非共享 AUTO 不变', async () => {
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
      artifacts: { roundId: 'E1', projectId: 'proj-1' },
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
      artifacts: { roundId: 'E1', projectId: 'proj-1' },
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
    const { readDiffSummary } = await import('./artifacts.mjs');
    const { readCandidateManifest, readAttributionTotals } = await import('../dvp-learning-round/candidates.mjs');
    const roundId = 'E1';
    const files = {
      candidates: [`round-${roundId}-candidates.json`, JSON.stringify([
        { knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm', method: '摘要' },
      ])],
      compare: [`round-${roundId}-diff.json`, JSON.stringify({ roundId, sections: {}, pages: [] })],
      attribution: [`round-${roundId}-attribution.json`, JSON.stringify({ totals: { t1: 1, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 } })],
    };
    const writeAll = () => { for (const [file, body] of Object.values(files)) writeFileSync(join(dir, file), body); };
    const readAll = () => ({
      candidateManifest: readCandidateManifest({ outputDir: dir, roundId }),
      compare: readDiffSummary({ outputDir: dir, roundId }),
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

test('只对 [ENDORSE] 标记的候选调用 edc-build 的 /acceptance/operator（含 concern 角色）', async () => {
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
  const manifestItems = [
    { knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' },
    { knowledgeId: 'k-2', revision: 1, title: '经验二', roleId: 'clinical.stats' },
  ];
  const results = await activateCandidates({
    client,
    endorse: judgment.endorse,
    manifestItems,
    reviewRun: { runId: 'run-qc-1', workId: 'work-1', roleId: 'clinical.qc', state: 'SUCCEEDED' },
    artifacts: { roundId: 'E1', projectId: 'proj-1' },
    formalInput: formalInputFixture(),
    fetchImpl: authorityFetchImpl(),
    token: 'unit-fixture-credential',
    env: authorityEnv(),
  });
  assert.ok(judgment.concern.some((item) => item.knowledgeId === 'k-3'));
  assert.equal(results.length, 2);
  assert.deepEqual(results.map((item) => item.knowledgeId), ['k-1', 'k-2']);
  assert.deepEqual(results.map((item) => item.outcome), ['ACTIVATED', 'ACTIVATED']);
  assert.deepEqual(calls.map((call) => call[0]), ['read', 'accept', 'read', 'accept']);
  assert.equal(calls[0][1].pluginId, 'edc-build');
  assert.equal(calls[1][1].pluginId, 'edc-build');
  assert.equal(calls[1][1].knowledgeId, 'k-1');
  assert.equal(calls[1][1].spec.checks[0].claim, '候选 claim 逐字');
  assert.equal(calls[3][1].knowledgeId, 'k-2');
  assert.equal(calls[3][1].evidence.documents['review-judgment.json'].verdict, 'concern');
  assert.equal(calls[3][1].evidence.documents['review-judgment.json'].endorsed, true);
});

test('定位生成轮草稿并把草稿复制进 workspace/learning/<round>', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    const draftDir = join(projectDir, 'workspace-edc', '4-EDC-BUILD', 'edc-build');
    mkdirSync(draftDir, { recursive: true });
    const draftPath = join(draftDir, 'draft.xml');
    writeFileSync(draftPath, '<workbook>draft</workbook>');
    const summaryPath = join(projectDir, 'workspace-edc', '4-EDC-BUILD', 'comparison', 'E0', 'build-round-summary.json');
    mkdirSync(join(summaryPath, '..'), { recursive: true });
    writeFileSync(summaryPath, JSON.stringify({ draft: { produced: true, path: draftPath } }));
    const located = locateLearningDraft({ projectDir, buildRound: 'E0' });
    assert.equal(located.exists, true);
    assert.equal(located.path, draftPath);
    assert.equal(located.source, 'build-summary');

    const workspaceDir = join(projectDir, 'workspace');
    const prepared = prepareLearningOutput({ workspaceDir, roundId: 'E1', draftPath });
    assert.equal(prepared.copiedDraftPath, join(workspaceDir, 'learning', 'E1', 'draft.xml'));
    assert.equal(readFileSync(prepared.copiedDraftPath, 'utf8'), '<workbook>draft</workbook>');
    assert.equal(existsSync(draftPath), true);

    const fallback = locateLearningDraft({ projectDir, buildRound: 'E9' });
    assert.equal(fallback.exists, false);
    assert.equal(fallback.path, null);
    assert.equal(fallback.source, null);
  });
});

test('学习轮草稿只认本轮 buildRound：旧轮文件不回退，本轮文件名可识别', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    const draftDir = join(projectDir, 'workspace-edc', '4-EDC-BUILD', 'edc-build');
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, 'E0-draft.xml'), '<workbook>old</workbook>');
    const missing = locateLearningDraft({ projectDir, buildRound: 'E1' });
    assert.equal(missing.exists, false);
    assert.equal(missing.path, null);
    const roundDraft = join(draftDir, 'E1-draft.xml');
    writeFileSync(roundDraft, '<workbook>current</workbook>');
    const found = locateLearningDraft({ projectDir, buildRound: 'E1' });
    assert.equal(found.exists, true);
    assert.equal(found.path, roundDraft);
    assert.equal(found.source, 'round-xml');
  });
});

test('dry-run 只打印步骤与目标文本，不调用 fetch、不复制文件', async () => {
  await withTempDir(async (dir) => {
    const projectDir = join(dir, 'P1');
    mkdirSync(join(projectDir, 'workspace', '1-Protocal'), { recursive: true });
    mkdirSync(join(projectDir, 'workspace', '3-CRF'), { recursive: true });
    mkdirSync(join(projectDir, 'workspace', '2-ALS'), { recursive: true });
    writeFileSync(join(projectDir, 'workspace', '2-ALS', 'manual.xls'), 'manual-als');
    const draftDir = join(projectDir, 'workspace-edc', '4-EDC-BUILD', 'edc-build');
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(join(draftDir, 'draft.xml'), '<workbook/>');
    let fetchCalls = 0;
    const client = createClient({
      controlBase: 'http://ctl/api',
      knowledgeBase: 'http://kn',
      token: 'unit-fixture-credential',
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error('dry-run 不应调用 fetch');
      },
    });
    const logs = [];
    const result = await runProject({
      ctx: {
        root: dir,
        roundId: 'E1',
        buildRound: 'E1',
        timeoutMin: 300,
        dryRun: true,
        client,
        pollIntervalMs: 0,
        log: (line) => logs.push(line),
      },
      project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
    });
    assert.equal(result.dryRun, true);
    assert.equal(result.buildRound, 'E1');
    assert.equal(fetchCalls, 0);
    const outputDir = join(projectDir, 'workspace', 'learning', 'E1');
    assert.equal(existsSync(outputDir), false);
    const output = logs.join('\n');
    assert.ok(output.includes(outputDir));
    assert.ok(output.includes(`scenarioId='edc.distill'`));
    assert.ok(output.includes('edc_build_knowledge_capture'));
    assert.ok(output.includes('edc_build_attribute_round'));
    assert.ok(output.includes('不传 sourceCaseId、不传 roleId'));
    assert.ok(output.includes('[ENDORSE]'));
    assert.ok(!/Bearer\s+\S|unit-fixture-credential/i.test(output));
  });
});

function seedEdcLearningProject(dir, {
  shortName = 'P1', roundId = 'E1', buildRound = 'E1', omitRoundMaterial = null, invalidRoundMaterial = null,
} = {}) {
  const projectDir = join(dir, shortName);
  mkdirSync(join(projectDir, 'workspace', '2-ALS'), { recursive: true });
  writeFileSync(join(projectDir, 'workspace', '2-ALS', 'manual.xls'), 'manual-als');
  const draftDir = join(projectDir, 'workspace-edc', '4-EDC-BUILD', 'edc-build');
  mkdirSync(draftDir, { recursive: true });
  writeFileSync(join(draftDir, `${buildRound}-draft.xml`), '<workbook/>');
  writeFileSync(join(projectDir, 'workspace', 'authoritative-final.xml'), AUTHORITY_ARTIFACT);
  const outputDir = join(projectDir, 'workspace', 'learning', roundId);
  mkdirSync(outputDir, { recursive: true });
  if (omitRoundMaterial !== 'diff') {
    writeFileSync(join(outputDir, `round-${roundId}-diff.json`),
      invalidRoundMaterial === 'diff' ? '{bad' : JSON.stringify({ roundId, sections: {}, pages: [] }));
  }
  if (omitRoundMaterial !== 'attribution') {
    writeFileSync(join(outputDir, `round-${roundId}-attribution.json`), invalidRoundMaterial === 'attribution' ? '{bad' : JSON.stringify({
      totals: { t1: 0, t2: 0, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 },
    }));
  }
  return {
    projectDir,
    outputDir,
    draftDir,
    project: { dir: shortName, shortName, projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
  };
}

function makeEdcLearningClient({ runState = 'SUCCEEDED', document, claims = ['候选 claim'] } = {}) {
  const calls = { read: 0, accept: 0, acceptInputs: [] };
  const view = {
    steps: [
      { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'DONE', runId: 'run-lead' },
      { stepId: 'review', roleId: 'clinical.qc', state: 'DONE', runId: 'run-qc' },
    ],
  };
  const client = {
    templateBySha: async () => ({ status: 200, json: { ok: true, result: { template: { sha256: 'x' } } } }),
    registerTemplate: async () => { throw new Error('不应注册'); },
    createWork: async () => ({ status: 201, json: { workId: 'work-1' } }),
    startFormation: async () => ({ status: 201, json: { ok: true } }),
    getFormation: async () => ({ status: 200, json: view }),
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
      return { status: 200, json: { result: { outcome: 'ACTIVATED' } } };
    },
  };
  return { client, calls };
}

const edcEndorseDocument = {
  protocol: 'clinical-role-judgment/1',
  roles: [{
    id: 'clinical.qc',
    version: '1',
    verdict: 'endorse',
    claims: [{ claim: '[ENDORSE] k-1@2 可迁移' }],
  }],
};

const edcConcernDocument = {
  protocol: 'clinical-role-judgment/1',
  roles: [{
    id: 'clinical.qc',
    version: '1',
    verdict: 'concern',
    claims: [{ claim: '[CONCERN] k-1@2 有疑虑不激活' }],
  }],
};

function writeEdcCandidates(outputDir, roundId, items) {
  writeFileSync(join(outputDir, `round-${roundId}-candidates.json`), JSON.stringify(items));
}

async function runEdcLearningRound({ project, client, roundId = 'E1', buildRound = 'E1' }) {
  return runProject({
    ctx: {
      root: project.projectDir,
      roundId,
      buildRound,
      timeoutMin: 1,
      pollIntervalMs: 1,
      topics: ['edc-build'],
      client,
      token: 'unit-fixture-credential',
      env: authorityEnv(),
      fetchImpl: authorityFetchImpl(),
      // 测试替身：生产未注入端口时证据门明确 BLOCKED，不以测试替身替代真实接线。
      trustedEvidencePort: makeTrustedPort({ receiptId: FINAL_RECEIPT_FIXTURE.receiptId }),
      log: () => {},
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
        evidence: ['round-E1-candidates.json'],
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
    const missing = seedEdcLearningProject(dir);
    writeEdcCandidates(missing.outputDir, 'E1', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const missingClient = makeEdcLearningClient({ document: null });
    const missingSummary = await runEdcLearningRound({ project: missing.project, client: missingClient.client });
    assert.equal(missingClient.calls.accept, 0);
    assert.ok(missingSummary.failureCodes.includes('JUDGMENT_MISSING'));
    const missingDetail = missingSummary.failureDetails.find((item) => item.code === 'JUDGMENT_MISSING');
    assert.ok(missingDetail && missingDetail.message.includes('最终回复缺少 clinical-role-judgment/1 JSON 块（写文件不算）'));

    const wrongRole = seedEdcLearningProject(dir, { shortName: 'P2' });
    writeEdcCandidates(wrongRole.outputDir, 'E1', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const versionedDocument = {
      protocol: 'clinical-role-judgment/1',
      roles: [{ id: 'clinical.qc@1.0.0', verdict: 'endorse', claims: [{ claim: '[ENDORSE] k-1@2 可迁移' }] }],
    };
    const wrongRoleClient = makeEdcLearningClient({ document: versionedDocument });
    const wrongRoleSummary = await runEdcLearningRound({ project: wrongRole.project, client: wrongRoleClient.client });
    assert.equal(wrongRoleClient.calls.accept, 0);
    assert.ok(wrongRoleSummary.failureCodes.includes('REVIEWER_ROLE_MISSING'));
    const roleDetail = wrongRoleSummary.failureDetails.find((item) => item.code === 'REVIEWER_ROLE_MISSING');
    assert.ok(roleDetail && roleDetail.message.includes('最终回复缺少 clinical-role-judgment/1 JSON 块（写文件不算）'));
    assert.ok(roleDetail.message.includes('clinical.qc'));
  });
});

test('评审未成功结束、候选不在 manifest、没有 endorse 判断时都不调用激活接口；正常情形调用一次', async () => {
  await withTempDir(async (dir) => {
    const failedReview = seedEdcLearningProject(dir);
    writeEdcCandidates(failedReview.outputDir, 'E1', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const failedClient = makeEdcLearningClient({ runState: 'FAILED', document: edcEndorseDocument });
    const failedSummary = await runEdcLearningRound({ project: failedReview.project, client: failedClient.client });
    assert.equal(failedClient.calls.accept, 0);
    assert.equal(failedClient.calls.read, 0);
    assert.equal(failedSummary.activation.attempted, 0);
    assert.ok(failedSummary.failureCodes.includes('REVIEW_RUN_NOT_SUCCEEDED'));

    const missingManifest = seedEdcLearningProject(dir, { shortName: 'P2' });
    writeEdcCandidates(missingManifest.outputDir, 'E1', []);
    const manifestClient = makeEdcLearningClient({ document: edcEndorseDocument });
    const manifestSummary = await runEdcLearningRound({ project: missingManifest.project, client: manifestClient.client });
    assert.equal(manifestClient.calls.accept, 0);
    assert.equal(manifestSummary.activation.results[0].outcome, 'MANIFEST_ITEM_MISSING');
    assert.ok(manifestSummary.failureCodes.includes('ACTIVATION_MANIFEST_ITEM_MISSING'));

    const noEndorse = seedEdcLearningProject(dir, { shortName: 'P3' });
    writeEdcCandidates(noEndorse.outputDir, 'E1', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const noEndorseClient = makeEdcLearningClient({ document: edcConcernDocument });
    const noEndorseSummary = await runEdcLearningRound({ project: noEndorse.project, client: noEndorseClient.client });
    assert.equal(noEndorseClient.calls.accept, 0);
    assert.equal(noEndorseSummary.activation.attempted, 0);

    const normal = seedEdcLearningProject(dir, { shortName: 'P4' });
    writeEdcCandidates(normal.outputDir, 'E1', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const normalClient = makeEdcLearningClient({ document: edcEndorseDocument });
    const normalSummary = await runEdcLearningRound({ project: normal.project, client: normalClient.client });
    assert.equal(normalClient.calls.accept, 1);
    // 正式链开态：证据门与激活各读一次候选内容。
    assert.equal(normalClient.calls.read, 2);
    assert.equal(normalSummary.activation.activated, 1);
    assert.equal(normalClient.calls.acceptInputs[0].evidence.documents['review-judgment.json'].verdict, 'endorse');
    assert.equal(normalClient.calls.acceptInputs[0].evidence.documents['review-judgment.json'].endorsed, true);

    const missingCompare = seedEdcLearningProject(dir, { shortName: 'P5', omitRoundMaterial: 'diff' });
    writeEdcCandidates(missingCompare.outputDir, 'E1', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const missingCompareClient = makeEdcLearningClient({ document: edcEndorseDocument });
    const missingCompareSummary = await runEdcLearningRound({ project: missingCompare.project, client: missingCompareClient.client });
    assert.equal(missingCompareClient.calls.accept, 0);
    assert.equal(missingCompareClient.calls.read, 0);
    assert.equal(missingCompareSummary.activation.attempted, 0);
    assert.equal(missingCompareSummary.status, 'PARTIAL');
    assert.ok(missingCompareSummary.failureCodes.includes('DIFF_MANIFEST_MISSING'));

    const invalidAttribution = seedEdcLearningProject(dir, { shortName: 'P6', invalidRoundMaterial: 'attribution' });
    writeEdcCandidates(invalidAttribution.outputDir, 'E1', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const invalidAttributionClient = makeEdcLearningClient({ document: edcEndorseDocument });
    const invalidAttributionSummary = await runEdcLearningRound({ project: invalidAttribution.project, client: invalidAttributionClient.client });
    assert.equal(invalidAttributionClient.calls.accept, 0);
    assert.equal(invalidAttributionClient.calls.read, 0);
    assert.equal(invalidAttributionSummary.activation.attempted, 0);
    assert.equal(invalidAttributionSummary.status, 'PARTIAL');
    assert.ok(invalidAttributionSummary.failureCodes.includes('ATTRIBUTION_INVALID'));
  });
});

test('队形步骤 FAILED 时立即结束等待并记 FORMATION_FAILED，不再超时空等', async () => {
  await withTempDir(async (dir) => {
    const seeded = seedEdcLearningProject(dir);
    const { client } = makeEdcLearningClient({ document: edcEndorseDocument });
    let polls = 0;
    const failedView = {
      steps: [
        { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'FAILED', runId: 'run-lead', lastReason: '蒸馏失败' },
        { stepId: 'review', roleId: 'clinical.qc', state: 'PENDING', runId: null, lastReason: null },
      ],
    };
    client.getFormation = async () => { polls += 1; return { status: 200, json: failedView }; };
    const summary = await runEdcLearningRound({ project: seeded.project, client });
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
    const good = seedEdcLearningProject(dir, { shortName: 'P1' });
    writeEdcCandidates(good.outputDir, 'E1', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const goodClient = makeEdcLearningClient({ document: edcEndorseDocument });
    const broken = { dir: 'Broken', shortName: 'Broken', projectId: 'proj-2', workspaceId: 'ws-2', projectDir: join(dir, 'Broken') };
    const summaries = await runPool([good.project, broken], 2, (project) => runEdcLearningRound({
      project,
      client: goodClient.client,
    }));
    assert.equal(summaries[0].status, 'SUCCEEDED');
    assert.equal(summaries[1].status, 'FAILED');
    assert.ok(summaries[1].failureCodes.includes('ALS_NOT_FOUND'));
    const path = mergeRoundSummary({ root: dir, roundId: 'E1', summaries });
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(stored.projects.map((item) => item.project), ['Broken', 'P1']);
    assert.equal(stored.projects.find((item) => item.project === 'P1').activation.activated, 1);
  });
});

test('复用输出目录时轮前清理旧摘要，建工作前已不存在且其它产物保留', async () => {
  await withTempDir(async (dir) => {
    const seeded = seedEdcLearningProject(dir, { shortName: 'P1' });
    const staleSummaryPath = join(seeded.outputDir, 'learning-round-summary.json');
    writeFileSync(staleSummaryPath, JSON.stringify({ stale: true }), 'utf8');
    writeEdcCandidates(seeded.outputDir, 'E1', []);
    let summaryMissingAtCreateWork = false;
    const built = makeEdcLearningClient({ document: edcConcernDocument });
    const client = {
      ...built.client,
      createWork: async () => {
        summaryMissingAtCreateWork = !existsSync(staleSummaryPath);
        return { status: 201, json: { workId: 'work-1' } };
      },
    };
    await runEdcLearningRound({ project: seeded.project, client });
    assert.equal(summaryMissingAtCreateWork, true);
    assert.equal(existsSync(join(seeded.outputDir, 'E1-draft.xml')), true);
    const stored = JSON.parse(readFileSync(staleSummaryPath, 'utf8'));
    assert.equal(stored.stale, undefined);
    assert.equal(stored.roundId, 'E1');
  });
});

test('学习轮汇总按项目合并追加到 edc-learning-round-<轮> 文件', async () => {
  await withTempDir(async (dir) => {
    const path = summaryCollectionPath({ root: dir, roundId: 'E1' });
    assert.equal(path, join(dir, '.runtime', 'train-20261218', 'SUMMARY', 'edc-learning-round-E1-summary.json'));
    mergeRoundSummary({
      root: dir,
      roundId: 'E1',
      summaries: [{ project: 'P2', status: 'SUCCEEDED' }, { project: 'P1', status: 'PARTIAL' }],
    });
    mergeRoundSummary({
      root: dir,
      roundId: 'E1',
      summaries: [{ project: 'P1', status: 'SUCCEEDED', workId: 'w-1' }],
    });
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(stored.projects.map((item) => item.project), ['P1', 'P2']);
    assert.equal(stored.projects[0].status, 'SUCCEEDED');
    assert.equal(stored.projects[0].workId, 'w-1');
  });
});

test('AP14/CR03：edc 成功报告带完整去重 evidenceIds', async () => {
  await withTempDir(async (dir) => {
    const seeded = seedEdcLearningProject(dir, { shortName: 'P1' });
    writeEdcCandidates(seeded.outputDir, 'E1', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    const { client } = makeEdcLearningClient({ document: edcEndorseDocument });
    const summary = await runEdcLearningRound({ project: seeded.project, client });
    assert.equal(summary.activation.results[0].outcome, 'ACTIVATED');
    assert.equal(summary.activation.results[0].evidence.evidenceId, 'decision:run-qc:k-1:r2');
    assert.deepEqual(summary.activation.results[0].evidence.evidenceIds, ['decision:run-qc:k-1:r2', 'decision:run-qc:k-1:r2:b']);
  });
});

test('PROD02 对照 manifest 读取：既有空轮与显式统计通过，数组 sections、坏 differingTotal、未知非空拒为 INVALID', async () => {
  await withTempDir(async (dir) => {
    const write = (value) => writeFileSync(join(dir, 'round-E1-diff.json'), JSON.stringify(value));
    const missing = readDiffSummary({ outputDir: join(dir, 'none'), roundId: 'E1' });
    assert.equal(missing.error, 'DIFF_MANIFEST_MISSING');

    write({ roundId: 'E1', sections: {}, pages: [] });
    const empty = readDiffSummary({ outputDir: dir, roundId: 'E1' });
    assert.equal(empty.error, null);
    assert.deepEqual(empty.summary.sections, {});
    assert.equal(empty.summary.differingTotal, null);

    write({ roundId: 'E1', sections: {}, differingTotal: 0 });
    const explicitZero = readDiffSummary({ outputDir: dir, roundId: 'E1' });
    assert.equal(explicitZero.error, null);
    assert.equal(explicitZero.summary.differingTotal, 0);

    write({ roundId: 'E1', sections: { sheet1: { differing: 2 } }, differingTotal: 2 });
    const counted = readDiffSummary({ outputDir: dir, roundId: 'E1' });
    assert.equal(counted.error, null);
    assert.deepEqual(counted.summary.sections, { sheet1: { differing: 2 } });
    assert.equal(counted.summary.differingTotal, 2);

    const invalidCases = [
      [],
      {},
      { roundId: 'E1' },
      { roundId: 'E1', pages: [] },
      { roundId: 'E1', sections: [] },
      { roundId: 'E1', sections: 'x' },
      { roundId: 'E1', sections: null, pages: [] },
      { roundId: 'E1', differingTotal: '2' },
      { roundId: 'E1', differingTotal: -1 },
      { roundId: 'E1', differingTotal: 1.5 },
      { roundId: 'E1', differingTotal: null },
      { roundId: 'E1', sections: { sheet1: {} } },
      { roundId: 'E1', sections: { sheet1: {} }, pages: [] },
      { roundId: 'E1', sections: {}, pages: [{ page: 1 }] },
      { roundId: 'E1', sections: {}, pages: {} },
    ];
    for (const value of invalidCases) {
      write(value);
      const result = readDiffSummary({ outputDir: dir, roundId: 'E1' });
      assert.equal(result.error, 'DIFF_MANIFEST_INVALID', JSON.stringify(value));
      assert.equal(result.summary, null, JSON.stringify(value));
    }
  });
});

test('PROD02 缺 differingTotal 的非空对照轮判 INVALID，整轮 PARTIAL 且不调用激活', async () => {
  await withTempDir(async (dir) => {
    const seeded = seedEdcLearningProject(dir, { shortName: 'P7' });
    writeEdcCandidates(seeded.outputDir, 'E1', [{ knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' }]);
    writeFileSync(join(seeded.outputDir, 'round-E1-diff.json'), JSON.stringify({
      roundId: 'E1', sections: { sheet1: { differing: 2 } }, pages: [],
    }));
    const built = makeEdcLearningClient({ document: edcEndorseDocument });
    const summary = await runEdcLearningRound({ project: seeded.project, client: built.client });
    assert.equal(built.calls.accept, 0);
    assert.equal(built.calls.read, 0);
    assert.equal(summary.activation.attempted, 0);
    assert.equal(summary.status, 'PARTIAL');
    assert.ok(summary.failureCodes.includes('DIFF_MANIFEST_INVALID'));
  });
});

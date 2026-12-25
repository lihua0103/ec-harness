// ============================================================================
// scripts/tests/learning-formal-isolation.test.mjs — EL-02/EL-05 D5 定点自检（非 PG）：
// SCORING_RECEIPT_AUTHORITY 两态 × DVP/EDC 双入口，真实请求顺序断言：
//  - 关态：仅诊断、零正式 POST（不登记模板/不建工作/不发队形/不激活），读库撤回仍拒；
//  - 开态：缺证/过期/独立 QC 封存缺失/回执撤回/非终态/实时撤回均拒且零激活 POST；
//    正向经控制面消费复验（消费 run = 评审 run，非 lead 自授）+ 摘要 + 上下文核验后才激活。
// ============================================================================
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '../lib/dvp-learning-round/client.mjs';
import { runProject as runDvpProject } from '../lib/dvp-learning-round/project.mjs';
import { runProject as runEdcProject } from '../lib/edc-learning-round/project.mjs';
import { activateCandidates as dvpActivateCandidates } from '../lib/dvp-learning-round/acceptance.mjs';
import { activateCandidates as edcActivateCandidates } from '../lib/edc-learning-round/acceptance.mjs';
import { loadEntryFormalInput } from '../lib/learning-acceptance/verify-evidence.mjs';

const FINAL_ARTIFACT = 'authoritative-learning-final';
const SHA256 = createHash('sha256').update(FINAL_ARTIFACT).digest('hex');
const FORMAL_POST_PATHS = ['/works', '/works/work-1/formation', '/acceptance/operator', '/review/candidates/accept', '/templates/register'];

function receiptOf(kind, overrides = {}) {
  const artifactId = `artifact-${kind}-1`;
  const base = {
    schemaVersion: 'final-receipt/v1',
    receiptId: `rcpt-${kind}-1`,
    state: 'ACTIVE',
    terminalState: 'COMPLETE',
    receiptType: 'final',
    revision: 1,
    artifactId,
    parentReceiptId: `audited-${kind}-1`,
    identity: { tenantId: 't-1', projectId: 'proj-1', artifactId, revision: 1 },
    eligibility: { state: 'ELIGIBLE' },
    producerRunId: 'run-lead',
    formationId: 'formation-1',
    reviewAttemptId: 'attempt-1',
    artifact: {
      path: kind === 'dvp' ? '4-DVP/authoritative-final.xlsx' : 'authoritative-final.xml',
      sha256: SHA256,
    },
    consumer: { consumerRunId: null, purpose: 'learning', authorized: false },
  };
  return { ...base, ...overrides };
}

/** 记录真实请求顺序的受控传输：不访问网络，按路径返回固定夹具。 */
function patternOf({ knowledgeId = 'k-1', revision = 2, evidenceId = 'decision:run-qc:k-1:r2', digest = SHA256, overrides = {} } = {}) {
  return {
    schemaVersion: 'experience-pattern/v1',
    patternId: 'pat:' + knowledgeId + ':r' + revision,
    revision,
    sourceCaseIds: ['case-1'],
    scope: { orgId: 'org-1', regionId: 'region-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['clinical.dm'] },
    riskLevel: 'LOW',
    condition: { edc: 'edc-1' },
    why: 'why-1',
    how: 'how-1',
    counterexamples: ['反例-1'],
    invalidWhen: ['失效条件-1'],
    validFrom: '2026-12-01T00:00:00Z',
    expiresAt: '2027-12-01T00:00:00Z',
    evidenceRefs: [{ evidenceId, digest }],
    conflictsWith: [],
    correctionMapping: { field: 'field-1', from: 'a', to: 'b', reasonCode: 'APPLICABLE', evidenceRef: evidenceId },
    validationStrategy: 'suite-default',
    limitations: ['limitation-1'],
    syntheticCases: [{ input: 'in-1', expected: 'out-1' }],
    status: 'CANDIDATE',
    ...overrides,
  };
}

function makeTransport({ receipt, verdict = { authorized: true }, revokedHistory = [], includeVerified = true } = {}) {
  const requests = [];
  const respond = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const method = init.method ?? 'GET';
    requests.push({
      method,
      path: parsed.pathname,
      searchParams: Object.fromEntries(parsed.searchParams.entries()),
      headers: { ...(init.headers ?? {}) },
      redirect: init.redirect ?? null,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
    });
    const route = parsed.pathname.startsWith('/api/') ? parsed.pathname.slice(4) : parsed.pathname;
    if (route === '/templates/by-sha') return respond(200, { ok: true, result: { template: { sha256: 'present' } } });
    if (route === '/works' && method === 'POST') return respond(201, { workId: 'work-1' });
    if (route === '/works/work-1/formation' && method === 'POST') return respond(201, { ok: true });
    if (route === '/works/work-1/formation' && method === 'GET') {
      return respond(200, {
        steps: [
          { stepId: 'lead', roleId: 'clinical.dm-programmer', state: 'DONE', runId: 'run-lead' },
          { stepId: 'review', roleId: 'clinical.qc', state: 'DONE', runId: 'run-qc' },
        ],
      });
    }
    if (route === '/runs/run-qc') return respond(200, { snapshot: { state: 'SUCCEEDED' } });
    if (route === '/runs/run-qc/clinical-judgments') {
      return respond(200, {
        document: {
          protocol: 'clinical-role-judgment/1',
          roles: [{ id: 'clinical.qc', version: '1', verdict: 'endorse', claims: [{ claim: '[ENDORSE] k-1@2 可迁移' }] }],
        },
      });
    }
    if (route === '/knowledge/read') {
      return respond(200, {
        result: {
          knowledgeId: 'k-1',
          revision: 2,
          claims: ['候选 claim'],
          state: 'CANDIDATE',
          riskLevel: 'LOW',
          counterexamples: ['反例'],
          invalidWhen: ['失效条件'],
          topic: 'topic-1',
          pattern: patternOf({ evidenceId: 'decision:run-qc:k-1:r2', digest: SHA256 }),
        },
      });
    }
    if (route === '/acceptance/operator') return respond(200, { result: { outcome: 'ACTIVATED' } });
    if (route === '/review/candidates/accept') return respond(200, { result: { lifecycle: 'ACTIVE' } });
    if (route === '/knowledge/feedback/activation-context') {
      if ((init.headers ?? {}).Authorization !== 'Bearer unit-fixture-credential') {
        return respond(401, { ok: false, error: 'KNOWLEDGE_AUTH_REQUIRED' });
      }
      return respond(200, {
        result: {
          knowledgeId: parsed.searchParams.get('knowledgeId'),
          runId: parsed.searchParams.get('runId'),
          revokedHistory,
          activePatterns: [],
        },
      });
    }
    if (route === '/delivery/final-receipts/consume') {
      const consumerRunId = parsed.searchParams.get('consumerRunId');
      const body = {
        receipt,
        verdict: { consumerRunId, ...verdict },
      };
      if (includeVerified) {
        body.verifiedArtifact = {
          artifactId: receipt.identity.artifactId,
          revision: receipt.identity.revision,
          sha256: receipt.artifact.sha256,
        };
      }
      return respond(200, body);
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };
  return { requests, fetchImpl };
}

function seedDvp(dir) {
  const projectDir = join(dir, 'P1');
  mkdirSync(join(projectDir, 'baseline', '4-Data Validation Plan'), { recursive: true });
  writeFileSync(join(projectDir, 'baseline', '4-Data Validation Plan', 'manual.xlsx'), 'baseline-bytes');
  mkdirSync(join(projectDir, 'workspace', '4-DVP'), { recursive: true });
  writeFileSync(join(projectDir, 'workspace', '4-DVP', 'P1_DVP_R3_TemplateMatched.xlsx'), 'generated');
  writeFileSync(join(projectDir, 'workspace', '4-DVP', 'authoritative-final.xlsx'), FINAL_ARTIFACT);
  const outputDir = join(projectDir, 'workspace', 'learning', 'R3');
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'round-R3-candidates.json'), JSON.stringify([
    { knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' },
  ]));
  return {
    projectDir,
    outputDir,
    roundId: 'R3',
    project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
  };
}

function seedEdc(dir) {
  const projectDir = join(dir, 'P1');
  mkdirSync(join(projectDir, 'workspace', '2-ALS'), { recursive: true });
  writeFileSync(join(projectDir, 'workspace', '2-ALS', 'manual.xls'), 'manual-als');
  mkdirSync(join(projectDir, 'workspace-edc', '4-EDC-BUILD', 'edc-build'), { recursive: true });
  writeFileSync(join(projectDir, 'workspace-edc', '4-EDC-BUILD', 'edc-build', 'E1-draft.xml'), '<workbook/>');
  writeFileSync(join(projectDir, 'workspace', 'authoritative-final.xml'), FINAL_ARTIFACT);
  const outputDir = join(projectDir, 'workspace', 'learning', 'E1');
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'round-E1-candidates.json'), JSON.stringify([
    { knowledgeId: 'k-1', revision: 2, title: '经验一', roleId: 'clinical.dm' },
  ]));
  return {
    projectDir,
    outputDir,
    roundId: 'E1',
    project: { dir: 'P1', shortName: 'P1', projectId: 'proj-1', workspaceId: 'ws-1', projectDir },
  };
}

async function runEntry(kind, { switchOn, transport }) {
  const dir = mkdtempSync(join(tmpdir(), `learning-formal-${kind}-`));
  try {
    const seeded = kind === 'dvp' ? seedDvp(dir) : seedEdc(dir);
    const client = createClient({
      controlBase: 'http://control.test/api',
      knowledgeBase: 'http://knowledge.test',
      token: 'unit-fixture-credential',
      reviewCredentials: null,
      fetchImpl: transport.fetchImpl,
    });
    const env = {
      DSH_CONTROL_BASE: 'http://control.test/api',
      DSH_KNOWLEDGE_BASE: 'http://knowledge.test',
      DSH_EXPECTED_DIGEST: SHA256,
      DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential',
      ...(switchOn ? { SCORING_RECEIPT_AUTHORITY: '1' } : {}),
    };
    const summary = await (kind === 'dvp' ? runDvpProject : runEdcProject)({
      ctx: {
        root: seeded.projectDir,
        roundId: seeded.roundId,
        buildRound: seeded.roundId,
        timeoutMin: 1,
        pollIntervalMs: 1,
        topics: [],
        client,
        token: 'unit-fixture-credential',
        env,
        fetchImpl: transport.fetchImpl,
        log: () => {},
      },
      project: seeded.project,
    });
    const summaryPath = join(seeded.outputDir, 'learning-round-summary.json');
    const summaryOnDisk = existsSync(summaryPath) ? JSON.parse(readFileSync(summaryPath, 'utf8')) : null;
    return { summary, summaryOnDisk };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const formalPostsOf = (requests) => requests.filter((request) => request.method === 'POST'
  && FORMAL_POST_PATHS.some((path) => request.path === path || request.path === `/api${path}`
    || (path === '/works/work-1/formation' && request.path.startsWith('/api/works/') && request.path.endsWith('/formation'))));

test('关态：DVP/EDC 双入口仅诊断、零正式 POST，不建工作/不发队形/不激活', async () => {
  for (const kind of ['dvp', 'edc']) {
    const transport = makeTransport({ receipt: receiptOf(kind) });
    const { summary, summaryOnDisk } = await runEntry(kind, { switchOn: false, transport });
    assert.equal(transport.requests.length, 0, `${kind} 关态不得发任何请求`);
    assert.equal(formalPostsOf(transport.requests).length, 0, `${kind} 关态零正式 POST`);
    assert.equal(summary.status, 'PARTIAL', kind);
    assert.ok(summary.failureCodes.includes('SCORING_RECEIPT_AUTHORITY_DISABLED'), kind);
    assert.equal(summary.activation.attempted, 0, kind);
    assert.equal(summary.activation.activated, 0, kind);
    assert.equal(summary.diagnostic?.mode, 'diagnostic', kind);
    assert.equal(summary.diagnostic?.code, 'SCORING_RECEIPT_AUTHORITY_DISABLED', kind);
    assert.equal(summaryOnDisk?.diagnostic?.code, 'SCORING_RECEIPT_AUTHORITY_DISABLED', kind);
  }
});

test('关态：loadEntryFormalInput 返回 diagnostic 且不触发 guard/控制面请求', async () => {
  const result = await loadEntryFormalInput({
    guardLearningFormalInput: () => { throw new Error('关态不应调用 guard'); },
    locations: {},
    roundId: 'R1',
    runId: 'run-qc',
    env: {},
  });
  assert.equal(result.mode, 'diagnostic');
  assert.equal(result.code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
});

test('关态激活门：零正式 POST，撤回与上下文不可用仍拒绝（DVP/EDC）', async () => {
  const endorse = [{ knowledgeId: 'k-1', revision: 2, marker: 'ENDORSE', verdict: 'endorse' }];
  for (const [kind, activate] of [['dvp', dvpActivateCandidates], ['edc', edcActivateCandidates]]) {
    let acceptCalls = 0;
    const client = {
      readKnowledge: async () => { throw new Error('关态不应读取候选内容'); },
      acceptOperator: async () => { acceptCalls += 1; return { status: 200, json: { result: { outcome: 'ACTIVATED' } } }; },
    };
    const base = {
      client,
      endorse,
      manifestItems: [{ knowledgeId: 'k-1', revision: 2, title: 't', roleId: 'r' }],
      reviewRun: { runId: 'run-qc', workId: 'work-1', roleId: 'clinical.qc', state: 'SUCCEEDED' },
      artifacts: { roundId: 'R1', projectId: 'proj-1' },
    };
    const contextFetch = (revokedHistory = []) => async (url) => {
      const parsed = new URL(String(url));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          result: {
            knowledgeId: parsed.searchParams.get('knowledgeId'),
            runId: parsed.searchParams.get('runId'),
            revokedHistory,
            activePatterns: [],
          },
        }),
      };
    };
    const healthy = await activate({
      ...base,
      env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' },
      fetchImpl: contextFetch(),
    });
    assert.equal(healthy[0].outcome, 'NOT_ACTIVATED', kind);
    assert.equal(healthy[0].code, 'SCORING_RECEIPT_AUTHORITY_DISABLED', kind);
    assert.equal(acceptCalls, 0, kind);

    const revoked = await activate({
      ...base,
      env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' },
      fetchImpl: contextFetch([{ knowledgeId: 'k-1', revision: 2, state: 'REVOKED', auditSequence: 5, withdrawnAt: '2026-12-22T00:01:00.000Z' }]),
    });
    assert.equal(revoked[0].outcome, 'NOT_ACTIVATED', kind);
    assert.equal(revoked[0].code, 'ACCEPTANCE_RECORD_REVOKED', kind);
    assert.equal(acceptCalls, 0, kind);

    const noSource = await activate({ ...base, env: {} });
    assert.equal(noSource[0].outcome, 'NOT_ACTIVATED', kind);
    assert.equal(noSource[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE', kind);
    assert.equal(acceptCalls, 0, kind);
  }
});

test('开态正向：DVP/EDC 经授权消费（评审 runId）+ 摘要 + 上下文核验后才激活', async () => {
  for (const kind of ['dvp', 'edc']) {
    const receipt = receiptOf(kind);
    const transport = makeTransport({ receipt });
    const { summary } = await runEntry(kind, { switchOn: true, transport });
    assert.notEqual(summary.status, 'FAILED', `${kind}: ${JSON.stringify(summary.failureCodes)}`);
    assert.ok(!summary.failureCodes.some((code) => code.startsWith('ACTIVATION_')), kind);
    assert.equal(summary.activation.attempted, 1, kind);
    assert.equal(summary.activation.activated, 1, kind);
    assert.equal(summary.activation.results[0].outcome, 'ACTIVATED', kind);
    assert.equal(summary.activation.results[0].evidence?.mode, 'authoritative', kind);
    const consume = transport.requests.filter((request) => request.path === '/api/delivery/final-receipts/consume');
    const accepts = transport.requests.filter((request) => request.path === '/acceptance/operator');
    assert.equal(consume.length, 1, kind);
    assert.equal(consume[0].method, 'GET', kind);
    assert.equal(consume[0].searchParams.consumerRunId, 'run-qc', `${kind} 消费者必须是评审 run`);
    assert.ok(!transport.requests.some((request) => request.searchParams?.consumerRunId === 'run-lead'), `${kind} 不得默认 lead 自授`);
    assert.equal(accepts.length, 1, kind);
    const consumeIndex = transport.requests.indexOf(consume[0]);
    const acceptIndex = transport.requests.indexOf(accepts[0]);
    assert.ok(consumeIndex >= 0 && consumeIndex < acceptIndex, `${kind} 必须先核验授权再激活`);
    const contexts = transport.requests.filter((request) => request.path === '/knowledge/feedback/activation-context');
    assert.ok(contexts.length >= 1, `${kind} 激活前即时查受信撤回上下文`);
    for (const contextRequest of contexts) {
      assert.equal(contextRequest.headers.Authorization, 'Bearer unit-fixture-credential', `${kind} 上下文请求携带 operator 认证`);
      assert.equal(contextRequest.headers['x-dsh-kind'], 'operator', kind);
      assert.equal(contextRequest.headers['x-dsh-subject'], 'operator:local-workbench', kind);
      assert.equal(contextRequest.redirect, 'error', `${kind} 上下文请求拒重定向`);
    }
    assert.equal(summary.expectedDigestSource, 'env:DSH_EXPECTED_DIGEST', kind);
  }
});

test('开态反向：缺证/过期/QC 封存缺失/回执撤回/非终态/实时撤回均拒且零激活 POST（DVP/EDC）', async () => {
  const scenarios = [
    {
      name: '缺证/过期消费判定（authorized=false）',
      build: (kind) => makeTransport({ receipt: receiptOf(kind), verdict: { authorized: false } }),
      expectCode: 'FINAL_RECEIPT_INVALID',
    },
    {
      name: '独立 QC 封存缺失',
      build: (kind) => makeTransport({ receipt: receiptOf(kind), includeVerified: false }),
      expectCode: 'FINAL_RECEIPT_INVALID',
    },
    {
      name: '回执已撤回（state=REVOKED）',
      build: (kind) => makeTransport({ receipt: receiptOf(kind, { state: 'REVOKED' }) }),
      expectCode: 'FINAL_RECEIPT_NOT_ACTIVE',
    },
    {
      name: '非终态（terminalState=PARTIAL）',
      build: (kind) => makeTransport({ receipt: receiptOf(kind, { terminalState: 'PARTIAL' }) }),
      expectCode: 'FINAL_RECEIPT_INVALID',
    },
    {
      name: '实时撤回上下文命中',
      build: (kind) => makeTransport({
        receipt: receiptOf(kind),
        revokedHistory: [{ knowledgeId: 'k-1', revision: 2, state: 'REVOKED', auditSequence: 5, withdrawnAt: '2026-12-22T00:01:00.000Z' }],
      }),
      expectCode: 'ACCEPTANCE_RECORD_REVOKED',
    },
  ];
  for (const kind of ['dvp', 'edc']) {
    for (const scenario of scenarios) {
      const transport = scenario.build(kind);
      const { summary } = await runEntry(kind, { switchOn: true, transport });
      const label = `${kind}/${scenario.name}`;
      const rejects = transport.requests.filter((request) => request.path === '/acceptance/operator');
      assert.equal(rejects.length, 0, `${label} 零激活 POST`);
      assert.equal(summary.activation.activated, 0, label);
      assert.notEqual(summary.status, 'SUCCEEDED', label);
      assert.ok(JSON.stringify(summary).includes(scenario.expectCode), `${label} 应含 ${scenario.expectCode}`);
      const consume = transport.requests.filter((request) => request.path === '/api/delivery/final-receipts/consume');
      assert.equal(consume.length, 1, `${label} 经控制面消费复验`);
      assert.equal(consume[0].searchParams.consumerRunId, 'run-qc', label);
    }
  }
});

test('凭据传递（合成值）：学习入口将既有操作员凭据透传到控制面消费（永久断言，不再跳过）', async () => {
  // A6/A7：共享 receipt-client 已接入可选 token；永久断言 Authorization + operator 转发头透传，凭据只进请求头不落日志/产物。
  const syntheticToken = 'unit-synthetic-operator-token';
  let seenAuthorization = null;
  let seenKind = null;
  let seenSubject = null;
  let seenRedirect = null;
  const fetchImpl = async (url, init = {}) => {
    const headers = init.headers ?? {};
    seenAuthorization = headers.Authorization ?? headers.authorization ?? null;
    seenKind = headers['x-dsh-kind'] ?? null;
    seenSubject = headers['x-dsh-subject'] ?? null;
    seenRedirect = init.redirect ?? null;
    const parsed = new URL(String(url));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        receipt: {
          schemaVersion: 'final-receipt/v1',
          receiptId: 'rcpt-a1',
          state: 'ACTIVE',
          revision: 1,
          parentReceiptId: 'audited-a1',
          identity: { artifactId: 'a-1', revision: 1 },
          artifact: { sha256: 'a'.repeat(64) },
        },
        verdict: { authorized: true, consumerRunId: parsed.searchParams.get('consumerRunId') },
        verifiedArtifact: { artifactId: 'a-1', revision: 1, sha256: 'a'.repeat(64) },
      }),
    };
  };
  await loadEntryFormalInput({
    guardLearningFormalInput: (input) => ({ mode: 'authoritative', forwarded: input.runId }),
    locations: {},
    roundId: 'R1',
    runId: 'run-qc',
    tenantId: 't-1',
    projectId: 'p-1',
    artifactId: 'a-1',
    token: syntheticToken,
    fetchImpl,
    env: { SCORING_RECEIPT_AUTHORITY: '1', DSH_CONTROL_BASE: 'http://control.test' },
  });
  assert.equal(seenAuthorization, `Bearer ${syntheticToken}`);
  assert.equal(seenKind, 'operator');
  assert.equal(seenSubject, 'operator:local-workbench');
  assert.equal(seenRedirect, 'error');
});

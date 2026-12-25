// ============================================================================
// scripts/tests/learning-cli-auth.test.mjs — D7 学习链 CR01/02/04/06 定点自检（合成数据）：
//  - 真实本地 HTTP：缺认证/错误凭据 401 fail-closed、拒重定向、受信知识端点认证头透传；
//  - 关态仅诊断（禁止 legacy 旁路）、EDC 入口退出码与 DVP 对齐（PARTIAL=4/FAILED=2）；
//  - 独立摘要来源/跨身份歧义、控制面令牌不向未受信端点转发、日志/结果不泄凭据。
// ============================================================================
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { activateCandidates as dvpActivateCandidates } from '../lib/dvp-learning-round/acceptance.mjs';
import { activateCandidates as edcActivateCandidates } from '../lib/edc-learning-round/acceptance.mjs';
import { gateEndorseActivation, loadEntryFormalInput } from '../lib/learning-acceptance/verify-evidence.mjs';
import { loadActivationContext } from '../lib/learning-acceptance/authority-context.mjs';
import { guardLearningFormalInput } from '../lib/dvp-learning-round/resolve.mjs';
import { exitCodeOfSummaries as dvpExitCodeOfSummaries } from '../dvp-learning-round.mjs';
import { exitCodeOfSummaries as edcExitCodeOfSummaries } from '../edc-learning-round.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHA = 'a'.repeat(64);
const OPERATOR_TOKEN = 'unit-operator-token';

function patternOf({ knowledgeId = 'k-1', revision = 2, evidenceId = 'decision:run-qc:k-1:r2', digest = SHA, overrides = {} } = {}) {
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

function formalInputFixture() {
  return {
    mode: 'authoritative',
    receiptId: 'rcpt-1',
    revision: 3,
    auditedRevision: 3,
    serialRevision: 3,
    parentReceiptId: 'audited-1',
    sha256: SHA,
    auditedSha256: SHA,
    verifiedArtifact: { artifactId: 'artifact-1', revision: 3, sha256: SHA },
    receipt: {
      schemaVersion: 'final-receipt/v1',
      receiptId: 'rcpt-1',
      state: 'ACTIVE',
      terminalState: 'COMPLETE',
      receiptType: 'final',
      revision: 3,
      artifactId: 'artifact-1',
      parentReceiptId: 'audited-1',
      identity: { tenantId: 't-1', projectId: 'p-1', artifactId: 'artifact-1', revision: 3 },
      eligibility: { state: 'ELIGIBLE' },
      artifact: { sha256: SHA, path: '4-DVP/final.xlsx' },
    },
  };
}

function contentFixture() {
  return {
    knowledgeId: 'k-1',
    revision: 2,
    state: 'CANDIDATE',
    claims: ['候选 claim'],
    riskLevel: 'LOW',
    counterexamples: ['反例'],
    invalidWhen: ['失效条件'],
    topic: 'topic-1',
    pattern: patternOf({ evidenceId: 'decision:run-qc:k-1:r2', digest: SHA }),
  };
}

function reviewRunFixture() {
  return { runId: 'run-qc', workId: 'w-1', roleId: 'clinical.qc', state: 'SUCCEEDED' };
}

function clientFixture(counter = { accept: 0 }) {
  return {
    readKnowledge: async () => ({ status: 200, json: { result: contentFixture() } }),
    acceptOperator: async () => {
      counter.accept += 1;
      return { status: 200, json: { result: { outcome: 'ACTIVATED' } } };
    },
  };
}

async function withServer(handler, run) {
  const server = createServer(handler);
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run(origin);
  } finally {
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  }
}

function authContextHandler(seen, { requireAuth = true, status = 200, redirectTo = null } = {}) {
  return (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    seen.push({ path: url.pathname, headers: { ...req.headers } });
    if (redirectTo !== null && url.pathname === '/knowledge/feedback/activation-context') {
      res.statusCode = 302;
      res.setHeader('location', redirectTo);
      res.end();
      return;
    }
    if (url.pathname !== '/knowledge/feedback/activation-context') {
      res.statusCode = 404;
      res.end('{}');
      return;
    }
    const authorized = req.headers.authorization === `Bearer ${OPERATOR_TOKEN}`
      && req.headers['x-dsh-subject'] === 'operator:local-workbench'
      && req.headers['x-dsh-kind'] === 'operator';
    if (requireAuth && !authorized) {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: false, error: 'KNOWLEDGE_AUTH_REQUIRED' }));
      return;
    }
    if (status !== 200) {
      res.statusCode = status;
      res.end('{}');
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      ok: true,
      result: {
        knowledgeId: url.searchParams.get('knowledgeId'),
        runId: url.searchParams.get('runId'),
        revokedHistory: [],
        activePatterns: [],
      },
    }));
  };
}

const baseOptions = (client) => ({
  client,
  endorse: [{ knowledgeId: 'k-1', revision: 2, marker: 'ENDORSE', verdict: 'endorse' }],
  manifestItems: [{ knowledgeId: 'k-1', revision: 2, title: 't', roleId: 'r' }],
  reviewRun: reviewRunFixture(),
  artifacts: { roundId: 'R9', projectId: 'p-1' },
  formalInput: formalInputFixture(),
});

test('CR01：本地 HTTP 401 反例——缺凭据/错误凭据拒绝激活且零正式 POST，不泄凭据', async () => {
  const seen = [];
  await withServer(authContextHandler(seen), async (origin) => {
    const env = { SCORING_RECEIPT_AUTHORITY: '1', DSH_KNOWLEDGE_BASE: origin };
    for (const activate of [dvpActivateCandidates, edcActivateCandidates]) {
      const counter = { accept: 0 };
      const client = clientFixture(counter);
      const beforeMissing = seen.length;
      const missing = await activate({ ...baseOptions(client), env });
      assert.equal(seen.length, beforeMissing, '缺凭据不得发起请求');
      assert.equal(missing[0].outcome, 'NOT_ACTIVATED');
      assert.equal(missing[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
      assert.equal(counter.accept, 0, '缺认证不得激活');
      const wrong = await activate({ ...baseOptions(client), token: 'wrong-token', env });
      assert.equal(wrong[0].outcome, 'NOT_ACTIVATED');
      assert.equal(wrong[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
      assert.equal(counter.accept, 0, '错误凭据不得激活');
      assert.ok(!JSON.stringify(wrong).includes('wrong-token'), '结果不得回显凭据');
      // 控制面令牌 env 不得被转发到知识端点
      const controlEnv = { SCORING_RECEIPT_AUTHORITY: '1', DSH_KNOWLEDGE_BASE: origin, DSH_CONTROL_TOKEN: 'control-secret-token' };
      const beforeControl = seen.length;
      const noForward = await activate({ ...baseOptions(client), env: controlEnv });
      assert.equal(noForward[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
      assert.equal(seen.length, beforeControl, '缺凭据不得发起请求');
      assert.ok(!JSON.stringify(seen).includes('control-secret-token'));
      // 正确 operator 凭据：认证头透传并激活
      const ok = await activate({ ...baseOptions(client), token: OPERATOR_TOKEN, env });
      assert.equal(ok[0].outcome, 'ACTIVATED');
      assert.equal(counter.accept, 1);
      assert.equal(seen.at(-1).headers.authorization, `Bearer ${OPERATOR_TOKEN}`);
      assert.equal(seen.at(-1).headers['x-dsh-kind'], 'operator');
      assert.ok(!JSON.stringify(ok).includes(OPERATOR_TOKEN), '激活结果不得回显凭据');
    }
    // gateEndorseActivation（EDC 激活前即时复查）同样透传认证：缺证 401 拒绝，正确凭据放行
    const beforeGate = seen.length;
    const gateNoAuth = await gateEndorseActivation({
      ...baseOptions(clientFixture()),
      pluginId: 'edc-build',
      env,
    });
    assert.equal(seen.length, beforeGate, '缺凭据不得发起请求（含激活前即时复查）');
    assert.equal(gateNoAuth.verified.length, 0);
    assert.equal(gateNoAuth.rejected[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
    const gateOk = await gateEndorseActivation({
      ...baseOptions(clientFixture()),
      pluginId: 'edc-build',
      token: OPERATOR_TOKEN,
      env,
    });
    assert.equal(gateOk.verified.length, 1);
    assert.equal(seen.at(-1).headers.authorization, `Bearer ${OPERATOR_TOKEN}`);
  });
});

test('CR01：重定向与跨源响应拒绝（真实 HTTP 302；redirect=error）', async () => {
  const seen = [];
  await withServer(authContextHandler(seen, { redirectTo: '/elsewhere' }), async (origin) => {
    const env = { SCORING_RECEIPT_AUTHORITY: '1', DSH_KNOWLEDGE_BASE: origin };
    await assert.rejects(
      () => loadActivationContext({ knowledgeId: 'k-1', runId: 'run-qc', token: OPERATOR_TOKEN, env }),
      (error) => error.code === 'ACTIVATION_CONTEXT_UNAVAILABLE',
    );
    const counter = { accept: 0 };
    const result = await dvpActivateCandidates({ ...baseOptions(clientFixture(counter)), token: OPERATOR_TOKEN, env });
    assert.equal(result[0].outcome, 'NOT_ACTIVATED');
    assert.equal(result[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
    assert.equal(counter.accept, 0);
  });
  // 受信端点响应来源 origin 与请求不一致时拒绝
  const cross = await gateEndorseActivation({
    ...baseOptions(clientFixture()),
    pluginId: 'edc-build',
    token: OPERATOR_TOKEN,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      url: 'http://evil.test/knowledge/feedback/activation-context',
      text: async () => JSON.stringify({ result: { knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [] } }),
    }),
    env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test' },
  });
  assert.equal(cross.verified.length, 0);
  assert.equal(cross.rejected[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
});

test('CR02/CR04：关态仅诊断（无 legacy 旁路）、独立摘要来源与 EDC 退出码对齐 DVP', async () => {
  const guarded = guardLearningFormalInput({ env: {} });
  assert.equal(guarded.mode, 'diagnostic');
  assert.equal(guarded.code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
  // 关态激活：仅诊断、零正式 POST（不启动 legacy 回退）
  const counter = { accept: 0 };
  const disabled = await dvpActivateCandidates({
    ...baseOptions(clientFixture(counter)),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ result: { knowledgeId: 'k-1', runId: 'run-qc', revokedHistory: [], activePatterns: [] } }),
    }),
    env: { DSH_KNOWLEDGE_BASE: 'http://knowledge.test', DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-credential' },
  });
  assert.equal(disabled[0].outcome, 'NOT_ACTIVATED');
  assert.equal(disabled[0].code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
  assert.equal(disabled[0].evidence.mode, 'diagnostic');
  assert.equal(counter.accept, 0);
  // 退出码映射与 DVP 对齐
  assert.equal(edcExitCodeOfSummaries([{ status: 'SUCCEEDED', failureCodes: [] }]), 0);
  assert.equal(edcExitCodeOfSummaries([{ status: 'PARTIAL', failureCodes: [] }]), 4);
  assert.equal(edcExitCodeOfSummaries([{ status: 'SUCCEEDED', failureCodes: ['X'] }]), 4);
  assert.equal(edcExitCodeOfSummaries([{ status: 'FAILED', failureCodes: [] }]), 2);
  for (const summaries of [
    [{ status: 'SUCCEEDED', failureCodes: [] }],
    [{ status: 'PARTIAL', failureCodes: [] }],
    [{ status: 'FAILED', failureCodes: [] }],
  ]) {
    assert.equal(edcExitCodeOfSummaries(summaries), dvpExitCodeOfSummaries(summaries));
  }
  // 控制面令牌不向受信受众之外的 URL 转发
  let controlCalls = 0;
  await assert.rejects(
    () => loadEntryFormalInput({
      guardLearningFormalInput: () => ({}),
      locations: {},
      roundId: 'R1',
      runId: 'run-qc',
      tenantId: 't', projectId: 'p', artifactId: 'a',
      token: 'synthetic-control-token',
      fetchImpl: async () => { controlCalls += 1; throw new Error('不应发起请求'); },
      env: {
        SCORING_RECEIPT_AUTHORITY: '1',
        DSH_CONTROL_BASE: 'http://control.test/api',
        DSH_CONTROL_AUDIENCE_ORIGIN: 'http://other.test',
      },
    }),
    (error) => error.code === 'RECEIPT_SOURCE_UNAVAILABLE',
  );
  assert.equal(controlCalls, 0);
});

test('CR06：EDC CLI 部分失败非零退出（与 DVP 对齐），关态诊断摘要落盘', () => {
  const dir = mkdtempSync(join(tmpdir(), 'edc-learning-cli-'));
  const roundId = `T7E${process.pid}`;
  const summaryFile = join(ROOT, '.runtime', 'train-20261218', 'SUMMARY', `edc-learning-round-${roundId}-summary.json`);
  try {
    writeFileSync(join(dir, 'registry.json'), JSON.stringify({
      P1: { projectId: 'p-1', shortName: 'P1' },
    }));
    mkdirSync(join(dir, 'P1'), { recursive: true });
    const result = spawnSync(process.execPath, [
      'scripts/edc-learning-round.mjs',
      '--round', roundId,
      '--registry', join(dir, 'registry.json'),
      '--projects', 'P1',
    ], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, DSH_KNOWLEDGE_OPERATOR_TOKEN: 'unit-fixture-token', SCORING_RECEIPT_AUTHORITY: '' },
    });
    const projectSummary = join(dir, 'P1', 'workspace', 'learning', roundId, 'learning-round-summary.json');
    assert.equal(result.status, 4, `EDC PARTIAL 应退出 4，stderr=${result.stderr}`);
    assert.match(result.stderr, /退出码=4/);
    assert.equal(existsSync(projectSummary), true, '诊断摘要落盘');
    const text = readFileSync(projectSummary, 'utf8');
    const parsed = JSON.parse(text);
    assert.equal(parsed.status, 'PARTIAL');
    assert.equal(parsed.diagnostic?.code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
    assert.ok(!text.includes('unit-fixture-token'), '摘要不得含凭据');
    assert.ok(existsSync(summaryFile), '轮汇总写入');
  } finally {
    rmSync(summaryFile, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

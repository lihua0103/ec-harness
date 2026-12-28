import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledgeAuthArgsForEntry } from './project.mjs';
import { activateCandidates } from './acceptance.mjs';
import { KNOWLEDGE_TOKEN_ENV, knowledgeOperatorToken } from '../learning-acceptance/authority-context.mjs';
import { gateEndorseActivation, reEvaluationPathOf, verifyAcceptanceEvidence } from '../learning-acceptance/verify-evidence.mjs';

const CONTROL = 'synthetic-control-token';
const EXPLICIT = 'synthetic-explicit-knowledge-token';
const ENV_TOKEN = 'synthetic-env-knowledge-token';
const BASE = 'http://knowledge.invalid';
// I-005 AC-04：健康重评校验器 stub（显式依赖注入），不依赖产物存在，两态结果一致。
const HEALTHY_REVOCATION_VALIDATOR = Object.freeze({
  REVOCATION_BLOCKERS: Object.freeze({}),
  reEvaluationPathOf: () => ({ ok: true, blockers: [] }),
});

function headerValues(headers) {
  if (!headers) return [];
  if (typeof headers.entries === 'function') return [...headers.entries()].flat();
  return Object.values(headers).flatMap((value) => (Array.isArray(value) ? value : [value]));
}

function okContextResponse(url) {
  return {
    status: 200,
    ok: true,
    redirected: false,
    url,
    async text() {
      return JSON.stringify({
        ok: true,
        result: { knowledgeId: 'synthetic-knowledge', runId: 'synthetic-run', revokedHistory: [], activePatterns: [] },
      });
    },
  };
}

test('专用显式优先于环境专用，控制 token 原样保留', () => {
  const env = { [KNOWLEDGE_TOKEN_ENV]: ENV_TOKEN };
  const args = knowledgeAuthArgsForEntry({ ctx: { token: CONTROL, knowledgeToken: EXPLICIT }, env });
  assert.deepEqual(args, { token: CONTROL, knowledgeToken: EXPLICIT });
  assert.equal(knowledgeOperatorToken({ env, ...args }), EXPLICIT);
});

test('仅环境专用时压过通用控制 token', () => {
  const env = { [KNOWLEDGE_TOKEN_ENV]: ENV_TOKEN };
  const args = knowledgeAuthArgsForEntry({ ctx: { token: CONTROL }, env });
  assert.deepEqual(args, { token: CONTROL, knowledgeToken: ENV_TOKEN });
  assert.equal(knowledgeOperatorToken({ env, ...args }), ENV_TOKEN);
});

test('仅通用控制 token 时保持兼容兜底', () => {
  const env = {};
  const args = knowledgeAuthArgsForEntry({ ctx: { token: CONTROL }, env });
  assert.deepEqual(args, { token: CONTROL, knowledgeToken: null });
  assert.equal(knowledgeOperatorToken({ env, ...args }), CONTROL);
});

test('空白专用值不覆盖有效环境专用值', () => {
  const env = { [KNOWLEDGE_TOKEN_ENV]: ENV_TOKEN };
  const args = knowledgeAuthArgsForEntry({ ctx: { token: CONTROL, knowledgeToken: '   ' }, env });
  assert.deepEqual(args, { token: CONTROL, knowledgeToken: ENV_TOKEN });
  assert.equal(knowledgeOperatorToken({ env, ...args }), ENV_TOKEN);
});

test('空白环境专用值回落到通用控制 token', () => {
  const env = { [KNOWLEDGE_TOKEN_ENV]: '   ' };
  const args = knowledgeAuthArgsForEntry({ ctx: { token: CONTROL }, env });
  assert.deepEqual(args, { token: CONTROL, knowledgeToken: null });
  assert.equal(knowledgeOperatorToken({ env, ...args }), CONTROL);
});

test('全空白且无控制 token 时知识凭据为空', () => {
  const env = { [KNOWLEDGE_TOKEN_ENV]: '   ' };
  const args = knowledgeAuthArgsForEntry({ ctx: { token: '   ', knowledgeToken: '   ' }, env });
  assert.deepEqual(args, { token: '   ', knowledgeToken: null });
  assert.equal(knowledgeOperatorToken({ env, ...args }), null);
});

test('真实调用参数：证据门收到环境专用凭据而非通用控制 token', async () => {
  const env = { DSH_KNOWLEDGE_BASE: BASE, [KNOWLEDGE_TOKEN_ENV]: ENV_TOKEN };
  const args = knowledgeAuthArgsForEntry({ ctx: { token: CONTROL }, env });
  const calls = [];
  const result = await gateEndorseActivation({
    client: { async readKnowledge() { return { status: 500, json: { ok: false } }; } },
    endorse: [{ knowledgeId: 'synthetic-knowledge', revision: 1 }],
    pluginId: 'edc-build',
    formalInput: { mode: 'authoritative' },
    reviewRun: { runId: 'synthetic-run' },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return okContextResponse(url);
    },
    ...args,
    env,
  });
  assert.equal(calls.length, 1);
  const values = headerValues(calls[0].init.headers).map(String);
  assert.ok(values.some((value) => value.includes(ENV_TOKEN)));
  assert.ok(!values.some((value) => value.includes(CONTROL)));
  assert.equal(result.verified.length, 0);
  assert.equal(result.rejected.length, 1);
});

test('真实调用参数：显式专用凭据压过环境专用与控制 token', async () => {
  const env = { DSH_KNOWLEDGE_BASE: BASE, [KNOWLEDGE_TOKEN_ENV]: ENV_TOKEN };
  const args = knowledgeAuthArgsForEntry({ ctx: { token: CONTROL, knowledgeToken: EXPLICIT }, env });
  const calls = [];
  await gateEndorseActivation({
    client: { async readKnowledge() { return { status: 500, json: { ok: false } }; } },
    endorse: [{ knowledgeId: 'synthetic-knowledge', revision: 1 }],
    pluginId: 'edc-build',
    formalInput: { mode: 'authoritative' },
    reviewRun: { runId: 'synthetic-run' },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return okContextResponse(url);
    },
    ...args,
    env,
  });
  assert.equal(calls.length, 1);
  const values = headerValues(calls[0].init.headers).map(String);
  assert.ok(values.some((value) => value.includes(EXPLICIT)));
  assert.ok(!values.some((value) => value.includes(ENV_TOKEN)));
  assert.ok(!values.some((value) => value.includes(CONTROL)));
});

test('真实调用参数：仅通用 token 时证据门兼容使用它', async () => {
  const env = { DSH_KNOWLEDGE_BASE: BASE };
  const args = knowledgeAuthArgsForEntry({ ctx: { token: CONTROL }, env });
  const calls = [];
  await gateEndorseActivation({
    client: { async readKnowledge() { return { status: 500, json: { ok: false } }; } },
    endorse: [{ knowledgeId: 'synthetic-knowledge', revision: 1 }],
    pluginId: 'edc-build',
    formalInput: { mode: 'authoritative' },
    reviewRun: { runId: 'synthetic-run' },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return okContextResponse(url);
    },
    ...args,
    env,
  });
  assert.equal(calls.length, 1);
  const values = headerValues(calls[0].init.headers).map(String);
  assert.ok(values.some((value) => value.includes(CONTROL)));
});

test('无凭据反例：本地拒绝且零请求', async () => {
  const env = { DSH_KNOWLEDGE_BASE: BASE };
  const args = knowledgeAuthArgsForEntry({ ctx: { token: null }, env });
  let fetches = 0;
  let reads = 0;
  const result = await gateEndorseActivation({
    client: { async readKnowledge() { reads += 1; return { status: 200, json: { ok: true, result: {} } }; } },
    endorse: [{ knowledgeId: 'synthetic-knowledge', revision: 1 }],
    pluginId: 'edc-build',
    formalInput: { mode: 'authoritative' },
    reviewRun: { runId: 'synthetic-run' },
    fetchImpl: async () => {
      fetches += 1;
      throw new Error('must not fetch without knowledge credential');
    },
    ...args,
    env,
  });
  assert.equal(fetches, 0);
  assert.equal(reads, 0);
  assert.equal(result.verified.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
  assert.ok(result.rejected[0].blockers.includes('ACTIVATION_CONTEXT_UNAVAILABLE'));
});

async function runActivation({ ctx = {}, env = { DSH_KNOWLEDGE_BASE: BASE }, revocationValidator } = {}) {
  const calls = [];
  const counters = { reads: 0, accepts: 0 };
  const authArgs = knowledgeAuthArgsForEntry({ ctx, env });
  const results = await activateCandidates({
    client: {
      async readKnowledge() { counters.reads += 1; return { status: 500, json: { ok: false } }; },
      async acceptOperator() { counters.accepts += 1; return { status: 500, json: { ok: false } }; },
    },
    endorse: [{ knowledgeId: 'synthetic-knowledge', revision: 1, marker: 'ENDORSE', verdict: 'endorse' }],
    manifestItems: [{ knowledgeId: 'synthetic-knowledge', revision: 1, title: 'synthetic', roleId: 'edc-build' }],
    reviewRun: { runId: 'synthetic-run' },
    artifacts: {},
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return okContextResponse(url);
    },
    ...authArgs,
    env,
    revocationValidator,
  });
  return { calls, counters, results };
}

test('activateCandidates 真实路径：显式知识凭据压过环境与控制 token', async () => {
  const env = { DSH_KNOWLEDGE_BASE: BASE, [KNOWLEDGE_TOKEN_ENV]: ENV_TOKEN };
  const { calls, counters, results } = await runActivation({ ctx: { token: CONTROL, knowledgeToken: EXPLICIT }, env, revocationValidator: HEALTHY_REVOCATION_VALIDATOR });
  assert.equal(calls.length, 1);
  const values = headerValues(calls[0].init.headers).map(String);
  assert.ok(values.some((value) => value.includes(EXPLICIT)));
  assert.ok(!values.some((value) => value.includes(ENV_TOKEN)));
  assert.ok(!values.some((value) => value.includes(CONTROL)));
  assert.equal(counters.reads, 0);
  assert.equal(counters.accepts, 0);
  assert.equal(results[0].outcome, 'NOT_ACTIVATED');
  assert.equal(results[0].code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
  assert.deepEqual(results[0].evidence.blockers, ['SCORING_RECEIPT_AUTHORITY_DISABLED']);
});

test('activateCandidates 真实路径：环境专用凭据压过通用控制 token', async () => {
  const env = { DSH_KNOWLEDGE_BASE: BASE, [KNOWLEDGE_TOKEN_ENV]: ENV_TOKEN };
  const { calls, counters, results } = await runActivation({ ctx: { token: CONTROL }, env, revocationValidator: HEALTHY_REVOCATION_VALIDATOR });
  assert.equal(calls.length, 1);
  const values = headerValues(calls[0].init.headers).map(String);
  assert.ok(values.some((value) => value.includes(ENV_TOKEN)));
  assert.ok(!values.some((value) => value.includes(CONTROL)));
  assert.equal(counters.reads, 0);
  assert.equal(counters.accepts, 0);
  assert.equal(results[0].code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
  assert.deepEqual(results[0].evidence.blockers, ['SCORING_RECEIPT_AUTHORITY_DISABLED']);
});

test('activateCandidates 真实路径：仅通用控制 token 时兼容兜底', async () => {
  const { calls, counters, results } = await runActivation({ ctx: { token: CONTROL }, revocationValidator: HEALTHY_REVOCATION_VALIDATOR });
  assert.equal(calls.length, 1);
  const values = headerValues(calls[0].init.headers).map(String);
  assert.ok(values.some((value) => value.includes(CONTROL)));
  assert.equal(counters.reads, 0);
  assert.equal(counters.accepts, 0);
  assert.equal(results[0].code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
  assert.deepEqual(results[0].evidence.blockers, ['SCORING_RECEIPT_AUTHORITY_DISABLED']);
});

test('activateCandidates 真实路径：无知识凭据本地拒绝且零请求零读取', async () => {
  const { calls, counters, results } = await runActivation({});
  assert.equal(calls.length, 0);
  assert.equal(counters.reads, 0);
  assert.equal(counters.accepts, 0);
  assert.equal(results[0].outcome, 'NOT_ACTIVATED');
  assert.equal(results[0].code, 'ACCEPTANCE_CONTEXT_UNAVAILABLE');
  assert.ok(results[0].evidence.blockers.includes('ACTIVATION_CONTEXT_UNAVAILABLE'));
});

// ---- I-005：revocationValidator 显式依赖注入（undefined=产物默认，null=显式不可用，非法值 fail-closed）----

const BLOCKED_UNAVAILABLE = { ok: false, path: 'BLOCKED', blockers: ['REEVALUATION_VALIDATOR_UNAVAILABLE'], withdrawalHistory: [], reVerification: null };

test('revocationValidator 注入四态逐一 BLOCKED：null/空对象/无校验器记录/旧版 sameVersion', () => {
  const cases = [
    ['null', null],
    ['empty', {}],
    ['no-validator-fn', { REVOCATION_BLOCKERS: {} }],
    ['old-version', { REVOCATION_BLOCKERS: { sameVersion: 'x' }, reEvaluationPathOf: () => ({ ok: true, blockers: [] }) }],
  ];
  for (const [label, validator] of cases) {
    assert.deepEqual(reEvaluationPathOf({}, { revocationValidator: validator }), BLOCKED_UNAVAILABLE, label);
  }
});

test('revocationValidator 非法注入 fail-closed 不抛错且旧契约校验器不被调用', () => {
  let calls = 0;
  // CR-01：function 形 validator（带 REVOCATION_BLOCKERS/reEvaluationPathOf 两成员）也须 BLOCKED 且不被调用。
  const fnValidator = () => { calls += 1; return { ok: true, blockers: [] }; };
  fnValidator.REVOCATION_BLOCKERS = {};
  fnValidator.reEvaluationPathOf = () => { calls += 1; return { ok: true, blockers: [] }; };
  const invalidValidators = [
    'x', 42, [],
    fnValidator,
    { REVOCATION_BLOCKERS: null },
    { REVOCATION_BLOCKERS: null, reEvaluationPathOf: () => { calls += 1; return { ok: true, blockers: [] }; } },
  ];
  for (const validator of invalidValidators) {
    assert.deepEqual(reEvaluationPathOf({}, { revocationValidator: validator }), BLOCKED_UNAVAILABLE);
  }
  assert.equal(calls, 0);
});

test('revocationValidator spy 经 activateCandidates 到达 reEvaluationPathOf', async () => {
  let spyCalls = 0;
  const spy = {
    REVOCATION_BLOCKERS: Object.freeze({}),
    reEvaluationPathOf: () => { spyCalls += 1; return { ok: true, blockers: [] }; },
  };
  const { counters, results } = await runActivation({ ctx: { token: CONTROL }, revocationValidator: spy });
  assert.equal(spyCalls, 1);
  assert.equal(counters.reads, 0);
  assert.equal(counters.accepts, 0);
  assert.equal(results[0].code, 'SCORING_RECEIPT_AUTHORITY_DISABLED');
});

test('revocationValidator 注入 null 端到端：activateCandidates 撤回拒绝且零读取零激活', async () => {
  const { counters, results } = await runActivation({ ctx: { token: CONTROL }, revocationValidator: null });
  assert.equal(results[0].outcome, 'NOT_ACTIVATED');
  assert.equal(results[0].code, 'ACCEPTANCE_RECORD_REVOKED');
  assert.ok(results[0].evidence.blockers.includes('REEVALUATION_VALIDATOR_UNAVAILABLE'));
  assert.equal(counters.reads, 0);
  assert.equal(counters.accepts, 0);
});

test('revocationValidator 注入 null 端到端：verifyAcceptanceEvidence 拒绝并含 UNAVAILABLE', () => {
  const verdict = verifyAcceptanceEvidence({
    formalInput: { mode: 'authoritative' },
    reviewRun: { runId: 'synthetic-run' },
    candidate: { knowledgeId: 'synthetic-knowledge', revision: 1 },
    candidateContent: { knowledgeId: 'synthetic-knowledge', revision: 1 },
    revocationValidator: null,
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.blockers.includes('REEVALUATION_VALIDATOR_UNAVAILABLE'));
});

test('revocationValidator 注入不污染全局：同进程注入与默认调用两序结果一致', () => {
  const beforeKeys = Object.keys(globalThis).join(',');
  const revoked = {
    candidateKnowledgeId: 'synthetic-knowledge',
    candidateRevision: 2,
    revokedHistory: [{ knowledgeId: 'synthetic-knowledge', revision: 2, state: 'REVOKED', auditSequence: 1, withdrawnAt: '2026-01-01T00:00:00.000Z' }],
  };
  const blockedFirst = reEvaluationPathOf(revoked, { revocationValidator: null });
  const realFirst = reEvaluationPathOf(revoked);
  const realSecond = reEvaluationPathOf(revoked);
  const blockedSecond = reEvaluationPathOf(revoked, { revocationValidator: null });
  assert.deepEqual(blockedFirst, BLOCKED_UNAVAILABLE);
  assert.deepEqual(blockedSecond, BLOCKED_UNAVAILABLE);
  if (realFirst.blockers.includes('REEVALUATION_VALIDATOR_UNAVAILABLE')) {
    // 产物缺失环境：默认路径 fail-closed 返回同一 BLOCKED 形状（不崩、不旁路）。
    assert.deepEqual(realFirst, BLOCKED_UNAVAILABLE);
  } else {
    // 产物在：默认路径返回真实校验器撤回 blocker 码（同知识同版撤回命中），非 UNAVAILABLE。
    assert.ok(realFirst.blockers.includes('ACCEPTANCE_RECORD_REVOKED'));
    assert.ok(!realFirst.blockers.includes('REEVALUATION_VALIDATOR_UNAVAILABLE'));
  }
  assert.deepEqual(realSecond, realFirst);
  assert.equal(Object.keys(globalThis).join(','), beforeKeys);
});

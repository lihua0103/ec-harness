import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledgeAuthArgsForEntry } from './project.mjs';
import { activateCandidates } from './acceptance.mjs';
import { KNOWLEDGE_TOKEN_ENV, knowledgeOperatorToken } from '../learning-acceptance/authority-context.mjs';
import { gateEndorseActivation } from '../learning-acceptance/verify-evidence.mjs';

const CONTROL = 'synthetic-control-token';
const EXPLICIT = 'synthetic-explicit-knowledge-token';
const ENV_TOKEN = 'synthetic-env-knowledge-token';
const BASE = 'http://knowledge.invalid';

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

async function runActivation({ ctx = {}, env = { DSH_KNOWLEDGE_BASE: BASE } } = {}) {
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
  });
  return { calls, counters, results };
}

test('activateCandidates 真实路径：显式知识凭据压过环境与控制 token', async () => {
  const env = { DSH_KNOWLEDGE_BASE: BASE, [KNOWLEDGE_TOKEN_ENV]: ENV_TOKEN };
  const { calls, counters, results } = await runActivation({ ctx: { token: CONTROL, knowledgeToken: EXPLICIT }, env });
  assert.equal(calls.length, 1);
  const values = headerValues(calls[0].init.headers).map(String);
  assert.ok(values.some((value) => value.includes(EXPLICIT)));
  assert.ok(!values.some((value) => value.includes(ENV_TOKEN)));
  assert.ok(!values.some((value) => value.includes(CONTROL)));
  assert.equal(counters.reads, 0);
  assert.equal(counters.accepts, 0);
  assert.equal(results[0].outcome, 'NOT_ACTIVATED');
  assert.equal(results[0].code, 'ACCEPTANCE_RECORD_REVOKED');
  assert.ok(results[0].evidence.blockers.includes('REEVALUATION_VALIDATOR_UNAVAILABLE'));
});

test('activateCandidates 真实路径：环境专用凭据压过通用控制 token', async () => {
  const env = { DSH_KNOWLEDGE_BASE: BASE, [KNOWLEDGE_TOKEN_ENV]: ENV_TOKEN };
  const { calls, counters, results } = await runActivation({ ctx: { token: CONTROL }, env });
  assert.equal(calls.length, 1);
  const values = headerValues(calls[0].init.headers).map(String);
  assert.ok(values.some((value) => value.includes(ENV_TOKEN)));
  assert.ok(!values.some((value) => value.includes(CONTROL)));
  assert.equal(counters.reads, 0);
  assert.equal(counters.accepts, 0);
  assert.equal(results[0].code, 'ACCEPTANCE_RECORD_REVOKED');
  assert.ok(results[0].evidence.blockers.includes('REEVALUATION_VALIDATOR_UNAVAILABLE'));
});

test('activateCandidates 真实路径：仅通用控制 token 时兼容兜底', async () => {
  const { calls, counters, results } = await runActivation({ ctx: { token: CONTROL } });
  assert.equal(calls.length, 1);
  const values = headerValues(calls[0].init.headers).map(String);
  assert.ok(values.some((value) => value.includes(CONTROL)));
  assert.equal(counters.reads, 0);
  assert.equal(counters.accepts, 0);
  assert.equal(results[0].code, 'ACCEPTANCE_RECORD_REVOKED');
  assert.ok(results[0].evidence.blockers.includes('REEVALUATION_VALIDATOR_UNAVAILABLE'));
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

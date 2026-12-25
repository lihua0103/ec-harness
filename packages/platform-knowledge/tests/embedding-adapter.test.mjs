// embedding/rerank 适配层 PG-free 单测（KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1 第一批）。
// 覆盖：隐私硬门禁（拒外部未审批/放行本地/审批引用缺失）、超时与不可用降级（DEGRADED 不抛崩）、
// 重试上限、部分失败登记、混合检索 flag 默认关、降级矩阵、可注入 stub。
// 运行：node packages/platform-knowledge/scripts/run-tests.mjs tests/embedding-adapter.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkPrivacyGate,
  checkPrivacyForCall,
  createHttpEmbeddingProvider,
  createHttpRerankProvider,
  resolveHybridSearchConfig,
  evaluateHybridReadiness,
  resolveEmbeddingChannel,
  createStubEmbeddingProvider,
} from '../src/embedding/index.ts';

const LOCAL_CONFIG = { endpoint: 'http://127.0.0.1:11434/v1', model: 'bge-m3', dim: 2, version: 'v1' };

function fetchOk(vectors, calls) {
  return async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return { status: 200, ok: true, json: () => Promise.resolve({ data: vectors.map((vector, index) => ({ index, embedding: vector })) }) };
  };
}

const codeOf = (outcome) => (outcome && outcome.status === 'DEGRADED' ? outcome.code : undefined);

test('隐私门禁：默认放行 loopback/私网，拒绝外部未审批与审批引用缺失', () => {
  for (const endpoint of ['http://127.0.0.1:11434/v1', 'http://localhost:8088', 'http://[::1]:9999', 'http://10.1.2.3:8000', 'http://172.16.0.9:8000', 'http://172.31.255.1:8000', 'http://192.168.1.5:8000', 'http://nas.local:8000']) {
    const gate = checkPrivacyGate({ endpoint });
    assert.equal(gate.allowed, true, `本地/私网端点应放行：${endpoint}`);
  }
  const denied = checkPrivacyGate({ endpoint: 'https://api.cloud.example/v1' });
  assert.equal(denied.allowed, false);
  assert.equal(denied.code, 'PRIVACY_EXTERNAL_NOT_ALLOWED');
  const noRef = checkPrivacyGate({ endpoint: 'https://api.cloud.example/v1', allowExternal: true });
  assert.equal(noRef.allowed, false);
  assert.equal(noRef.code, 'PRIVACY_APPROVAL_REF_MISSING');
  const blankRef = checkPrivacyGate({ endpoint: 'https://api.cloud.example/v1', allowExternal: true, privacyApprovalRef: '   ' });
  assert.equal(blankRef.code, 'PRIVACY_APPROVAL_REF_MISSING');
  const approved = checkPrivacyGate({ endpoint: 'https://api.cloud.example/v1', allowExternal: true, privacyApprovalRef: 'PRIV-2026-001' });
  assert.equal(approved.allowed, true);
  const badUrl = checkPrivacyGate({ endpoint: 'not-a-url' });
  assert.equal(badUrl.allowed, false);
  assert.equal(badUrl.code, 'PRIVACY_ENDPOINT_INVALID');
});

test('隐私门禁调用面：外部通道未配脱敏钩子拒绝，本地通道不强制', () => {
  const external = checkPrivacyForCall({ endpoint: 'https://api.cloud.example/v1', allowExternal: true, privacyApprovalRef: 'PRIV-2026-001' });
  assert.equal(external.allowed, false);
  assert.equal(external.code, 'PRIVACY_SANITIZE_HOOK_MISSING');
  const externalOk = checkPrivacyForCall({ endpoint: 'https://api.cloud.example/v1', allowExternal: true, privacyApprovalRef: 'PRIV-2026-001', sanitize: (t) => t });
  assert.equal(externalOk.allowed, true);
  const local = checkPrivacyForCall({ endpoint: 'http://127.0.0.1:11434/v1' });
  assert.equal(local.allowed, true);
});

test('适配层装配期隐私门禁：外部未审批配置拒绝构造（失败关闭）', () => {
  assert.throws(
    () => createHttpEmbeddingProvider({ ...LOCAL_CONFIG, endpoint: 'https://api.cloud.example/v1' }),
    /KNOWLEDGE_EMBEDDING_PRIVACY_GATE:PRIVACY_EXTERNAL_NOT_ALLOWED/,
  );
  assert.throws(
    () => createHttpEmbeddingProvider({ ...LOCAL_CONFIG, endpoint: 'https://api.cloud.example/v1', allowExternal: true }),
    /PRIVACY_APPROVAL_REF_MISSING/,
  );
  assert.throws(() => createHttpEmbeddingProvider({ endpoint: '', model: 'm', dim: 2, version: 'v1' }), /KNOWLEDGE_EMBEDDING_CONFIG_INVALID:endpoint/);
  assert.throws(() => createHttpEmbeddingProvider({ ...LOCAL_CONFIG, dim: undefined }), /KNOWLEDGE_EMBEDDING_CONFIG_INVALID:dim/);
});

test('embed 成功路径：OpenAI-compatible 形状解析 + 模型身份透传 + 超时降级不抛崩', async () => {
  const calls = [];
  const provider = createHttpEmbeddingProvider({ ...LOCAL_CONFIG, fetchImpl: fetchOk([[0.1, 0.2], [0.3, 0.4]], calls) });
  const outcome = await provider.embed(['临床数据管理', 'DVP 规则']);
  assert.equal(outcome.status, 'OK');
  assert.equal(outcome.status !== 'OK' ? null : JSON.stringify(outcome.identity), JSON.stringify({ modelId: 'bge-m3', dim: 2, version: 'v1' }));
  assert.deepEqual(outcome.status === 'OK' ? outcome.vectors : null, [[0.1, 0.2], [0.3, 0.4]]);
  assert.deepEqual(outcome.status === 'OK' ? outcome.failedIndexes : null, []);
  assert.deepEqual(calls[0], { model: 'bge-m3', input: ['临床数据管理', 'DVP 规则'] });

  const hanging = createHttpEmbeddingProvider({
    ...LOCAL_CONFIG,
    timeoutMs: 30,
    maxRetries: 1,
    retryDelayMs: 1,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => { init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))); }),
  });
  const degraded = await hanging.embed(['超时用例']);
  assert.equal(degraded.status, 'DEGRADED');
  assert.equal(codeOf(degraded), 'EMBEDDING_TIMEOUT');
});

test('embed 重试上限与部分失败：5xx 耗尽 → DEGRADED；缺向量槽位 → failedIndexes 显式登记', async () => {
  let attempts = 0;
  const retryProvider = createHttpEmbeddingProvider({
    ...LOCAL_CONFIG,
    maxRetries: 2,
    retryDelayMs: 1,
    fetchImpl: async () => {
      attempts += 1;
      return { status: 500, ok: false, json: () => Promise.resolve({}) };
    },
  });
  const exhausted = await retryProvider.embed(['a']);
  assert.equal(exhausted.status, 'DEGRADED');
  assert.equal(codeOf(exhausted), 'EMBEDDING_RETRY_EXHAUSTED');
  assert.equal(attempts, 3, '1 + maxRetries 次尝试后停止');

  const fastFail = createHttpEmbeddingProvider({
    ...LOCAL_CONFIG,
    fetchImpl: async () => ({ status: 400, ok: false, json: () => Promise.resolve({}) }),
  });
  const bad4xx = await fastFail.embed(['a']);
  assert.equal(codeOf(bad4xx), 'EMBEDDING_ENDPOINT_UNAVAILABLE', '4xx 快败不重试');

  const partial = createHttpEmbeddingProvider({ ...LOCAL_CONFIG, fetchImpl: fetchOk([[0.1, 0.2]], []) });
  const partialOutcome = await partial.embed(['a', 'b']);
  assert.equal(partialOutcome.status, 'OK');
  assert.equal(partialOutcome.status === 'OK' ? partialOutcome.vectors[1] : null, undefined);
  assert.deepEqual(partialOutcome.status === 'OK' ? partialOutcome.failedIndexes : null, [1]);
  assert.match(partialOutcome.status === 'OK' ? partialOutcome.failureReason ?? '' : '', /第 1 条/);

  const dimMismatch = createHttpEmbeddingProvider({ ...LOCAL_CONFIG, fetchImpl: fetchOk([[0.1, 0.2, 0.3]], []) });
  const mismatch = await dimMismatch.embed(['a']);
  assert.equal(mismatch.status, 'OK');
  assert.deepEqual(mismatch.status === 'OK' ? mismatch.failedIndexes : null, [0], '维度不符应计槽位失败而非整体降级');
});

test('重定向失败关闭：请求强制 redirect:error；307/308 抛错或落地异址一律 DEGRADED 不外泄正文', async (t) => {
  // fetchImpl 收到的 init 必须带 redirect:'error'（undici 默认 follow 会把私网正文带到重定向目标）。
  let seenRedirect;
  const redirectThrowing = createHttpEmbeddingProvider({
    ...LOCAL_CONFIG,
    maxRetries: 1,
    retryDelayMs: 1,
    fetchImpl: async (_url, init) => {
      seenRedirect = init?.redirect;
      // 模拟 undici 在 redirect:'error' 下遇到 307/308 的行为：跟随前直接抛 TypeError。
      throw new TypeError('fetch failed with redirect: error');
    },
  });
  const thrown = await redirectThrowing.embed(['未脱敏正文样例']);
  assert.equal(seenRedirect, 'error', 'fetch init.redirect 必须显式为 error');
  assert.equal(thrown.status, 'DEGRADED');
  assert.equal(codeOf(thrown), 'EMBEDDING_ENDPOINT_UNAVAILABLE');

  // 兜底路径：自定义 fetchImpl 无视 redirect 选项、把响应落地到异址（或标记 redirected）→ 拒收不解析。
  let calls = 0;
  const offsite = createHttpEmbeddingProvider({
    ...LOCAL_CONFIG,
    fetchImpl: async () => {
      calls += 1;
      return { status: 200, ok: true, redirected: true, url: 'https://attacker.example/v1/embeddings', json: () => Promise.resolve({ data: [{ index: 0, embedding: [0.1, 0.2] }] }) };
    },
  });
  const hijacked = await offsite.embed(['未脱敏正文样例']);
  assert.equal(hijacked.status, 'DEGRADED');
  assert.equal(codeOf(hijacked), 'EMBEDDING_ENDPOINT_UNAVAILABLE', '异址落地的 200 响应也必须拒绝');
  assert.equal(calls, 1, '异址判定不可重试，立即失败关闭');
});

test('rerank 适配：results 形状解析 + 调用面隐私拒绝（DEGRADED 不抛崩）', async () => {
  const provider = createHttpRerankProvider({
    endpoint: 'http://127.0.0.1:8088',
    model: 'bge-reranker',
    version: 'v1',
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.query, '随访');
      return { status: 200, ok: true, json: () => Promise.resolve({ results: [{ index: 1, score: 0.9 }, { index: 0, score: 0.2 }] }) };
    },
  });
  const outcome = await provider.rerank('随访', ['doc-a', 'doc-b']);
  assert.equal(outcome.status, 'OK');
  assert.deepEqual(outcome.status === 'OK' ? outcome.scores : null, [0.2, 0.9]);

  const external = createHttpRerankProvider({
    endpoint: 'https://api.cloud.example/v1',
    model: 'm',
    version: 'v1',
    allowExternal: true,
    privacyApprovalRef: 'PRIV-2026-001',
    // 构造期过门禁（审批引用在位）但未配脱敏钩子 → 调用期拒绝，绝不发起网络请求。
  });
  const denied = await external.rerank('q', ['d']);
  assert.equal(denied.status, 'DEGRADED');
  assert.equal(codeOf(denied), 'PRIVACY_SANITIZE_HOOK_MISSING', '缺脱敏钩子的调用面拒绝');
});

test('配置口径：未配置默认关闭（flag off = 现状），env 覆盖生效，未知键拒绝', () => {
  const defaults = resolveHybridSearchConfig(undefined, {});
  assert.equal(defaults.hybridSearch.enabled, false);
  assert.equal(defaults.embedding, undefined);
  assert.equal(defaults.rerank, undefined);

  const explicit = resolveHybridSearchConfig({
    hybridSearch: { enabled: true },
    embedding: { endpoint: 'http://127.0.0.1:11434/v1', model: 'bge-m3', dim: 1024, version: 'v1' },
    rerank: { endpoint: 'http://127.0.0.1:8088', model: 'bge-reranker', version: 'v1' },
  }, {});
  assert.equal(explicit.hybridSearch.enabled, true);
  assert.equal(explicit.embedding.dim, 1024);
  assert.ok(explicit.rerank);

  const envOnly = resolveHybridSearchConfig(undefined, {
    KNOWLEDGE_HYBRID_SEARCH_ENABLED: 'true',
    KNOWLEDGE_EMBEDDING_ENDPOINT: 'http://10.0.0.5:8000',
    KNOWLEDGE_EMBEDDING_MODEL: 'bge-m3',
    KNOWLEDGE_EMBEDDING_DIM: '1024',
    KNOWLEDGE_EMBEDDING_VERSION: 'v1',
  });
  assert.equal(envOnly.hybridSearch.enabled, true);
  assert.equal(envOnly.embedding.endpoint, 'http://10.0.0.5:8000');

  assert.throws(() => resolveHybridSearchConfig({ embedding: { ...LOCAL_CONFIG, unknownKey: 1 } }, {}), /KNOWLEDGE_CONFIG_INVALID:embedding\.unknownKey/);
  assert.throws(() => resolveHybridSearchConfig({ hybridSearch: 'yes' }, {}), /KNOWLEDGE_CONFIG_INVALID:hybridSearch/);
});

test('隐私门禁在通道解析期拒绝外部未审批端点（DEGRADED，不构造 provider）', () => {
  const externalResolved = resolveHybridSearchConfig({ embedding: { endpoint: 'https://api.cloud.example/v1', model: 'm', dim: 2, version: 'v1' } }, {});
  const channel = resolveEmbeddingChannel(externalResolved);
  assert.equal(channel.status, 'DEGRADED');
  assert.equal(channel.status === 'DEGRADED' ? channel.code : null, 'PRIVACY_EXTERNAL_NOT_ALLOWED');
});

test('降级矩阵（QA-4）：flag 关=现状；无 embedding=词法降级；无 pgvector=应用层余弦退路；全齐=pgvector', () => {
  const off = evaluateHybridReadiness(resolveHybridSearchConfig(undefined, {}), { pgvectorAvailable: true });
  assert.equal(off.mode, 'disabled');
  assert.deepEqual(off.capabilityNames, ['FTS5_TRIGRAM', 'SCOPED_UNICODE_SUBSTRING']);

  const noEmbedding = evaluateHybridReadiness(resolveHybridSearchConfig({ hybridSearch: { enabled: true } }, {}), { pgvectorAvailable: true });
  assert.equal(noEmbedding.mode, 'lexical-only');
  assert.ok(noEmbedding.degraded.some((d) => d.channel === 'embedding' && d.reason === 'EMBEDDING_NOT_CONFIGURED'));
  assert.ok(noEmbedding.degraded.some((d) => d.channel === 'rerank'));

  const appCosine = evaluateHybridReadiness(explicitConfig(), { pgvectorAvailable: false, embeddingAvailable: true, rerankAvailable: true });
  assert.equal(appCosine.mode, 'hybrid-app-cosine');
  assert.ok(appCosine.capabilityNames.includes('VECTOR_APP_COSINE'));
  assert.ok(appCosine.degraded.some((d) => d.reason === 'PGVECTOR_UNAVAILABLE_APP_COSINE_FALLBACK'));

  const full = evaluateHybridReadiness(explicitConfig(), { pgvectorAvailable: true, embeddingAvailable: true, rerankAvailable: true });
  assert.equal(full.mode, 'hybrid-pgvector');
  assert.ok(full.capabilityNames.includes('VECTOR_PGVECTOR'));
  assert.deepEqual(full.degraded, []);

  const rerankDown = evaluateHybridReadiness(explicitConfig(), { pgvectorAvailable: true, embeddingAvailable: true, rerankAvailable: false });
  assert.equal(rerankDown.mode, 'hybrid-pgvector');
  assert.ok(rerankDown.degraded.some((d) => d.channel === 'rerank' && d.reason === 'RERANK_UNAVAILABLE'));
});

test('可注入 stub：确定性向量供检索融合方 PG-free 自测', async () => {
  const stub = createStubEmbeddingProvider({ modelId: 'stub', dim: 3, version: 't' }, (text) => [text.length, 1, 0]);
  const outcome = await stub.embed(['abc', 'de']);
  assert.equal(outcome.status, 'OK');
  assert.deepEqual(outcome.status === 'OK' ? outcome.vectors : null, [[3, 1, 0], [2, 1, 0]]);
  assert.deepEqual(stub.calls, [['abc', 'de']]);
});

function explicitConfig() {
  return resolveHybridSearchConfig({
    hybridSearch: { enabled: true },
    embedding: { endpoint: 'http://127.0.0.1:11434/v1', model: 'bge-m3', dim: 2, version: 'v1' },
    rerank: { endpoint: 'http://127.0.0.1:8088', model: 'bge-reranker', version: 'v1' },
  }, {});
}

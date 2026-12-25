// 回填用的最小 embedding HTTP 客户端（OpenAI-compatible embeddings）。
// 与 packages/platform-knowledge/src/embedding/http-provider.ts 同一合同（超时/重试上限/部分失败/
// DEGRADED 不抛崩）；scripts 层不 import 包内 TS（与 model-route-sync 镜像校验规则的先例一致），
// 隐私门禁规则以此处实现为准并交叉引用 src/embedding/privacy.ts（改一处必须同步另一处）。
// D1 红线：默认仅本地/私有端点；外部端点必须 --allow-external + 非空审批引用 + 脱敏钩子，缺失拒绝调用。

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_RETRIES = 2;

/** 与 src/embedding/privacy.ts classifyEndpoint 同口径：loopback/RFC1918 私网 → local；其余 external。 */
function classifyEndpoint(endpoint) {
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return { scope: 'external', hostname: '', invalid: true };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { scope: 'external', hostname: '', invalid: true };
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return { scope: 'loopback', hostname };
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    const inRange = m.slice(1).every((o) => Number(o) <= 255)
      && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
    if (inRange) return { scope: 'private', hostname };
  }
  if (hostname.endsWith('.local')) return { scope: 'private', hostname };
  return { scope: 'external', hostname };
}

/** 启用/调用前门禁（失败关闭）：external 必须 allowExternal=true 且 privacyApprovalRef 非空。 */
function checkEndpointPrivacy({ endpoint, allowExternal, privacyApprovalRef }) {
  const { scope, hostname, invalid } = classifyEndpoint(endpoint);
  if (scope === 'external') {
    if (invalid) return { allowed: false, code: 'PRIVACY_ENDPOINT_INVALID', reason: `端点不是合法 http(s) URL：${JSON.stringify(endpoint)}` };
    if (allowExternal !== true) {
      return { allowed: false, code: 'PRIVACY_EXTERNAL_NOT_ALLOWED', reason: `端点 ${hostname} 不在 loopback/私网白名单且未显式声明 allowExternal:true（D1：默认本地/私有，禁云 API 传知识正文）` };
    }
    if (typeof privacyApprovalRef !== 'string' || privacyApprovalRef.trim() === '') {
      return { allowed: false, code: 'PRIVACY_APPROVAL_REF_MISSING', reason: '外部通道必须携带非空 privacyApprovalRef（脱敏+数据分级审批引用），缺失/为空一律拒绝' };
    }
  }
  return { allowed: true, scope, hostname };
}

/** 创建可重试的 embed 函数：返回 { status:'OK', vectors, failedIndexes } | { status:'DEGRADED', code, reason }。 */
function createEmbedClient({ endpoint, model, dim, apiKeyEnv, timeoutMs, maxRetries, fetchImpl }) {
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const timeout = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const attempts = 1 + (maxRetries ?? DEFAULT_MAX_RETRIES);
  return async function embed(texts) {
    const gate = checkEndpointPrivacy({ endpoint });
    if (!gate.allowed) return { status: 'DEGRADED', code: gate.code, reason: gate.reason };
    const apiKey = apiKeyEnv ? process.env[apiKeyEnv.startsWith('env:') ? apiKeyEnv.slice(4) : apiKeyEnv] : undefined;
    if (apiKeyEnv && (!apiKey || apiKey === '')) {
      return { status: 'DEGRADED', code: 'EMBEDDING_CREDENTIAL_MISSING', reason: `凭据环境变量缺失：${apiKeyEnv}` };
    }
    const url = `${endpoint.replace(/\/+$/, '')}${endpoint.replace(/\/+$/, '').endsWith('/embeddings') ? '' : '/embeddings'}`;
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    let lastTimedOut = false;
    let lastStatus = 0;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const timeoutSignal = AbortSignal.timeout(timeout);
      try {
        const response = await fetchFn(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model, input: [...texts] }),
          signal: timeoutSignal,
        });
        lastStatus = response.status;
        if (response.ok) {
          const json = await response.json();
          const rows = Array.isArray(json?.data) ? json.data : undefined;
          if (!rows) return { status: 'DEGRADED', code: 'EMBEDDING_RESPONSE_INVALID', reason: '响应缺少 data 数组（OpenAI-compatible embeddings 形状）' };
          const vectors = new Array(texts.length).fill(undefined);
          const failedIndexes = [];
          let failureReason;
          for (let i = 0; i < texts.length; i += 1) {
            const embedding = rows.find((r) => r && r.index === i)?.embedding;
            if (!Array.isArray(embedding) || embedding.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
              failedIndexes.push(i);
              failureReason = `第 ${i} 条向量缺失或含非有限数值`;
            } else if (dim && embedding.length !== dim) {
              failedIndexes.push(i);
              failureReason = `第 ${i} 条向量维度 ${embedding.length} 与声明 dim=${dim} 不符`;
            } else {
              vectors[i] = embedding;
            }
          }
          return { status: 'OK', vectors, failedIndexes, failureReason };
        }
        const retryable = response.status >= 500 || response.status === 429;
        if (!retryable || attempt === attempts) break;
      } catch {
        lastTimedOut = timeoutSignal.aborted;
        if (attempt === attempts) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
    if (lastTimedOut) return { status: 'DEGRADED', code: 'EMBEDDING_TIMEOUT', reason: `端点 ${url} 超时（timeoutMs=${timeout}）` };
    if (lastStatus >= 400) return { status: 'DEGRADED', code: lastStatus >= 500 || lastStatus === 429 ? 'EMBEDDING_RETRY_EXHAUSTED' : 'EMBEDDING_ENDPOINT_UNAVAILABLE', reason: `端点 ${url} 返回 HTTP ${lastStatus}` };
    return { status: 'DEGRADED', code: 'EMBEDDING_ENDPOINT_UNAVAILABLE', reason: `端点 ${url} 不可达（网络错误）` };
  };
}

module.exports = { classifyEndpoint, checkEndpointPrivacy, createEmbedClient };

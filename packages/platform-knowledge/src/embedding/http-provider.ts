/** 本地 HTTP 适配（KNOWLEDGE-UPGRADE-PLAN-20261221 D1）：
 *  - embeddings：OpenAI-compatible `POST {base}/embeddings`（{model, input} → data:[{index, embedding}]）。
 *  - rerank：通用 JSON `POST {base}/rerank`（{model, query, documents}），响应接受
 *    results:[{index,score}] / scores:[number|{index,score}] 两种常见形状。
 *  运行期合同：超时（AbortSignal.timeout + 调用方 signal 合并）、重试上限（仅网络错/超时/5xx/429，
 *  4xx 快败）、部分失败显式登记 failedIndexes；所有运行期失败返回 DEGRADED，绝不抛崩检索。
 *  隐私门禁：装配期与每次调用期双重复检（privacy.ts）；外部通道必须装配脱敏钩子。 */
import type {
  EmbeddingOutcome,
  EmbeddingProvider,
  EmbeddingModelIdentity,
  RerankOutcome,
  RerankProvider,
  RerankModelIdentity,
} from './types.ts';
import { checkPrivacyGate, checkPrivacyForCall, type SanitizeTextHook } from './privacy.ts';

export interface EmbeddingEndpointConfig {
  /** http(s) 端点；OpenAI-compatible 允许给 base URL（自动补 /embeddings），给全路径则原样使用。 */
  endpoint: string;
  model: string;
  /** 模型向量维度（必填，三元组身份的一部分）：逐向量核对，不符计为该槽位失败。 */
  dim: number;
  version: string;
  /** 凭据以 `env:VAR` 引用（S-04 口径）；env 缺失 = 调用期 CREDENTIAL_MISSING 降级，不静默空值。 */
  apiKeyEnv?: string;
  timeoutMs?: number;
  maxRetries?: number;
  allowExternal?: boolean;
  privacyApprovalRef?: string;
  sanitize?: SanitizeTextHook;
  /** 测试注入点；缺省 globalThis.fetch。 */
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
}

export interface RerankEndpointConfig extends Omit<EmbeddingEndpointConfig, 'dim'> {}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 100;

function requireString(config: Record<string, unknown>, field: string): string {
  const value = config[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`KNOWLEDGE_EMBEDDING_CONFIG_INVALID:${field}`);
  }
  return value;
}

function requirePositiveInt(config: Record<string, unknown>, field: string): number {
  const value = config[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`KNOWLEDGE_EMBEDDING_CONFIG_INVALID:${field}`);
  }
  return value;
}

function validateEndpointShape(config: Record<string, unknown>): void {
  for (const key of Object.keys(config)) {
    if (!['endpoint', 'model', 'dim', 'version', 'apiKeyEnv', 'timeoutMs', 'maxRetries', 'allowExternal', 'privacyApprovalRef', 'sanitize', 'fetchImpl', 'retryDelayMs'].includes(key)) {
      throw new Error(`KNOWLEDGE_EMBEDDING_CONFIG_INVALID:${key}`);
    }
  }
}

function resolveApiKey(apiKeyEnv: string | undefined): { kind: 'none' } | { kind: 'ok'; token: string } | { kind: 'missing' } {
  if (!apiKeyEnv) return { kind: 'none' };
  const ref = apiKeyEnv.startsWith('env:') ? apiKeyEnv.slice('env:'.length) : apiKeyEnv;
  const actual = process.env[ref];
  if (actual === undefined || actual === '') return { kind: 'missing' };
  return { kind: 'ok', token: actual };
}

function joinUrl(endpoint: string, suffix: string): string {
  const trimmed = endpoint.replace(/\/+$/, '');
  return trimmed.endsWith(suffix) ? trimmed : `${trimmed}${suffix}`;
}

function mergeSignal(signal: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; timedOut: () => boolean } {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  return { signal: combined, timedOut: () => timeoutSignal.aborted };
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 429;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface HttpCallResult {
  ok: boolean;
  status: number;
  json: unknown;
  timedOut: boolean;
  networkError: boolean;
}

async function postJson(
  url: string,
  body: unknown,
  apiKeyEnv: string | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  codePrefix: 'EMBEDDING' | 'RERANK',
): Promise<HttpCallResult> {
  const { signal: merged, timedOut } = mergeSignal(signal, timeoutMs);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const apiKey = resolveApiKey(apiKeyEnv);
  if (apiKey.kind === 'ok') headers.authorization = `Bearer ${apiKey.token}`;
  try {
    // 重定向一律失败关闭：私网端点若被 307/308 重定向到外部主机，等于把未脱敏正文外泄。
    // redirect:'error' 让 fetch 在跟随前抛错；redirected/url 复检兜住不尊守该选项的自定义 fetchImpl。
    const response = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: merged, redirect: 'error' });
    // 自定义 fetchImpl 可能不回填 response.url：缺省时按未重定向处理，只依 redirected 判定。
    const landed = typeof response.url === 'string' && response.url !== '' ? new URL(response.url, url).href : new URL(url).href;
    if (response.redirected || landed !== new URL(url).href) {
      return { ok: false, status: 0, json: undefined, timedOut: false, networkError: false };
    }
    let json: unknown = undefined;
    try {
      json = await response.json();
    } catch {
      json = undefined;
    }
    return { ok: response.ok, status: response.status, json, timedOut: false, networkError: false };
  } catch {
    return { ok: false, status: 0, json: undefined, timedOut: timedOut(), networkError: true };
  }
}

async function callWithRetry(
  url: string,
  body: unknown,
  config: { apiKeyEnv?: string; timeoutMs?: number; maxRetries?: number; retryDelayMs?: number; fetchImpl?: typeof fetch; signal?: AbortSignal },
  codePrefix: 'EMBEDDING' | 'RERANK',
): Promise<{ outcome: 'ok'; json: unknown } | { outcome: 'degraded'; code: `${string}`; reason: string; attempts: number }> {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryDelayMs = config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const attempts = 1 + maxRetries;
  const missingCredential = resolveApiKey(config.apiKeyEnv).kind === 'missing';
  if (missingCredential) {
    return { outcome: 'degraded', code: `${codePrefix}_CREDENTIAL_MISSING`, reason: `凭据环境变量缺失：${config.apiKeyEnv}`, attempts: 0 };
  }
  let lastStatus = 0;
  let lastTimedOut = false;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = await postJson(url, body, config.apiKeyEnv, config.signal, timeoutMs, fetchImpl, codePrefix);
    if (result.ok) return { outcome: 'ok', json: result.json };
    lastStatus = result.status;
    lastTimedOut = result.timedOut;
    const retryable = result.timedOut || result.networkError || isRetryableStatus(result.status);
    if (!retryable || attempt === attempts) break;
    await sleep(retryDelayMs * attempt);
  }
  if (lastTimedOut) {
    return { outcome: 'degraded', code: `${codePrefix}_TIMEOUT`, reason: `端点 ${url} 超时（timeoutMs=${timeoutMs}）`, attempts };
  }
  if (lastStatus >= 400) {
    return {
      outcome: 'degraded',
      code: isRetryableStatus(lastStatus) ? `${codePrefix}_RETRY_EXHAUSTED` : `${codePrefix}_ENDPOINT_UNAVAILABLE`,
      reason: `端点 ${url} 返回 HTTP ${lastStatus}${isRetryableStatus(lastStatus) ? `（重试 ${attempts} 次耗尽）` : '（4xx 快败，不重试）'}`,
      attempts,
    };
  }
  return { outcome: 'degraded', code: `${codePrefix}_ENDPOINT_UNAVAILABLE`, reason: `端点 ${url} 不可达（网络错误）`, attempts };
}

function sanitizeAll(texts: readonly string[], sanitize?: SanitizeTextHook): string[] {
  return typeof sanitize === 'function' ? texts.map((t) => sanitize(t)) : [...texts];
}

/** 装配期校验配置形状（非法即抛，失败关闭）+ 隐私门禁复检；运行期失败一律 DEGRADED。 */
export function createHttpEmbeddingProvider(config: EmbeddingEndpointConfig): EmbeddingProvider {
  validateEndpointShape(config as unknown as Record<string, unknown>);
  const endpoint = requireString(config as unknown as Record<string, unknown>, 'endpoint');
  const model = requireString(config as unknown as Record<string, unknown>, 'model');
  const version = requireString(config as unknown as Record<string, unknown>, 'version');
  const dim = requirePositiveInt(config as unknown as Record<string, unknown>, 'dim');
  const privacy = { endpoint, allowExternal: config.allowExternal, privacyApprovalRef: config.privacyApprovalRef };
  const gate = checkPrivacyGate(privacy);
  if (!gate.allowed) throw new Error(`KNOWLEDGE_EMBEDDING_PRIVACY_GATE:${gate.code}:${gate.reason}`);
  const identity: EmbeddingModelIdentity = { modelId: model, dim, version };
  return {
    kind: 'embedding',
    identity,
    async embed(texts, options) {
      if (!Array.isArray(texts) || texts.length === 0) {
        return { status: 'OK', identity, vectors: [], failedIndexes: [] };
      }
      const callGate = checkPrivacyForCall({ ...privacy, sanitize: config.sanitize });
      if (!callGate.allowed) return { status: 'DEGRADED', code: callGate.code, reason: callGate.reason, attempts: 0 };
      const payload = sanitizeAll(texts, config.sanitize);
      const result = await callWithRetry(joinUrl(endpoint, '/embeddings'), { model, input: payload }, { ...config, signal: options?.signal }, 'EMBEDDING');
      if (result.outcome === 'degraded') return { status: 'DEGRADED', code: result.code as never, reason: result.reason, attempts: result.attempts };
      const rows = Array.isArray((result.json as { data?: unknown })?.data) ? (result.json as { data: Array<{ index?: unknown; embedding?: unknown }> }).data : undefined;
      if (!rows) {
        return { status: 'DEGRADED', code: 'EMBEDDING_RESPONSE_INVALID', reason: '响应缺少 data 数组（OpenAI-compatible embeddings 形状）', attempts: 1 };
      }
      const vectors: Array<number[] | undefined> = new Array(texts.length).fill(undefined);
      const failedIndexes: number[] = [];
      let failureReason: string | undefined;
      for (let i = 0; i < texts.length; i += 1) {
        const row = rows.find((r) => r && r.index === i);
        const embedding = row?.embedding;
        if (!Array.isArray(embedding) || embedding.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
          failedIndexes.push(i);
          failureReason = `第 ${i} 条向量缺失或含非有限数值`;
          continue;
        }
        if (dim !== undefined && embedding.length !== dim) {
          failedIndexes.push(i);
          failureReason = `第 ${i} 条向量维度 ${embedding.length} 与声明 dim=${dim} 不符`;
          continue;
        }
        vectors[i] = embedding;
      }
      return { status: 'OK', identity, vectors, failedIndexes, ...(failureReason !== undefined ? { failureReason } : {}) };
    },
  };
}

export function createHttpRerankProvider(config: RerankEndpointConfig): RerankProvider {
  validateEndpointShape(config as unknown as Record<string, unknown>);
  const endpoint = requireString(config as unknown as Record<string, unknown>, 'endpoint');
  const model = requireString(config as unknown as Record<string, unknown>, 'model');
  const version = requireString(config as unknown as Record<string, unknown>, 'version');
  const privacy = { endpoint, allowExternal: config.allowExternal, privacyApprovalRef: config.privacyApprovalRef };
  const gate = checkPrivacyGate(privacy);
  if (!gate.allowed) throw new Error(`KNOWLEDGE_RERANK_PRIVACY_GATE:${gate.code}:${gate.reason}`);
  const identity: RerankModelIdentity = { modelId: model, version };
  return {
    kind: 'rerank',
    identity,
    async rerank(query, documents, options) {
      if (!Array.isArray(documents) || documents.length === 0) {
        return { status: 'OK', identity, scores: [], failedIndexes: [] };
      }
      const callGate = checkPrivacyForCall({ ...privacy, sanitize: config.sanitize });
      if (!callGate.allowed) return { status: 'DEGRADED', code: callGate.code, reason: callGate.reason, attempts: 0 };
      const payloadDocs = sanitizeAll(documents, config.sanitize);
      const result = await callWithRetry(joinUrl(endpoint, '/rerank'), { model, query, documents: payloadDocs }, { ...config, signal: options?.signal }, 'RERANK');
      if (result.outcome === 'degraded') return { status: 'DEGRADED', code: result.code as never, reason: result.reason, attempts: result.attempts };
      const json = result.json as { results?: unknown; scores?: unknown };
      const scores: Array<number | undefined> = new Array(documents.length).fill(undefined);
      const failedIndexes: number[] = [];
      let failureReason: string | undefined;
      const readScore = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
      if (Array.isArray(json.results)) {
        for (let i = 0; i < documents.length; i += 1) {
          const row = (json.results as Array<{ index?: unknown; score?: unknown } | number>).find((r) => (typeof r === 'object' && r !== null ? r.index === i : r === i));
          const score = typeof row === 'object' && row !== null ? readScore(row.score) : undefined;
          if (score === undefined) {
            failedIndexes.push(i);
            failureReason = `第 ${i} 条文档分数缺失`;
          } else {
            scores[i] = score;
          }
        }
      } else if (Array.isArray(json.scores)) {
        for (let i = 0; i < documents.length; i += 1) {
          const entry = (json.scores as Array<number | { index?: unknown; score?: unknown }>)[i];
          const score = typeof entry === 'number' ? readScore(entry) : typeof entry === 'object' && entry !== null ? readScore((entry as { score?: unknown }).score) : undefined;
          if (score === undefined) {
            failedIndexes.push(i);
            failureReason = `第 ${i} 条文档分数缺失`;
          } else {
            scores[i] = score;
          }
        }
      } else {
        return { status: 'DEGRADED', code: 'RERANK_RESPONSE_INVALID', reason: '响应缺少 results/scores 数组（通用 rerank JSON 形状）', attempts: 1 };
      }
      return { status: 'OK', identity, scores, failedIndexes, ...(failureReason !== undefined ? { failureReason } : {}) };
    },
  };
}

/** 混合检索特征开关与降级矩阵（KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1 / D2 / D5 / QA-4）：
 *  - 默认关闭：`hybridSearch`/`embedding`/`rerank` 未配置一律 disabled（flag off = 与现状一致，词法不受影响）。
 *  - 配置来源：knowledge 配置段（model-routes 同步出的 knowledge config）或环境变量覆盖（env 优先）。
 *  - 降级矩阵：flag off → disabled；无 embedding/rerank → DEGRADED 标记；无 pgvector → 应用层余弦退路
 *    （能力名降级、同一接口）；词法通道永远保留（embedding 超时/不可用 → 词法 + DEGRADED，检索不崩）。
 *  - 校验失败关闭：未知键/形状错误显式抛 KNOWLEDGE_CONFIG_INVALID:*，与 cordis 配置校验同一口径。
 *  纯函数无 I/O：pgvector 可用性由调用方探测后注入。 */
import type { EmbeddingModelIdentity, EmbeddingProvider, EmbeddingOutcome, RerankProvider, RerankOutcome } from './types.ts';
import { createHttpEmbeddingProvider, createHttpRerankProvider, type EmbeddingEndpointConfig, type RerankEndpointConfig } from './http-provider.ts';

export interface HybridSearchConfigInput {
  hybridSearch?: boolean | { enabled?: boolean };
  embedding?: EmbeddingEndpointConfigInput;
  rerank?: RerankEndpointConfigInput;
}

export interface EmbeddingEndpointConfigInput {
  endpoint: string;
  model: string;
  dim?: number;
  version: string;
  apiKeyEnv?: string;
  timeoutMs?: number;
  maxRetries?: number;
  allowExternal?: boolean;
  privacyApprovalRef?: string;
}

export interface RerankEndpointConfigInput extends Omit<EmbeddingEndpointConfigInput, 'dim'> {}

export interface ResolvedHybridSearchConfig {
  hybridSearch: { enabled: boolean };
  embedding: Required<Pick<EmbeddingEndpointConfigInput, 'endpoint' | 'model' | 'version'>> & Partial<Pick<EmbeddingEndpointConfigInput, 'apiKeyEnv' | 'timeoutMs' | 'maxRetries' | 'allowExternal' | 'privacyApprovalRef'>> & { dim: number };
  rerank?: Required<Pick<RerankEndpointConfigInput, 'endpoint' | 'model' | 'version'>> & Partial<Pick<RerankEndpointConfigInput, 'apiKeyEnv' | 'timeoutMs' | 'maxRetries' | 'allowExternal' | 'privacyApprovalRef'>>;
}

const EMBEDDING_KEYS = ['endpoint', 'model', 'dim', 'version', 'apiKeyEnv', 'timeoutMs', 'maxRetries', 'allowExternal', 'privacyApprovalRef'];
const RERANK_KEYS = EMBEDDING_KEYS.filter((k) => k !== 'dim');

function invalid(field: string): never {
  throw new Error(`KNOWLEDGE_CONFIG_INVALID:${field}`);
}

function parseChannel(raw: unknown, field: 'embedding' | 'rerank'): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(field);
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    const allowed = field === 'embedding' ? EMBEDDING_KEYS : RERANK_KEYS;
    if (!allowed.includes(key)) invalid(`${field}.${key}`);
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.endpoint !== 'string' || record.endpoint.trim() === '') invalid(`${field}.endpoint`);
  if (typeof record.model !== 'string' || record.model.trim() === '') invalid(`${field}.model`);
  if (typeof record.version !== 'string' || record.version.trim() === '') invalid(`${field}.version`);
  if (field === 'embedding' && (typeof record.dim !== 'number' || !Number.isSafeInteger(record.dim) || record.dim < 1)) invalid('embedding.dim');
  for (const key of ['apiKeyEnv', 'timeoutMs', 'maxRetries', 'allowExternal', 'privacyApprovalRef']) {
    const value = record[key];
    if (value === undefined) continue;
    if (key === 'timeoutMs' || key === 'maxRetries') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) invalid(`${field}.${key}`);
    } else if (key === 'allowExternal') {
      if (typeof value !== 'boolean') invalid(`${field}.allowExternal`);
    } else if (typeof value !== 'string' || value.trim() === '') {
      invalid(`${field}.${key}`);
    }
  }
  return record;
}

function parseEnabled(raw: HybridSearchConfigInput['hybridSearch']): boolean {
  if (raw === undefined) return false;
  if (typeof raw === 'boolean') return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of Object.keys(raw)) if (key !== 'enabled') invalid('hybridSearch.' + key);
    return raw.enabled === true;
  }
  invalid('hybridSearch');
}

function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = env[name];
  return value !== undefined && value !== '' ? value : undefined;
}

function envInt(env: Record<string, string | undefined>, name: string): number | undefined {
  const value = envValue(env, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) invalid(name);
  return parsed;
}

function envBool(env: Record<string, string | undefined>, name: string): boolean | undefined {
  const value = envValue(env, name);
  if (value === undefined) return undefined;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  invalid(name);
}

function mergeChannel(record: Record<string, unknown> | undefined, env: Record<string, string | undefined>, prefix: 'EMBEDDING' | 'RERANK'): Record<string, unknown> | undefined {
  const pick = (key: string, envName: string): unknown => {
    const fromEnv = envValue(env, envName);
    if (fromEnv !== undefined) return fromEnv;
    return record?.[key];
  };
  const endpoint = pick('endpoint', `KNOWLEDGE_${prefix}_ENDPOINT`);
  if (endpoint === undefined) return undefined;
  const merged: Record<string, unknown> = { endpoint };
  const model = pick('model', `KNOWLEDGE_${prefix}_MODEL`);
  const version = pick('version', `KNOWLEDGE_${prefix}_VERSION`);
  if (model === undefined) invalid(`${prefix === 'EMBEDDING' ? 'embedding' : 'rerank'}.model`);
  if (version === undefined) invalid(`${prefix === 'EMBEDDING' ? 'embedding' : 'rerank'}.version`);
  merged.model = model;
  merged.version = version;
  const dim = prefix === 'EMBEDDING' ? (envInt(env, 'KNOWLEDGE_EMBEDDING_DIM') ?? record?.['dim']) : undefined;
  if (prefix === 'EMBEDDING') {
    if (typeof dim !== 'number' || !Number.isSafeInteger(dim) || dim < 1) invalid('embedding.dim');
    merged.dim = dim;
  }
  const timeoutMs = envInt(env, `KNOWLEDGE_${prefix}_TIMEOUT_MS`) ?? record?.['timeoutMs'];
  if (timeoutMs !== undefined) merged.timeoutMs = timeoutMs;
  const maxRetries = envInt(env, `KNOWLEDGE_${prefix}_MAX_RETRIES`) ?? record?.['maxRetries'];
  if (maxRetries !== undefined) merged.maxRetries = maxRetries;
  const allowExternal = envBool(env, `KNOWLEDGE_${prefix}_ALLOW_EXTERNAL`) ?? record?.['allowExternal'];
  if (allowExternal !== undefined) merged.allowExternal = allowExternal;
  const approval = pick('privacyApprovalRef', `KNOWLEDGE_${prefix}_PRIVACY_APPROVAL_REF`);
  if (approval !== undefined) merged.privacyApprovalRef = approval;
  const apiKeyEnv = pick('apiKeyEnv', `KNOWLEDGE_${prefix}_API_KEY_ENV`);
  if (apiKeyEnv !== undefined) merged.apiKeyEnv = apiKeyEnv;
  return merged;
}

/** 解析默认关闭的混合检索配置。env 覆盖 config 段；二者皆缺 = 各通道未配置（disabled）。 */
export function resolveHybridSearchConfig(raw: HybridSearchConfigInput | undefined, env: Record<string, string | undefined> = process.env): ResolvedHybridSearchConfig {
  if (raw !== undefined && (typeof raw !== 'object' || Array.isArray(raw))) invalid('hybridSearch');
  for (const key of Object.keys(raw ?? {})) {
    if (!['hybridSearch', 'embedding', 'rerank'].includes(key)) invalid(key);
  }
  const enabledFlag = parseEnabled(raw?.hybridSearch) || envBool(env, 'KNOWLEDGE_HYBRID_SEARCH_ENABLED') === true;
  const embeddingRecord = mergeChannel(parseChannel(raw?.embedding, 'embedding'), env, 'EMBEDDING');
  const rerankRecord = mergeChannel(parseChannel(raw?.rerank, 'rerank'), env, 'RERANK');
  return {
    hybridSearch: { enabled: enabledFlag },
    embedding: embeddingRecord as ResolvedHybridSearchConfig['embedding'],
    ...(rerankRecord !== undefined ? { rerank: rerankRecord as ResolvedHybridSearchConfig['rerank'] } : {}),
  };
}

/** 降级矩阵（QA-4）：入参注入各通道可用性与 pgvector 探测结果，纯函数。 */
export interface HybridReadiness {
  /** flag：关闭时行为与现状一致（仅词法）。 */
  enabled: boolean;
  mode: 'disabled' | 'lexical-only' | 'hybrid-pgvector' | 'hybrid-app-cosine';
  /** 每项降级都带原因，绝不静默。 */
  degraded: Array<{ channel: 'vector' | 'rerank' | 'embedding'; reason: string }>;
  /** 能力名：词法沿用既有口径；向量通道按主路径/退路分别命名（能力名降级可见）。 */
  capabilityNames: string[];
}

export function evaluateHybridReadiness(
  config: ResolvedHybridSearchConfig,
  availability: { pgvectorAvailable: boolean; embeddingAvailable?: boolean; rerankAvailable?: boolean },
): HybridReadiness {
  const lexicalNames = ['FTS5_TRIGRAM', 'SCOPED_UNICODE_SUBSTRING'];
  if (!config.hybridSearch.enabled) {
    return { enabled: false, mode: 'disabled', degraded: [], capabilityNames: lexicalNames };
  }
  const degraded: HybridReadiness['degraded'] = [];
  const embeddingMissing = config.embedding === undefined || availability.embeddingAvailable === false;
  if (embeddingMissing) {
    degraded.push({ channel: 'embedding', reason: config.embedding === undefined ? 'EMBEDDING_NOT_CONFIGURED' : 'EMBEDDING_UNAVAILABLE' });
  }
  if (config.rerank === undefined || availability.rerankAvailable === false) {
    degraded.push({ channel: 'rerank', reason: config.rerank === undefined ? 'RERANK_NOT_CONFIGURED' : 'RERANK_UNAVAILABLE' });
  }
  if (embeddingMissing) {
    return { enabled: true, mode: 'lexical-only', degraded, capabilityNames: lexicalNames };
  }
  if (!availability.pgvectorAvailable) {
    degraded.push({ channel: 'vector', reason: 'PGVECTOR_UNAVAILABLE_APP_COSINE_FALLBACK' });
    return {
      enabled: true,
      mode: 'hybrid-app-cosine',
      degraded,
      capabilityNames: [...lexicalNames, 'VECTOR_APP_COSINE'],
    };
  }
  return { enabled: true, mode: 'hybrid-pgvector', degraded, capabilityNames: [...lexicalNames, 'VECTOR_PGVECTOR'] };
}

/** 能力探测：配置缺失/形状非法/隐私门禁拒绝 → 调用方得到明确的 disabled/degraded 结论，不构造 provider。 */
export type ChannelResolution =
  | { status: 'DISABLED'; reason: string }
  | { status: 'DEGRADED'; code: string; reason: string }
  | { status: 'AVAILABLE'; provider: EmbeddingProvider };

export function resolveEmbeddingChannel(config: ResolvedHybridSearchConfig): ChannelResolution {
  if (config.embedding === undefined) return { status: 'DISABLED', reason: 'EMBEDDING_NOT_CONFIGURED' };
  const record = config.embedding as unknown as Record<string, unknown>;
  try {
    return { status: 'AVAILABLE', provider: createHttpEmbeddingProvider(record as unknown as EmbeddingEndpointConfig) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = message.startsWith('KNOWLEDGE_EMBEDDING_PRIVACY_GATE:') ? message.split(':')[1] : 'EMBEDDING_ENDPOINT_UNAVAILABLE';
    return { status: 'DEGRADED', code, reason: message };
  }
}

export type RerankChannelResolution =
  | { status: 'DISABLED'; reason: string }
  | { status: 'DEGRADED'; code: string; reason: string }
  | { status: 'AVAILABLE'; provider: RerankProvider };

export function resolveRerankChannel(config: ResolvedHybridSearchConfig): RerankChannelResolution {
  if (config.rerank === undefined) return { status: 'DISABLED', reason: 'RERANK_NOT_CONFIGURED' };
  const record = config.rerank as unknown as Record<string, unknown>;
  try {
    return { status: 'AVAILABLE', provider: createHttpRerankProvider(record as unknown as RerankEndpointConfig) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = message.startsWith('KNOWLEDGE_RERANK_PRIVACY_GATE:') ? message.split(':')[1] : 'RERANK_ENDPOINT_UNAVAILABLE';
    return { status: 'DEGRADED', code, reason: message };
  }
}

/** 可注入测试 stub：确定性向量/分数，供 PG-free 单测与检索融合方自测使用。 */
export function createStubEmbeddingProvider(identity: EmbeddingModelIdentity, vectorFor: (text: string) => number[]): EmbeddingProvider & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    kind: 'embedding',
    identity,
    calls,
    async embed(texts: readonly string[]): Promise<EmbeddingOutcome> {
      calls.push([...texts]);
      return { status: 'OK', identity, vectors: texts.map((t) => vectorFor(t)), failedIndexes: [] };
    },
  };
}

export function createStubRerankProvider(identity: { modelId: string; version: string }, scoreFor: (query: string, doc: string) => number): RerankProvider & { calls: Array<{ query: string; documents: string[] }> } {
  const calls: Array<{ query: string; documents: string[] }> = [];
  return {
    kind: 'rerank',
    identity,
    calls,
    async rerank(query: string, documents: readonly string[]): Promise<RerankOutcome> {
      calls.push({ query, documents: [...documents] });
      return { status: 'OK', identity, scores: documents.map((d) => scoreFor(query, d)), failedIndexes: [] };
    },
  };
}

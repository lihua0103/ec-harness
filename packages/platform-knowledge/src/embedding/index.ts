/** embedding/rerank 适配层公共出口（Phase 1 第一批：只提供接口/存储/回填，检索融合接线在下一单）。 */
export type {
  EmbeddingModelIdentity,
  RerankModelIdentity,
  EmbeddingDegradedCode,
  RerankDegradedCode,
  EmbeddingOutcome,
  RerankOutcome,
  EmbeddingProvider,
  RerankProvider,
} from './types.ts';
export {
  classifyEndpoint,
  checkPrivacyGate,
  checkPrivacyForCall,
  type PrivacyGateInput,
  type PrivacyGateResult,
  type PrivacyScope,
  type SanitizeTextHook,
} from './privacy.ts';
export {
  createHttpEmbeddingProvider,
  createHttpRerankProvider,
  type EmbeddingEndpointConfig,
  type RerankEndpointConfig,
} from './http-provider.ts';
export {
  resolveHybridSearchConfig,
  evaluateHybridReadiness,
  resolveEmbeddingChannel,
  resolveRerankChannel,
  createStubEmbeddingProvider,
  createStubRerankProvider,
  type HybridSearchConfigInput,
  type HybridReadiness,
  type ResolvedHybridSearchConfig,
  type ChannelResolution,
  type RerankChannelResolution,
  type EmbeddingEndpointConfigInput,
  type RerankEndpointConfigInput,
} from './config.ts';
export {
  hybridSearchGate,
  DEFAULT_HYBRID_GATE_THRESHOLDS,
  type HybridGateThresholds,
  type HybridEvalBaseline,
  type HybridGateResult,
} from './gate.ts';

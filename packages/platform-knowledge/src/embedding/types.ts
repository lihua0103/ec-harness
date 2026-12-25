/** KNW-UPGRADE Phase 1（docs/KNOWLEDGE-UPGRADE-PLAN-20261221.md D1/D5）：
 *  embedding/rerank 供应商适配层公共契约。不写死供应商：本地 HTTP（OpenAI-compatible embeddings /
 *  通用 rerank JSON）为默认承载，模型身份以 `model_id + dim + version` 三元组透传记录；
 *  换模型走新版本全量重建再切换，不回写旧索引。
 *  红线（ARCH-G0 决策8）：向量只作检索增强信号，绝不作验证/授权依据。
 *  降级合同：provider 运行期不可用/超时/隐私门禁拒绝一律返回 DEGRADED（带原因码），
 *  绝不抛崩检索主链路；配置形状错误在装配期显式抛错（失败关闭）。 */

export interface EmbeddingModelIdentity {
  modelId: string;
  dim: number;
  version: string;
}

export interface RerankModelIdentity {
  modelId: string;
  version: string;
}

/** 降级原因码：调用方可据此决定降级策略（词法回退/标记 DEGRADED）。 */
export type EmbeddingDegradedCode =
  | 'EMBEDDING_NOT_CONFIGURED'
  | 'EMBEDDING_TIMEOUT'
  | 'EMBEDDING_ENDPOINT_UNAVAILABLE'
  | 'EMBEDDING_CREDENTIAL_MISSING'
  | 'EMBEDDING_RESPONSE_INVALID'
  | 'EMBEDDING_RETRY_EXHAUSTED'
  | 'PRIVACY_ENDPOINT_INVALID'
  | 'PRIVACY_EXTERNAL_NOT_ALLOWED'
  | 'PRIVACY_APPROVAL_REF_MISSING'
  | 'PRIVACY_SANITIZE_HOOK_MISSING';

export type RerankDegradedCode =
  | 'RERANK_NOT_CONFIGURED'
  | 'RERANK_TIMEOUT'
  | 'RERANK_ENDPOINT_UNAVAILABLE'
  | 'RERANK_CREDENTIAL_MISSING'
  | 'RERANK_RESPONSE_INVALID'
  | 'RERANK_RETRY_EXHAUSTED'
  | 'PRIVACY_ENDPOINT_INVALID'
  | 'PRIVACY_EXTERNAL_NOT_ALLOWED'
  | 'PRIVACY_APPROVAL_REF_MISSING'
  | 'PRIVACY_SANITIZE_HOOK_MISSING';

/** OK 允许部分失败：`vectors[i] === undefined` 的下标收进 `failedIndexes`，绝不静默丢条目。 */
export type EmbeddingOutcome =
  | {
      status: 'OK';
      identity: EmbeddingModelIdentity;
      /** 与入参 texts 等长；失败槽位为 undefined 并同步登记 failedIndexes。 */
      vectors: Array<number[] | undefined>;
      failedIndexes: number[];
      failureReason?: string;
    }
  | { status: 'DEGRADED'; code: EmbeddingDegradedCode; reason: string; attempts?: number };

export type RerankOutcome =
  | {
      status: 'OK';
      identity: RerankModelIdentity;
      /** 与入参 documents 等长；失败槽位为 undefined 并同步登记 failedIndexes。 */
      scores: Array<number | undefined>;
      failedIndexes: number[];
      failureReason?: string;
    }
  | { status: 'DEGRADED'; code: RerankDegradedCode; reason: string; attempts?: number };

export interface EmbeddingProvider {
  readonly kind: 'embedding';
  readonly identity?: EmbeddingModelIdentity;
  embed(texts: readonly string[], options?: { signal?: AbortSignal }): Promise<EmbeddingOutcome>;
}

export interface RerankProvider {
  readonly kind: 'rerank';
  readonly identity?: RerankModelIdentity;
  rerank(query: string, documents: readonly string[], options?: { signal?: AbortSignal }): Promise<RerankOutcome>;
}

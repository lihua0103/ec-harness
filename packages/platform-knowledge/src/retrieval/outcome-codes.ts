/** EL-08：检索结果码分类——零命中与错误严格分开。
 *
 *  - 零命中：KNOWLEDGE_NO_HIT，正常结果，单独计数，不告警；
 *  - 错误：KNOWLEDGE_RETRIEVAL_ERROR（服务不可用/超时/权限异常等），告警，不得伪装成零命中；
 *  - 无权限拒绝：不返回命中数、不返回命中、不记为正常零命中；
 *  - 不强制引用：任何场景默认不得因未引用知识判失败；既有可配置引用策略（KNOWLEDGE_REF_REQUIRED）
 *    保持原状，本模块不扩大强制范围。 */

export const RETRIEVAL_NO_HIT = 'KNOWLEDGE_NO_HIT';
export const RETRIEVAL_ERROR = 'KNOWLEDGE_RETRIEVAL_ERROR';
export const RETRIEVAL_AUTH_DENIED = 'KNOWLEDGE_AUTH_REQUIRED';

export type RetrievalMetric = 'HIT' | 'NO_HIT' | 'RETRIEVAL_ERROR' | 'AUTH_DENIED';

export interface ClassifyRetrievalOutcomeInput {
  /** 检索命中的条目；缺省（非数组）且无 error 视为响应畸形，按检索错误处理而非零命中。 */
  hits?: readonly unknown[] | null;
  /** 匹配总数（服务端 total=匹配总数，独立于当前页 items）；缺省保持按 hits 的旧口径；
   *  显式非法（非非负安全整数）或与 hits 矛盾（total < hits.length）走既有错误，不伪装零命中。 */
  total?: unknown;
  /** 服务不可用/超时/权限异常等错误；存在即错误，不因 hits 为空而降级为零命中。 */
  error?: unknown;
  /** 受信鉴权结论；显式 false 即拒绝，不返回命中数。 */
  authorized?: boolean;
}

export type RetrievalOutcome =
  | {
      metric: 'HIT';
      code: null;
      alert: false;
      countedAsNoHit: false;
      hitCount: number;
      hits: readonly unknown[];
    }
  | {
      metric: 'NO_HIT';
      code: typeof RETRIEVAL_NO_HIT;
      alert: false;
      countedAsNoHit: true;
      hitCount: 0;
      hits: readonly [];
    }
  | {
      metric: 'RETRIEVAL_ERROR';
      code: typeof RETRIEVAL_ERROR;
      alert: true;
      countedAsNoHit: false;
      hitCount: null;
      hits: null;
      reason: string;
    }
  | {
      metric: 'AUTH_DENIED';
      code: typeof RETRIEVAL_AUTH_DENIED;
      alert: false;
      countedAsNoHit: false;
      hitCount: null;
      hits: null;
    };

function errorReason(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  return 'UNKNOWN_RETRIEVAL_ERROR';
}

/** 分类检索结果：鉴权拒绝优先且不泄露命中数；错误优先于零命中；仅显式空数组才是零命中。 */
export function classifyRetrievalOutcome(input: ClassifyRetrievalOutcomeInput): RetrievalOutcome {
  if (input.authorized === false) {
    return {
      metric: 'AUTH_DENIED',
      code: RETRIEVAL_AUTH_DENIED,
      alert: false,
      countedAsNoHit: false,
      hitCount: null,
      hits: null,
    };
  }
  if (input.error !== undefined && input.error !== null) {
    return {
      metric: 'RETRIEVAL_ERROR',
      code: RETRIEVAL_ERROR,
      alert: true,
      countedAsNoHit: false,
      hitCount: null,
      hits: null,
      reason: errorReason(input.error),
    };
  }
  if (!Array.isArray(input.hits)) {
    return {
      metric: 'RETRIEVAL_ERROR',
      code: RETRIEVAL_ERROR,
      alert: true,
      countedAsNoHit: false,
      hitCount: null,
      hits: null,
      reason: 'RETRIEVAL_HITS_MISSING',
    };
  }
  if (input.total !== undefined) {
    const total = input.total;
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) {
      return {
        metric: 'RETRIEVAL_ERROR',
        code: RETRIEVAL_ERROR,
        alert: true,
        countedAsNoHit: false,
        hitCount: null,
        hits: null,
        reason: 'RETRIEVAL_TOTAL_INVALID',
      };
    }
    if (total < input.hits.length) {
      return {
        metric: 'RETRIEVAL_ERROR',
        code: RETRIEVAL_ERROR,
        alert: true,
        countedAsNoHit: false,
        hitCount: null,
        hits: null,
        reason: 'RETRIEVAL_TOTAL_CONTRADICTS_HITS',
      };
    }
    if (total === 0) {
      return {
        metric: 'NO_HIT',
        code: RETRIEVAL_NO_HIT,
        alert: false,
        countedAsNoHit: true,
        hitCount: 0,
        hits: [],
      };
    }
    return {
      metric: 'HIT',
      code: null,
      alert: false,
      countedAsNoHit: false,
      hitCount: total,
      hits: input.hits,
    };
  }
  if (input.hits.length === 0) {
    return {
      metric: 'NO_HIT',
      code: RETRIEVAL_NO_HIT,
      alert: false,
      countedAsNoHit: true,
      hitCount: 0,
      hits: [],
    };
  }
  return {
    metric: 'HIT',
    code: null,
    alert: false,
    countedAsNoHit: false,
    hitCount: input.hits.length,
    hits: input.hits,
  };
}

export interface RetrievalReferencePolicy {
  readonly forceReference: false;
  readonly blockWhenUnreferenced: false;
  readonly passWithoutReference: true;
  /** 既有可配置引用策略的代码，保持原口径、不扩大强制范围。 */
  readonly existingConfigurableCode: 'KNOWLEDGE_REF_REQUIRED';
  readonly note: string;
}

/** 说明：检索与引用分账，任何场景默认不得因未引用知识而判失败；既有可配置策略不扩大。 */
export function retrievalMustNotForceReference(): RetrievalReferencePolicy {
  return Object.freeze({
    forceReference: false,
    blockWhenUnreferenced: false,
    passWithoutReference: true,
    existingConfigurableCode: 'KNOWLEDGE_REF_REQUIRED',
    note: '未引用知识不构成失败；仅在既有显式可配置引用策略要求时按其原口径处理，不新增强制引用拦截。',
  });
}

export type RetrievalOutcomePage<T> = T & {
  outcomeCode: string | null;
  countedAsNoHit: boolean;
  hitCount: number | null;
};

/** EL-08：纯页包装（原 cordis.ts 内联闭包移至共享分类模块，供 search 各路径与 search_run 同口径复用）。
 *  原页字段（items/cards/evidence/total/reason 等）原样展开不丢；total 缺省时按 hits 旧口径降级；
 *  不造假 hits、不改授权、不吞原错误语义（分类器按输入返回既有错误码）。
 *  EL-08F4/EL-08F5M：页内显式给出 narrowedTotal（收窄后准确命中数）时优先采用——
 *  - null = 收窄后命中数未知（后页/截断/未扫尽/融合不可证实）：hitCount:null、outcomeCode:null、
 *    countedAsNoHit:false，即使原始 total=0 也不计 NO_HIT、不伪精确；
 *  - 合法非负安全整数且与 hits/原始 total 一致：hitCount 取该值（全部被收窄排除时可为 0，仍非 NO_HIT）；
 *  - 非法/矛盾值走既有 RETRIEVAL_ERROR（基础分类为 NO_HIT 也不掩盖）；
 *  - 原始错误/拒绝（RETRIEVAL_ERROR / AUTH_DENIED）优先，不被 narrowedTotal 改写；
 *  - 真实无收窄零（合法 narrowedTotal=0 且原分类为 NO_HIT，如未收窄 total=0）仍计 NO_HIT。
 *  无 narrowedTotal 字段的旧调用结果逐字段不变（default 空对象）。 */
export function withOutcome<T extends { items: readonly unknown[]; total?: unknown; narrowedTotal?: unknown }>(
  page: T,
): RetrievalOutcomePage<T> {
  const outcome = classifyRetrievalOutcome({
    hits: page.items,
    ...(page.total !== undefined ? { total: page.total } : {}),
  });
  const base: RetrievalOutcomePage<T> = {
    ...page,
    outcomeCode: outcome.code,
    countedAsNoHit: outcome.countedAsNoHit,
    hitCount: outcome.hitCount,
  };
  // EL-08F5M：原始错误/拒绝优先；无 narrowedTotal 的旧调用逐字段不变。
  if (outcome.metric === 'RETRIEVAL_ERROR' || outcome.metric === 'AUTH_DENIED') return base;
  if (page.narrowedTotal === undefined) return base;
  if (page.narrowedTotal === null) {
    return { ...page, outcomeCode: null, countedAsNoHit: false, hitCount: null };
  }
  const narrowed = page.narrowedTotal;
  const rawTotal = typeof page.total === 'number' ? page.total : undefined;
  if (
    typeof narrowed !== 'number' || !Number.isSafeInteger(narrowed) || narrowed < 0 ||
    narrowed < page.items.length || (rawTotal !== undefined && narrowed > rawTotal)
  ) {
    return { ...page, outcomeCode: RETRIEVAL_ERROR, countedAsNoHit: false, hitCount: null };
  }
  if (outcome.metric === 'NO_HIT' && narrowed === 0) return base;
  return { ...page, outcomeCode: null, countedAsNoHit: false, hitCount: narrowed };
}

/** 模型回合结束原因判定（FAL-02）：把 worker 报来的 finishReason 与内容体检结果映射为
 *  终态和原因码；除正常完成外一律落 FAILED 并带可审计原因码。本文件只提供判定，
 *  不改控制面的 WORKER_FINISH_<原因> 记法。 */
export type ModelFinishKind =
  | 'completed'
  | 'empty-reply'
  | 'truncated'
  | 'contract-invalid'
  | 'turn-error'
  | 'unrecognized';

/** 内容体检结果：空回复与契约不合法由调用方随结束原因一并传入。 */
export interface ModelFinishDetail {
  readonly emptyContent?: boolean;
  readonly contractValid?: boolean;
}

export interface ModelFinishVerdict {
  readonly kind: ModelFinishKind;
  readonly code: string;
  readonly terminal: 'COMPLETED' | 'FAILED';
  readonly retryable: boolean;
}

const COMPLETED_CODE = 'MODEL_TURN_COMPLETED';

/** 判定一次模型回合的结束：completed 且内容体检无异常 → 正常完成；否则按
 *  空回复 > 契约不合法 > max_tokens > error > 未知值的优先级给出 FAILED 原因码。 */
export function classifyModelFinish(finishReason: string, detail?: ModelFinishDetail): ModelFinishVerdict {
  if (detail?.emptyContent === true) {
    return { kind: 'empty-reply', code: 'MODEL_EMPTY_REPLY', terminal: 'FAILED', retryable: true };
  }
  if (detail?.contractValid === false) {
    return { kind: 'contract-invalid', code: 'MODEL_CONTRACT_INVALID', terminal: 'FAILED', retryable: false };
  }
  if (finishReason === 'completed') {
    return { kind: 'completed', code: COMPLETED_CODE, terminal: 'COMPLETED', retryable: false };
  }
  if (finishReason === 'max_tokens') {
    return { kind: 'truncated', code: 'MODEL_OUTPUT_TRUNCATED', terminal: 'FAILED', retryable: true };
  }
  if (finishReason === 'error') {
    return { kind: 'turn-error', code: 'MODEL_TURN_ERROR', terminal: 'FAILED', retryable: true };
  }
  return { kind: 'unrecognized', code: 'MODEL_FINISH_UNRECOGNIZED', terminal: 'FAILED', retryable: false };
}

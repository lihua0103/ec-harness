/** 模型网关故障处置（FAL-12）：运行中网关错误按指数退避重试，超过上限记 FAILED（可重试）；
 *  绝不静默换模型——备选模型必须由计划或用户显式指定，且换模型走新 Run。 */

export interface GatewayFailureSignal {
  readonly retriesSoFar: number;
  /** 网关错误类别（如 timeout / rate-limit / server-error / network），供上游审计记录。 */
  readonly errorKind: string;
}

export interface GatewayPolicy {
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export type GatewayAction =
  | { readonly action: 'retry'; readonly delayMs: number }
  | { readonly action: 'fail'; readonly code: 'MODEL_GATEWAY_UNAVAILABLE'; readonly retryable: true };

export class GatewayFailureError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

export interface ModelSwitchAudit {
  readonly requestedModelId: string;
  readonly authorizedModelId: string;
  readonly decision: 'allow';
}

/** 决定网关错误的下一步：未超上限按 baseDelayMs * 2^retriesSoFar 指数退避并以
 *  maxDelayMs 封顶重试；已超上限记 MODEL_GATEWAY_UNAVAILABLE（retryable，走新 Run）。 */
export function nextGatewayAction(signal: GatewayFailureSignal, policy: GatewayPolicy): GatewayAction {
  if (signal.retriesSoFar >= policy.maxRetries) {
    return { action: 'fail', code: 'MODEL_GATEWAY_UNAVAILABLE', retryable: true };
  }
  const backoffMs = policy.baseDelayMs * 2 ** signal.retriesSoFar;
  const delayMs = Math.min(backoffMs, policy.maxDelayMs);
  return { action: 'retry', delayMs };
}

/** 校验换模型是否有计划或用户的显式指定：没有指定、或请求模型与指定不符时抛
 *  MODEL_SWITCH_NOT_AUTHORIZED；相符则放行并返回审计字段。 */
export function assertModelSwitchAuthorized(requestedModelId: string, authorizedModelId?: string): ModelSwitchAudit {
  if (authorizedModelId === undefined) {
    throw new GatewayFailureError(
      'MODEL_SWITCH_NOT_AUTHORIZED',
      `没有计划或用户显式指定的备选模型，拒绝换用 ${requestedModelId}`,
    );
  }
  if (requestedModelId !== authorizedModelId) {
    throw new GatewayFailureError(
      'MODEL_SWITCH_NOT_AUTHORIZED',
      `请求模型 ${requestedModelId} 与显式指定的 ${authorizedModelId} 不一致`,
    );
  }
  return { requestedModelId, authorizedModelId, decision: 'allow' };
}

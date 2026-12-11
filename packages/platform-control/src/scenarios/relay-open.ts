/** 跨应用接力逐个开放（SCN-05）：接力按「场景×源应用×目标应用」三元组逐个注册开放；
 *  未注册的跨应用接力一律拒绝（RELAY_NOT_REGISTERED），不做任何泛化。
 *  应用内交接（from 等于 to）不设卡。纯内核：全部纯函数，返回新数组，不接现有流程。 */
import { PlatformError } from '../registry.js';

/** 一条跨应用接力开放登记：谁在何时按哪个场景开放了哪条源→目标应用通道。 */
export interface RelayRegistration {
  scenarioId: string;
  fromAppId: string;
  toAppId: string;
  openedBy: string;
  openedAt: string;
}

/** 一次跨应用接力请求：某场景下从源应用的某一步交接给目标应用。 */
export interface RelayRequest {
  scenarioId: string;
  fromAppId: string;
  toAppId: string;
  stepId: string;
}

/** 一次接力交接的留痕：挂在哪个注册键下、从哪一步交出、是否被接受。 */
export interface RelayHandoff {
  handoffId: string;
  registrationKey: string;
  fromStepId: string;
  accepted: boolean;
  at: string;
  note?: string;
}

/** 注册键的合法来源：完整登记，或 [场景, 源应用, 目标应用] 三元组。 */
export type RelayKeySource =
  | Pick<RelayRegistration, 'scenarioId' | 'fromAppId' | 'toAppId'>
  | readonly [scenarioId: string, fromAppId: string, toAppId: string];

/** 是否三元组写法（readonly 元组，Array.isArray 的类型收窄不覆盖，这里用谓词补上）。 */
const isRelayTriple = (source: RelayKeySource): source is readonly [string, string, string] =>
  Array.isArray(source);

/** 注册键：`<scenarioId>|<fromAppId>|<toAppId>`，登记与请求用同一把键对齐。 */
export const relayRegistrationKey = (source: RelayKeySource): string => {
  if (isRelayTriple(source)) {
    const [scenarioId, fromAppId, toAppId] = source;
    return `${scenarioId}|${fromAppId}|${toAppId}`;
  }
  return `${source.scenarioId}|${source.fromAppId}|${source.toAppId}`;
};

/** 接力决策结果：ok 时跨应用命中才带 registration（应用内不设卡、无注册可带）。 */
export type RelayDecision =
  | { ok: true; registration?: RelayRegistration }
  | { ok: false; code: 'RELAY_INPUT_INVALID' | 'RELAY_NOT_REGISTERED' };

/** 字段去空白后非空才算有效入参；形状不符（非字符串/空白）一律视为空。 */
const nonBlank = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** 开放一条跨应用接力：任一字段为空 → RELAY_INPUT_INVALID；同应用内不是跨应用接力 →
 *  RELAY_NOT_CROSS_APP；同一键重复开放 → RELAY_ALREADY_REGISTERED。返回新数组。 */
export function registerRelay(
  registrations: readonly RelayRegistration[],
  entry: RelayRegistration,
): RelayRegistration[] {
  const fields = [entry.scenarioId, entry.fromAppId, entry.toAppId, entry.openedBy, entry.openedAt];
  if (fields.some((field) => !nonBlank(field))) throw new PlatformError('RELAY_INPUT_INVALID');
  if (entry.fromAppId === entry.toAppId) throw new PlatformError('RELAY_NOT_CROSS_APP', entry.scenarioId);
  const key = relayRegistrationKey(entry);
  if (registrations.some((existing) => relayRegistrationKey(existing) === key)) {
    throw new PlatformError('RELAY_ALREADY_REGISTERED', key);
  }
  return [...registrations, entry];
}

/** 接力决策（逐个开放，不做泛化）：请求字段为空 → RELAY_INPUT_INVALID；
 *  应用内（from 等于 to）→ ok 且不带 registration；场景、源应用、目标应用三者全匹配 →
 *  ok 并带命中注册；场景对目标错、目标对场景错、或完全未注册 → RELAY_NOT_REGISTERED。 */
export function decideRelay(registrations: readonly RelayRegistration[], request: RelayRequest): RelayDecision {
  if (
    !nonBlank(request.scenarioId)
    || !nonBlank(request.fromAppId)
    || !nonBlank(request.toAppId)
    || !nonBlank(request.stepId)
  ) {
    return { ok: false, code: 'RELAY_INPUT_INVALID' };
  }
  if (request.fromAppId === request.toAppId) return { ok: true };
  const found = registrations.find((registration) => relayRegistrationKey(registration) === relayRegistrationKey([
    request.scenarioId,
    request.fromAppId,
    request.toAppId,
  ]));
  if (found) return { ok: true, registration: found };
  return { ok: false, code: 'RELAY_NOT_REGISTERED' };
}

/** 留一次交接：handoffId 重复 → RELAY_HANDOFF_DUPLICATE；registrationKey 由注册三元组冻结，
 *  交接记录自身不携带、不认请求方自报的键。返回新数组。 */
export function recordRelayHandoff(
  handoffs: readonly RelayHandoff[],
  registration: RelayKeySource,
  handoff: Omit<RelayHandoff, 'registrationKey'>,
): RelayHandoff[] {
  if (handoffs.some((existing) => existing.handoffId === handoff.handoffId)) {
    throw new PlatformError('RELAY_HANDOFF_DUPLICATE', handoff.handoffId);
  }
  return [...handoffs, { ...handoff, registrationKey: relayRegistrationKey(registration) }];
}

/** 交接是否已验证：该注册键下至少有一条 accepted 为 true 的留痕。 */
export const relayHandoffVerified = (handoffs: readonly RelayHandoff[], registration: RelayKeySource): boolean => {
  const key = relayRegistrationKey(registration);
  return handoffs.some((handoff) => handoff.registrationKey === key && handoff.accepted === true);
};

/** REL-05 R3-B r1：服务层紧急封禁接线（五门受控裁定 + 派发窄口分类，策略自 service 抽出）。
 *  - 判定一律走注入的权威读（audit_events 持久事实源）：合法权威成功空读才未禁；
 *    命中 APP_RELEASE_BANNED、权威读故障受控固定异码 APP_RELEASE_BAN_AUTHORITY_UNAVAILABLE，
 *    两类均不得派/不得放行；production 绝不回落内存。
 *  - 派发窄口：只有这两类受控固定码允许进 park 围栏；活动 run（QUEUED/STARTING/RUNNING/
 *    IN_PROGRESS）净耗 0 park（不扣 attempts、不 DONE/FAILED/DEAD、不解禁）；终态/取消/
 *    UNKNOWN 在上游共用结算分支按原合同收口；任意下游抛码不得伪装成政策阻断。 */
import type { RequestKind, RequestVerdict } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';
import { EMERGENCY_BAN_AUTHORITY_UNAVAILABLE, type EmergencyBanRegistry } from './emergency-ban.js';

/** 权威读故障的受控固定异码（单出处 emergency-ban.ts；此处复导出供既有调用点）。 */
export { EMERGENCY_BAN_AUTHORITY_UNAVAILABLE };

/** 输入校验失败独立码：不进受控码集合、不 park、不算政策阻断。 */
export const EMERGENCY_BAN_INPUT_INVALID = 'APP_RELEASE_BAN_INPUT_INVALID';

export type EmergencyBanGateOutcome = 'ALLOWED' | 'BLOCKED_FROZEN_FOR_AUDIT';

/** 五门统一受控裁定：空读=ALLOWED；命中=BLOCKED_FROZEN_FOR_AUDIT；输入非法=独立输入码；
 *  租约/事务类 PlatformError 原码透传；权威读/checkpoint/格式/查询失败与未知异常=固定异码
 *  PlatformError（显式上抛，不静默放行，不用任意下游抛码伪装政策阻断）。 */
export function emergencyBanGateVerdict(
  emergencyBans: Pick<EmergencyBanRegistry, 'verdict'>,
  appId: string,
  appVersion: string,
  kind: RequestKind,
): EmergencyBanGateOutcome {
  if (typeof appId !== 'string' || appId.trim() === '' || typeof appVersion !== 'string' || appVersion.trim() === '') {
    throw new PlatformError(EMERGENCY_BAN_INPUT_INVALID, `${String(appId)}@${String(appVersion)}`);
  }
  let verdict: RequestVerdict;
  try {
    verdict = emergencyBans.verdict(appId, appVersion, kind);
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    if (error instanceof Error && error.message === 'EMERGENCY_BAN_AUTHORITY_INPUT_INVALID') {
      throw new PlatformError(EMERGENCY_BAN_INPUT_INVALID, `${appId}@${appVersion}`);
    }
    throw new PlatformError(EMERGENCY_BAN_AUTHORITY_UNAVAILABLE, `${appId}@${appVersion}`);
  }
  return verdict === 'BLOCKED_FROZEN_FOR_AUDIT' ? 'BLOCKED_FROZEN_FOR_AUDIT' : 'ALLOWED';
}

/** 派发窄口只认这两类受控固定码；其余码一律走原合同（真实确败退避重试/死信）。 */
export function isEmergencyBanControlledDispatchCode(code: string): boolean {
  return code === 'APP_RELEASE_BANNED' || code === EMERGENCY_BAN_AUTHORITY_UNAVAILABLE;
}

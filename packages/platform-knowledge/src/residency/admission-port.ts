/** I18-02 / PLT-12：知识消费路径的跨区准入端口。
 *
 *  纯类型与纯函数，不碰库、不抛异常。「未配置即拒」是装配默认：没有注入控制面判定时用
 *  createDefaultAdmissionPort 拒绝（带稳定原因），不把「没接线」伪装成放行。
 *  createAllowAllAdmissionPort 保留为显式、可审计的兼容选项（既有测试/单机开发显式选择）。 */
export interface CrossRegionAdmissionInput {
  orgId?: string;
  region?: string;
  decisionDomain?: string;
  targetRegion?: string;
}

export interface CrossRegionAdmissionResult {
  admitted: boolean;
  refusal?: string;
}

/** 跨区准入判定：admitted=false 时消费被拒，refusal 为稳定拒绝说明（零正文）。 */
export type CrossRegionAdmissionPort = (input: CrossRegionAdmissionInput) => CrossRegionAdmissionResult;

/** PLT-12 默认端口：未配置真实准入判定时拒绝并说明原因，绝不默认放行。 */
export function createDefaultAdmissionPort(): CrossRegionAdmissionPort {
  return () => ({ admitted: false, refusal: 'CROSS_REGION_ADMISSION_NOT_CONFIGURED' });
}

/** 显式放行端口：仅供单机开发与既有测试显式选择，不作为装配默认。 */
export function createAllowAllAdmissionPort(): CrossRegionAdmissionPort {
  return () => ({ admitted: true });
}

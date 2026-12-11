/** MDL-01 模型使用与配置分离的视图模型（纯数据，不依赖 React）。
 *
 *  已声明（目录声明）、已配置（宿主写入）、已探测（连通验证）、本次成功（本运行实际
 *  成功使用）四态可区分；什么事实都没有就是 unknown，不猜测、不伪造可用性。
 */

/** 一条模型路由已观察到的事实；各字段都可能缺省。 */
export interface ModelRouteFacts {
  /** 目录里已声明该模型。 */
  declared?: boolean;
  /** 宿主已写入配置。 */
  configured?: boolean;
  /** 探测验证通过。 */
  probed?: boolean;
  /** 本次运行实际成功使用。 */
  succeeded?: boolean;
}

/** 路由四态与未知：取证据最强的状态，全缺为 unknown。 */
export type ModelRouteState = 'declared' | 'configured' | 'probed' | 'succeeded' | 'unknown';

/** 由事实推导路由状态：succeeded > probed > configured > declared，全缺为 unknown。 */
export function modelRouteState(route: ModelRouteFacts): ModelRouteState {
  if (route.succeeded === true) return 'succeeded';
  if (route.probed === true) return 'probed';
  if (route.configured === true) return 'configured';
  if (route.declared === true) return 'declared';
  return 'unknown';
}

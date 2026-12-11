/** 控制面 → 工作台的模型路由事实纯映射（只做字段映射，不读库、不写库、无副作用）。
 *
 *  合同来源：packages/platform-workbench/src/view-models/model-route.ts 的 `ModelRouteFacts`
 *  （`modelRouteState` 的入参同构）。控制面不 import 工作台包，这里只做同构镜像。
 */
import type { ModelCatalogRecord, ModelConfigSnapshot } from '../models.js';
import type { ModelHealthRecord } from '../store.js';

/** 一条模型路由已观察到的事实；四个字段始终给出布尔值，不猜测、不伪造可用性。 */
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

/** 由一次运行的模型事实推导路由事实：declared = 快照存在；configured = 目录里存在与快照
 *  selectionId 相同的条目；probed = 健康记录存在；succeeded = 健康记录 state 为 'healthy'。
 *  输入即全部依据，缺失的证据传 null/undefined；纯函数，任何输入组合都不抛错。 */
export function modelRouteFactsOf(input: {
  model: ModelConfigSnapshot | null;
  catalog: ModelCatalogRecord | undefined;
  health: ModelHealthRecord | undefined;
}): ModelRouteFacts {
  const { model, catalog, health } = input;
  return {
    declared: model !== null,
    configured: model !== null && catalog !== undefined
      && catalog.entries.some((entry) => entry.selectionId === model.selectionId),
    probed: health !== undefined,
    succeeded: health !== undefined && health.state === 'healthy',
  };
}

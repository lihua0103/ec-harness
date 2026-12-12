/** 缺陷影响与召回的接线层：把按状态分页取包与召回事实映射接成一次召回查询。
 *  collectLivePackages 逐页读全存活交付包，recallFactsFromPackages 把记录映射成召回事实，
 *  再交给 recall-service 的 createRecallService 按程序、规则、环境版本三类引用追影响面。
 *  撤回派发接在运行时包的专用撤回通道上（WP-20）：撤回请求只经该通道入队，不走普通队列。
 *  本模块只做装配与转调，不判定影响、不补接收对象、不读时钟，也不旁路鉴权。 */
import { createRecallChannel, type DefectRef, type RecallChannel } from '@ec-clinical/platform-runtime';
import type { DeliveryPackageRecord, DeliveryPackageState } from '../store.js';
import {
  collectLivePackages,
  createRecallService,
  recallFactsFromPackages,
  type RecallDispatchContext,
  type RecallPackageFact,
  type RecallServiceResult,
} from '../delivery/recall-service.js';

/** 工厂依赖：按状态分页取交付包（生产用 PlatformStore.packagesByStates），页大小可选。 */
export interface RecallWiringDeps {
  packagesByStates(
    states: DeliveryPackageState[],
    offset?: number,
    limit?: number,
  ): readonly DeliveryPackageRecord[];
  /** 分页大小；缺省由 collectLivePackages 按 200 处理。 */
  pageSize?: number;
}

/** 接线结果：召回查询与撤回派发入口，结论形状与 recall-service 一致；
 *  channel 供调度方取撤回待办（toQueueItems / dequeueRecall）。 */
export interface RecallWiring {
  readonly channel: RecallChannel;
  recallImpact(defect: DefectRef): RecallServiceResult;
  requestRecall(defect: DefectRef, dispatch: RecallDispatchContext): RecallServiceResult;
}

/** 创建接线：先读全存活包再映射事实，撤回通道与服务只构造一次。 */
export function createRecallWiring(deps: RecallWiringDeps): RecallWiring {
  const packagesByState = (states: readonly string[]): readonly RecallPackageFact[] =>
    recallFactsFromPackages(
      collectLivePackages(
        (wanted, offset, limit) => deps.packagesByStates(wanted, offset, limit),
        // 调用方只传存活状态；类型在此收窄，越界状态不在这里猜。
        states as readonly DeliveryPackageState[],
        deps.pageSize,
      ),
    );
  const channel = createRecallChannel();
  const service = createRecallService({ packagesByState, recallChannel: channel });
  return {
    channel,
    recallImpact: (defect) => service.recallImpact(defect),
    requestRecall: (defect, dispatch) => service.requestRecall(defect, dispatch),
  };
}

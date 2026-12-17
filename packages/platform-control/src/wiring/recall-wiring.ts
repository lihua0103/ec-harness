/** 缺陷影响与召回的接线层：把按状态分页取包与召回事实映射接成一次召回查询。
 *  collectLivePackages 逐页读全存活交付包，recallFactsFromPackages 把记录映射成召回事实，
 *  再交给 recall-service 的 createRecallService 按程序、规则、环境版本三类引用追影响面。
 *  W4：scope.authorizePackage 支持逐包按 principal 过滤——判定 false 的包跳过不进影响面、
 *  计入结论的 excluded（不暴露包 id），缺省全部可见；鉴权判定由调用方注入，本层不旁路。
 *  本模块只做装配与转调，不判定影响、不补接收对象、不读时钟。 */
import type { DefectRef } from '@ec-clinical/platform-runtime';
import type { DeliveryPackageRecord, DeliveryPackageState } from '../store.js';
import {
  collectLivePackages,
  createRecallService,
  recallFactsFromPackages,
  type RecallServiceResult,
} from '../delivery/recall-service.js';

/** 逐包可见性判定（W4）：authorizePackage 返回 false 的包跳过并计入 excluded；缺省全部可见。 */
export interface RecallScope {
  authorizePackage(record: DeliveryPackageRecord): boolean;
}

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

/** 接线结果：召回查询入口，结论形状与 recall-service 一致（含逐包过滤计数 excluded）。 */
export interface RecallWiring {
  recallImpact(defect: DefectRef, scope?: RecallScope): RecallServiceResult;
}

/** 创建接线：逐页读全存活包、按 scope 过滤后映射事实；服务是纯装配（无状态），按次构造。 */
export function createRecallWiring(deps: RecallWiringDeps): RecallWiring {
  const readRecords = (states: readonly string[]): DeliveryPackageRecord[] =>
    collectLivePackages(
      (wanted, offset, limit) => deps.packagesByStates(wanted, offset, limit),
      // 调用方只传存活状态；类型在此收窄，越界状态不在这里猜。
      states as readonly DeliveryPackageState[],
      deps.pageSize,
    );
  return {
    recallImpact: (defect, scope) => {
      let excluded = 0;
      const service = createRecallService({
        packagesByState: (states) => {
          const records = readRecords(states);
          if (scope === undefined) return recallFactsFromPackages(records);
          const visible: DeliveryPackageRecord[] = [];
          for (const record of records) {
            if (scope.authorizePackage(record)) visible.push(record);
            else excluded += 1;
          }
          return recallFactsFromPackages(visible);
        },
      });
      return { ...service.recallImpact(defect), excluded };
    },
  };
}

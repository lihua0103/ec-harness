/** 交付四轴事实的接线层（DLV-03）：把服务依赖（库、交付包存在性、鉴权与时钟）装成工厂，
 *  再把路由请求转给 delivery-facts-routes.ts 的入口。只做装配与转调，不读库、不做判定；
 *  鉴权动作仍由服务自己按 'delivery.facts.read' / 'delivery.facts.record' 发起，本模块不旁路。
 *  C-02 修复后：包归属（appId/projectId/workId）由本层从交付包与 Work 反查并随鉴权传给策略，
 *  项目可见集合由挂接方按策略注入；本层不猜归属，也不把跨项目列表放行。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { Principal, ResourceScope } from '../policy.js';
import type { DeliveryPackageState } from '../store.js';
import {
  createDeliveryFactsService,
  type DeliveryFactsAction,
} from '../delivery/delivery-facts-service.js';
import {
  handleDeliveryFactsRequest,
  type DeliveryFactsRouteResult,
} from '../delivery/delivery-facts-routes.js';

/** 交付包存在性适配器的最小形状：包 id、状态与鉴权用的归属字段；归属缺了按不可见处理。
 *  生产接入时由 fromPackageGet 从 PlatformStore.packageGet + Work 行反查补齐。 */
export interface DeliveryPackageStateRecord {
  packageId: string;
  state: DeliveryPackageState;
  appId?: string;
  workId?: string;
  projectId?: string;
}

/** 工厂依赖：与服务的依赖同口径，原样透传，不做缺省补齐。 */
export interface DeliveryFactsWiringDeps {
  db: PgConnection;
  packageOf(packageId: string): DeliveryPackageStateRecord | undefined;
  authorize(principal: Principal, action: DeliveryFactsAction, resource?: ResourceScope): void;
  /** 可见项目集合：null 表示部署策略明确允许全域读取；与 policy.visibleProjects 同口径。 */
  visibleProjectIds(principal: Principal): string[] | null;
  now(): string;
}

/** 接线结果：handle 与路由入口同形，未命中返回 null，错误原样抛给挂接方。 */
export interface DeliveryFactsWiring {
  handle(
    method: string,
    segments: readonly string[],
    query: URLSearchParams,
    readJsonBody: () => Promise<unknown>,
    principal: Principal,
  ): Promise<DeliveryFactsRouteResult | null>;
}

/** 把读记录的函数收窄成存在性适配器：保留包 id、状态与归属（appId/workId + 由 Work 行反查的
 *  projectId），未命中仍是 undefined。只读：不写库、不改记录，PlatformStore.packageGet 可直接
 *  传入；projectIdOf 缺省或查无 Work 时归属如实缺，服务按不可见处理（fail-closed）。 */
export const fromPackageGet = (
  packageGet: (packageId: string) => DeliveryPackageStateRecord | undefined,
  projectIdOf?: (workId: string) => string | undefined,
): ((packageId: string) => DeliveryPackageStateRecord | undefined) => (packageId) => {
  const record = packageGet(packageId);
  if (record === undefined) return undefined;
  const projectId = record.workId === undefined ? undefined : projectIdOf?.(record.workId);
  return {
    packageId: record.packageId,
    state: record.state,
    ...(record.appId !== undefined ? { appId: record.appId } : {}),
    ...(record.workId !== undefined ? { workId: record.workId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
  };
};

/** 创建接线：服务只构造一次，handle 复用同一个服务实例。 */
export function createDeliveryFactsWiring(deps: DeliveryFactsWiringDeps): DeliveryFactsWiring {
  const service = createDeliveryFactsService({
    db: deps.db,
    packageOf: deps.packageOf,
    authorize: deps.authorize,
    visibleProjectIds: deps.visibleProjectIds,
    now: deps.now,
  });
  return {
    handle: (method, segments, query, readJsonBody, principal) =>
      handleDeliveryFactsRequest(service, { method, segments, query, readJsonBody, principal }),
  };
}

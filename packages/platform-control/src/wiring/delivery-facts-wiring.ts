/** 交付四轴事实的接线层（DLV-03）：把服务依赖（库、交付包存在性、鉴权与时钟）装成工厂，
 *  再把路由请求转给 delivery-facts-routes.ts 的入口。只做装配与转调，不读库、不做判定；
 *  鉴权动作仍由服务自己按 'delivery.facts.read' / 'delivery.facts.record' 发起，本模块不旁路。
 *  http.ts 的挂接由后续任务完成。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { Principal } from '../policy.js';
import type { DeliveryPackageState } from '../store.js';
import {
  createDeliveryFactsService,
  type DeliveryFactsAction,
} from '../delivery/delivery-facts-service.js';
import {
  handleDeliveryFactsRequest,
  type DeliveryFactsRouteResult,
} from '../delivery/delivery-facts-routes.js';

/** 交付包存在性适配器的最小形状：只取包 id 与状态，其余列一律不读。 */
export interface DeliveryPackageStateRecord {
  packageId: string;
  state: DeliveryPackageState;
}

/** 工厂依赖：与服务的依赖同口径，原样透传，不做缺省补齐。 */
export interface DeliveryFactsWiringDeps {
  db: PgConnection;
  packageOf(packageId: string): DeliveryPackageStateRecord | undefined;
  authorize(principal: Principal, action: DeliveryFactsAction): void;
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

/** 把读记录的函数收窄成存在性适配器：记录映射为 { packageId, state }，未命中仍是 undefined。
 *  只读：不写库、不改记录，PlatformStore.packageGet 可直接传入。 */
export const fromPackageGet = (
  packageGet: (packageId: string) => DeliveryPackageStateRecord | undefined,
): ((packageId: string) => DeliveryPackageStateRecord | undefined) => (packageId) => {
  const record = packageGet(packageId);
  return record === undefined ? undefined : { packageId: record.packageId, state: record.state };
};

/** 创建接线：服务只构造一次，handle 复用同一个服务实例。 */
export function createDeliveryFactsWiring(deps: DeliveryFactsWiringDeps): DeliveryFactsWiring {
  const service = createDeliveryFactsService({
    db: deps.db,
    packageOf: deps.packageOf,
    authorize: deps.authorize,
    now: deps.now,
  });
  return {
    handle: (method, segments, query, readJsonBody, principal) =>
      handleDeliveryFactsRequest(service, { method, segments, query, readJsonBody, principal }),
  };
}

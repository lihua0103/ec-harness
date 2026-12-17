/** 就绪条件与完整性分母的接线层（DLV-07）：把库、Work 归属、鉴权与时钟装成
 *  readiness-service.ts 需要的依赖，再把路由请求转给 readiness-routes.ts 的入口。
 *  只做装配与转调，不读库、不做判定；鉴权动作仍由服务自己按 'delivery.read' /
 *  'work.delivery' 发起，本模块不旁路。http.ts 的挂接由后续任务完成。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { Principal } from '../policy.js';
import {
  createReadinessService,
  type ReadinessAction,
} from '../delivery/readiness-service.js';
import {
  handleReadinessRequest,
  type ReadinessRouteResult,
} from '../delivery/readiness-routes.js';

/** Work 归属适配器的最小形状：只取 appId，其余列一律不读。 */
export interface WorkAppRecord {
  appId: string;
}

/** 工厂依赖：库、Work 读取、鉴权与时钟；PlatformStore.workGet 可直传。 */
export interface ReadinessWiringDeps {
  db: PgConnection;
  workGet(workId: string): WorkAppRecord | undefined;
  authorize(principal: Principal, action: ReadinessAction): void;
  now(): string;
}

/** 接线结果：handle 与路由入口同形，未命中返回 null，错误原样抛给挂接方。 */
export interface ReadinessWiring {
  handle(
    method: string,
    segments: readonly string[],
    query: URLSearchParams,
    readJsonBody: () => Promise<unknown>,
    principal: Principal,
  ): Promise<ReadinessRouteResult | null>;
}

/** 把读 Work 的函数收窄成归属适配器：记录映射为 { appId }，未命中按服务合同返回 null。
 *  只读：不写库、不改记录，PlatformStore.workGet 可直接传入。 */
export const fromWorkGet = (
  workGet: (workId: string) => WorkAppRecord | undefined,
): ((workId: string) => { appId: string } | null) => (workId) => {
  const record = workGet(workId);
  return record === undefined ? null : { appId: record.appId };
};

/** 创建接线：服务只构造一次，handle 复用同一个服务实例。 */
export function createReadinessWiring(deps: ReadinessWiringDeps): ReadinessWiring {
  const service = createReadinessService({
    db: deps.db,
    workAppOf: fromWorkGet(deps.workGet),
    authorize: deps.authorize,
    now: deps.now,
  });
  return {
    handle: (method, segments, query, readJsonBody, principal) =>
      handleReadinessRequest(service, { method, segments, query, readJsonBody, principal }),
  };
}

/** 就绪条件与完整性分母的接线层（DLV-07）：把库、Work 归属、鉴权与时钟装成
 *  readiness-service.ts 需要的依赖，再把路由请求转给 readiness-routes.ts 的入口。
 *  只做装配与转调，不读库、不做判定；鉴权动作仍由服务自己按 'delivery.read' /
 *  'work.delivery' 发起，本模块不旁路。C-03 修复后 Work 归属保留 projectId 并随鉴权
 *  作为资源域传给策略，项目归属由 Work 行反查、不由请求提交。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { Principal, ResourceScope } from '../policy.js';
import {
  createReadinessService,
  type ReadinessAction,
} from '../delivery/readiness-service.js';
import {
  handleReadinessRequest,
  type ReadinessRouteResult,
} from '../delivery/readiness-routes.js';

/** Work 归属适配器的最小形状：appId 与项目归属；其余列一律不读。 */
export interface WorkAppRecord {
  appId: string;
  projectId?: string;
}

/** 工厂依赖：库、Work 读取、鉴权与时钟；PlatformStore.workGet 可直传。
 *  DEV-01：appProjectsOf 由调用方提供（pg/store 的 workProjectsByApp 可适配 store.db）。 */
export interface ReadinessWiringDeps {
  db: PgConnection;
  workGet(workId: string): WorkAppRecord | undefined;
  /** appId→项目归属（该应用全部 Work 行反查去重，不由请求提交）；应用级登记与读条件按
   *  这些项目逐域判权（DEV-01）。 */
  appProjectsOf(appId: string): readonly string[];
  authorize(principal: Principal, action: ReadinessAction, resource?: ResourceScope): void;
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

/** 把读 Work 的函数收窄成归属适配器：保留 { appId, projectId }（C-03：项目归属不丢），
 *  未命中按服务合同返回 null；Work 行查无项目时 projectId 键如实缺（不落 undefined 键）。
 *  只读：不写库、不改记录，PlatformStore.workGet 可直接传入。 */
export const fromWorkGet = (
  workGet: (workId: string) => WorkAppRecord | undefined,
): ((workId: string) => { appId: string; projectId?: string } | null) => (workId) => {
  const record = workGet(workId);
  return record === undefined
    ? null
    : { appId: record.appId, ...(record.projectId !== undefined ? { projectId: record.projectId } : {}) };
};

/** 创建接线：服务只构造一次，handle 复用同一个服务实例。 */
export function createReadinessWiring(deps: ReadinessWiringDeps): ReadinessWiring {
  const service = createReadinessService({
    db: deps.db,
    workAppOf: fromWorkGet(deps.workGet),
    appProjectsOf: deps.appProjectsOf,
    authorize: deps.authorize,
    now: deps.now,
  });
  return {
    handle: (method, segments, query, readJsonBody, principal) =>
      handleReadinessRequest(service, { method, segments, query, readJsonBody, principal }),
  };
}

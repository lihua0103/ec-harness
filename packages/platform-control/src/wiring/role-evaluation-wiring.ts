/** 角色评测（TRN-01）的接线层：把库、鉴权与时钟装成评测集服务与路由依赖，再把路由请求转给
 *  role-evaluation-routes.ts 的入口。只做装配与转调，不读库、不做判定；鉴权动作仍由路由按
 *  'evaluation.read' / 'evaluation.manage' 发起，本模块不旁路。http.ts 的挂接由后续任务完成。
 *  B6：authorize 签名与路由依赖同口径（含 resource 资源域），原样透传 projectId/orgId 供策略核对项目授权。 */
import type { PlatformStorePort } from '../store.js';
import { runInAuthenticatedTenantTransaction } from '../tenant-transaction.js';
import { PlatformError } from '../registry.js';
import type { PlatformAction, Principal, ResourceScope } from '../policy.js';
import { wireRoleEvaluationService, type PromotionWiringDeps } from './promotion-wiring.js';
import {
  roleEvaluationRunListFor,
  roleEvaluationSetGetById,
  roleEvaluationSetList,
} from '../training/role-evaluation-store.js';
import {
  handleRoleEvaluationRequest,
  type RoleEvaluationRouteDeps,
  type RoleEvaluationRouteResult,
} from '../training/role-evaluation-routes.js';

/** 工厂依赖：库句柄、鉴权函数与时钟；鉴权签名与路由依赖同口径，原样透传。 */
export interface RoleEvaluationWiringDeps extends PromotionWiringDeps {
  store?: Pick<PlatformStorePort, 'db' | 'transaction'>;
  authorize(principal: Principal, action: PlatformAction, resource?: ResourceScope): void;
}

/** 接线结果：handle 与路由入口同形，未命中返回 null，错误原样抛给挂接方。 */
export interface RoleEvaluationWiring {
  handle(
    method: string,
    segments: readonly string[],
    query: URLSearchParams,
    readJsonBody: () => Promise<unknown>,
    principal: Principal,
  ): Promise<RoleEvaluationRouteResult | null>;
}

/** 创建接线：服务只构造一次，handle 复用同一个服务实例；端口全部落在传入的库连接上。 */
export function createRoleEvaluationWiring(deps: RoleEvaluationWiringDeps): RoleEvaluationWiring {
  const db = deps.db;
  const service = wireRoleEvaluationService(deps);
  const routeDeps: RoleEvaluationRouteDeps = {
    service,
    get: (setId) => roleEvaluationSetGetById(db, setId),
    list: (filter) => roleEvaluationSetList(db, filter),
    runListFor: (setId) => roleEvaluationRunListFor(db, setId),
    // 透传 resource（projectId/orgId），生产策略才能按主体项目目录做越权拒绝。
    authorize: (principal, action, resource) => deps.authorize(principal, action, resource),
    transaction(principal, action) {
      if (process.env.NODE_ENV !== 'production') return action();
      if (deps.store?.db !== db) throw new PlatformError('ROLE_EVALUATION_SCOPE_ACCESS_DENIED');
      return runInAuthenticatedTenantTransaction(deps.store, principal, 'ROLE_EVALUATION_SCOPE_ACCESS_DENIED', action);
    },
  };
  return {
    handle: (method, segments, query, readJsonBody, principal) =>
      handleRoleEvaluationRequest(routeDeps, {
        method, segments, query, principal,
        // 保持路由按权限先鉴权后读体；训练暴露清单只能来自宿主。
        async readJsonBody() {
          const body = await readJsonBody();
          if (body && typeof body === 'object' && ('seenCaseIds' in body || 'scoreWitness' in body)) {
            throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', 'seenCaseIds' in body ? 'seenCaseIds' : 'scoreWitness');
          }
          return body;
        },
      }),
  };
}

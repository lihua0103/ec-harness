/** 角色评测（TRN-01）的接线层：把库、鉴权与时钟装成评测集服务与路由依赖，再把路由请求转给
 *  role-evaluation-routes.ts 的入口。只做装配与转调，不读库、不做判定；鉴权动作仍由路由按
 *  'evaluation.read' / 'evaluation.manage' 发起，本模块不旁路。http.ts 的挂接由后续任务完成。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { PlatformAction, Principal } from '../policy.js';
import { createRoleEvaluationService } from '../training/role-evaluation-service.js';
import {
  roleEvaluationRunInsert,
  roleEvaluationRunListFor,
  roleEvaluationSetGetById,
  roleEvaluationSetGetByRoleScenario,
  roleEvaluationSetInsert,
  roleEvaluationSetList,
  roleEvaluationSetMarkLocked,
  roleEvaluationSetUpdate,
} from '../training/role-evaluation-store.js';
import {
  handleRoleEvaluationRequest,
  type RoleEvaluationRouteDeps,
  type RoleEvaluationRouteResult,
} from '../training/role-evaluation-routes.js';

/** 工厂依赖：库句柄、鉴权函数与时钟；鉴权签名与路由依赖同口径，原样透传。 */
export interface RoleEvaluationWiringDeps {
  db: PgConnection;
  authorize(principal: Principal, action: PlatformAction): void;
  now(): string;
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
  const service = createRoleEvaluationService({
    get: (setId) => roleEvaluationSetGetById(db, setId),
    getByRoleScenario: (roleId, scenarioId) => roleEvaluationSetGetByRoleScenario(db, roleId, scenarioId),
    list: (filter) => roleEvaluationSetList(db, filter),
    insert: (record) => roleEvaluationSetInsert(db, record),
    update: (record, expectedRevision) => roleEvaluationSetUpdate(db, record, expectedRevision),
    markLocked: (record, expectedRevision) => roleEvaluationSetMarkLocked(db, record, expectedRevision),
    runInsert: (record) => roleEvaluationRunInsert(db, record),
    runListFor: (setId) => roleEvaluationRunListFor(db, setId),
    now: deps.now,
  });
  const routeDeps: RoleEvaluationRouteDeps = {
    service,
    get: (setId) => roleEvaluationSetGetById(db, setId),
    list: (filter) => roleEvaluationSetList(db, filter),
    runListFor: (setId) => roleEvaluationRunListFor(db, setId),
    authorize: deps.authorize,
  };
  return {
    handle: (method, segments, query, readJsonBody, principal) =>
      handleRoleEvaluationRequest(routeDeps, { method, segments, query, readJsonBody, principal }),
  };
}

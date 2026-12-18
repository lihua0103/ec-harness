/** 审计控制面的接线层（OPS-02）：把库、鉴权与时钟装成 audit-routes.ts 需要的四个端口，
 *  再把路由请求转给入口。只做装配与转调，不读库、不做判定；鉴权动作仍由路由按 'audit.read'
 *  发起，本模块不旁路。completeness 端口在路由合同之外多带 corrupted（还原不了的损坏行数），
 *  total / ratio 口径不变。http.ts 的挂接由后续任务完成。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { AuthorizationError, type Principal, type ResourceScope } from '../policy.js';
import { listOperationAudit } from '../autonomy/operation-audit-query.js';
import { auditIntegrityOf } from '../autonomy/audit-integrity.js';
import { autonomyAuditCount, autonomyAuditList } from '../autonomy-audit-store.js';
import { autonomyAuditCompletenessOf } from '../autonomy/audit-recorder.js';
import {
  handleAuditRequest, matchAuditRoute,
  type AuditRouteDeps,
  type AuditRouteResult,
  type AutonomyAuditCompletenessView,
  type AutonomyAuditFilterQuery,
} from '../autonomy/audit-routes.js';

/** 工厂依赖：库句柄、鉴权函数与时钟；鉴权签名与路由端口同口径，原样透传。 */
export interface AuditWiringDeps {
  db: PgConnection;
  projectReader?(principal: Principal): AuditRouteDeps['auditList'] | null;
  authorize(principal: Principal, action: 'audit.read', resource?: ResourceScope): void;
  now(): string;
}

/** 四要素统计：与路由合同同口径，另带还原不了的损坏行数（损坏行计入 total、不计入 complete）。 */
export interface AuditWiringCompletenessView extends AutonomyAuditCompletenessView {
  corrupted: number;
}

/** 装配出的端口：形状与 AuditRouteDeps 一致，只把 completeness 的返回值放宽出 corrupted。 */
export interface AuditWiringPorts {
  authorize: AuditRouteDeps['authorize'];
  auditList: AuditRouteDeps['auditList'];
  integrity: AuditRouteDeps['integrity'];
  autonomyQuery: AuditRouteDeps['autonomyQuery'];
  completeness(query: AutonomyAuditFilterQuery): AuditWiringCompletenessView;
}

/** 接线结果：handle 与路由入口同形，未命中返回 null，错误原样抛给挂接方；ports 供测试与挂接方按端口直接调用。 */
export interface AuditWiring {
  ports: AuditWiringPorts;
  handle(
    method: string,
    segments: readonly string[],
    query: URLSearchParams,
    principal: Principal,
  ): Promise<AuditRouteResult | null>;
}

/** 齐全率要扫全部命中行：limit 取安全整数上界，不做截断（截断会改变 total 口径）。 */
const ALL_ROWS = Number.MAX_SAFE_INTEGER;

/** 创建接线：端口只构造一次，handle 复用同一组端口。 */
export function createAuditWiring(deps: AuditWiringDeps): AuditWiring {
  const db = deps.db;
  const ports: AuditWiringPorts = {
    authorize: deps.authorize,
    auditList: (query) => listOperationAudit(db, query),
    integrity: () => auditIntegrityOf(db, { anchorConfirmed: false }),
    autonomyQuery: (query) => ({
      items: autonomyAuditList(db, query),
      total: autonomyAuditCount(db, query),
    }),
    completeness: (query) =>
      autonomyAuditCompletenessOf(autonomyAuditList(db, { ...query, limit: ALL_ROWS })),
  };
  const routeDeps: AuditRouteDeps = ports;
  return {
    ports,
    handle: async (method, segments, query, principal) => {
      const matched = matchAuditRoute(method, segments);
      if (matched === null) return null;
      // 仅请求内绑定项目范围。整库完整性与自治审计没有按项目的同义输出，不能用局部事实替代。
      const scoped = deps.projectReader?.(principal);
      if (scoped && matched.op !== 'audit.list') throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED');
      return handleAuditRequest(scoped ? { ...routeDeps, auditList: scoped } : routeDeps,
        { method, segments, query, readJsonBody: async () => undefined, principal });
    },
  };
}

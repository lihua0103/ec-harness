/** 审计控制面的接线层（OPS-02）：把库、鉴权与时钟装成 audit-routes.ts 需要的四个端口，
 *  再把路由请求转给入口。只做装配与转调，不读库、不做判定；鉴权动作仍由路由按 'audit.read'
 *  发起，本模块不旁路。completeness 端口在路由合同之外多带 corrupted（C-13 SQL 口径恒为 0，
 *  行级损坏交完整性检查点），total / ratio 口径不变。
 *  OPS-02 性能修复：integrity 端口只读检查点表给最近已验证结论（不在请求线程重算全表）；
 *  显式 ?full=1 或检查点缺失时交后台只读 worker 异步推进，响应形状不变。
 *  兼容扩展：响应追加 verifiedThroughSequence / asOf / pending；检查点落后（max(sequence) 超过
 *  lastSequence 或 complete=false）时 pending=true 且连续结论 fail-closed，并催后台增量追赶。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { AuthorizationError, type Principal, type ResourceScope } from '../policy.js';
import { logger } from '../observability.js';
import { ensureAuditIntegritySchema } from '../schema-tables.js';
import { listOperationAudit } from '../autonomy/operation-audit-query.js';
import { readAuditIntegrity } from '../autonomy/audit-integrity-checkpoint.js';
import { createAuditIntegrityPump, type AuditIntegrityPump } from '../autonomy/audit-integrity-pump.js';
import { autonomyAuditCompletenessStats, autonomyAuditCount, autonomyAuditList } from '../autonomy-audit-store.js';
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
  /** 审计链完整性只读 worker 泵（测试与部署可注入）；缺省按连接串在需要时懒建。 */
  integrityPump?: AuditIntegrityPump;
}

/** 四要素统计（C-13 SQL 聚合口径）：与路由合同同口径；corrupted 恒为 0，损坏行计入 total，
 *  要素列不齐全（如 basis 由损坏正文派生为 NULL）时不计入 complete，行级损坏交完整性检查点逐行校验。 */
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

/** 创建接线：端口只构造一次，handle 复用同一组端口。 */
export function createAuditWiring(deps: AuditWiringDeps): AuditWiring {
  const db = deps.db;
  try {
    // 幂等建表/建索引（检查点表 + audit_by_action）；正式受限连接无 DDL 权限时记告警，读路径仍可用。
    ensureAuditIntegritySchema(db);
  } catch (error) {
    logger.warn('audit.integrity_schema_ensure_failed', {
      code: (error as { code?: string }).code ?? 'UNKNOWN',
      error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
    });
  }
  let pump: AuditIntegrityPump | undefined = deps.integrityPump;
  const pumpOf = (): AuditIntegrityPump | undefined => {
    if (pump !== undefined) return pump;
    try {
      pump = createAuditIntegrityPump({
        connectionString: db.connectionUrl,
        ...(db.boundDeploymentOrgId === undefined ? {} : { deploymentOrgId: db.boundDeploymentOrgId }),
      });
      return pump;
    } catch (error) {
      logger.error('audit.integrity_pump_unavailable', {
        error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
      });
      return undefined;
    }
  };
  const triggerAdvance = (): void => {
    const active = pumpOf();
    if (active === undefined) return;
    void active.advance().catch((error: unknown) => {
      logger.error('audit.integrity_advance_failed', {
        error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
      });
    });
  };
  const ports: AuditWiringPorts = {
    authorize: deps.authorize,
    auditList: (query) => listOperationAudit(db, query),
    integrity: (options) => {
      if (options?.full === true) {
        const active = pumpOf();
        if (active !== undefined) {
          void active.full().then((result) => {
            if (result.skipped !== true) {
              logger.info('audit.integrity_full_recomputed', {
                count: result.count ?? 0,
                chainConsistent: result.chainConsistent === true,
              });
            }
          }).catch((error: unknown) => {
            logger.error('audit.integrity_full_failed', {
              error: error instanceof Error ? error.message.slice(0, 500) : 'UNKNOWN',
            });
          });
        }
      }
      const conclusion = readAuditIntegrity(db, { anchorConfirmed: false, now: deps.now });
      // 有未验证尾部、worker 落后或大表缺检查点时结论 pending=true（chainConsistent fail-closed）：催一次后台增量推进。
      if (conclusion.pending) triggerAdvance();
      return conclusion;
    },
    autonomyQuery: (query) => ({
      items: autonomyAuditList(db, query),
      total: autonomyAuditCount(db, query),
    }),
    completeness: (query) => {
      // C-13：齐全率改 SQL 聚合（条件含租户一并下推），不再按安全整数上限拉全表进 JS。
      const stats = autonomyAuditCompletenessStats(db, query);
      // ratio 口径与 autonomyAuditCompletenessOf 一致：total 为 0 时 1。
      return {
        total: stats.total,
        complete: stats.complete,
        ratio: stats.total === 0 ? 1 : Math.round((stats.complete / stats.total) * 10000) / 10000,
        corrupted: stats.corrupted,
      };
    },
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

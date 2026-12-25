/** DEC1C3D2B2A 生产事务桥（撤回半部）：构造期绑定真实 PgPlatformStore 的固定连接与事务，
 *  给出可直接挂到 explicit-decision-routes 的 retract 实现（不挂 HTTP、不提供 record 空壳）。
 *  口径（产品/架构/QA 已定）：
 *  - 原人同岗同域：原件 actorId/roleId 持久（codec），撤回必须原人（actorId 相等）且同岗，
 *    异人即使同岗、或幂等重放，一律拒绝；域四项与已验 operator 主体（org/region）逐一比对。
 *  - 撤回不依赖当前知识：全程不读知识快照/目录/知识绑定，知识缺失不影响撤回。
 *  - 事务内真实重验：按目标 evidenceId 加锁读原件，重新解四域并比对 org/project 与主体；
 *    再经 D2B1 可信重验（runAuthorizationRecheckTrusted）核原 run 授权原人、角色与受信版本，
 *    不信请求传入的授权、域、知识或时钟。
 *  - 原件 + outbox + 最小审计同连接同事务：调真实 retractServerDecision 写原件与出站，
 *    同连接追加最小审计；任何异常整体回滚；精确幂等重放不改写、不重复记成功审计。
 *  - 本文件不触旧 API、不挂 HTTP；连接/事务/重验器均由真实构造绑定与受信初始化提供。 */
import { AuthorizationError } from '../policy.js';
import { PlatformError } from '../registry.js';
import { canonical } from '../canonical.js';
import { currentCorrelation } from '../observability.js';
import { appendControlAuditInTransaction } from '../pg/control-audit.js';
import type { PgConnection } from '../pg/pg-connection.js';
import { pgRunAuthorizationInsertBinding } from '../pg/pg-platform-store.js';
import { runAuthorizationRecheckTrusted } from '../identity/run-authorization-store.js';
import type { AuthorizationPrincipal } from '../identity/run-authorization.js';
import {
  conflict,
  createExplicitDecisionStore,
  decodeDecisionRow,
  invalid,
  notFound,
  type ExplicitDecisionScope,
  type ExplicitDecisionState,
} from './explicit-decision-store.js';
import {
  createExplicitDecisionRoutes,
  type ExplicitDecisionRetractCommand,
  type ExplicitDecisionRoutesDeps,
} from './explicit-decision-routes.js';
import { createExplicitDecisionScopeSources } from './explicit-decision-sources.js';

/** 与 service.bindTenantContext 同码同语义：事务内租户上下文已被设成别的租户即显式拒绝。 */
const TENANT_CONTEXT_MISMATCH = 'EXPLICIT_DECISION_TENANT_CONTEXT_MISMATCH';
const RETRACT_AUDIT_ACTION = 'delivery.explicit-decision.retract';
const TARGET_EVIDENCE_LOCK_SQL = 'SELECT * FROM explicit_decisions WHERE evidence_id=? FOR UPDATE';

export interface ExplicitDecisionProductionBridge {
  /** 路由端口契约：直接供 ExplicitDecisionRoutesDeps.retract 使用。 */
  readonly retract: (
    command: ExplicitDecisionRetractCommand,
  ) => Promise<{ evidenceId: string; state: ExplicitDecisionState }>;
}

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

/** 主体/原人/同岗不符一律 fail-closed 拒绝（错误不携带内部 ID 或域细节）。 */
const deny: (detail: string) => never = (detail) => {
  throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', detail);
};

/** 事务包装（仿 tenant-transaction.ts）：先核既有 app.org_id（异租户拒绝），再参数化
 *  set_config('app.org_id', ?, true) 占住本事务租户上下文，随后执行同步事务体。 */
const runInBoundTenantTransaction = <T>(
  connection: PgConnection,
  transaction: <R>(action: () => R) => R,
  tenantId: string,
  action: () => T,
): T => transaction(() => {
  const current = connection
    .prepare("SELECT current_setting('app.org_id', true) AS org_id")
    .get() as { org_id?: unknown } | undefined;
  const existing = current?.org_id === null || current?.org_id === undefined ? undefined : String(current.org_id);
  if (existing !== undefined && existing.length > 0 && existing !== tenantId) {
    throw new PlatformError(
      TENANT_CONTEXT_MISMATCH,
      `explicit decision tenant context already ${existing}, refusing retract tenant ${tenantId}`,
    );
  }
  connection.prepare("SELECT set_config('app.org_id', ?, true)").get(tenantId);
  return action();
});

/** 审计追加：只负责在当前事务内追加（调用方持事务；本函数不开事务、不吞错）。 */
const appendAudit = (
  connection: PgConnection,
  entry: {
    readonly actor: string;
    readonly target: string;
    readonly details: Record<string, unknown>;
    readonly createdAt: string;
  },
): void => {
  const correlation = currentCorrelation();
  appendControlAuditInTransaction(connection, () => ({
    actor: entry.actor,
    action: RETRACT_AUDIT_ACTION,
    target: entry.target,
    details: canonical(entry.details),
    createdAt: entry.createdAt,
    correlationId: correlation?.correlationId ?? null,
  }));
};

/** 构造生产事务桥：仅真实 PgPlatformStore（真实构造器已完成连接/事务绑定）可绑定，否则 fail-closed。
 *  固定连接与事务在构造期一次性捕获，实例事后替换 connection/transaction 不改变本桥路径。 */
export function createExplicitDecisionProductionBridge(store: unknown): ExplicitDecisionProductionBridge {
  const binding = pgRunAuthorizationInsertBinding(store);
  if (binding === undefined) {
    throw new Error('explicit decision production bridge requires a real PgPlatformStore instance bound at construction');
  }
  const connection = binding.connection;
  const transaction = binding.transaction;
  const decisions = createExplicitDecisionStore(connection);

  const retract = async (
    command: ExplicitDecisionRetractCommand,
  ): Promise<{ evidenceId: string; state: ExplicitDecisionState }> => {
    if (command === null || typeof command !== 'object') throw invalid('retract.command');
    const principal = command.principal;
    if (principal === null || typeof principal !== 'object' || principal.kind !== 'operator') {
      deny('delivery.explicit-decisions.retract.principal');
    }
    const actorId = textOf(principal.actorId);
    const orgId = textOf(principal.orgId);
    const region = textOf(principal.region);
    const role = textOf(principal.role);
    if (actorId === undefined || orgId === undefined || region === undefined || role === undefined) {
      deny('delivery.explicit-decisions.retract.principal');
    }
    // actorId 恒等于已验主体：命令与主体分叉即拒，绝不采信命令侧自报身份。
    if (command.actorId !== actorId) deny('delivery.explicit-decisions.retract.actor');
    const scopeIn = command.scope;
    if (scopeIn === null || typeof scopeIn !== 'object') throw invalid('retract.scope');
    const scopeOrgId = textOf(scopeIn.orgId);
    const scopeProjectId = textOf(scopeIn.projectId);
    if (scopeOrgId === undefined || scopeProjectId === undefined) throw invalid('retract.scope');
    const retractsEvidenceId = textOf(command.retractsEvidenceId);
    if (retractsEvidenceId === undefined) throw invalid('retract.retractsEvidenceId');
    const body = command.body;
    if (body === null || typeof body !== 'object') throw invalid('retract.body');
    const idempotencyKey = textOf(body.idempotencyKey);
    if (idempotencyKey === undefined) throw invalid('retract.idempotencyKey');
    const rationale = body.rationale;

    // 全程不读知识；已验 operator 租户即主体 orgId（不采信请求侧租户）。
    return runInBoundTenantTransaction(connection, transaction, orgId, () => {
      const originalRow = connection.prepare(TARGET_EVIDENCE_LOCK_SQL).get(retractsEvidenceId) as
        | Record<string, unknown>
        | undefined;
      if (originalRow === undefined) throw notFound(`原件不存在：${retractsEvidenceId}`);
      const rowTenant = textOf(originalRow.tenant_id);
      const rowProject = textOf(originalRow.project_id);
      const rowOrg = textOf(originalRow.org_id);
      const rowRegion = textOf(originalRow.region_id);
      if (rowTenant === undefined || rowProject === undefined || rowOrg === undefined || rowRegion === undefined) {
        throw invalid('retract.original.scope');
      }
      // 同域：原件四域必须与已验主体租户/域及路由解析 scope 一致，错域一律拒绝。
      if (rowTenant !== orgId || rowOrg !== orgId || rowOrg !== scopeOrgId
        || rowProject !== scopeProjectId || rowRegion !== region) {
        throw conflict('撤回原件作用域不符');
      }
      const scope: ExplicitDecisionScope = {
        tenantId: rowTenant, projectId: rowProject, orgId: rowOrg, regionId: rowRegion,
      };
      const original = decodeDecisionRow(scope, originalRow);
      // 原人同岗：异人即使同岗也拒（重放同样走此授权核）。
      if (original.actorId !== actorId) deny('delivery.explicit-decisions.retract.actor');
      if (original.roleId !== role) deny('delivery.explicit-decisions.retract.role');
      // D2B1 可信重验原 run 授权：真实重验器按固定连接读真实 run，核原人、当前实权与受信角色版本。
      const authPrincipal: AuthorizationPrincipal = { kind: 'operator', actorId, orgId, region };
      const snapshot = runAuthorizationRecheckTrusted(store, { runId: original.runId, principal: authPrincipal });
      if (snapshot.actorId !== actorId || snapshot.role !== original.roleId
        || snapshot.runId !== original.runId || snapshot.projectId !== original.projectId
        || snapshot.orgId !== original.orgId || snapshot.region !== original.regionId) {
        throw conflict('撤回原件授权不符');
      }
      // 时钟只取服务端当前时点（不采信请求）。
      const now = new Date().toISOString();
      const result = decisions.retractServerDecision(scope, {
        idempotencyKey,
        retractsEvidenceId,
        ...(rationale !== undefined ? { rationale } : {}),
      }, { actorId, roleId: original.roleId, now });
      // 精确幂等重放不改写、不重复记成功审计；新撤回才追加最小审计（同连接同事务）。
      if (result.duplicate !== true) {
        appendAudit(connection, {
          actor: actorId,
          target: `explicit-decision:${result.record.evidenceId}`,
          details: {
            evidenceId: result.record.evidenceId,
            retractsEvidenceId,
            runId: original.runId,
            roleId: original.roleId,
            roleVersion: snapshot.roleVersion,
          },
          createdAt: now,
        });
      }
      return { evidenceId: result.record.evidenceId, state: result.record.state };
    });
  };

  return Object.freeze({ retract });
}

/** DEC1C3D3 HTTP 装配：真实显式决策路由 + 真实只读域解析（同构造绑定连接）+ 既有生产撤回桥。
 *  授权沿用路由 work.delivery 合同；身份取自已验 Principal，不采信请求自报。
 *  record 半部缺独立知识源，本批不实现：record 端口显式拒绝且零写（禁止误成功），保留下一批。 */
export interface ExplicitDecisionProductionHttpDeps {
  readonly store: unknown;
  readonly authorize: ExplicitDecisionRoutesDeps['authorize'];
}

export function createExplicitDecisionProductionHttpRoutes(
  deps: ExplicitDecisionProductionHttpDeps,
): ReturnType<typeof createExplicitDecisionRoutes> {
  const binding = pgRunAuthorizationInsertBinding(deps.store);
  if (binding === undefined) {
    throw new Error('explicit decision production bridge requires a real PgPlatformStore instance bound at construction');
  }
  const bridge = createExplicitDecisionProductionBridge(deps.store);
  const sources = createExplicitDecisionScopeSources(binding.connection);
  return createExplicitDecisionRoutes({
    authorize: deps.authorize,
    resolveScope: sources.resolveScope,
    record: async () => {
      throw new PlatformError('EXPLICIT_DECISION_NOT_ELIGIBLE', 'record:independent-knowledge-source-unavailable');
    },
    retract: bridge.retract,
  });
}

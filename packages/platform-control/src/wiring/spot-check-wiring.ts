/** 抽检接线（spot-check-wiring）：把抽检采样与误判处置两个服务装到四条抽检路由上。
 *  本模块只做装配——库、策略取用、鉴权与时钟由调用方注入，A1 包落库、两类审计与受影响范围
 *  读口按库内既有表就地实现；路由匹配、入参归一与响应形状仍在 spot-check-routes.ts，
 *  裁决与处置规则仍在 spot-check-misjudgment.ts，本模块不复制判定、不新建表。 */
import { randomUUID } from 'node:crypto';
import type { PgConnection } from '../pg/pg-connection.js';
import { appendControlAuditInTransaction } from '../pg/control-audit.js';
import { buildDecisionPackage, type SpotCheckPolicy } from '@ec-clinical/platform-runtime';
import type { PlatformAction, Principal, ResourceScope } from '../policy.js';
import { decisionPackageInsert } from '../decision-package-store.js';
import { autonomyAuditAppend } from '../autonomy-audit-store.js';
import { canonicalJson, type AutonomyAuditPorts } from '../autonomy/audit-recorder.js';
import {
  createSpotCheckMisjudgmentService,
  type AffectedPackageFact,
  type AffectedRunFact,
  type OpenA1PackageRequest,
} from '../autonomy/spot-check-misjudgment.js';
import {
  handleSpotCheckRequest,
  type SpotCheckRouteResult,
} from '../autonomy/spot-check-routes.js';
import { createSpotCheckService, type SpotCheckSampleResult } from '../autonomy/spot-check-service.js';
import { spotCheckList } from '../autonomy/spot-check-store.js';

/** 接线依赖：抽检库、策略取用、鉴权与时钟；其余端口由本模块按库内既有表实现。 */
export interface SpotCheckWiringDeps {
  db: PgConnection;
  /** 每次采样现取策略：租户改比例后下一轮即生效。 */
  policyOf(): SpotCheckPolicy;
  /** 路由层鉴权：list/affected 走 spot-check.read，verdict/apply 走 spot-check.verdict。 */
  authorize(principal: Principal, action: PlatformAction, resource?: ResourceScope): void;
  now(): string;
}

/** 抽检接线实例：采样入口与四端点的统一入口。 */
export interface SpotCheckWiring {
  /** 采样一轮，落库条数与各原因入选条数见返回值。 */
  sample(limit?: number): SpotCheckSampleResult;
  /** 四端点入口：不是抽检路由返回 null，错误原样抛给挂接方。 */
  handle(
    method: string,
    segments: readonly string[],
    query: URLSearchParams,
    readJsonBody: () => Promise<unknown>,
    principal: Principal,
  ): Promise<SpotCheckRouteResult | null>;
}

/** A1 包的系统岗位与两个可选方案；与决策门开包口径一致。 */
const SYSTEM_PACKAGE_POST_ID = 'post';
const APPROVE_OPTION = 'approve';
const REJECT_OPTION = 'reject';

/** A1 包有效期：七天；等待策略三级各一小时，到期扣住不发。 */
const PACKAGE_VALIDITY_SECONDS = 7 * 24 * 60 * 60;
const PACKAGE_WAIT_POLICY = { levelTimeoutSeconds: [3600, 3600, 3600], onExpiry: 'hold' as const };

/** 未绑定 Run 的样本用固定归属；decision_packages.run_id 非空，不能留空。 */
const UNBOUND_RUN_ID = 'spot-check';

/** 采样与处置共用的操作审计：写 audit_events，details 用规范化 JSON 落库。 */
const auditOf = (
  db: PgConnection,
  now: () => string,
): ((actor: string, action: string, target: string, details: unknown) => void) =>
  (actor, action, target, details) => {
    db.transaction(() => appendControlAuditInTransaction(db, () => ({
      actor, action, target, details: canonicalJson(details), createdAt: now(), correlationId: null,
    })));
  };

/** 按 Run 号批量读归属与状态；空列表不查库。只读。 */
const runsOf = (db: PgConnection) =>
  (runIds: readonly string[]): AffectedRunFact[] => {
    if (runIds.length === 0) return [];
    const marks = runIds.map(() => '?').join(',');
    const rows: Array<Record<string, unknown>> = db
      .prepare(`SELECT run_id, work_id, state FROM runs WHERE run_id IN (${marks})`)
      .all(...runIds);
    return rows.map((row) => ({
      runId: String(row.run_id),
      workId: row.work_id === null || row.work_id === undefined ? null : String(row.work_id),
      state: String(row.state),
    }));
  };

/** 按工作号批量读交付包；空列表不查库。只读。 */
const packagesOf = (db: PgConnection) =>
  (workIds: readonly string[]): AffectedPackageFact[] => {
    if (workIds.length === 0) return [];
    const marks = workIds.map(() => '?').join(',');
    const rows: Array<Record<string, unknown>> = db
      .prepare(`SELECT package_id, work_id, state FROM delivery_packages WHERE work_id IN (${marks})`)
      .all(...workIds);
    return rows.map((row) => ({
      packageId: String(row.package_id),
      workId: row.work_id === null || row.work_id === undefined ? null : String(row.work_id),
      state: String(row.state),
    }));
  };

/** 开 A1 包：按内核建包校验生成 PENDING 包并落库，返回包号；证据引用优先取计划，
 *  计划未给时退回指向该 Run 的可定位引用，构建错误原样透传。 */
const openA1PackageOf = (db: PgConnection, now: () => string) =>
  async (request: OpenA1PackageRequest, principal: Principal): Promise<{ packageId: string }> => {
    const createdAt = now();
    const runId = request.runId ?? UNBOUND_RUN_ID;
    const evidence = request.evidenceRefs.length > 0
      ? request.evidenceRefs.map((ref) => ({ ref }))
      : [{ ref: `run:${runId}/spot-check/evidence` }];
    const pkg = buildDecisionPackage({
      packageId: `pkg-${randomUUID()}`,
      subject: request.subject,
      scenarioId: request.scenarioId ?? 'spot-check',
      evidence,
      options: [
        { id: APPROVE_OPTION, summary: '确认抽检样本为误判，按四步处置执行' },
        { id: REJECT_OPTION, summary: '撤回处置，维持原决定' },
      ],
      recommendation: APPROVE_OPTION,
      counterEvidence: [{ ref: `run:${runId}/spot-check/root-cause`, label: '误判根因' }],
      rejectedOptions: [],
      validUntil: new Date(Date.parse(createdAt) + PACKAGE_VALIDITY_SECONDS * 1000).toISOString(),
      waitPolicy: PACKAGE_WAIT_POLICY,
      routing: { postId: SYSTEM_PACKAGE_POST_ID, assignees: [principal.actorId] },
      createdAt,
    });
    decisionPackageInsert(db, {
      packageId: pkg.packageId,
      runId,
      workId: request.workId ?? null,
      scenarioId: pkg.scenarioId,
      subject: pkg.subject,
      status: pkg.status,
      level: pkg.routing.level,
      validUntil: pkg.validUntil,
      document: JSON.stringify(pkg),
      createdAt: pkg.createdAt,
      updatedAt: createdAt,
    });
    return { packageId: pkg.packageId };
  };

/** 抽检接线工厂：采样服务、裁决服务与路由依赖在构造时固定，四个端点共用同一套鉴权与时钟。 */
export function createSpotCheckWiring(deps: SpotCheckWiringDeps): SpotCheckWiring {
  const { db } = deps;
  const audit = auditOf(db, deps.now);
  const autonomyAudit: AutonomyAuditPorts = {
    append: (record) => autonomyAuditAppend(db, record),
  };
  const sampler = createSpotCheckService({
    db,
    policyOf: deps.policyOf,
    now: deps.now,
    audit,
  });
  const misjudgment = createSpotCheckMisjudgmentService({
    db,
    authorize: (principal, action, resource) => deps.authorize(principal, action, resource),
    openA1Package: openA1PackageOf(db, deps.now),
    autonomyAudit,
    audit,
    runsOf: runsOf(db),
    packagesOf: packagesOf(db),
    now: deps.now,
  });
  const routeDeps = {
    authorize: (principal: Principal, action: 'spot-check.read' | 'spot-check.verdict') =>
      deps.authorize(principal, action),
    recordVerdict: misjudgment.recordVerdict.bind(misjudgment),
    apply: misjudgment.apply.bind(misjudgment),
    affected: misjudgment.affected.bind(misjudgment),
    listSamples: (filter: Parameters<typeof spotCheckList>[1]) => spotCheckList(db, filter),
  };
  return {
    sample: (limit) => sampler.sample(limit),
    handle: (method, segments, query, readJsonBody, principal) =>
      handleSpotCheckRequest(routeDeps, { method, segments, query, readJsonBody, principal }),
  };
}

/** EL-16 评测闸接线：把库连接、时钟与注入的项目簇配对 bootstrap 实现装成带评测闸的
 *  role-evaluation-service。持久路径与既有读写端口完全同源（role-evaluation-store 的
 *  role_evaluation_sets / role_evaluation_runs），不另建旁路存储；bootstrap 实现由组合根注入
 *  （scripts/lib/statistics/cluster-bootstrap.mjs 的 pairedClusterBootstrap，src 不直接依赖
 *  scripts 侧模块），缺失时 EVAL_PREREG_V1 开启即抛 ROLE_EVALUATION_GATE_UNAVAILABLE，不静默降级。
 *  B5 CR01：实际运行事实读口同时取租户（runs/works 的 org_id）与项目，供评测闸核对同租户项目。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import {
  createRoleEvaluationService,
  type RoleEvaluationService,
  type RoleEvaluationServiceDeps,
} from './role-evaluation-service.js';
import {
  roleEvaluationRunInsert,
  roleEvaluationRunListFor,
  roleEvaluationSetGetById,
  roleEvaluationSetGetByRoleScenario,
  roleEvaluationSetInsert,
  roleEvaluationSetList,
  roleEvaluationSetMarkLocked,
  roleEvaluationSetUpdate,
} from './role-evaluation-store.js';
import {
  createRoleEvaluationGate,
  type ActualAttemptsPort,
  type ActualArmSnapshotsPort,
  type ActualContaminationClustersPort,
  type ActualScoringReceiptsPort,
  type ActualSafetyGatePort,
  type PairedClusterBootstrapPort,
  type RoleEvaluationExecutionRuntime,
  type RoleEvaluationGatePort,
} from './role-evaluation-gate.js';
import { roleEvaluationPreregistrationGetById } from './role-evaluation-preregistration.js';

/** 接线依赖：库连接与时钟为必填；bootstrap 为必填（评测闸统计实现）；其余与服务同口径。 */
export interface RoleEvaluationGateWiringDeps {
  db: PgConnection;
  now(): string;
  /** 项目簇配对 bootstrap 统计实现；由组合根注入，本模块不自行实现统计。 */
  bootstrap: PairedClusterBootstrapPort;
  /** S7b / §9：受信装配的服务端实际 attempt 执行记录读口，由组合根注入并原样透传给评测闸；
   *  未注入时闸按读口未接线显式拒绝，不自行推断、不采信请求/计划/评分回执。 */
  actualAttempts?: ActualAttemptsPort;
  /** S5/r2：受信安全闸证据读口；未注入时临床不放行（不采信客户端自报）。 */
  actualSafetyGate?: ActualSafetyGatePort;
  /** S11R2：受信簇级污染属性读口；由组合根注入并原样透传给评测闸，未注入时非空污染历史按缺证拒绝。 */
  actualContaminationClusters?: ActualContaminationClustersPort;
  /** S11R3：受信评分回执读口；由组合根注入并原样透传给评测闸，未注入时拒绝评测。 */
  actualScoringReceipts?: ActualScoringReceiptsPort;
  /** S11R3：受信三臂快照读口；由组合根注入并原样透传给评测闸，未注入时拒绝评测。 */
  actualArmSnapshots?: ActualArmSnapshotsPort;
  scoreWitness?: RoleEvaluationServiceDeps['scoreWitness'];
  seenCaseIds?(roleId: string, scenarioId: string): readonly string[];
  /** W5D：W5C 生产执行运行时；提供时其五口受信读口一并注入评测闸（显式 deps 优先），
   *  运行时原样随接线结果返回供组合根注册到同一运行时单例。 */
  execution?: RoleEvaluationExecutionRuntime;
}

export interface RoleEvaluationGateWiring {
  service: RoleEvaluationService;
  gate: RoleEvaluationGatePort;
  execution?: RoleEvaluationExecutionRuntime;
}

const textOrNull = (value: unknown): string | null =>
  value === null || value === undefined || String(value) === '' ? null : String(value);

/** REV-DSH r4 / B5 CR01 / B6：平台台账实际运行事实读口——按 runId 精查权威创建时刻、租户与项目
 *  身份（runs×works；评测留档表 role_evaluation_runs 不是原始执行行，不参与这里的查询）。
 *  真实租户列来源：pg/rls-policies.sql:66-69 tenant_tables 对 runs/works/projects 补 org_id 并设
 *  default app.current_tenant()；取 runs.org_id 与 works.org_id 两处须一致非空。
 *  旧库缺 org_id 列时不静默返回 null 让正常链全被当缺证拒绝：直接 SELECT 该列触发缺列错误并
 *  显式转成 ROLE_EVALUATION_STORAGE_NOT_MIGRATED（可诊断、fail-closed）；只读，查不到返回 undefined。 */
export const actualRunFactsOf = (db: PgConnection) => (runId: string) => {
  let row: Record<string, unknown> | undefined;
  try {
    row = db.prepare(
      'SELECT r.run_id AS run_id, r.created_at AS created_at, w.project_id AS project_id,'
      + ' r.org_id AS run_org_id, w.org_id AS work_org_id'
      + ' FROM runs r LEFT JOIN works w ON r.work_id = w.work_id WHERE r.run_id = ?',
    ).get(runId) as Record<string, unknown> | undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/org_id/i.test(message) && /(column|no such)/i.test(message)) {
      throw new PlatformError(
        'ROLE_EVALUATION_STORAGE_NOT_MIGRATED',
        'runs/works 缺 org_id 租户列，请先应用 pg/rls-policies.sql（或含租户列的 schema 迁移）',
      );
    }
    throw error;
  }
  if (row === undefined) return undefined;
  const runOrg = textOrNull(row.run_org_id);
  const workOrg = textOrNull(row.work_org_id);
  return {
    runId: String(row.run_id),
    createdAt: String(row.created_at),
    tenantId: runOrg !== null && workOrg !== null && runOrg === workOrg ? runOrg : null,
    projectId: textOrNull(row.project_id),
  };
};

/** 装配带评测闸的评测服务：读写端口全部落在传入的库连接上，评测闸只构造一次。 */
export function wireRoleEvaluationGateService(deps: RoleEvaluationGateWiringDeps): RoleEvaluationGateWiring {
  const db = deps.db;
  // W5D：生产执行运行时的五口与评测闸同源（同一作用域读口）；显式注入的 deps 优先。
  const ports = deps.execution?.ports;
  const actualAttempts = deps.actualAttempts ?? ports?.actualAttempts;
  const actualSafetyGate = deps.actualSafetyGate ?? ports?.actualSafetyGate;
  const actualContaminationClusters = deps.actualContaminationClusters ?? ports?.actualContaminationClusters;
  const actualScoringReceipts = deps.actualScoringReceipts ?? ports?.actualScoringReceipts;
  const actualArmSnapshots = deps.actualArmSnapshots ?? ports?.actualArmSnapshots;
  const gate = createRoleEvaluationGate({
    bootstrap: deps.bootstrap,
    actualRunFacts: actualRunFactsOf(db),
    ...(actualAttempts === undefined ? {} : { actualAttempts }),
    ...(actualSafetyGate === undefined ? {} : { actualSafetyGate }),
    ...(actualContaminationClusters === undefined ? {} : { actualContaminationClusters }),
    ...(actualScoringReceipts === undefined ? {} : { actualScoringReceipts }),
    ...(actualArmSnapshots === undefined ? {} : { actualArmSnapshots }),
  });
  const service = createRoleEvaluationService({
    get: (setId) => roleEvaluationSetGetById(db, setId),
    getByRoleScenario: (roleId, scenarioId) => roleEvaluationSetGetByRoleScenario(db, roleId, scenarioId),
    list: (filter) => roleEvaluationSetList(db, filter),
    insert: (record) => roleEvaluationSetInsert(db, record),
    update: (record, expectedRevision) => roleEvaluationSetUpdate(db, record, expectedRevision),
    markLocked: (record, expectedRevision) => roleEvaluationSetMarkLocked(db, record, expectedRevision),
    runInsert: (record) => roleEvaluationRunInsert(db, record),
    runListFor: (setId) => roleEvaluationRunListFor(db, setId),
    gate,
    preregistrationGet: (preregistrationId) => roleEvaluationPreregistrationGetById(db, preregistrationId),
    ...(deps.scoreWitness !== undefined ? { scoreWitness: deps.scoreWitness } : {}),
    ...(deps.seenCaseIds !== undefined ? { seenCaseIds: deps.seenCaseIds } : {}),
    now: deps.now,
  });
  return { service, gate, ...(deps.execution === undefined ? {} : { execution: deps.execution }) };
}

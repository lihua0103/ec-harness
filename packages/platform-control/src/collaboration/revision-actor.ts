/** EL-04/CR06 真实执行主体解析（K5）：协作修订的 actor 必须来自专用受信执行审计
 *  `FORMATION_STEP_EXECUTION_BOUND`，禁止用步骤名合成（`step:<id>`）、请求入参、模型自报、
 *  仅 runId，或 `FORMATION_STEP_RUN_CREATED` 的创建者（runs.ts:198 恒为队形发起人）冒充执行主体。
 *
 *  权威关联链（全部来自持久记录，缺一/歧义即 fail-closed）：
 *  - formation_step_attempts(run_id) → formation_id / step_id / attempt 唯一命中；
 *  - formations(formation_id) → work_id；formation_steps(formation_id, step_id) → 冻结岗位 role_id；
 *  - works(work_id) → project_id；runs(run_id) → work_id 与知识绑定 orgId/region；
 *  - audit_events(target=run_id, action='FORMATION_STEP_EXECUTION_BOUND') 唯一执行绑定审计：
 *    actor = 已认证真实执行主体；details 必须带 full 契约（见 FormationStepExecutionBoundDetails）。
 *  可信写入端契约（后续批次实现，本文件不伪造/不写审计）：在绑定真实执行主体与 Run 执行的
 *  同一服务端事务内调用 store.audit(authenticatedExecutorActorId, 'FORMATION_STEP_EXECUTION_BOUND',
 *  runId, details)，details 为下方 FormationStepExecutionBoundDetails（canonical JSON），字段齐全且
 *  与尝试/队形/步骤岗位/项目/租户/区域/授权主体逐项一致；只读请求、模型输出、步骤名、创建审计不得代写。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

export interface ExecutionActorQuery {
  runId: string;
  formationId: string;
  stepId: string;
  attempt: number;
  roleId: string;
  tenantId: string;
  projectId: string;
  regionId: string;
}

export interface TrustedExecutionActor {
  actorId: string;
  kind: 'operator' | 'service';
  roleId: string;
  formationId: string;
  stepId: string;
  attempt: number;
  runId: string;
  tenantId: string;
  projectId: string;
  regionId: string;
  source: string;
  /** 真实执行授权引用；PG 解析器必填，注入的受信解析器可缺省（存在时必须非空）。 */
  authorizationRef?: string;
}

export type ExecutionActorResolver = (query: ExecutionActorQuery) => TrustedExecutionActor | null;

/** 专用受信执行审计详情契约（未实现写入端；后续真实执行授权绑定处按此写）。 */
export interface FormationStepExecutionBoundDetails {
  runId: string;
  formationId: string;
  stepId: string;
  attempt: number;
  roleId: string;
  tenantId: string;
  projectId: string;
  regionId: string;
  /** 实际执行授权主体（受信授权/绑定记录中的执行者），必须等于 audit_events.actor。 */
  authorizedPrincipalId: string;
  /** 真实执行授权引用（授权/许可/绑定记录 id，非空）；不得由请求体或模型输出生成。 */
  authorizationRef: string;
  /** 授权绑定真实发生时刻（合法 ISO 时间）。 */
  authorizedAt: string;
}

export const EXECUTION_BOUND_AUDIT_ACTION = 'FORMATION_STEP_EXECUTION_BOUND';

const nonEmpty = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' && value.length <= 4096 ? value : null;

const isSyntheticStepActor = (actorId: string): boolean => actorId.startsWith('step:');

/** 强校验解析结果与查询逐项一致；无权威或合成/伪造身份一律拒绝（fail-closed）。 */
export function requireTrustedExecutionActor(
  resolver: ExecutionActorResolver | undefined,
  query: ExecutionActorQuery,
): TrustedExecutionActor {
  if (resolver === undefined) {
    throw new PlatformError('COLLAB_EXECUTION_IDENTITY_MISSING', 'execution-actor:resolver-missing');
  }
  const record = resolver(query);
  if (record === null) {
    throw new PlatformError('COLLAB_EXECUTION_IDENTITY_MISSING', `run=${query.runId} step=${query.stepId}`);
  }
  const actorId = nonEmpty(record.actorId);
  if (actorId === null || isSyntheticStepActor(actorId)) {
    throw new PlatformError('COLLAB_EXECUTION_IDENTITY_MISSING', `run=${query.runId} actor-untrusted`);
  }
  if (
    record.runId !== query.runId
    || record.formationId !== query.formationId
    || record.stepId !== query.stepId
    || record.attempt !== query.attempt
    || record.roleId !== query.roleId
    || record.tenantId !== query.tenantId
    || record.projectId !== query.projectId
    || record.regionId !== query.regionId
    || nonEmpty(record.source) === null
    || (record.authorizationRef !== undefined && nonEmpty(record.authorizationRef) === null)
  ) {
    throw new PlatformError('COLLAB_EXECUTION_IDENTITY_MISMATCH', `run=${query.runId}`);
  }
  return record;
}

/** 生产解析器：只读 PG 受信执行记录与专用执行审计，不读创建审计/请求体/模型字段。 */
export function createPgExecutionActorResolver(db: PgConnection): ExecutionActorResolver {
  const get = (sql: string, ...params: ReadonlyArray<string | number>): Record<string, unknown> | undefined =>
    db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  const all = (sql: string, ...params: ReadonlyArray<string | number>): Array<Record<string, unknown>> =>
    db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  return (query) => {
    const runId = nonEmpty(query?.runId);
    const formationId = nonEmpty(query?.formationId);
    const stepId = nonEmpty(query?.stepId);
    const roleId = nonEmpty(query?.roleId);
    const tenantId = nonEmpty(query?.tenantId);
    const projectId = nonEmpty(query?.projectId);
    const regionId = nonEmpty(query?.regionId);
    if (
      runId === null || formationId === null || stepId === null || roleId === null
      || tenantId === null || projectId === null || regionId === null
      || !Number.isSafeInteger(query.attempt) || query.attempt < 1
    ) return null;

    // 1) 尝试行：run 唯一绑定 formation/step/attempt。
    const attemptRows = all(
      'SELECT formation_id, step_id, attempt, run_id FROM formation_step_attempts WHERE run_id=? LIMIT 2',
      runId,
    );
    if (attemptRows.length !== 1) return null;
    const attemptRow = attemptRows[0];
    if (
      String(attemptRow.formation_id) !== formationId
      || String(attemptRow.step_id) !== stepId
      || Number(attemptRow.attempt) !== query.attempt
      || String(attemptRow.run_id) !== runId
    ) return null;

    // 2) 队形头行（只取 work 关联；发起人/创建者绝不作为执行主体）。
    const formation = get('SELECT work_id FROM formations WHERE formation_id=? LIMIT 1', formationId);
    if (formation === undefined) return null;
    const workId = nonEmpty(formation.work_id);
    if (workId === null) return null;

    // 3) 冻结步骤岗位。
    const step = get(
      'SELECT role_id FROM formation_steps WHERE formation_id=? AND step_id=? LIMIT 1',
      formationId, stepId,
    );
    if (step === undefined || String(step.role_id) !== roleId) return null;

    // 4) 项目与运行记录：work 权威项目；run 同 work 且知识绑定租户/区域一致。
    const work = get('SELECT project_id FROM works WHERE work_id=? LIMIT 1', workId);
    const workProjectId = nonEmpty(work?.project_id);
    if (workProjectId === null || workProjectId !== projectId) return null;
    const run = get('SELECT work_id, body FROM runs WHERE run_id=? LIMIT 1', runId);
    if (run === undefined || nonEmpty(run.work_id) !== workId) return null;
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(String(run.body));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      body = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
    const knowledge = body.knowledge !== null && typeof body.knowledge === 'object' && !Array.isArray(body.knowledge)
      ? body.knowledge as Record<string, unknown>
      : null;
    if (knowledge === null) return null;
    if (nonEmpty(knowledge.orgId) !== tenantId || nonEmpty(knowledge.region) !== regionId) return null;
    if (knowledge.projectId !== undefined && knowledge.projectId !== null && nonEmpty(knowledge.projectId) !== projectId) return null;

    // 5) 唯一专用执行绑定审计（绝不使用 FORMATION_STEP_RUN_CREATED 创建者审计）。
    const execution = all(
      `SELECT actor, action, details FROM audit_events WHERE target=? AND action='${EXECUTION_BOUND_AUDIT_ACTION}' ORDER BY sequence ASC LIMIT 2`,
      runId,
    );
    if (execution.length !== 1) return null;
    const auditRow = execution[0];
    const actorId = nonEmpty(auditRow.actor);
    if (actorId === null || isSyntheticStepActor(actorId)) return null;
    let details: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(String(auditRow.details));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      details = parsed as Record<string, unknown>;
    } catch {
      return null;
    }
    const authorizationRef = nonEmpty(details.authorizationRef);
    const authorizedPrincipalId = nonEmpty(details.authorizedPrincipalId);
    const authorizedAt = nonEmpty(details.authorizedAt);
    if (
      authorizationRef === null
      || authorizedPrincipalId === null
      || authorizedPrincipalId !== actorId
      || authorizedAt === null
      || Number.isNaN(Date.parse(authorizedAt))
    ) return null;
    if (
      details.runId !== runId
      || details.formationId !== formationId
      || details.stepId !== stepId
      || details.roleId !== roleId
      || Number(details.attempt) !== query.attempt
      || details.tenantId !== tenantId
      || details.projectId !== projectId
      || details.regionId !== regionId
    ) return null;

    const kind: 'operator' | 'service' = actorId.startsWith('service:') ? 'service' : 'operator';
    return {
      actorId,
      kind,
      roleId,
      formationId,
      stepId,
      attempt: query.attempt,
      runId,
      tenantId,
      projectId,
      regionId,
      source: `audit:${EXECUTION_BOUND_AUDIT_ACTION}`,
      authorizationRef,
    };
  };
}

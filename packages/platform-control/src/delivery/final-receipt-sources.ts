/** REV-DSH r4-AP2 FinalReceipt 服务端受信来源（EL-03）：生产签发/消费路由的默认证据来源。
 *  来源链只从控制面服务端权威记录解析（runs / works / review_attempts / formations /
 *  formation_steps / formation_step_attempts / tenant_directory），不读请求自报值、不按项目猜测。
 *
 *  真绑定链：
 *   run（runs.body）→ work（runs.workId → works.body.projectId）
 *   → 冻结评审尝试（review_attempts.attempt_id，旧 attempt 已被替代即拒）
 *   → 运行实际归属的队形（formation_step_attempts.run_id，缺记录/多条歧义即拒）
 *   → 队形冻结计划（formations.scenario_id / plan_version 与 work_id 一致）
 *   → 该步受信岗位（formation_steps.role_id）
 *   → 运行冻结知识快照（runs.body.knowledge.snapshotDigest，缺失即拒，不补猜）。
 *  任一环节缺失、跨项目、跨租户或歧义返回 null，由签发/消费服务显式拒绝（fail-closed）。
 *
 *  消费授权上下文（AC）只读独立授权账本 delivery_consumer_grants（AP3）：按 tenant/project/
 *  consumerRunId/purpose 取现行 ACTIVE 且未过期记录，并复核消费 run 的真实项目范围；
 *  精确 revision/sha256 绑定由 final-receipt-production 在签发/消费前做全等校验。
 *  账本无现行记录、已撤回、已过期或 run 范围不符一律返回 null（fail-closed，不按项目猜、不自授）。
 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { FinalReceiptEvidenceSources } from './final-receipt-evidence.js';
import type { ResolvedProvenance } from './provenance-check.js';
import type { ConsumerAuthorizationQuery } from './final-receipt-service.js';
import {
  consumerGrantFindActive,
  consumerGrantIsLive,
  consumerRunBoundToProject,
} from './consumer-grant-store.js';

const HEX64 = /^[a-f0-9]{64}$/;

const nonEmptyText = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

const jsonRecordOf = (raw: unknown): Record<string, unknown> | null => {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
};

/** 生产受信来源：仅以服务端权威记录解析来源链；消费授权读现行 grant 账本（缺/撤回/过期即 null）。 */
export function createServerFinalReceiptSources(
  db: PgConnection,
  options: { now?: () => string } = {},
): FinalReceiptEvidenceSources & { ledgerBacked: true } {
  const get = (sql: string, ...params: readonly (string | number)[]): Record<string, unknown> | undefined =>
    db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  const all = (sql: string, ...params: readonly (string | number)[]): Array<Record<string, unknown>> =>
    db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
  const now = options.now ?? (() => new Date().toISOString());

  return {
    provenanceOf: ({ runId, reviewAttemptId }): ResolvedProvenance | null => {
      if (typeof runId !== 'string' || runId.trim() === '' || runId === 'scoring') return null;
      if (typeof reviewAttemptId !== 'string' || reviewAttemptId.trim() === '') return null;

      // 1. 运行记录：真实存在且冻结了知识快照与所属工作。
      const run = jsonRecordOf(get('SELECT body FROM runs WHERE run_id=? LIMIT 1', runId)?.body);
      if (run === null) return null;
      if (run.runId !== undefined && run.runId !== runId) return null;
      const workId = nonEmptyText(run.workId);
      if (workId === null) return null;

      const work = jsonRecordOf(get('SELECT body FROM works WHERE work_id=? LIMIT 1', workId)?.body);
      if (work === null) return null;
      if (work.workId !== undefined && work.workId !== workId) return null;
      const workProjectId = nonEmptyText(work.projectId);
      if (workProjectId === null) return null;

      // 2. 冻结评审尝试记录（服务端计划）：身份、项目、制品、队形与是否已被替代。
      const attempt = get(
        'SELECT tenant_id, project_id, artifact_id, formation_id, state, superseded_by_attempt_id FROM review_attempts WHERE attempt_id=? LIMIT 1',
        reviewAttemptId,
      );
      if (attempt === undefined) return null;
      if (attempt.superseded_by_attempt_id !== null && attempt.superseded_by_attempt_id !== undefined) return null;
      const tenantId = nonEmptyText(attempt.tenant_id);
      const projectId = nonEmptyText(attempt.project_id);
      const artifactId = nonEmptyText(attempt.artifact_id);
      const formationId = nonEmptyText(attempt.formation_id);
      if (tenantId === null || projectId === null || artifactId === null || formationId === null) return null;
      if (projectId !== workProjectId) return null;

      // 3. 运行→队形的真实绑定：formation_step_attempts 必须唯一命中该 run 且归属同一 formation。
      const bindings = all(
        'SELECT formation_id, step_id FROM formation_step_attempts WHERE run_id=?',
        runId,
      );
      if (bindings.length !== 1) return null;
      const binding = bindings[0];
      if (nonEmptyText(binding.formation_id) !== formationId) return null;
      const stepId = nonEmptyText(binding.step_id);
      if (stepId === null) return null;

      // 4. 队形冻结计划：归属同一工作、场景与计划版本由记录给出。
      const formation = get(
        'SELECT work_id, scenario_id, plan_version, state FROM formations WHERE formation_id=? LIMIT 1',
        formationId,
      );
      if (formation === undefined) return null;
      if (nonEmptyText(formation.work_id) !== workId) return null;
      const sceneId = nonEmptyText(formation.scenario_id);
      const planVersion = Number(formation.plan_version);
      if (sceneId === null || !Number.isSafeInteger(planVersion) || planVersion < 1) return null;

      // 5. 受信岗位：只取队形步骤记录里的角色。
      const step = get(
        'SELECT role_id FROM formation_steps WHERE formation_id=? AND step_id=? LIMIT 1',
        formationId, stepId,
      );
      const roleId = nonEmptyText(step?.role_id);
      if (roleId === null) return null;

      // 6. 运行冻结快照与租户/项目范围：记录内已给出的范围必须与冻结尝试一致，缺失快照即拒。
      const knowledge = run.knowledge !== null && typeof run.knowledge === 'object' && !Array.isArray(run.knowledge)
        ? run.knowledge as Record<string, unknown>
        : null;
      if (knowledge !== null) {
        const knowledgeOrg = nonEmptyText(knowledge.orgId);
        if (knowledgeOrg !== null && knowledgeOrg !== tenantId) return null;
        const knowledgeProject = nonEmptyText(knowledge.projectId);
        if (knowledgeProject !== null && knowledgeProject !== projectId) return null;
      }
      const snapshotDigest = nonEmptyText(knowledge?.snapshotDigest);
      if (snapshotDigest === null || !HEX64.test(snapshotDigest)) return null;

      let regionId = nonEmptyText(knowledge?.region);
      if (regionId === null) {
        const tenant = get(
          "SELECT region FROM tenant_directory WHERE tenant_id=? AND status='ACTIVE' LIMIT 1",
          tenantId,
        );
        regionId = nonEmptyText(tenant?.region);
      }
      if (regionId === null) return null;

      return {
        producerRunId: runId,
        formationId,
        reviewAttemptId,
        snapshotDigest,
        scope: {
          orgId: tenantId,
          regionId,
          projectId,
          sceneId,
          formationVersion: String(planVersion),
        },
        tenantId,
        roleId,
        artifactId,
      };
    },
    consumerAuthorizationOf: (query: ConsumerAuthorizationQuery) => {
      if (typeof query.consumerRunId !== 'string' || query.consumerRunId.trim() === '' || query.consumerRunId === 'scoring') return null;
      if (typeof query.tenantId !== 'string' || query.tenantId.trim() === '') return null;
      if (typeof query.projectId !== 'string' || query.projectId.trim() === '') return null;
      let nowIso: string;
      try {
        nowIso = now();
      } catch {
        return null;
      }
      if (Number.isNaN(Date.parse(nowIso))) return null;
      const rows = consumerGrantFindActive(db, {
        tenantId: query.tenantId,
        projectId: query.projectId,
        consumerRunId: query.consumerRunId,
        purpose: query.purpose,
      });
      const live = rows.filter((row) => consumerGrantIsLive(row, nowIso));
      if (live.length === 0) return null;
      if (!consumerRunBoundToProject(db, {
        tenantId: query.tenantId,
        projectId: query.projectId,
        consumerRunId: query.consumerRunId,
      })) return null;
      return {
        consumerRunId: query.consumerRunId,
        allowedConsumerRunIds: [query.consumerRunId],
        allowedPurposes: [query.purpose],
        authorized: true,
        allowedTenants: [query.tenantId],
        allowedProjects: [query.projectId],
        allowedOrgIds: [query.tenantId],
      };
    },
    ledgerBacked: true,
  };
}

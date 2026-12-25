/** DEC1C3D1 只读生产域解析（EL-09/DEC1A explicit-decisions 路由锚点端口）：
 *  - 只做服务端权威记录的只读 SELECT（runs / works / formation_step_attempts / formations /
 *    tenant_directory / explicit_decisions），绝不采信请求自报域（仿 final-receipt-sources 口径）。
 *  - runId 权威链四域一致：runs.body → works.body.projectId → runs.body.knowledge（org/project/
 *    snapshotDigest）→ formation_step_attempts 按 run 唯一 → formations.work_id 归属一致；
 *    tenantId=knowledge.orgId（orgId=tenantId），regionId=knowledge.region，缺省回查
 *    tenant_directory（仅 ACTIVE），仍缺即拒。
 *  - evidenceId 撤回链：explicit_decisions.evidence_id 全局唯一（el-09 迁移唯一约束），
 *    按唯一行自取四域（行即可信域约束）；禁止用请求继承补域。
 *  - 缺失/错配/歧义一律返回 undefined（路由层统一 anchor:unresolved 拒绝，不泄域存在性）；
 *    连接与未知故障原样抛出，不静默、不降级。
 *  - 内部解析保留四域（供后续事务桥同连接复核）；交给 createExplicitDecisionRoutes 的
 *    resolveScope 仅回 {orgId, projectId}，保持路由契约不变。只读：不写库、不触发签发。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { ExplicitDecisionScope } from './explicit-decision-codec.js';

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

/** 与 ExplicitDecisionRoutesDeps.resolveScope 的查询同形（explicit-decision-routes.ts:73-74）。 */
export interface ExplicitDecisionScopeQuery {
  runId?: string;
  evidenceId?: string;
}

/** 路由锚点端口回值：只含真实租户/项目两域（explicit-decision-routes.ts:29-32 同形）。 */
export interface ExplicitDecisionRouteScope {
  orgId: string;
  projectId: string;
}

export interface ExplicitDecisionScopeSources {
  /** 路由用窄回值：解析不到返回 undefined，绝不出自报域。 */
  resolveScope: (query: ExplicitDecisionScopeQuery) => ExplicitDecisionRouteScope | undefined;
  /** 内部完整四域（tenant/project/org/region，供后续生产事务桥）；解析不到返回 undefined。 */
  resolveTrustedScope: (query: ExplicitDecisionScopeQuery) => ExplicitDecisionScope | undefined;
}

/** 构造只读域解析源（沿用既有 PgConnection；仅 SELECT，不写库、不触发签发路径）。 */
export function createExplicitDecisionScopeSources(db: PgConnection): ExplicitDecisionScopeSources {
  const get = (sql: string, ...params: readonly (string | number)[]): Record<string, unknown> | undefined =>
    db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  const all = (sql: string, ...params: readonly (string | number)[]): Array<Record<string, unknown>> =>
    db.prepare(sql).all(...params) as Array<Record<string, unknown>>;

  /** region：先取冻结知识快照 region，缺省只回查 ACTIVE 租户目录，仍缺即拒（不补猜）。 */
  const regionOf = (tenantId: string, knowledgeRegion: unknown): string | null => {
    const fromKnowledge = nonEmptyText(knowledgeRegion);
    if (fromKnowledge !== null) return fromKnowledge;
    const tenant = get(
      "SELECT region FROM tenant_directory WHERE tenant_id=? AND status='ACTIVE' LIMIT 1",
      tenantId,
    );
    return nonEmptyText(tenant?.region);
  };

  /** runId 权威链：任一环节缺失/错配/歧义返回 undefined（统一拒绝，不泄域存在性）。 */
  const resolveRunScope = (runId: unknown): ExplicitDecisionScope | undefined => {
    if (typeof runId !== 'string' || runId.trim() === '' || runId === 'scoring') return undefined;
    // 1. 运行记录：真实存在且归属唯一工作。
    const run = jsonRecordOf(get('SELECT body FROM runs WHERE run_id=? LIMIT 1', runId)?.body);
    if (run === null) return undefined;
    if (run.runId !== undefined && run.runId !== runId) return undefined;
    const workId = nonEmptyText(run.workId);
    if (workId === null) return undefined;
    const work = jsonRecordOf(get('SELECT body FROM works WHERE work_id=? LIMIT 1', workId)?.body);
    if (work === null) return undefined;
    if (work.workId !== undefined && work.workId !== workId) return undefined;
    const workProjectId = nonEmptyText(work.projectId);
    if (workProjectId === null) return undefined;
    // 2. 冻结知识快照：租户/项目/摘要缺失或错配即拒。
    const knowledge = run.knowledge !== null && typeof run.knowledge === 'object' && !Array.isArray(run.knowledge)
      ? run.knowledge as Record<string, unknown>
      : null;
    const tenantId = knowledge === null ? null : nonEmptyText(knowledge.orgId);
    if (tenantId === null) return undefined;
    const knowledgeProjectId = nonEmptyText(knowledge?.projectId);
    if (knowledgeProjectId === null || knowledgeProjectId !== workProjectId) return undefined;
    const snapshotDigest = nonEmptyText(knowledge?.snapshotDigest);
    if (snapshotDigest === null || !HEX64.test(snapshotDigest)) return undefined;
    const regionId = regionOf(tenantId, knowledge?.region);
    if (regionId === null) return undefined;
    // 3. 运行→队形唯一绑定，且队形归属同一工作（多条歧义/跨工作即拒）。
    const bindings = all('SELECT formation_id, step_id FROM formation_step_attempts WHERE run_id=?', runId);
    if (bindings.length !== 1) return undefined;
    const formationId = nonEmptyText((bindings[0] as Record<string, unknown> | undefined)?.formation_id);
    if (formationId === null) return undefined;
    const formation = get('SELECT work_id FROM formations WHERE formation_id=? LIMIT 1', formationId);
    if (formation === undefined || nonEmptyText(formation.work_id) !== workId) return undefined;
    return { tenantId, projectId: workProjectId, orgId: tenantId, regionId };
  };

  /** evidenceId 撤回链：全局唯一行自取四域；不存在或行域残缺返回 undefined。 */
  const resolveEvidenceScope = (evidenceId: unknown): ExplicitDecisionScope | undefined => {
    if (typeof evidenceId !== 'string' || evidenceId.trim() === '') return undefined;
    const rows = all(
      'SELECT tenant_id, project_id, org_id, region_id FROM explicit_decisions WHERE evidence_id=? LIMIT 2',
      evidenceId,
    );
    if (rows.length !== 1) return undefined;
    const row = rows[0] as Record<string, unknown>;
    const tenantId = nonEmptyText(row.tenant_id);
    const projectId = nonEmptyText(row.project_id);
    const orgId = nonEmptyText(row.org_id);
    const regionId = nonEmptyText(row.region_id);
    if (tenantId === null || projectId === null || orgId === null || regionId === null) return undefined;
    return { tenantId, projectId, orgId, regionId };
  };

  const resolveTrustedScope = (query: ExplicitDecisionScopeQuery): ExplicitDecisionScope | undefined => {
    if (query === null || typeof query !== 'object') return undefined;
    if (query.runId !== undefined && query.evidenceId !== undefined) return undefined;
    if (query.runId !== undefined) return resolveRunScope(query.runId);
    if (query.evidenceId !== undefined) return resolveEvidenceScope(query.evidenceId);
    return undefined;
  };

  return {
    resolveScope: (query) => {
      const full = resolveTrustedScope(query);
      return full === undefined ? undefined : { orgId: full.orgId, projectId: full.projectId };
    },
    resolveTrustedScope,
  };
}

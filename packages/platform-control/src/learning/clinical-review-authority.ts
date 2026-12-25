/** 将临床候选与原始纠正、授权审计和冻结工件逐项核对。名册来自宿主，绝不从候选推断操作者。 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { ClinicalReviewAuthority, KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { executionRoleOf } from '../execution-role.js';
import { parseKnowledgeCaseEvent } from '../knowledge-case-payload.js';
import { AuthorizationError, type PlatformPolicy, type Principal } from '../policy.js';
import type { PlatformStorePort } from '../store.js';
import { runInTenantTransaction } from '../tenant-transaction.js';
import { verifyBytes } from '../review/clinical-review.js';
import { correctionEvidence } from './correction-evidence.js';

function denied(): never { throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED'); }

export function reviewerGrant(policy: PlatformPolicy, user: Principal, projectId: string) {
  if (!policy.clinicalGrant || user.kind !== 'operator' || user.role !== 'reviewer' || !user.orgId || !user.region)
    return denied();
  policy.authorize(user, 'knowledge.review.accept', { projectId, orgId: user.orgId });
  const grant = policy.clinicalGrant(user, projectId);
  if (grant.subjectId !== user.actorId || grant.projectId !== projectId || grant.orgId !== user.orgId ||
    grant.region !== user.region || !grant.clinicalRoles.includes('clinical.qc')) return denied();
  return grant;
}

/** 独立宿主从已验证委托和当前岗位目录解析主体。进程内调用使用本次请求的认证上下文。 */
export function createClinicalReviewAuthority(
  store: PlatformStorePort, policy: PlatformPolicy, sealRoot: string, authenticated: (actorId: string) => Principal | undefined,
): ClinicalReviewAuthority {
  return input => {
    const { actorId, projectId, runId, correctionId, orgId, region, pluginId, roleId, clinical, artifactDigest, artifactRef } = input;
    const user = authenticated(actorId);
    if (!user || actorId !== user.actorId || user.orgId !== orgId || user.region !== region) return denied();
    const grant = reviewerGrant(policy, user, projectId);
    return runInTenantTransaction(store, orgId, () => {
      const run = store.runGet(runId);
      const work = run?.workId && store.workGet(run.workId);
      if (!run || !work || work.state !== 'ACTIVE' || work.projectId !== projectId || !work.createdBy ||
          work.appId !== run.appId || work.appVersion !== run.appVersion || work.createdBy === actorId ||
          work.assignee === actorId || run.knowledge?.projectId !== projectId || run.knowledge.orgId !== orgId ||
          run.knowledge.region !== region || run.knowledge.pluginId !== pluginId ||
          (run.workspace && run.workspace.projectId !== projectId)) return denied();
      policy.authorize(user, 'run.read', { projectId, appId: run.appId, orgId });
      const bound = executionRoleOf(run);
      if (bound.kind !== 'bound' || bound.roleId !== roleId || clinical.roleId !== roleId) return denied();
      const corrections = store.db.prepare('SELECT actor, correction_id, created_at FROM run_corrections WHERE run_id=?')
        .all(runId) as { actor: string; correction_id: string; created_at: string }[];
      const original = corrections.find(c => c.correction_id === correctionId);
      if (!original?.actor || corrections.some(c => c.actor === actorId) ||
          store.db.prepare(`SELECT 1 FROM audit_events WHERE target=? AND actor=?
            AND action IN ('RUN_CREATED','FORMATION_STEP_RUN_CREATED') LIMIT 1`).get(runId, actorId)) return denied();
      // 旧纠正未经名册核实，不允许靠今天新授的岗位补签。
      const audit = store.db.prepare(`SELECT details FROM audit_events WHERE target=? AND actor=?
        AND action='run.correction.recorded' AND details::jsonb->>'correctionId'=?`)
        .all(runId, original.actor, correctionId) as { details: string }[];
      if (audit.length !== 1) return denied();
      const facts = JSON.parse(audit[0]!.details);
      if (facts.roleId !== roleId || facts.artifactRef !== artifactRef || facts.artifactDigest !== artifactDigest ||
          !facts.grantEvidence?.source || !(Date.parse(facts.grantEvidence.capturedAt) <= Date.parse(original.created_at)) ||
          !(Date.parse(original.created_at) < Date.parse(facts.grantEvidence.expiresAt)))
        return denied();
      const eventId = 'revision:' + runId + ':correction:' + correctionId;
      const row = store.db.prepare(`SELECT payload FROM knowledge_capture_outbox
        WHERE event_id=? AND kind='revision.manual_edited' AND state='DONE'`).get(eventId) as { payload: string } | undefined;
      const event = row && parseKnowledgeCaseEvent(JSON.parse(row.payload));
      const evidence = event?.semantics?.evidence;
      if (!event || event.kind !== 'revision.manual_edited' || event.eventId !== eventId || event.runId !== runId ||
          event.pluginId !== pluginId || event.projectId !== projectId || event.inputDigest !== run.inputDigest ||
          !isDeepStrictEqual(event.semantics?.clinical, clinical) || !evidence || evidence.correctionId !== correctionId ||
          evidence.runId !== runId || evidence.artifactDigest !== artifactDigest || evidence.artifactRef !== artifactRef)
        return denied();
      correctionEvidence(run, store.artifacts(runId), clinical, { artifactRef, artifactDigest },
        file => verifyBytes(sealRoot, runId, file));
      const { source, capturedAt, expiresAt } = grant;
      return { source, capturedAt, expiresAt };
    });
  };
}

export class ClinicalReviewBridge {
  private readonly user = new AsyncLocalStorage<Principal>();

  attach(access: KnowledgeAccess, store: PlatformStorePort, policy: PlatformPolicy, sealRoot: string): void {
    if (policy.clinicalGrant) access.setClinicalReviewAuthority?.(
      createClinicalReviewAuthority(store, policy, sealRoot, () => this.user.getStore()));
  }

  withReviewer<T>(principal: Principal, task: () => T): T {
    return this.user.run(Object.freeze({ ...principal }), task);
  }

  async candidates(
    policy: PlatformPolicy, user: Principal, access: KnowledgeAccess, candidateId?: string,
  ) {
    const projects = policy.visibleProjects?.(user);
    if (!projects || !policy.clinicalGrant || user.role !== 'reviewer' || user.kind !== 'operator') return denied();
    const { actorId, kind, orgId, region } = user;
    const rows: Awaited<ReturnType<KnowledgeAccess['reviewCandidates']>> = [];
    for (const projectId of projects) {
      if (!policy.clinicalGrant(user, projectId).clinicalRoles.includes('clinical.qc')) continue;
      reviewerGrant(policy, user, projectId);
      const result = await this.withReviewer(user, () => access.reviewCandidates({ actorId, kind, orgId, region },
        { pluginId: 'review', projectId, orgId, region }, { projectId, candidateId }));
      reviewerGrant(policy, user, projectId);
      for (const row of result) if (row.projectId === projectId &&
          (candidateId === undefined || candidateId === row.candidateId)) rows.push(row);
    }
    // 等待后序项目响应时，先前项目可能已撤权。发回清单前一并重新核对。
    for (const projectId of new Set(rows.map(row => row.projectId))) {
      if (!projectId) return denied();
      reviewerGrant(policy, user, projectId);
    }
    return rows;
  }

  async selected(policy: PlatformPolicy, user: Principal, access: KnowledgeAccess, id: string, revision?: number) {
    const rows = await this.candidates(policy, user, access, id);
    const row = rows[0];
    if (!id || rows.length !== 1 || !row?.projectId || (revision !== undefined && revision !== row.revision)) return denied();
    reviewerGrant(policy, user, row.projectId);
    return { projectId: row.projectId, revision: row.revision };
  }
}

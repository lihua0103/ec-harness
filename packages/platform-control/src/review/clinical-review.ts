/** 业务复核证据只来自控制面、封存区及当前项目名册。请求、决定、封包、送出、战绩共用同一判据。 */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { AuthorizationError, type KnowledgeDeploymentScope, type PlatformPolicy, type Principal } from '../policy.js';
import { PlatformError } from '../registry.js';
import {
  canonical, reviewDeliverableDigest, type ArtifactRecord, type DeliveryPackageRecord,
  type PlatformStorePort, type ReviewRecord, type RunRecord,
} from '../store.js';

/** 调用者持有事务。与写入人工纠正共用 Run 行锁，避免检查旧事实后交错提交。 */
export function lockReviewRun(store: PlatformStorePort, runId: string): void {
  if (!store.db.prepare('SELECT run_id FROM runs WHERE run_id=? FOR UPDATE').get(runId)) {
    throw new PlatformError('RUN_NOT_FOUND');
  }
}

const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
const validActor = (actor: string | undefined): actor is string =>
  !!actor?.trim() && actor === actor.trim() && !/^(service|agent|model):/i.test(actor);
const mismatch = () => new PlatformError('RUN_REVIEW_TARGET_MISMATCH');
const denied = () => new AuthorizationError('RUN_REVIEW_ACCESS_DENIED');
const independentRequired = () => new PlatformError('DELIVERY_PACKAGE_APPROVAL_REQUIRED');

/** 同一文件句柄上核对类型、大小及全部字节，分块读取以限制内存，并拒绝越过封存根目录的路径。 */
export function verifyBytes(root: string, runId: string, file: ArtifactRecord): void {
  if ([runId, ...file.name.split('/')].some(part => !part || part === '.' || part === '..' || /[\\/:]/.test(part))
    || file.sealedPath !== join(runId, file.name)) throw mismatch();
  try {
    const path = join(realpathSync(root), file.sealedPath);
    if (realpathSync(path) !== path) throw mismatch();
    const fd = openSync(path, 'r');
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size !== file.bytes) throw mismatch();
      const digest = createHash('sha256');
      const chunk = Buffer.allocUnsafe(64 * 1024);
      for (let remaining = file.bytes; remaining > 0;) {
        const size = readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null);
        if (!size) throw mismatch();
        digest.update(chunk.subarray(0, size));
        remaining -= size;
      }
      if (digest.digest('hex') !== file.digest || fstatSync(fd).size !== file.bytes) throw mismatch();
    } finally {
      closeSync(fd);
    }
  } catch {
    throw mismatch();
  }
}

type Correction = { correction_id: string; actor: string; created_at: string };
type Target = Pick<ReviewRecord, 'clinical'> & Required<Pick<ReviewRecord, 'deliverable'>>;
type Approval = { corrected: boolean; receipt?: string; review?: ReviewRecord };

export class ClinicalReviewGate {
  constructor(
    private readonly store: PlatformStorePort,
    private readonly policy: PlatformPolicy,
    private readonly scope: KnowledgeDeploymentScope | undefined,
    private readonly root: string,
  ) {}

  get managed(): boolean {
    return process.env.NODE_ENV === 'production' || this.scope?.mode === 'enterprise' || !!this.policy?.clinicalGrant;
  }

  required(run: RunRecord): boolean {
    return this.managed || run.appId === 'ec.dvp';
  }

  private corrections(runId: string): Correction[] {
    return this.store.db.prepare(
      'SELECT correction_id,actor,created_at FROM run_corrections WHERE run_id=? ORDER BY created_at DESC,correction_id DESC',
    ).all(runId) as Correction[];
  }

  /** Run 可能由工作创建人之外的项目成员启动。只从服务端创建审计取发起者。 */
  private producer(runId: string): string | undefined {
    const row = this.store.db.prepare(`SELECT actor FROM audit_events WHERE target=?
      AND action IN ('RUN_CREATED','FORMATION_STEP_RUN_CREATED') ORDER BY sequence LIMIT 1`).get(runId);
    return typeof row?.actor === 'string' ? row.actor : undefined;
  }

  private grant(run: RunRecord, principal: Principal) {
    const work = run.workId && this.store.workGet(run.workId);
    if (!work || work.state !== 'ACTIVE' || !work.createdBy?.trim() || work.appId !== run.appId
      || work.appVersion !== run.appVersion || !work.projectId || !this.policy.clinicalGrant
      || principal.kind !== 'operator' || !principal.actorId.startsWith('user:')) throw denied();
    if (!this.policy.clinicalMember) throw denied();
    this.policy.clinicalMember(work.createdBy, work.projectId);
    const producer = this.producer(run.runId);
    if (!producer) throw denied();
    if (!producer.startsWith('service:')) this.policy.clinicalMember(producer, work.projectId);
    const grant = this.policy.clinicalGrant(principal, work.projectId);
    const scope = this.scope?.mode === 'enterprise' ? this.scope : undefined;
    if (!grant || grant.subjectId !== principal.actorId || grant.projectId !== work.projectId
      || !grant.orgId || !grant.region || grant.orgId !== principal.orgId || grant.region !== principal.region
      || (scope?.orgId && grant.orgId !== scope.orgId) || (scope?.region && grant.region !== scope.region)
      || (run.workspace && run.workspace.projectId !== work.projectId)
      || (run.knowledge?.projectId && run.knowledge.projectId !== work.projectId)
      || (run.knowledge?.orgId && run.knowledge.orgId !== grant.orgId)
      || (run.knowledge?.region && run.knowledge.region !== grant.region)) throw denied();
    return grant;
  }

  /** 不允许申请人、工作作者、实际发起生产者、任一历史纠正人或服务身份出具独立意见。 */
  assertReviewer(run: RunRecord, review: ReviewRecord, principal: Principal, corrections = this.corrections(run.runId)): void {
    if (!this.required(run) && !review.clinical) return;
    if (this.managed || review.clinical) {
      const grant = this.grant(run, principal);
      this.policy.clinicalMember!(review.requestedBy, grant.projectId);
      if (!review.clinical || !grant.clinicalRoles.includes('clinical.qc')
        || (principal.role !== 'qc' && principal.role !== 'reviewer')
        || grant.orgId !== review.clinical.orgId || grant.region !== review.clinical.region
        || grant.projectId !== review.clinical.projectId) throw denied();
    }
    this.assertIndependent(run, review, principal.actorId, corrections);
  }

  private assertIndependent(run: RunRecord, review: ReviewRecord, actor: string, corrections: Correction[]): void {
    if (!validActor(actor) || !validActor(review.requestedBy) || review.requestedBy === actor
      || (run.workId && this.store.workGet(run.workId)?.createdBy === actor)
      || corrections.some(row => !row.actor?.trim() || row.actor === actor)
      || this.producer(run.runId) === actor) {
      throw new AuthorizationError('REVIEWER_NOT_INDEPENDENT');
    }
  }

  /** 运行版本或纠正集合变化时，即使工件字节未变，也必须重新发起。 */
  target(run: RunRecord, principal: Principal, at: string, corrections?: Correction[]): Target {
    if (run.snapshot.state !== 'SUCCEEDED') throw new PlatformError('RUN_REVIEW_NOT_SUCCEEDED');
    const grant = this.managed ? this.grant(run, principal) : undefined;
    const assets = this.store.artifacts(run.runId);
    if (!assets.length || assets.some(a => !a.sealedPath || !a.sealedAt || !/^[a-f0-9]{64}$/.test(a.digest)
      || !Number.isSafeInteger(a.bytes) || a.bytes < 0 || !(Date.parse(a.sealedAt) <= Date.parse(at)))) {
      throw new PlatformError('RUN_REVIEW_NOT_SEALED');
    }
    if (this.required(run)) for (const asset of assets) verifyBytes(this.root, run.runId, asset);
    const manifest = { runId: run.runId, artifacts: assets.map(({ name, digest, bytes }) => ({ name, digest, bytes })) };
    const deliverable = { manifest, manifestDigest: reviewDeliverableDigest(manifest) };
    if (!grant) return { deliverable };
    const { orgId, region, projectId } = grant;
    const runRevision = run.snapshot.revision;
    const targetDigest = hash({
      schema: 'clinical-review/v1', orgId, region, projectId, runRevision, workId: run.workId, producer: this.producer(run.runId),
      appId: run.appId, appVersion: run.appVersion, releaseDigest: run.releaseDigest,
      planDigest: run.planDigest, inputDigest: run.inputDigest, manifestDigest: deliverable.manifestDigest,
      corrections: corrections ?? this.corrections(run.runId),
    });
    return { deliverable, clinical: { orgId, region, projectId, runRevision, targetDigest } };
  }

  matches(review: ReviewRecord, target: Target): boolean {
    return review.deliverable?.manifestDigest === target.deliverable.manifestDigest
      && reviewDeliverableDigest(review.deliverable.manifest) === target.deliverable.manifestDigest
      && review.clinical?.targetDigest === target.clinical?.targetDigest
      && review.clinical?.runRevision === target.clinical?.runRevision;
  }

  /** 申请人离开项目时保留旧请求供追溯，允许仍有权限的成员重新申请。 */
  blocksReplacement(pending: ReviewRecord, target: Target): boolean {
    if (!this.managed) return true;
    if (!this.matches(pending, target) || !target.clinical) return false;
    try {
      this.policy.clinicalMember!(pending.requestedBy, target.clinical.projectId);
      return true;
    } catch (error) {
      if (error instanceof AuthorizationError) return false;
      throw error;
    }
  }

  decide(run: RunRecord, review: ReviewRecord, principal: Principal): Partial<ReviewRecord> {
    const corrections = this.corrections(run.runId);
    this.assertReviewer(run, review, principal, corrections);
    if (!review.deliverable && !this.managed) return {}; // 单机历史未绑定记录，无交付效力。
    const current = this.target(run, principal, review.createdAt, corrections);
    if (!this.matches(review, current)) throw mismatch();
    if (current.clinical && (principal.role === 'qc' || principal.role === 'reviewer')) {
      return { clinical: { ...current.clinical, reviewerRole: principal.role } };
    }
    return {};
  }

  /** 旧批准是历史事实。新申请、迟到纠正、撤权、文件变化或不可判定的顺序均使其失去放行效力。 */
  approval(run: RunRecord): Approval {
    const corrections = this.corrections(run.runId);
    const reviews = this.store.reviewsForRun(run.runId).filter(r => r.state !== 'SUPERSEDED')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const corrected = !!corrections.length || reviews.some(item => item.state === 'REJECTED');
    const review = reviews[0];
    if (!review || review.state !== 'APPROVED' || !review.reviewId || review.runId !== run.runId
      || review.revision !== 2 || !review.deliverable || !validActor(review.reviewer)
      || this.managed !== !!review.clinical || !(Date.parse(review.updatedAt) >= Date.parse(review.createdAt))
      || (reviews[1] && !(Date.parse(reviews[1].updatedAt) < Date.parse(review.createdAt)))
      || corrections.some(c => !(Date.parse(c.created_at) < Date.parse(review.updatedAt)))) return { corrected };
    const actor: Principal = { kind: 'operator', actorId: review.reviewer,
      orgId: review.clinical?.orgId, region: review.clinical?.region, role: review.clinical?.reviewerRole };
    try {
      if (this.managed) {
        this.policy.authorize(actor, 'run.review', {
          appId: run.appId, projectId: review.clinical?.projectId, workId: run.workId ?? undefined, orgId: actor.orgId,
        });
      }
      if (this.required(run)) this.assertReviewer(run, review, actor, corrections);
      else this.assertIndependent(run, review, actor.actorId, corrections);
      const current = this.target(run, actor, review.createdAt, corrections);
      if (!this.matches(review, current)) return { corrected };
    } catch (error) {
      if (error instanceof AuthorizationError || error instanceof PlatformError) return { corrected };
      throw error;
    }
    return { corrected, review, receipt: hash({
      runId: run.runId, digest: review.deliverable.manifestDigest, reviewId: review.reviewId,
      revision: review.revision, correctionAt: corrections[0]?.created_at ?? null,
      ...(review.clinical ? { targetDigest: review.clinical.targetDigest, reviewer: review.reviewer } : {}),
    }) };
  }

  /** 包只能送出其封存当时的批准。后来同一批次再签也不能给旧包追补批准。 */
  assertPackage(record: DeliveryPackageRecord, run: RunRecord): void {
    if (!this.required(run)) return;
    lockReviewRun(this.store, run.runId);
    const current = this.store.runGet(run.runId);
    if (!current || record.runId !== current.runId || record.workId !== current.workId || record.appId !== current.appId
      || record.manifest.runId !== current.runId || record.manifest.appId !== current.appId
      || record.manifest.appVersion !== current.appVersion) throw independentRequired();
    const { review } = this.approval(current);
    const frozen = record.manifest.review;
    if (!review || !frozen || frozen.reviewId !== review.reviewId || frozen.state !== 'APPROVED'
      || frozen.updatedAt !== review.updatedAt || review.deliverable?.manifestDigest !==
        reviewDeliverableDigest({ runId: current.runId, artifacts: record.manifest.artifacts })) throw independentRequired();
  }
}

/** EL-04 生产持久化接线：PG revision 仓库 + EL-03 权威回执分配器 → 协作修订服务。
 *
 *  权威来源：
 *  - review_attempts（attempt/冻结围栏/接管留痕，review-job 与 FinalReceipt 来源链读取）；
 *  - collaboration_revisions（每步回执/revision/确切 sha/阶段/payload 快照，evidence 读取）；
 *  - delivery_final_receipts / delivery_revision_allocations（EL-03 回执与单调修订，不在此重复实现）；
 *  - write_reservations（见 write-reservation.ts 的 PgWriteReservationStore）。
 *  所有写路径经 PgConnection SQL（pg/store/collaboration-revisions.ts）与调用方事务；审计经 store.audit。
 *  服务实例不持有权威状态：每次写操作 save 落 PG，重启/跨进程由 load 从最新行 payload 重建；缺失 fail-closed。
 *  开关 COLLAB_REVISION_FLOW 仍由上层按既有口径控制；本模块不读环境、不拼假记录。
 */
import { randomUUID } from 'node:crypto';
import { PlatformError } from '../registry.js';
import type { PgConnection } from '../pg/pg-connection.js';
import {
  canonicalJson,
  canonicalReceiptDigest,
  validateFinalReceipt,
  type FinalReceiptV1,
  type ReceiptStateChange,
} from '../delivery/final-receipt.js';
import type { DeliveryFinalReceiptStorePort } from '../delivery/final-receipt-store.js';
import type { AllocatableReceipt, IssuanceResult } from '../delivery/revision-allocator.js';
import {
  InMemoryRevisionService,
  type RevisionAllocatorPort,
  type RevisionEligibilityContext,
  type RevisionPersistenceEvent,
  type RevisionPlanRepository,
  type RevisionPlanState,
  type ReviewAttemptRecord,
} from './revision-service.js';
import {
  collaborationRevisionInsert,
  collaborationRevisionLatestForPlan,
  collaborationRevisionMaxRevision,
  collaborationRevisionUpdatePayloadGuarded,
  reviewAttemptCurrentFence,
  reviewAttemptGetByPlanId,
  reviewAttemptGetPredecessor,
  reviewAttemptInsert,
  reviewAttemptListByIdentity,
  reviewAttemptMaxFenceEpoch,
  reviewAttemptSupersede,
  reviewAttemptUpdateState,
  deliveryEligibilityGet,
  deliveryEligibilityRevokeForAttempt,
  deliveryEligibilityRevokeRevisions,
  type CollaborationRevisionStage,
  type ReviewAttemptRow,
} from '../pg/store/collaboration-revisions.js';
import type { CurrentEligibility } from '../delivery/revision-allocator.js';

/** 生产 store 需要的最小能力：PgPlatformStore 结构性满足（db/transaction/audit + EL-03 回执端口）。 */
export interface RevisionProductionStore extends DeliveryFinalReceiptStorePort {
  readonly db: PgConnection;
  transaction<T>(action: () => T): T;
  audit(actor: string, action: string, target: string, details: unknown): void;
}

type AuditFn = (actor: string, action: string, target: string, details: unknown) => void;

const PLAN_SNAPSHOT_SCHEMA = 'collaboration-plan-snapshot/v1';

interface SerializedPlan extends Omit<RevisionPlanState, 'submissions'> {
  submissions: Array<[string, { fingerprint: string; result: unknown }]>;
}

const QC_VERDICT_SCHEMA = 'collaboration-qc-verdict/v1';

/** QC 明确结论快照（payload 顶层 qcVerdict）：批准/退回 + 被审目标版本，供 AP 按字段查，缺字段不推定批准。 */
export interface SerializedQcVerdict {
  schemaVersion: typeof QC_VERDICT_SCHEMA;
  decisionId: string;
  decision: 'approve' | 'request_revision';
  verdict: 'APPROVED' | 'REQUEST_REVISION';
  targetRevision: number;
  targetSha256: string;
  targetReceiptId: string;
  receiptId: string;
  reportDigest: string;
  reviewAttemptId: string;
  planId: string;
  actorId: string;
  roleId: string;
  decidedAt: string;
}

function qcVerdictOf(plan: RevisionPlanState): SerializedQcVerdict | null {
  const last = plan.qcDecisions[plan.qcDecisions.length - 1];
  if (last === undefined || typeof last.roleId !== 'string' || last.roleId.trim() === '') return null;
  return {
    schemaVersion: QC_VERDICT_SCHEMA,
    decisionId: last.decisionId,
    decision: last.decision,
    verdict: last.decision === 'approve' ? 'APPROVED' : 'REQUEST_REVISION',
    targetRevision: last.targetRevision,
    targetSha256: last.targetSha256,
    targetReceiptId: last.targetReceiptId,
    receiptId: last.receipt.receiptId,
    reportDigest: last.reportDigest,
    reviewAttemptId: plan.reviewAttemptId,
    planId: plan.planId,
    actorId: last.actorId,
    roleId: last.roleId,
    decidedAt: last.decidedAt,
  };
}

const serializePlanBody = (plan: RevisionPlanState): SerializedPlan => ({
  ...plan,
  submissions: [...plan.submissions.entries()]
    .map(([key, value]) => [key, { fingerprint: value.fingerprint, result: value.result }]),
});

/** 计划快照序列化（payload 列）：保留 Map 提交幂等表，供跨重启幂等重放；带顶层 QC 明确结论。 */
export function serializeRevisionPlan(plan: RevisionPlanState): string {
  const qcVerdict = qcVerdictOf(plan);
  return canonicalJson({
    schemaVersion: PLAN_SNAPSHOT_SCHEMA,
    plan: serializePlanBody(plan),
    ...(qcVerdict === null ? {} : { qcVerdict }),
  });
}

/** 接管快照：原 attempt 的 payload 内同时固化 next attempt 的 FROZEN 计划快照（无回执也能重载）。 */
export function serializeTakeoverSnapshot(previous: RevisionPlanState, next: RevisionPlanState): string {
  const previousVerdict = qcVerdictOf(previous);
  return canonicalJson({
    schemaVersion: PLAN_SNAPSHOT_SCHEMA,
    plan: serializePlanBody(previous),
    ...(previousVerdict === null ? {} : { qcVerdict: previousVerdict }),
    takeoverNext: { schemaVersion: PLAN_SNAPSHOT_SCHEMA, plan: serializePlanBody(next) },
  });
}

function decodePlanBody(raw: unknown): RevisionPlanState | null {
  const candidate = raw as Partial<SerializedPlan> | undefined;
  if (!candidate || typeof candidate !== 'object' || !Array.isArray(candidate.submissions)) return null;
  if (typeof candidate.planId !== 'string' || typeof candidate.reviewAttemptId !== 'string') return null;
  const map = new Map<string, { fingerprint: string; result: unknown }>();
  for (const entry of candidate.submissions) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') return null;
    const value = entry[1] as { fingerprint?: unknown; result?: unknown };
    if (!value || typeof value.fingerprint !== 'string') return null;
    map.set(entry[0], { fingerprint: value.fingerprint, result: value.result });
  }
  const { submissions: _submissions, ...rest } = candidate as SerializedPlan;
  return { ...(rest as Omit<RevisionPlanState, 'submissions'>), submissions: map } as RevisionPlanState;
}

/** 计划快照反序列化：形状/schema 不符返回 null（fail-closed，不猜）。 */
export function deserializeRevisionPlan(payload: string): RevisionPlanState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const envelope = parsed as { schemaVersion?: unknown; plan?: unknown };
  if (envelope.schemaVersion !== PLAN_SNAPSHOT_SCHEMA) return null;
  return decodePlanBody(envelope.plan);
}

/** 从接管留痕 payload 提取 next attempt 计划快照；planId 不符/缺失返回 null（fail-closed）。 */
export function deserializeTakeoverNext(payload: string, planId: string): RevisionPlanState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const envelope = parsed as { takeoverNext?: { schemaVersion?: unknown; plan?: unknown } };
  const next = envelope.takeoverNext;
  if (!next || typeof next !== 'object' || next.schemaVersion !== PLAN_SNAPSHOT_SCHEMA) return null;
  const plan = decodePlanBody(next.plan);
  if (plan === null || plan.planId !== planId) return null;
  return plan;
}

const attemptRowOf = (plan: RevisionPlanState, idempotencyKey: string): ReviewAttemptRow => ({
  attemptId: plan.reviewAttemptId,
  planId: plan.planId,
  tenantId: plan.tenantId,
  projectId: plan.projectId,
  artifactId: plan.artifactId,
  formationId: plan.formationId,
  idempotencyKey,
  state: plan.state,
  stagingDir: plan.stagingDir,
  reservationKey: plan.reservationKey,
  fenceToken: plan.lease.fenceToken,
  fenceEpoch: plan.lease.epoch,
  supersededByAttemptId: plan.supersededByAttemptId,
  closeReason: null,
  createdAt: plan.createdAt,
  closedAt: null,
});

const attemptRecordOf = (row: ReviewAttemptRow): ReviewAttemptRecord => ({
  attemptId: row.attemptId,
  planId: row.planId,
  formationId: row.formationId,
  state: row.state as ReviewAttemptRecord['state'],
  stagingDir: row.stagingDir,
  reservationKey: row.reservationKey,
  createdAt: row.createdAt,
  supersededByAttemptId: row.supersededByAttemptId,
  closedAt: row.closedAt,
  closeReason: row.closeReason,
});

type EligibilityRowInput = {
  eligibilityId: string; tenantId: string; projectId: string; artifactId: string; revision: number;
  reviewAttemptId: string; state: 'ELIGIBLE' | 'INELIGIBLE' | 'REVOKED'; frozenAt: string;
  snapshotDigest: string; recheckedAt: string | null; validUntil: string | null;
  supersededByAttempt: string | null; createdAt: string;
};

/** PG 计划仓库：review_attempts + collaboration_revisions 的真实读写、资格留痕与审计。
 *  CR02/04：资格按真实修订号写入（不再恒为 1）；接管同事务撤旧资格/写新快照与替代/冻结新资格；
 *  无 latest 拒绝更新，旧写（旧 attempt/旧 fence/链已前进）FENCE_STALE_WRITE_REJECTED 不得覆盖新快照。 */
type EligibilityRevokeInput = {
  tenantId: string; projectId: string; artifactId: string; reviewAttemptId: string;
  revisions?: readonly number[]; supersededByAttempt: string | null; recheckedAt: string;
};

export function createPgRevisionRepository(
  store: Pick<RevisionProductionStore, 'db' | 'transaction' | 'deliveryEligibilityAppend' | 'deliveryRevisionAllocateMax'>
    & { audit?: AuditFn; deliveryEligibilityRevoke?: (input: EligibilityRevokeInput) => number },
): RevisionPlanRepository {
  const db = store.db;
  const tx = <T>(action: () => T): T => store.transaction(action);
  const audit = (actor: string, action: string, target: string, details: unknown): void => {
    store.audit?.(actor, action, target, details);
  };
  const identityOf = (plan: Pick<RevisionPlanState, 'tenantId' | 'projectId' | 'artifactId'>) =>
    ({ tenantId: plan.tenantId, projectId: plan.projectId, artifactId: plan.artifactId });
  /** 当前真实最新修订号：EL-03 分配器与协作链已落最大版本取大者（无历史为 0）。 */
  const latestRevisionOf = (plan: Pick<RevisionPlanState, 'tenantId' | 'projectId' | 'artifactId'>): number =>
    Math.max(
      store.deliveryRevisionAllocateMax(identityOf(plan)),
      collaborationRevisionMaxRevision(db, identityOf(plan)),
    );
  /** 真实下一个修订号：当前最新 +1（无历史时首个版本为 1）。 */
  const nextRevisionOf = (plan: Pick<RevisionPlanState, 'tenantId' | 'projectId' | 'artifactId'>): number =>
    latestRevisionOf(plan) + 1;
  const appendEligibility = (row: EligibilityRowInput): boolean => {
    if (typeof store.deliveryEligibilityAppend !== 'function') {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'eligibility-append:missing');
    }
    const result = store.deliveryEligibilityAppend(row);
    if (typeof result === 'object' && result !== null && 'appended' in result) {
      return (result as { appended?: unknown }).appended === true;
    }
    return true;
  };
  /** 唯一键 (tenant,project,artifact,revision,attempt) 冲突时拒绝：只接受同结论同快照的幂等重放，绝不覆盖/错配。 */
  const appendEligibilityStrict = (row: EligibilityRowInput, label: string): void => {
    if (appendEligibility(row)) return;
    const existing = deliveryEligibilityGet(db, {
      tenantId: row.tenantId, projectId: row.projectId, artifactId: row.artifactId,
      revision: row.revision, reviewAttemptId: row.reviewAttemptId,
    });
    if (existing === undefined || existing.state !== row.state || existing.snapshotDigest !== row.snapshotDigest) {
      throw new PlatformError('FINAL_RECEIPT_CONFLICT', `${label}: ${row.artifactId}@${row.revision}`);
    }
  };
  const revokeEligibilityRows = (input: EligibilityRevokeInput): number => {
    if (typeof store.deliveryEligibilityRevoke === 'function') return store.deliveryEligibilityRevoke(input);
    const base = {
      tenantId: input.tenantId, projectId: input.projectId, artifactId: input.artifactId,
      reviewAttemptId: input.reviewAttemptId, supersededByAttempt: input.supersededByAttempt,
      recheckedAt: input.recheckedAt,
    };
    if (input.revisions === undefined) return deliveryEligibilityRevokeForAttempt(db, base);
    return deliveryEligibilityRevokeRevisions(db, { ...base, revisions: input.revisions });
  };
  const frozenEligibilityRow = (plan: RevisionPlanState, revision: number, createdAt: string): EligibilityRowInput => ({
    eligibilityId: `${plan.planId}:${plan.reviewAttemptId}:${revision}:frozen`,
    tenantId: plan.tenantId,
    projectId: plan.projectId,
    artifactId: plan.artifactId,
    revision,
    reviewAttemptId: plan.reviewAttemptId,
    state: plan.frozenEligibility.state,
    frozenAt: plan.frozenEligibility.frozenAt,
    snapshotDigest: plan.snapshotDigest,
    recheckedAt: null,
    validUntil: null,
    supersededByAttempt: null,
    createdAt,
  });

  return {
    createAttempt(plan) {
      tx(() => {
        const key = `attempt:${plan.planId}`;
        const inserted = reviewAttemptInsert(db, attemptRowOf(plan, key));
        if (inserted.inserted) {
          // 资格冻结留痕（真实版本号）：AP 签发/消费按 reviewAttempt+身份动态复验（EL-03 delivery_eligibility）。
          appendEligibilityStrict(frozenEligibilityRow(plan, nextRevisionOf(plan), plan.createdAt), 'eligibility-frozen');
          audit('system', 'collaboration.review-attempt.create', `${plan.artifactId}@${plan.reviewAttemptId}`, {
            planId: plan.planId, tenantId: plan.tenantId, projectId: plan.projectId, artifactId: plan.artifactId,
            formationId: plan.formationId, state: plan.state, fenceEpoch: plan.lease.epoch,
          });
        }
      });
    },

    load(planId) {
      const attempt = reviewAttemptGetByPlanId(db, planId);
      if (attempt === undefined) return undefined;
      const latest = collaborationRevisionLatestForPlan(db, planId);
      let plan: RevisionPlanState | null;
      if (latest !== undefined) {
        plan = deserializeRevisionPlan(latest.payload);
        if (plan === null) throw new PlatformError('FINAL_RECEIPT_INVALID', `collaboration plan snapshot corrupted: ${planId}`);
      } else {
        // 接管后、首次回执前：next 快照固化在前驱 attempt 的接管 payload 中（无回执不伪造行）。
        const predecessor = reviewAttemptGetPredecessor(db, attempt.attemptId);
        if (predecessor === undefined) return undefined;
        const predLatest = collaborationRevisionLatestForPlan(db, predecessor.planId);
        if (predLatest === undefined) return undefined;
        plan = deserializeTakeoverNext(predLatest.payload, planId);
        if (plan === null) return undefined;
      }
      if (
        plan.planId !== attempt.planId
        || plan.tenantId !== attempt.tenantId
        || plan.projectId !== attempt.projectId
        || plan.artifactId !== attempt.artifactId
        || plan.reviewAttemptId !== attempt.attemptId
      ) {
        throw new PlatformError('FINAL_RECEIPT_INVALID', `collaboration plan snapshot identity mismatch: ${planId}`);
      }
      // 权威 attempt 行覆盖围栏/替代状态（跨重启后旧围栏不能被 payload 旧值复活）。
      return {
        ...plan,
        lease: { ...plan.lease, epoch: attempt.fenceEpoch, fenceToken: attempt.fenceToken },
        supersededByAttemptId: attempt.supersededByAttemptId ?? plan.supersededByAttemptId,
      };
    },

    save(plan, event) {
      tx(() => {
        reviewAttemptUpdateState(db, plan.reviewAttemptId, plan.state as CollaborationRevisionStage);
        const payload = serializeRevisionPlan(plan);
        if (event) {
          const receipt = event.receipt;
          const latest = collaborationRevisionLatestForPlan(db, plan.planId);
          if (latest === undefined) {
            if (event.parentReceiptId !== null) {
              throw new PlatformError('FINAL_RECEIPT_INVALID', `collaboration revision parent missing: ${plan.planId}`);
            }
          } else {
            if (latest.planId !== plan.planId || latest.attemptId !== plan.reviewAttemptId
              || latest.fenceToken !== plan.lease.fenceToken) {
              throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `collaboration snapshot stale: ${plan.planId}`);
            }
            if (event.parentReceiptId !== latest.receiptId) {
              throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `collaboration chain advanced: ${plan.planId}`);
            }
            if (receipt.identity.revision <= latest.revision) {
              throw new PlatformError('REVISION_OVERWRITE_FORBIDDEN', `${receipt.identity.artifactId}@${receipt.identity.revision}`);
            }
          }
          const row = {
            planId: plan.planId,
            tenantId: plan.tenantId,
            projectId: plan.projectId,
            artifactId: plan.artifactId,
            revision: receipt.identity.revision,
            idempotencyKey: event.idempotencyKey,
            receiptId: receipt.receiptId,
            receiptType: event.receiptType,
            stage: event.stage as CollaborationRevisionStage,
            attemptId: plan.reviewAttemptId,
            artifactPath: event.relativePath,
            artifactSha256: event.sha256,
            parentReceiptId: event.parentReceiptId,
            fenceToken: plan.lease.fenceToken,
            payload,
            createdAt: event.createdAt,
          };
          const stored = collaborationRevisionInsert(db, row);
          if (stored.inserted) {
            if (event.receiptType === 'revision') {
              // 物化版资格与真实物化回执同事务：继承已复验的有效授权快照（receipt.eligibility），绝不自授/不取 QC 流水。
              if (receipt.eligibility.state !== 'ELIGIBLE' || receipt.eligibility.snapshotDigest !== plan.snapshotDigest) {
                throw new PlatformError('ELIGIBILITY_FROZEN', 'materialized eligibility snapshot mismatch');
              }
              appendEligibilityStrict({
                eligibilityId: `${plan.planId}:${plan.reviewAttemptId}:${row.revision}:materialized`,
                tenantId: plan.tenantId,
                projectId: plan.projectId,
                artifactId: plan.artifactId,
                revision: row.revision,
                reviewAttemptId: plan.reviewAttemptId,
                state: receipt.eligibility.state,
                frozenAt: receipt.eligibility.frozenAt,
                snapshotDigest: receipt.eligibility.snapshotDigest,
                recheckedAt: receipt.eligibility.recheckedAt,
                validUntil: null,
                supersededByAttempt: null,
                createdAt: event.createdAt,
              }, 'eligibility-materialized');
              const previousRevisions = [...new Set(plan.materialized.filter((m) => m.revision !== row.revision).map((m) => m.revision))];
              if (previousRevisions.length > 0) {
                revokeEligibilityRows({
                  tenantId: plan.tenantId, projectId: plan.projectId, artifactId: plan.artifactId,
                  reviewAttemptId: plan.reviewAttemptId, revisions: previousRevisions,
                  supersededByAttempt: plan.reviewAttemptId, recheckedAt: event.createdAt,
                });
              }
            } else if (event.receiptType === 'integrated') {
              const materializedRevisions = [...new Set(plan.materialized.map((m) => m.revision))];
              if (materializedRevisions.length > 0) {
                revokeEligibilityRows({
                  tenantId: plan.tenantId, projectId: plan.projectId, artifactId: plan.artifactId,
                  reviewAttemptId: plan.reviewAttemptId, revisions: materializedRevisions,
                  supersededByAttempt: plan.reviewAttemptId, recheckedAt: event.createdAt,
                });
              }
            }
            audit('system', 'collaboration.revision.append', `${plan.artifactId}@${row.revision}`, {
              planId: plan.planId, attemptId: plan.reviewAttemptId, receiptId: receipt.receiptId,
              receiptType: event.receiptType, revision: row.revision, sha256: event.sha256, path: event.relativePath,
            });
          }
          return;
        }
        const latest = collaborationRevisionLatestForPlan(db, plan.planId);
        if (latest === undefined) {
          throw new PlatformError('FINAL_RECEIPT_INVALID', `collaboration snapshot latest missing: ${plan.planId}`);
        }
        if (latest.planId !== plan.planId || latest.attemptId !== plan.reviewAttemptId
          || latest.fenceToken !== plan.lease.fenceToken) {
          throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `collaboration snapshot stale: ${plan.planId}`);
        }
        if (plan.lastReceiptId === null || latest.receiptId !== plan.lastReceiptId) {
          throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `collaboration snapshot superseded: ${plan.planId}`);
        }
        collaborationRevisionUpdatePayloadGuarded(db, latest.receiptId, payload, {
          planId: plan.planId,
          attemptId: plan.reviewAttemptId,
          fenceToken: plan.lease.fenceToken,
        });
      });
    },

    takeover(previous, next, input) {
      tx(() => {
        const latest = collaborationRevisionLatestForPlan(db, previous.planId);
        if (latest === undefined) {
          throw new PlatformError('FINAL_RECEIPT_INVALID', `collaboration snapshot latest missing: ${previous.planId}`);
        }
        if (latest.planId !== previous.planId || latest.attemptId !== previous.reviewAttemptId
          || latest.fenceToken !== previous.lease.fenceToken
          || previous.lastReceiptId === null || latest.receiptId !== previous.lastReceiptId) {
          throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `takeover snapshot stale: ${previous.planId}`);
        }
        collaborationRevisionUpdatePayloadGuarded(
          db, latest.receiptId, serializeTakeoverSnapshot(previous, next),
          { planId: previous.planId, attemptId: previous.reviewAttemptId, fenceToken: previous.lease.fenceToken },
        );
        reviewAttemptSupersede(db, {
          attemptId: previous.reviewAttemptId,
          supersededByAttemptId: next.reviewAttemptId,
          closeReason: input.reasonCode,
          closedAt: input.at,
          state: previous.state as CollaborationRevisionStage,
        });
        const inserted = reviewAttemptInsert(db, attemptRowOf(next, `attempt:${next.planId}`));
        if (!inserted.inserted) {
          throw new PlatformError('FINAL_RECEIPT_CONFLICT', `review attempt replay: ${next.reviewAttemptId}`);
        }
        const oldRevision = Math.max(1, latestRevisionOf(previous));
        const nextRevision = oldRevision + 1;
        const materializedRevisions = [...new Set(previous.materialized.map((m) => m.revision))];
        // 撤旧资格（同事务）：按旧 attempt 真实物化范围（及其冻结行）失效，不遗漏旧资格、不拿 QC 流水版本代替。
        const revokedEligibilityRows = revokeEligibilityRows({
          tenantId: previous.tenantId,
          projectId: previous.projectId,
          artifactId: previous.artifactId,
          reviewAttemptId: previous.reviewAttemptId,
          supersededByAttempt: next.reviewAttemptId,
          recheckedAt: input.at,
        });
        // 新授资格：真实新版本 nextRevision（真实下一制品版本），同时间按评审尝试区分。
        appendEligibilityStrict({
          ...frozenEligibilityRow(next, nextRevision, input.at),
          eligibilityId: `${next.planId}:${next.reviewAttemptId}:${nextRevision}:frozen`,
        }, 'eligibility-takeover');
        audit('system', 'collaboration.review-attempt.takeover', `${next.artifactId}@${next.reviewAttemptId}`, {
          previousAttemptId: previous.reviewAttemptId,
          nextAttemptId: next.reviewAttemptId,
          previousPlanId: previous.planId,
          nextPlanId: next.planId,
          reasonCode: input.reasonCode,
          oldRevision,
          revision: nextRevision,
          materializedRevisions,
          revokedEligibilityRows,
          eligibilityRevoked: true,
          eligibilityFrozen: true,
        });
      });
    },

    listAttempts(artifactId, tenantId, projectId) {
      return reviewAttemptListByIdentity(db, { artifactId, ...(tenantId !== undefined ? { tenantId } : {}), ...(projectId !== undefined ? { projectId } : {}) })
        .map(attemptRecordOf);
    },
  };
}

const sameAllocatable = (receipt: FinalReceiptV1, request: AllocatableReceipt): boolean =>
  canonicalJson({
    scope: receipt.scope,
    tenantId: receipt.identity.tenantId,
    projectId: receipt.identity.projectId,
    artifactId: receipt.identity.artifactId,
    producerRunId: receipt.producerRunId,
    formationId: receipt.formationId,
    reviewAttemptId: receipt.reviewAttemptId,
    consumer: receipt.consumer,
    receiptType: receipt.receiptType,
    eligibilityDigest: receipt.eligibility.snapshotDigest,
    parentReceiptId: receipt.parentReceiptId,
    producer: receipt.producer,
    artifact: receipt.artifact,
    digests: receipt.digests,
    terminalState: receipt.terminalState,
    supersedes: receipt.supersedes,
  }) === canonicalJson({
    scope: request.scope,
    tenantId: request.tenantId,
    projectId: request.projectId,
    artifactId: request.artifactId,
    producerRunId: request.producerRunId,
    formationId: request.formationId,
    reviewAttemptId: request.reviewAttemptId,
    consumer: request.consumer,
    receiptType: request.receiptType,
    eligibilityDigest: request.eligibility.snapshotDigest,
    parentReceiptId: request.parentReceiptId,
    producer: request.producer,
    artifact: request.artifact,
    digests: request.digests,
    terminalState: request.terminalState,
    supersedes: request.supersedes,
  });

/** PG 权威修订分配器：复用 EL-03 delivery_final_receipts 存储端口，围栏以 review_attempts 递增 epoch 校验。 */
export function createPgRevisionAllocator(
  store: Pick<RevisionProductionStore, 'db' | 'deliveryFinalReceiptGet' | 'deliveryFinalReceiptGetByIdempotencyKey'
    | 'deliveryFinalReceiptIssue' | 'deliveryFinalReceiptTransition' | 'deliveryRevisionAllocateMax'>
    & { transaction?: <T>(action: () => T) => T },
  options: { now?: () => string; uuid?: () => string } = {},
): RevisionAllocatorPort & { assertFence(target: { tenantId: string; projectId: string; artifactId: string }, fenceToken: string): void } {
  const now = options.now ?? (() => new Date().toISOString());
  const uuid = options.uuid ?? (() => randomUUID());
  const db = store.db;
  const tx = <T>(action: () => T): T =>
    store.transaction !== undefined ? store.transaction(action) : db.transaction<T>(action);

  return {
    maxRevision(identity) {
      return store.deliveryRevisionAllocateMax(identity);
    },

    getReceipt(receiptId) {
      return store.deliveryFinalReceiptGet(receiptId)?.receipt;
    },

    transition(receiptId, change: ReceiptStateChange) {
      return store.deliveryFinalReceiptTransition(receiptId, change).receipt;
    },

    acquireFence(target) {
      const epoch = reviewAttemptMaxFenceEpoch(db, target) + 1;
      const artifactKey = `${target.tenantId}\u0000${target.projectId}\u0000${target.artifactId}`;
      const issuedAt = now();
      return {
        artifactKey,
        epoch,
        fenceToken: `fence-${target.tenantId}-${target.projectId}-${target.artifactId}-r${epoch}-${uuid()}`,
        issuedAt,
      };
    },

    assertFence(target, fenceToken) {
      const current = reviewAttemptCurrentFence(db, target);
      if (current === undefined || current.fenceToken !== fenceToken) {
        throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `artifact=${target.artifactId}`);
      }
      return current;
    },

    allocate(request): IssuanceResult {
      return tx(() => {
        // 幂等重放：同幂等键同内容返回原 revision/原回执；不同内容拒绝。
        const existing = store.deliveryFinalReceiptGetByIdempotencyKey(request.idempotencyKey);
        if (existing !== undefined) {
          if (!sameAllocatable(existing.receipt, request)) {
            throw new PlatformError('ISSUANCE_CONFLICT', `idempotencyKey=${request.idempotencyKey}`);
          }
          return {
            receipt: existing.receipt,
            revision: existing.receipt.identity.revision,
            replayed: true,
            receiptDigest: existing.receiptDigest,
          };
        }
        const target = { tenantId: request.tenantId, projectId: request.projectId, artifactId: request.artifactId };
        const current = reviewAttemptCurrentFence(db, target);
        if (current === undefined || current.fenceToken !== request.fenceToken) {
          throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `artifact=${request.artifactId}`);
        }
        if (request.eligibility.state !== 'ELIGIBLE') {
          throw new PlatformError('ELIGIBILITY_FROZEN', `eligibility state=${request.eligibility.state}`);
        }
        // 同制品分配串行化：事务级咨询锁 + 单调 max+1；并发第二写者不会复用/覆盖修订。
        db.prepare('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked')
          .get(`revision-alloc:${request.tenantId}:${request.projectId}:${request.artifactId}`);
        const max = store.deliveryRevisionAllocateMax(target);
        if (request.expectedRevision !== undefined && request.expectedRevision !== max + 1) {
          throw new PlatformError('REVISION_OVERWRITE_FORBIDDEN', `expected revision ${String(request.expectedRevision)} but next is ${max + 1}`);
        }
        const revision = max + 1;
        const createdAt = now();
        const receipt = validateFinalReceipt({
          schemaVersion: 'final-receipt/v1',
          receiptId: request.receiptId,
          idempotencyKey: request.idempotencyKey,
          scope: request.scope,
          identity: { tenantId: request.tenantId, projectId: request.projectId, artifactId: request.artifactId, revision },
          producerRunId: request.producerRunId,
          formationId: request.formationId,
          reviewAttemptId: request.reviewAttemptId,
          consumer: request.consumer,
          receiptType: request.receiptType,
          revision,
          artifactId: request.artifactId,
          allocation: { tenantId: request.tenantId, projectId: request.projectId, artifactId: request.artifactId, revision, monotonic: true },
          issuance: { key: request.issuance.key, issuedOnce: true },
          eligibility: request.eligibility,
          fenceToken: request.fenceToken,
          parentReceiptId: request.parentReceiptId,
          producer: request.producer,
          artifact: request.artifact,
          digests: request.digests,
          terminalState: request.terminalState,
          state: 'ACTIVE',
          previousState: null,
          createdAt,
          stateChangedAt: null,
          revokedBy: null,
          revokedReason: null,
          supersedes: request.supersedes,
          outboxEventId: request.outboxEventId,
        });
        const receiptDigest = canonicalReceiptDigest(receipt);
        const issued = store.deliveryFinalReceiptIssue({
          allocation: {
            tenantId: request.tenantId,
            projectId: request.projectId,
            artifactId: request.artifactId,
            revision,
            idempotencyKey: request.idempotencyKey,
            issuanceKey: request.issuance.key,
            receiptId: request.receiptId,
            contentSha256: request.artifact.sha256,
            allocatedAt: createdAt,
            fenceToken: request.fenceToken,
          },
          receipt,
          outbox: {
            outboxEventId: request.outboxEventId,
            aggregateId: `${request.tenantId}/${request.projectId}/${request.artifactId}`,
            eventType: `delivery.revision-receipt.${request.receiptType}.issued.v1`,
            idempotencyKey: request.idempotencyKey,
            payload: canonicalJson(receipt),
            state: 'PENDING',
            createdAt,
            deliveredAt: null,
          },
        });
        const stored = store.deliveryFinalReceiptGet(issued.receiptId);
        return {
          receipt: stored?.receipt ?? receipt,
          revision: issued.revision,
          replayed: issued.replayed,
          receiptDigest: stored?.receiptDigest ?? receiptDigest,
        };
      });
    },
  };
}

/** 生产协作修订服务：PG 仓库 + EL-03 权威回执端口；与内存服务共用同一状态机实现。
 *  调用方（service.ts）只需在开关打开时构造本服务并传入 store/PgPlatformStore。 */
export function createProductionRevisionService(options: {
  store: RevisionProductionStore;
  now?: () => string;
  uuid?: () => string;
  repository?: RevisionPlanRepository;
  allocator?: RevisionAllocatorPort;
  currentEligibility?: (context: RevisionEligibilityContext) => CurrentEligibility | undefined;
}): InMemoryRevisionService {
  const repository = options.repository ?? createPgRevisionRepository(options.store);
  const allocator = options.allocator ?? createPgRevisionAllocator(options.store, { now: options.now, uuid: options.uuid });
  return new InMemoryRevisionService({
    now: options.now,
    uuid: options.uuid,
    repository,
    allocator,
    currentEligibility: options.currentEligibility,
  });
}

/** 供上层只读/恢复构造：从 PG 重建计划视图（不创建新计划）。 */
export function loadPersistedRevisionPlan(store: RevisionProductionStore, planId: string): RevisionPlanState | undefined {
  return createPgRevisionRepository(store).load(planId);
}

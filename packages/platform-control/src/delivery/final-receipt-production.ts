/** REV-DSH r4-AP 生产签发/消费系统装配（EL-03/04）：PG 权威存储（PgPlatformStore 满足
 *  DeliveryFinalReceiptStorePort）+ 生产证据解析器（final-receipt-evidence）→ 签发服务。
 *  消费身份按受权 run 从 delivery_final_receipts 服务端精确解析（歧义拒绝，不猜身份）；
 *  当前快照摘要与独立 QC 封存直接读 PG，绝不以回执自身或主笔稿 sha 自证。 */
import { PlatformError } from '../registry.js';
import type { PgConnection } from '../pg/pg-connection.js';
import type { DeliveryFinalReceiptStorePort, StoredDeliveryFinalReceipt } from './final-receipt-store.js';
import type { FinalReceiptV1 } from './final-receipt.js';
import {
  createFinalReceiptService,
  type FinalReceiptConsumeRequest,
  type FinalReceiptEvidenceLinkPort,
  type FinalReceiptEvidenceResolvers,
  type FinalReceiptIssueRequest,
  type FinalReceiptIssueTrusted,
  type FinalReceiptService,
} from './final-receipt-service.js';
import {
  bindExplicitDecisionReceipt,
  verifyExplicitDecisionReceiptLinkReplay,
} from './explicit-decision-receipt-link.js';
import {
  createProductionFinalReceiptResolvers,
  type FinalReceiptEvidenceSources,
} from './final-receipt-evidence.js';
import { openFinalReceiptFenceScope } from './final-receipt-fence.js';
import { pgPlatformFinalReceiptIssueWriter } from '../pg/pg-platform-store.js';
import { createServerFinalReceiptSources } from './final-receipt-sources.js';
import {
  consumerGrantFindActive,
  consumerGrantFindExactActive,
  consumerGrantIsLive,
  resolveApprovedAuditedVersion,
  resolveAuditedArtifactRevision,
  resolveCurrentEligibilityRow,
  resolveCurrentReviewAttempt,
} from './consumer-grant-store.js';

/** 消费身份四列（revision 由回执当前最新版解析）。 */
export interface ConsumeIdentity {
  tenantId: string;
  projectId: string;
  artifactId: string;
}

const finalReceiptRowsOfRun = (db: PgConnection, runId: string): Array<Record<string, unknown>> =>
  db.prepare(
    "SELECT DISTINCT tenant_id, project_id, artifact_id FROM delivery_final_receipts WHERE producer_run_id=? AND receipt_type='final' AND state='ACTIVE'",
  ).all(runId) as Array<Record<string, unknown>>;

/** 从受权 run 精确解析消费身份：0 条＝未解析（拒），>1 条＝歧义（拒），1 条＝受信身份。
 *  tenant/project/artifact 全部来自服务端回执记录，不采信请求自报。 */
export function resolveRunFinalReceiptIdentity(db: PgConnection, runId: string): ConsumeIdentity {
  const rows = finalReceiptRowsOfRun(db, runId);
  if (rows.length === 0) throw new PlatformError('FINAL_RECEIPT_INVALID', 'identity:unresolved');
  if (rows.length > 1) {
    throw new PlatformError('FINAL_RECEIPT_CONFLICT', `identity:ambiguous run=${runId} has ${rows.length} distinct final receipts`);
  }
  const row = rows[0];
  return { tenantId: String(row.tenant_id), projectId: String(row.project_id), artifactId: String(row.artifact_id) };
}

/** 当前知识快照摘要（服务端现状）：先关联当前有效未替代 attempt，再取与其绑定的最新资格；
 *  缺失/歧义/最新状态非 ELIGIBLE 均 fail-closed 拒绝（不靠时间并列碰运气、不跳过撤销）。 */
export function currentSnapshotDigestOf(db: PgConnection, identity: ConsumeIdentity): string {
  const attempt = resolveCurrentReviewAttempt(db, identity);
  if (attempt === null) throw new PlatformError('FINAL_RECEIPT_INVALID', 'review-attempt:missing-or-ambiguous');
  const row = resolveCurrentEligibilityRow(db, {
    tenantId: identity.tenantId,
    projectId: identity.projectId,
    artifactId: identity.artifactId,
    reviewAttemptId: attempt.attemptId,
  });
  if (row === null) throw new PlatformError('FINAL_RECEIPT_INVALID', 'snapshot:missing');
  if (row.state !== 'ELIGIBLE') throw new PlatformError('ELIGIBILITY_FROZEN', `eligibility:${row.state}`);
  if (!/^[a-f0-9]{64}$/.test(row.snapshotDigest)) throw new PlatformError('FINAL_RECEIPT_INVALID', 'snapshot:shape');
  return row.snapshotDigest;
}

/** 独立 QC 封存：审定版本 R 的当前最新 qc 行必须明确批准目标 R/sha/权威回执号（K3 查询），
 *  且终稿回执 parentReceiptId 显式绑定该权威材料；缺失/不一致返回 null
 *  （verifiedArtifact 只能来自独立 QC 封存，不得以终稿回执或主笔稿冒充）。
 *  verifiedArtifact.revision 为权威 QC 审定版本 R；回执自身 identity.revision 是独立存储流水。 */
export function qcSealOf(db: PgConnection, receipt: FinalReceiptV1): { artifactId: string; revision: number; sha256: string } | null {
  const sha = receipt.artifact.sha256.toLowerCase();
  const audited = resolveAuditedArtifactRevision(db, {
    tenantId: receipt.identity.tenantId,
    projectId: receipt.identity.projectId,
    artifactId: receipt.identity.artifactId,
    reviewAttemptId: receipt.reviewAttemptId,
    sha256: sha,
  });
  if (audited === null || audited.sha256 !== sha) return null;
  if (receipt.parentReceiptId !== audited.receiptId) return null;
  const approved = resolveApprovedAuditedVersion(db, {
    tenantId: receipt.identity.tenantId,
    projectId: receipt.identity.projectId,
    artifactId: receipt.identity.artifactId,
    reviewAttemptId: receipt.reviewAttemptId,
    revision: audited.revision,
    artifactSha256: sha,
  });
  if (approved === null) return null;
  if (approved.materializedReceiptId !== receipt.parentReceiptId) return null;
  return { artifactId: receipt.identity.artifactId, revision: audited.revision, sha256: audited.sha256 };
}

/** 生产系统装配：调用方提供 PG 存储端口（PgPlatformStore）与受信来源；未显式注入来源时
 *  默认使用服务端权威来源（含 consumer grant 账本）。账本来源下，签发/消费前按
 *  精确 (tenant,project,artifact,revision,sha256,consumerRunId,purpose) 全等核对现行 ACTIVE
 *  且未过期授权，并复核同一明确批准判据；显式注入的自定义来源保持既有语义（不被账本覆盖）。 */
export function createFinalReceiptProductionSystem(deps: {
  store: DeliveryFinalReceiptStorePort;
  db: PgConnection;
  sources?: FinalReceiptEvidenceSources;
  now: () => string;
}): { service: FinalReceiptService } {
  const sources = deps.sources ?? createServerFinalReceiptSources(deps.db, { now: deps.now });
  const resolvers = createProductionFinalReceiptResolvers({ db: deps.db, sources });
  // R6H：生产装配边界强来源校验——每次真实读取都要求来源返回非空且与目标的
  // tenantId/artifactId/roleId 一致；缺失/不符即拒，绝不用请求值回填。只包装解析器结果，
  // 不改 sources（保留 provider 方法 this 与 ledgerBacked）、授权、同步契约、独立 sha 与缺 db 围栏。
  type ProvenanceTarget = { tenantId: string; artifactId: string; roleId: string };
  let activeProvenance: { target: ProvenanceTarget; operation: string } | null = null;
  const requireProvenanceTarget = (found: { tenantId?: string; artifactId?: string; roleId?: string }): void => {
    if (activeProvenance === null) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'provenance:target-unset');
    }
    const { target, operation } = activeProvenance;
    const fields: Array<readonly [string, unknown, string]> = [
      ['tenantId', found.tenantId, target.tenantId],
      ['artifactId', found.artifactId, target.artifactId],
      ['roleId', found.roleId, target.roleId],
    ];
    for (const [field, actual, expected] of fields) {
      if (typeof actual !== 'string' || actual.trim() === '' || actual !== expected) {
        throw new PlatformError('FINAL_RECEIPT_INVALID', `provenance.${field}:missing-or-mismatch (${operation})`);
      }
    }
  };
  const guardedResolvers: FinalReceiptEvidenceResolvers = {
    ...resolvers,
    resolveProvenance: (query: { runId: string; reviewAttemptId: string }) => {
      const found = resolvers.resolveProvenance(query);
      if (found === null) return null;
      requireProvenanceTarget(found);
      return found;
    },
  };
  const withProvenanceTarget = <T>(target: ProvenanceTarget, operation: string, action: () => T): T => {
    const previous = activeProvenance;
    activeProvenance = { target, operation };
    try {
      return action();
    } finally {
      activeProvenance = previous;
    }
  };
  const issueTargetOf = (request: FinalReceiptIssueRequest): ProvenanceTarget => ({
    tenantId: request.tenantId,
    artifactId: request.artifactId,
    roleId: request.producer.roleId,
  });
  const consumeTargetOf = (receipt: FinalReceiptV1): ProvenanceTarget => ({
    tenantId: receipt.identity.tenantId,
    artifactId: receipt.artifactId,
    roleId: receipt.producer.roleId,
  });
  // 存储回执序号：生产写路径必须在同一连接事务内持制品级咨询锁并登记事务围栏
  // （事务串行单调分配，与审定制品版本 R 解耦；已占号 R/R+1 不冲突，并发第二写者排队）。
  // 写前强制 store.db 与生产 db 为同一具备事务/预编译能力的连接（如 PgPlatformStore.db）；
  // 缺 db、错连接或能力缺失一律拒写（零写），不静默降级为无锁。构造期不拒绝，读路径仍直接委托；
  // 无 db 绑定的独立非生产接线（撤回/消费等既有内存路径）保持兼容，但生产签发入口缺 db 仍拒绝。
  const productionDb = deps.db;
  const storeDbBinding = (): PgConnection | undefined => (deps.store as { db?: PgConnection }).db;
  const lockCapableDb = (connection: PgConnection | undefined): connection is PgConnection =>
    connection !== undefined && connection !== null
    && connection === productionDb
    && typeof productionDb?.transaction === 'function'
    && typeof productionDb?.prepare === 'function';
  const productionBound = (): boolean => storeDbBinding() !== undefined;
  const requireProductionConnection = (operation: string): void => {
    if (!lockCapableDb(storeDbBinding())) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `production-lock:unavailable (${operation})`);
    }
  };
  // EL03B5：正式签发只认同 db 的受控固定写入器（WeakMap 身份绑定真实 atomic），
  // 不动态调用 store 上可替换的写方法；构造/读取不受影响，撤回/A2 无 db 路径不走此处。
  const requireControlledIssueWriter = (operation: string) => {
    const writer = pgPlatformFinalReceiptIssueWriter(deps.store);
    if (writer === undefined || writer.connection !== productionDb) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `production-issue-writer:unbound (${operation})`);
    }
    return writer;
  };
  let activeLockDepth = 0;
  const requireProductionLock = (operation: string): void => {
    requireProductionConnection(operation);
    if (activeLockDepth <= 0) {
      throw new PlatformError('FENCE_STALE_WRITE_REJECTED', `production-lock:not-held (${operation})`);
    }
  };
  // DEC1B：证据链接端口——必须在生产同一连接事务内（已持锁+围栏）执行；绑定在签发写入成功后、
  // 提交前原子完成，任何失败抛错由事务回滚；重放只做同事务只读核验（锁决策原件，绝不插入）。
  const evidenceLinks: FinalReceiptEvidenceLinkPort = {
    bindAfterIssue: (input) => {
      requireProductionConnection('evidence-bind');
      requireProductionLock('evidence-bind');
      const bound = bindExplicitDecisionReceipt(productionDb, input.scope, {
        evidenceId: input.evidenceId,
        receiptId: input.receiptId,
        runId: input.runId,
        artifactId: input.artifactId,
        version: input.version,
        revision: input.revision,
        sha256: input.sha256,
        boundAt: input.boundAt,
      }, { actorId: input.actorId });
      if (bound.duplicate) {
        throw new PlatformError('FINAL_RECEIPT_CONFLICT', `evidence-bind:unexpected-duplicate (${input.receiptId})`);
      }
    },
    verifyReplay: (input) => {
      requireProductionConnection('evidence-replay');
      requireProductionLock('evidence-replay');
      verifyExplicitDecisionReceiptLinkReplay(productionDb, input.scope, {
        evidenceId: input.evidenceId,
        receiptId: input.receiptId,
        runId: input.runId,
        artifactId: input.artifactId,
        version: input.version,
        revision: input.revision,
        sha256: input.sha256,
        boundAt: input.boundAt,
      });
    },
  };
  const serializedStore: DeliveryFinalReceiptStorePort = {
    deliveryRevisionAllocateMax: (identity) => deps.store.deliveryRevisionAllocateMax(identity),
    deliveryFinalReceiptIssue: (input) => {
      requireProductionLock('issue');
      return requireControlledIssueWriter('issue').issue(input);
    },
    deliveryFinalReceiptGet: (receiptId) => deps.store.deliveryFinalReceiptGet(receiptId),
    deliveryFinalReceiptGetByIdempotencyKey: (key) => deps.store.deliveryFinalReceiptGetByIdempotencyKey(key),
    deliveryFinalReceiptLatestByArtifact: (identity) => deps.store.deliveryFinalReceiptLatestByArtifact(identity),
    deliveryFinalReceiptTransition: (receiptId, change) => {
      if (productionBound()) requireProductionLock('transition');
      return deps.store.deliveryFinalReceiptTransition(receiptId, change);
    },
    deliveryEligibilityAppend: (row) => {
      if (productionBound()) requireProductionLock('eligibility');
      return deps.store.deliveryEligibilityAppend(row);
    },
    deliveryOutboxAppend: (row) => {
      if (productionBound()) requireProductionLock('outbox');
      return deps.store.deliveryOutboxAppend(row);
    },
    withArtifactSerialization: (identity, action) => {
      if (!productionBound()) {
        return typeof deps.store.withArtifactSerialization === 'function'
          ? deps.store.withArtifactSerialization(identity, action)
          : action();
      }
      requireProductionConnection('serialize');
      return productionDb.transaction(() => {
        productionDb.prepare('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked')
          .get(`final-receipt-serial:${identity.tenantId}:${identity.projectId}:${identity.artifactId}`);
        const expectedRevision = deps.store.deliveryRevisionAllocateMax(identity) + 1;
        activeLockDepth += 1;
        try {
          return openFinalReceiptFenceScope(productionDb, identity, expectedRevision, action);
        } finally {
          activeLockDepth -= 1;
        }
      });
    },
  };
  const base = createFinalReceiptService({ store: serializedStore, resolvers: guardedResolvers, now: deps.now, evidenceLinks });
  const ledgerBacked = deps.sources === undefined
    || (deps.sources as { ledgerBacked?: boolean }).ledgerBacked === true;
  if (!ledgerBacked) {
    // 显式来源装配同样受生产签发入口约束：缺 db/错连接/能力缺失即拒（零写）。
    const gated: FinalReceiptService = {
      ...base,
      issueFinalReceipt: (request: FinalReceiptIssueRequest, trusted?: FinalReceiptIssueTrusted) => {
        requireProductionConnection('issue-entry');
        requireControlledIssueWriter('issue-entry');
        return withProvenanceTarget(issueTargetOf(request), 'issue', () => base.issueFinalReceipt(request, trusted));
      },
      consumeFinalReceipt: (request: FinalReceiptConsumeRequest) => {
        const stored = deps.store.deliveryFinalReceiptLatestByArtifact(request.identity);
        return stored === undefined
          ? base.consumeFinalReceipt(request)
          : withProvenanceTarget(consumeTargetOf(stored.receipt), 'consume', () => base.consumeFinalReceipt(request));
      },
    };
    return { service: gated };
  }

  const requireBoundGrant = (lookup: {
    tenantId: string; projectId: string; artifactId: string; revision: number;
    artifactSha256: string; consumerRunId: string; purpose: FinalReceiptIssueRequest['consumer']['purpose'];
  }): void => {
    const live = consumerGrantFindExactActive(deps.db, lookup).filter((row) => consumerGrantIsLive(row, deps.now()));
    if (live.length > 0) return;
    const anyLive = consumerGrantFindActive(deps.db, {
      tenantId: lookup.tenantId, projectId: lookup.projectId,
      consumerRunId: lookup.consumerRunId, purpose: lookup.purpose,
    }).filter((row) => consumerGrantIsLive(row, deps.now()));
    throw new PlatformError(
      'FINAL_RECEIPT_INVALID',
      anyLive.length === 0 ? 'consumer-grant:missing' : 'consumer-grant:binding-mismatch',
    );
  };
  const wrapped: FinalReceiptService = {
    ...base,
    /** 签发：authorized=true 前必须核实同一明确批准（最新 qc 行 APPROVED 目标 R/sha/权威回执号）
     *  与精确绑定审定 revision+sha 的现行 grant；审定版本 R 与存储回执序号解耦。 */
    issueFinalReceipt: (request: FinalReceiptIssueRequest, trusted?: FinalReceiptIssueTrusted) => {
      // 生产签发入口先核同一连接与锁能力（缺 db/错连接/能力缺失即拒，零写、不进入证据读取）。
      requireProductionConnection('issue-entry');
      requireControlledIssueWriter('issue-entry');
      if (request.consumer.authorized === true && request.consumer.consumerRunId !== null) {
        const audited = resolveAuditedArtifactRevision(deps.db, {
          tenantId: request.tenantId,
          projectId: request.scope.projectId,
          artifactId: request.artifactId,
          reviewAttemptId: request.reviewAttemptId,
          sha256: request.artifact.sha256,
        });
        if (audited === null) throw new PlatformError('FINAL_RECEIPT_INVALID', 'audited-version:missing');
        const approved = resolveApprovedAuditedVersion(deps.db, {
          tenantId: request.tenantId,
          projectId: request.scope.projectId,
          artifactId: request.artifactId,
          reviewAttemptId: request.reviewAttemptId,
          revision: audited.revision,
          artifactSha256: audited.sha256,
        });
        if (approved === null) throw new PlatformError('FINAL_RECEIPT_INVALID', 'qc-seal:missing');
        requireBoundGrant({
          tenantId: request.tenantId,
          projectId: request.scope.projectId,
          artifactId: request.artifactId,
          revision: audited.revision,
          artifactSha256: audited.sha256,
          consumerRunId: request.consumer.consumerRunId,
          purpose: request.consumer.purpose,
        });
      }
      return withProvenanceTarget(issueTargetOf(request), 'issue', () => base.issueFinalReceipt(request, trusted));
    },
    consumeFinalReceipt: (request: FinalReceiptConsumeRequest) => {
      if (request.consumerRunId === null) throw new PlatformError('FINAL_RECEIPT_INVALID', 'consumer:required');
      const stored = deps.store.deliveryFinalReceiptLatestByArtifact(request.identity);
      if (stored !== undefined) {
        // 审定版本取当前有效 attempt 的已物化权威材料；与回执 parentReceiptId 显式绑定核对。
        const sha = stored.receipt.artifact.sha256.toLowerCase();
        const audited = resolveAuditedArtifactRevision(deps.db, {
          tenantId: request.identity.tenantId,
          projectId: request.identity.projectId,
          artifactId: request.identity.artifactId,
          reviewAttemptId: stored.receipt.reviewAttemptId,
          sha256: sha,
        });
        if (audited === null) throw new PlatformError('FINAL_RECEIPT_INVALID', 'audited-version:missing');
        if (stored.receipt.parentReceiptId !== audited.receiptId) {
          throw new PlatformError('FINAL_RECEIPT_INVALID', 'audited-version:receipt-mismatch');
        }
        if (request.expectedRevision !== undefined && audited.revision !== request.expectedRevision) {
          throw new PlatformError('FINAL_RECEIPT_CONFLICT', `revision:${request.expectedRevision} is not audited ${audited.revision}`);
        }
        const approved = resolveApprovedAuditedVersion(deps.db, {
          tenantId: request.identity.tenantId,
          projectId: request.identity.projectId,
          artifactId: request.identity.artifactId,
          reviewAttemptId: stored.receipt.reviewAttemptId,
          revision: audited.revision,
          artifactSha256: sha,
        });
        if (approved === null) throw new PlatformError('FINAL_RECEIPT_INVALID', 'qc-seal:missing');
        requireBoundGrant({
          tenantId: request.identity.tenantId,
          projectId: request.identity.projectId,
          artifactId: request.identity.artifactId,
          revision: audited.revision,
          artifactSha256: sha,
          consumerRunId: request.consumerRunId,
          purpose: request.purpose,
        });
      }
      return stored === undefined
        ? base.consumeFinalReceipt(request)
        : withProvenanceTarget(consumeTargetOf(stored.receipt), 'consume', () => base.consumeFinalReceipt(request));
    },
  };
  return { service: wrapped };
}

/** 存储端口形状守卫：PG 存储必须满足签发存储端口（缺方法即不挂载，404 不伪造可用）。 */
export const asDeliveryFinalReceiptStore = (store: unknown): DeliveryFinalReceiptStorePort | null => {
  if (typeof store !== 'object' || store === null) return null;
  const candidate = store as Partial<DeliveryFinalReceiptStorePort>;
  return typeof candidate.deliveryFinalReceiptIssue === 'function'
    && typeof candidate.deliveryFinalReceiptLatestByArtifact === 'function'
    && typeof candidate.deliveryFinalReceiptGet === 'function'
    && typeof candidate.deliveryFinalReceiptGetByIdempotencyKey === 'function'
    && typeof candidate.deliveryFinalReceiptTransition === 'function'
    && typeof candidate.deliveryRevisionAllocateMax === 'function'
    ? candidate as DeliveryFinalReceiptStorePort
    : null;
};

/** 存储读取类型（测试/装配用）。 */
export type { StoredDeliveryFinalReceipt };

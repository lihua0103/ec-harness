/** REV-DSH r4-AP 生产证据接线（EL-03/04）：FinalReceipt 证据解析器的服务端权威实现。
 *  终态/实物摘要/资格/独立 QC 封存直接读 PG 权威记录（runs / run_artifacts /
 *  delivery_eligibility / delivery_final_receipts / collaboration_revisions）；
 *  来源链与消费授权上下文是显式受信来源（装配侧注入；未注入即 null）。
 *  fail-closed：缺席/歧义/解析失败一律返回 null，由签发服务显式拒绝并给诊断，绝不伪造；
 *  不读环境、不联网，不把请求自报值当证据。
 */
import { randomUUID } from 'node:crypto';
import type { PgConnection } from '../pg/pg-connection.js';
import type { ConsumerAuthorizationQuery, FinalReceiptEvidenceResolvers } from './final-receipt-service.js';
import type { TerminalState } from './final-receipt.js';
import type { CurrentEligibility } from './revision-allocator.js';
import type { ConsumerAuthorization, ResolvedProvenance } from './provenance-check.js';
import { collaborationRevisionFindQcVerdict } from '../pg/store/collaboration-revisions.js';
import {
  resolveAuditedArtifactRevision,
  resolveCurrentEligibilityRow,
  reviewAttemptIsCurrent,
} from './consumer-grant-store.js';
import { registerFinalReceiptFenceToken } from './final-receipt-fence.js';

const HEX64 = /^[a-f0-9]{64}$/;

/** 显式受信来源（服务端装配注入；不来自请求）。缺省项回退到 PG 权威记录或 null（拒签）。 */
export interface FinalReceiptEvidenceSources {
  /** 来源链权威记录（服务端冻结计划/运行记录装配）。 */
  provenanceOf?: (query: { runId: string; reviewAttemptId: string }) => ResolvedProvenance | null;
  /** 消费授权上下文（服务端授予；按确切消费者/用途/范围解析；缺省 null＝无授予，authorized=true 一律拒绝）。 */
  consumerAuthorizationOf?: (query: ConsumerAuthorizationQuery) => ConsumerAuthorization | null;
}

/** run 快照权威状态 → FinalReceipt 终态封闭枚举；非终态/未知状态一律 null（拒签）。 */
export function terminalStateOfRunState(state: string): TerminalState | null {
  switch (state) {
    case 'SUCCEEDED':
      return 'COMPLETE';
    case 'FAILED':
      return 'FAILED';
    case 'TIMEOUT':
      return 'TIMEOUT';
    case 'PARTIAL':
      return 'PARTIAL';
    default:
      return null;
  }
}

/** 生产证据解析器：终态/摘要/资格/QC 封存/围栏读 PG；来源链与授权只认注入来源。 */
export function createProductionFinalReceiptResolvers(deps: {
  db: PgConnection;
  sources?: FinalReceiptEvidenceSources;
}): FinalReceiptEvidenceResolvers {
  const { db } = deps;
  const sources = deps.sources ?? {};
  const get = (sql: string, ...params: readonly (string | number)[]): Record<string, unknown> | undefined =>
    db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  const all = (sql: string, ...params: readonly (string | number)[]): Array<Record<string, unknown>> =>
    db.prepare(sql).all(...params) as Array<Record<string, unknown>>;

  return {
    /** 权威终态：runs 表快照 body → snapshot.state；缺席/非终态 null（拒签）。 */
    resolveTerminalState: (runId) => {
      const row = get('SELECT body FROM runs WHERE run_id=? LIMIT 1', runId);
      if (row === undefined) return null;
      try {
        const body = JSON.parse(String(row.body)) as { snapshot?: { state?: string } };
        const state = body.snapshot?.state;
        return typeof state === 'string' ? terminalStateOfRunState(state) : null;
      } catch {
        return null;
      }
    },
    /** 独立 QC 明确结论：复用 K3 权威查询（未替代 attempt 的最新 qc 行 + payload 显式 qcVerdict +
     *  目标 revision/sha/回执号全等）；不再用 ACTIVE 存在性/无序首条（退回/升级/覆盖/缺字段拒绝）。 */
    resolveQcVerdict: ({ tenantId, projectId, artifactId, sha256, reviewAttemptId, revision }) => {
      if (!Number.isSafeInteger(revision) || revision < 1) return null;
      const verdict = collaborationRevisionFindQcVerdict(db, {
        tenantId,
        projectId,
        artifactId,
        reviewAttemptId,
        targetRevision: revision,
        targetSha256: sha256.toLowerCase(),
      });
      if (verdict === undefined) return null;
      return {
        verdict: verdict.verdict,
        sha256: verdict.targetSha256.toLowerCase(),
        reviewAttemptId: verdict.reviewAttemptId,
        revision: verdict.targetRevision,
        targetReceiptId: verdict.targetReceiptId,
      };
    },
    /** 审定制品版本：当前有效 attempt 的协作已物化修订（integrated/revision）确切 revision+sha+回执号。 */
    resolveAuditedArtifactVersion: ({ tenantId, projectId, artifactId, reviewAttemptId, sha256 }) =>
      resolveAuditedArtifactRevision(db, { tenantId, projectId, artifactId, reviewAttemptId, sha256 }),
    /** 合格评审结论：当前有效 attempt 在协作修订链中已物化同 sha 终稿（含权威回执号）；缺记录 null（拒签）。 */
    resolveReviewOutcome: ({ tenantId, projectId, artifactId, reviewAttemptId, sha256 }) => {
      const sha = sha256.toLowerCase();
      if (!HEX64.test(sha)) return null;
      if (!reviewAttemptIsCurrent(db, { tenantId, projectId, artifactId, reviewAttemptId })) return null;
      const row = get(
        "SELECT receipt_id FROM collaboration_revisions WHERE attempt_id=? AND artifact_sha256=? AND tenant_id=? AND project_id=? AND artifact_id=? AND receipt_type IN ('integrated','revision') ORDER BY revision DESC LIMIT 1",
        reviewAttemptId, sha, tenantId, projectId, artifactId,
      );
      if (row === undefined) return null;
      const receiptId = typeof row.receipt_id === 'string' ? row.receipt_id.trim() : '';
      if (receiptId === '') return null;
      return { qualified: true, sha256: sha, reviewAttemptId, receiptId };
    },
    /** 来源链：只认注入的受信来源；未注入 null（provenance:missing 拒签），不信请求自报。 */
    resolveProvenance: (query) => sources.provenanceOf?.(query) ?? null,
    /** 服务端自算磁盘摘要：按 producerRunId 限定 run_artifacts 封存 digest（name 或 sealed_path 匹配），
     *  不跨 run/项目取数；多行摘要不一致视为歧义 null（拒签），不挑首个。 */
    resolveActualArtifactSha256: ({ producerRunId, relativePath }) => {
      const rows = all(
        'SELECT digest FROM run_artifacts WHERE run_id=? AND (name=? OR sealed_path=?)',
        producerRunId, relativePath, relativePath,
      );
      const digests = new Set(rows.map((row) => String(row.digest)).filter((digest) => HEX64.test(digest)));
      return digests.size === 1 ? [...digests][0] : null;
    },
    /** 资格现状：先关联当前有效未替代 attempt 与确切 revision，再取最新资格；同时间并列歧义拒。 */
    resolveCurrentEligibility: ({ tenantId, projectId, artifactId, reviewAttemptId, revision }) => {
      const row = resolveCurrentEligibilityRow(db, {
        tenantId, projectId, artifactId, reviewAttemptId,
        ...(revision !== undefined ? { revision } : {}),
      });
      if (row === null) return null;
      const current: CurrentEligibility = {
        reviewAttemptId,
        state: row.state,
        snapshotDigest: row.snapshotDigest,
        ...(row.validUntil !== null ? { validUntil: row.validUntil } : {}),
      };
      return current;
    },
    /** 消费授权：只认注入来源；缺省 null＝无授予（fail-closed）。 */
    resolveConsumerAuthorization: (query) => sources.consumerAuthorizationOf?.(query) ?? null,
    /** 写租约围栏：epoch 取该身份已分配最大修订号 +1，token 进程内唯一；必须在生产锁内同步作用域
     *  登记完整 token 与身份/序号，缺锁或未登记即拒（禁止仅验 token 格式）；晚到写入同时由
     *  修订唯一键 + issuance_key 唯一 + write-once 触发器拒绝。 */
    acquireFence: (identity) => {
      const row = get(
        'SELECT COALESCE(MAX(revision),0) AS maxrev FROM delivery_revision_allocations WHERE tenant_id=? AND project_id=? AND artifact_id=?',
        identity.tenantId, identity.projectId, identity.artifactId,
      );
      const epoch = Number(row?.maxrev ?? 0) + 1;
      const fenceToken = `fence-${identity.tenantId}-${identity.projectId}-${identity.artifactId}-r${epoch}-${randomUUID()}`;
      registerFinalReceiptFenceToken(db, identity, fenceToken, epoch);
      return { fenceToken };
    },
  };
}

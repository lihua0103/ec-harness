/** FinalReceipt v1 签发服务接线（EL-03/04）：内存证据表 + 内存存储 → 签发服务。
 *  生产接线由 http/service 域（另单）用 PgPlatformStore（满足 DeliveryFinalReceiptStorePort）
 *  与服务端运行记录解析器替换；本文件不读环境、不落盘，`DELIVERY_FINAL_RECEIPT_V1` 开关判定
 *  在此集中导出，调用方未开开关不得启用签发与消费。
 */
import { InMemoryDeliveryFinalReceiptStore, type DeliveryFinalReceiptStorePort } from './final-receipt-store.js';
import { isFinalReceiptEnabled, type ReceiptConsumer, type ReceiptPurpose, type TerminalState } from './final-receipt.js';
import { type CurrentEligibility } from './revision-allocator.js';
import {
  createFinalReceiptService,
  type FinalReceiptEvidenceResolvers,
  type FinalReceiptService,
} from './final-receipt-service.js';
import type { ConsumerAuthorization, ResolvedProvenance } from './provenance-check.js';

/** 内存证据表中的 QC 明确结论行（与 PG 权威形状对齐：租户/项目/制品/attempt 全等、
 *  目标 revision+sha+targetReceiptId 显式绑定，数组顺序即结论先后，末行即最新结论）。 */
export interface InMemoryQcVerdictRow {
  tenantId: string;
  projectId: string;
  artifactId: string;
  sha256: string;
  reviewAttemptId: string;
  verdict: string;
  revision: number;
  targetReceiptId: string;
  receiptId?: string;
}

/** 内存证据表中的已物化评审结论行：身份/attempt/sha/权威回执号/revision 均必填（缺一拒）。 */
export interface InMemoryReviewOutcomeRow {
  tenantId: string;
  projectId: string;
  artifactId: string;
  reviewAttemptId: string;
  receiptId: string;
  sha256: string;
  qualified: boolean;
  revision: number;
}

/** 服务端证据表（内存形态；PG 接线另单替换解析器实现）。 */
export interface InMemoryFinalReceiptEvidence {
  /** runId → 权威终态。 */
  terminalStates: Map<string, TerminalState>;
  /** 独立 QC 判定行（末行即最新结论；缺身份/版本/目标回执号一律拒）。 */
  qcVerdicts: InMemoryQcVerdictRow[];
  /** 合格评审结论行（已物化权威材料）。 */
  reviewOutcomes: InMemoryReviewOutcomeRow[];
  /** runId → 来源链权威记录。 */
  provenance: Map<string, ResolvedProvenance>;
  /** 工作区相对路径 → 服务端自算磁盘摘要。 */
  artifactDigests: Map<string, string>;
  /** reviewAttemptId → 资格现状（动态复验用；须带确切 revision 才能通过签发/消费复验）。 */
  currentEligibility: Map<string, CurrentEligibility & { revision?: number }>;
  /** 服务端消费授权上下文（可空＝无授予）。 */
  consumerAuthorization: ConsumerAuthorization | null;
}

export interface CreateInMemoryFinalReceiptSystemOptions {
  now?: () => string;
}

/** 签发请求里的 producer/consumer 构造便捷类型。 */
export type ReceiptGrantInput = Pick<ReceiptConsumer, 'consumerRunId' | 'purpose' | 'authorized'>;

const purposeOf = (value: string): ReceiptPurpose => value as ReceiptPurpose;

/** 内存系统：store + 证据解析器 + 服务；围栏为进程内递增 epoch（PG 租约接线另单）。 */
export function createInMemoryFinalReceiptSystem(
  evidence: InMemoryFinalReceiptEvidence,
  options: CreateInMemoryFinalReceiptSystemOptions = {},
): { store: DeliveryFinalReceiptStorePort; resolvers: FinalReceiptEvidenceResolvers; service: FinalReceiptService } {
  const store = new InMemoryDeliveryFinalReceiptStore();
  const now = options.now ?? (() => new Date().toISOString());
  const fenceEpochs = new Map<string, number>();
  const nonEmptyText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  const positiveRevisionOf = (value: unknown): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
  const resolvers: FinalReceiptEvidenceResolvers = {
    resolveTerminalState: (runId) => evidence.terminalStates.get(runId) ?? null,
    /** 先取最新结论（同身份+attempt 末行），再验目标 revision/sha/回执号；退回/升级/旧批准被覆盖即拒。 */
    resolveQcVerdict: ({ tenantId, projectId, artifactId, sha256, reviewAttemptId, revision }) => {
      const hits = evidence.qcVerdicts.filter(
        (row) => row.tenantId === tenantId && row.projectId === projectId
          && row.artifactId === artifactId && row.reviewAttemptId === reviewAttemptId,
      );
      const last = hits[hits.length - 1];
      if (last === undefined) return null;
      const targetRevision = positiveRevisionOf(last.revision);
      if (targetRevision === null || !nonEmptyText(last.targetReceiptId)) return null;
      if (!nonEmptyText(last.sha256) || last.verdict !== 'APPROVED' && last.verdict !== 'REQUEST_REVISION') {
        return { verdict: String(last.verdict), sha256: null, reviewAttemptId: last.reviewAttemptId, revision: null, targetReceiptId: null };
      }
      return {
        verdict: last.verdict,
        sha256: last.sha256.toLowerCase(),
        reviewAttemptId: last.reviewAttemptId,
        revision: targetRevision,
        targetReceiptId: last.targetReceiptId,
      };
    },
    /** 审定版本只认当前 identity/attempt/sha 的已物化合格结论（explicit revision+receiptId，禁默认 1）。 */
    resolveAuditedArtifactVersion: ({ tenantId, projectId, artifactId, reviewAttemptId, sha256 }) => {
      const sha = sha256.toLowerCase();
      const hits = evidence.reviewOutcomes.filter(
        (row) => row.tenantId === tenantId && row.projectId === projectId && row.artifactId === artifactId
          && row.reviewAttemptId === reviewAttemptId && row.qualified === true
          && typeof row.sha256 === 'string' && row.sha256.toLowerCase() === sha
          && nonEmptyText(row.receiptId) && positiveRevisionOf(row.revision) !== null,
      );
      if (hits.length === 0) return null;
      const topRevision = Math.max(...hits.map((row) => row.revision));
      const top = hits.filter((row) => row.revision === topRevision);
      const receiptIds = new Set(top.map((row) => row.receiptId));
      if (receiptIds.size !== 1) return null;
      return { revision: topRevision, sha256: sha, receiptId: top[0].receiptId };
    },
    resolveReviewOutcome: ({ tenantId, projectId, artifactId, reviewAttemptId, sha256 }) => {
      const sha = sha256.toLowerCase();
      const hits = evidence.reviewOutcomes.filter(
        (row) => row.tenantId === tenantId && row.projectId === projectId && row.artifactId === artifactId
          && row.reviewAttemptId === reviewAttemptId
          && typeof row.sha256 === 'string' && row.sha256.toLowerCase() === sha,
      );
      if (hits.length === 0) return null;
      const hit = hits.reduce((best, row) => (row.revision > best.revision ? row : best));
      return {
        qualified: hit.qualified,
        sha256: sha,
        reviewAttemptId: hit.reviewAttemptId,
        receiptId: nonEmptyText(hit.receiptId) ? hit.receiptId : null,
      };
    },
    resolveProvenance: (query) => evidence.provenance.get(query.runId) ?? null,
    resolveActualArtifactSha256: ({ relativePath }) => evidence.artifactDigests.get(relativePath) ?? null,
    resolveCurrentEligibility: ({ reviewAttemptId, revision }) => {
      const hit = evidence.currentEligibility.get(reviewAttemptId);
      if (hit === undefined) return null;
      if (revision !== undefined && hit.revision !== revision) return null;
      return { ...hit };
    },
    resolveConsumerAuthorization: () => evidence.consumerAuthorization,
    acquireFence: (identity) => {
      const key = `${identity.tenantId}\u0000${identity.projectId}\u0000${identity.artifactId}`;
      const epoch = (fenceEpochs.get(key) ?? 0) + 1;
      fenceEpochs.set(key, epoch);
      return { fenceToken: `fence-mem-${epoch}` };
    },
  };
  return { store, resolvers, service: createFinalReceiptService({ store, resolvers, now }) };
}

/** 开关判定：`DELIVERY_FINAL_RECEIPT_V1` 默认关；关闭时调用方不得启用签发与消费路径。 */
export const finalReceiptServiceEnabled = isFinalReceiptEnabled;

/** 签发/消费请求的用途便捷构造（封闭枚举，防止脚本侧自造值）。 */
export const receiptPurpose = purposeOf;

/** 终态便捷类型再导出，供 http 域构造请求时复用同一封闭枚举。 */
export type { TerminalState, ReceiptPurpose };

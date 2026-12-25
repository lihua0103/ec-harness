import { type ClinicalCorrection } from './learning/clinical-correction.js';
export * from './learning/clinical-correction.js';
import type { HygieneHits } from './hygiene.js';
import type { KnowledgeForm } from './consumption/form-promotion.js';
export type LearningCaseStatus = 'PENDING' | 'NO_REUSABLE' | 'PROPOSED' | 'CONFLICT';
/** WP-B：correction / review.commented 信号的受控语义段（与控制面事件合同同界：
 *  note ≤2000 且 trim 非空；evidence.runId 必须与来源事件顶层 runId 一致）。 */
export interface LearningCaseEventSemantics {
    note: string;
    /** 结构化纠正只保留受控理由码与元数据。完整备注保留在控制面。 */
    clinical?: ClinicalCorrection;
    evidence: {
        runId: string;
        correctionId?: string;
        reviewId?: string;
        artifactDigest?: string;
        artifactRef?: string;
        inputDigest?: string;
    };
}
/** 个案来源事件：与投影台账同一套标识（真实事件，不由模型自报）。 */
export interface LearningCaseSourceEvent {
    eventId: string;
    contributor: string;
    projectionVersion: string;
    kind: 'run.failed' | 'run.unknown' | 'program.revised' | 'qc.completed' | 'business.clarified' | 'run.succeeded' | 'decision.approved' | 'revision.manual_edited' | 'review.commented';
    runId: string;
    inputDigest?: string;
    /** 制品摘要（控制面事件有则随行；历史来源无此键，行为不变）。 */
    artifactDigest?: string;
    /** WP-B：payload 契约版本（v2 起允许 semantics 段）；缺省视为 v1 旧形状。 */
    payloadVersion?: number;
    /** WP-B：受控语义段；不参与开案幂等键，仅随个案留痕。 */
    semantics?: LearningCaseEventSemantics;
}
export interface LearningCaseProposal {
    knowledgeId: string;
    revision: number;
    proposedAt: string;
    proposedBy: string;
    /** U-05：来源个案标识（提案 JSON 内留痕，不新增 schema 列/版本）。 */
    sourceCaseId?: string;
    /** U-05：合成用例随提案持久化（审核面候选视图只读展示）。 */
    syntheticCases?: Array<{
        input: string;
        expected: string;
    }>;
    /** U-05：卫生命中类别计数（ALLOW 路径也保留；不含命中原文）。 */
    hygiene?: HygieneHits;
}
export interface LearningDisposition {
    expectedUpdatedAt: string;
    actorId: string;
    actorKind: string;
    reason?: string;
}
export interface LearningCaseRecord {
    caseId: string;
    /** '' = 未声明租户（本地部署）。 */
    orgId: string;
    region: string;
    pluginId: string;
    projectId?: string;
    sourceEvent: LearningCaseSourceEvent;
    hypothesisKey: string;
    category?: string;
    status: LearningCaseStatus;
    proposal?: LearningCaseProposal;
    createdAt: string;
    updatedAt: string;
}
/** 学习信号临床语义（v22）：岗位维度 + 产物引用/摘要 + 来源事件摘要（kind/runId）。
 *  与结构化纠正的 ClinicalCorrection 段区分：后者含完整受控位置与前后动作。 */
export interface LearningSignalClinicalSummary {
    readonly kind: LearningCaseSourceEvent['kind'];
    readonly runId: string;
    readonly eventId?: string;
    readonly contributor?: string;
    readonly projectionVersion?: string;
    readonly inputDigest?: string;
    readonly artifactDigest?: string;
}
export interface LearningSignalClinicalSemantics {
    readonly roleId: string;
    readonly scenario?: string;
    readonly roleVersion?: string;
    readonly artifactRef: string;
    readonly artifactDigest: string;
    readonly clinical: LearningSignalClinicalSummary;
}
export declare function parseLearningCaseSourceEvent(value: unknown, pluginId?: string): LearningCaseSourceEvent;
export interface KnowledgeReleaseEntry {
    knowledgeId: string;
    revision: number;
    contentDigest: string;
    /** KNW-18：发布时记录的当前形态（清单摘要覆盖该字段，升级因此走同一 CAS 指针）。 */
    form?: KnowledgeForm;
}
export interface KnowledgeReleaseRecord {
    releaseId: string;
    pluginId: string;
    orgId: string;
    region: string;
    /** 获授权受众标识（如 org:demo / region:cn-north / plugin-users:<id>）；不是“全公司可见”。 */
    audience: string;
    entries: KnowledgeReleaseEntry[];
    /** 单读时从撤回台账投影。仅含本清单中的失效修订，不属于不可变清单或其摘要。 */
    withdrawnEntries?: Array<Pick<KnowledgeReleaseEntry, 'knowledgeId' | 'revision'>>;
    manifestDigest: string;
    evalReportRef?: string;
    approver: string;
    prevReleaseId?: string;
    state: 'CURRENT' | 'WITHDRAWN';
    /** H04-01/QA P0-4：发布阶段必须持久化（STAGED→SHADOW→CANARY→ACTIVE），
     *  否则阶段推进的 from 由调用方自报，可跳级。 */
    stage?: 'STAGED' | 'SHADOW' | 'CANARY' | 'ACTIVE';
    createdAt: string;
}
export interface KnowledgeReleasePointer {
    releaseId: string;
    version: number;
    manifestDigest: string;
}

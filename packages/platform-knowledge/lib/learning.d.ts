export type LearningCaseStatus = 'PENDING' | 'NO_REUSABLE' | 'PROPOSED' | 'CONFLICT';
/** 个案来源事件：与投影台账同一套标识（真实事件，不由模型自报）。 */
export interface LearningCaseSourceEvent {
    eventId: string;
    contributor: string;
    projectionVersion: string;
    kind: 'run.failed' | 'program.revised' | 'qc.completed' | 'business.clarified';
    runId: string;
    inputDigest?: string;
}
export interface LearningCaseProposal {
    knowledgeId: string;
    revision: number;
    proposedAt: string;
    proposedBy: string;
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
export declare function parseLearningCaseSourceEvent(value: unknown): LearningCaseSourceEvent;
export interface KnowledgeReleaseEntry {
    knowledgeId: string;
    revision: number;
    contentDigest: string;
}
export interface KnowledgeReleaseRecord {
    releaseId: string;
    pluginId: string;
    orgId: string;
    region: string;
    /** 获授权受众标识（如 org:demo / region:cn-north / plugin-users:<id>）；不是“全公司可见”。 */
    audience: string;
    entries: KnowledgeReleaseEntry[];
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

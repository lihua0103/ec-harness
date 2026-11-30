export declare const FEEDBACK_KINDS: readonly ["RETRIEVED", "USED", "VALIDATED", "CORRECTED"];
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export declare const CORRECTION_CODES: readonly ["INCORRECT", "MISAPPLIED", "OUTDATED", "SCOPE_MISMATCH", "OTHER"];
export type CorrectionCode = (typeof CORRECTION_CODES)[number];
/** 撤回/停用的结构化原因码：操作者仍可在审计里写自然语言说明，但账本只存这个枚举。 */
export declare const REVOCATION_CODES: readonly ["INCORRECT", "SUPERSEDED", "SAFETY", "SCOPE_CHANGED", "OPERATOR_REQUEST", "OTHER"];
export type RevocationCode = (typeof REVOCATION_CODES)[number];
export declare const LEARNING_FLAG_CODES: readonly ["OPERATOR_REQUEST", "INCIDENT", "EVALUATION", "OTHER"];
export type LearningFlagCode = (typeof LEARNING_FLAG_CODES)[number];
export interface FeedbackInput {
    knowledgeId: string;
    revision: number;
    kind: FeedbackKind;
    /** RETRIEVED/USED 必填：业务 Run 的审计引用（经验路径不复制 Run 内容）。 */
    runId?: string;
    /** CORRECTED 必填。 */
    correctionCode?: CorrectionCode;
}
export interface FeedbackRecord extends FeedbackInput {
    feedbackId: string;
    orgId: string;
    region: string;
    pluginId: string;
    recordedBy: string;
    recordedAt: string;
}
/** 严格形状：未知字段（尤其任何自由文本字段）一律拒绝，避免把原始片段带进账本。 */
export declare function validateFeedbackInput(value: unknown): FeedbackInput;
export declare function validateRevocationCode(value: unknown): RevocationCode;
export declare function validateLearningFlagCode(value: unknown): LearningFlagCode;

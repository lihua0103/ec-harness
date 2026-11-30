/** L01-B/C：经验反馈账本。区分“检索到 / 采用 / 验证通过 / 被纠正”，并明确每类证据的来源：
 *
 *  - RETRIEVED / USED 是 Harness（或工具）的自我陈述，必须带真实 runId 作为审计引用；
 *    它们只说明“发生过”，不构成正确性证明，也不等同于业务成功。
 *  - VALIDATED 必须命中该修订已应用的独立验证回执（outcome = ACTIVATED）；工具成功、
 *    模型自评或运行未报错都不能产生这条记录。
 *  - CORRECTED 只能由 operator 主体记录，并使用封闭原因码；不接受自由文本。
 *
 *  账本只收枚举与标识，不设 note/body/原因文本字段：敏感失败样本不能借反馈通道回灌。
 */
import { identifier } from './schema.js';

export const FEEDBACK_KINDS = ['RETRIEVED', 'USED', 'VALIDATED', 'CORRECTED'] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export const CORRECTION_CODES = ['INCORRECT', 'MISAPPLIED', 'OUTDATED', 'SCOPE_MISMATCH', 'OTHER'] as const;
export type CorrectionCode = (typeof CORRECTION_CODES)[number];

/** 撤回/停用的结构化原因码：操作者仍可在审计里写自然语言说明，但账本只存这个枚举。 */
export const REVOCATION_CODES = ['INCORRECT', 'SUPERSEDED', 'SAFETY', 'SCOPE_CHANGED', 'OPERATOR_REQUEST', 'OTHER'] as const;
export type RevocationCode = (typeof REVOCATION_CODES)[number];

export const LEARNING_FLAG_CODES = ['OPERATOR_REQUEST', 'INCIDENT', 'EVALUATION', 'OTHER'] as const;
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

const FEEDBACK_KEYS = new Set(['knowledgeId', 'revision', 'kind', 'runId', 'correctionCode']);

/** 严格形状：未知字段（尤其任何自由文本字段）一律拒绝，避免把原始片段带进账本。 */
export function validateFeedbackInput(value: unknown): FeedbackInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('FEEDBACK_SHAPE_INVALID');
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!FEEDBACK_KEYS.has(key)) throw new Error('FEEDBACK_SHAPE_INVALID');
  }
  identifier(input.knowledgeId);
  if (!Number.isSafeInteger(input.revision) || (input.revision as number) < 1) throw new Error('FEEDBACK_REVISION_INVALID');
  if (!FEEDBACK_KINDS.includes(input.kind as FeedbackKind)) throw new Error('FEEDBACK_KIND_INVALID');
  const kind = input.kind as FeedbackKind;
  if (input.runId !== undefined) {
    if (typeof input.runId !== 'string') throw new Error('FEEDBACK_RUN_INVALID');
    identifier(input.runId);
  }
  if ((kind === 'RETRIEVED' || kind === 'USED') && input.runId === undefined) throw new Error('FEEDBACK_RUN_REQUIRED');
  if (input.correctionCode !== undefined) {
    if (kind !== 'CORRECTED') throw new Error('FEEDBACK_CORRECTION_CODE_UNEXPECTED');
    if (!CORRECTION_CODES.includes(input.correctionCode as CorrectionCode)) throw new Error('FEEDBACK_CORRECTION_CODE_INVALID');
  }
  if (kind === 'CORRECTED' && input.correctionCode === undefined) throw new Error('FEEDBACK_CORRECTION_CODE_REQUIRED');
  return {
    knowledgeId: input.knowledgeId as string,
    revision: input.revision as number,
    kind,
    ...(input.runId !== undefined ? { runId: input.runId as string } : {}),
    ...(input.correctionCode !== undefined ? { correctionCode: input.correctionCode as CorrectionCode } : {}),
  };
}

export function validateRevocationCode(value: unknown): RevocationCode {
  if (typeof value !== 'string' || !REVOCATION_CODES.includes(value as RevocationCode))
    throw new Error('REVOCATION_CODE_INVALID');
  return value as RevocationCode;
}

export function validateLearningFlagCode(value: unknown): LearningFlagCode {
  if (typeof value !== 'string' || !LEARNING_FLAG_CODES.includes(value as LearningFlagCode))
    throw new Error('LEARNING_FLAG_CODE_INVALID');
  return value as LearningFlagCode;
}
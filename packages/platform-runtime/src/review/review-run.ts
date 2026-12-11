/** 独立复核 Run 的计划纯逻辑（QCP-01）：在同一 Work 下生成与所有生产 Run 不同的新 Run、
 *  独立身份与新会话、角色绑定、可见输入、只读工具面与路由。复核者是本修订的生产者或
 *  批准者 → REVIEWER_NOT_INDEPENDENT；与任一生产者同模型族 → REVIEWER_MODEL_FAMILY_SAME，
 *  仅在传入显式 waiver 时放行并把 waiver 留痕在结果里。 */

import { randomUUID } from 'node:crypto';

export interface ReviewParticipant {
  readonly runId: string;
  readonly roleId: string;
  readonly principalId: string;
  readonly modelFamily: string;
}

export interface ReviewerProfile {
  readonly roleId: string;
  readonly principalId: string;
  readonly modelFamily: string;
}

export interface ModelFamilyWaiver {
  readonly reason: string;
  readonly approvedBy: string;
  readonly grantedAt: string;
}

export interface PlanReviewRunInput {
  readonly workId: string;
  readonly candidateRevision: number;
  readonly reviewer: ReviewerProfile;
  readonly producers: readonly ReviewParticipant[];
  readonly approvers: readonly { readonly principalId: string }[];
  readonly baselineAvailable: boolean;
  readonly modelFamilyWaiver?: ModelFamilyWaiver;
}

export interface ReviewRunSpec {
  readonly workId: string;
  readonly runId: string;
  readonly candidateRevision: number;
  readonly identity: {
    readonly runId: string;
    readonly sessionId: string;
    readonly principalId: string;
    readonly roleId: string;
  };
  readonly session: { readonly rootSessionId: string };
  readonly roleBinding: {
    readonly roleId: string;
    readonly principalId: string;
    readonly kind: 'review';
    readonly toolSurface: 'read-only';
  };
  readonly visibleInputs: {
    readonly scope: 'approved-input-manifest';
    readonly candidate: true;
    readonly baseline: boolean;
    readonly producerReasoning: false;
  };
  readonly toolSurface: 'read-only';
  readonly route: { readonly modelFamily: string; readonly sameFamilyAsProducers: boolean };
  readonly modelFamilyWaiver: ModelFamilyWaiver | undefined;
}

export class ReviewRunError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const requireText = (value: string, label: string): string => {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ReviewRunError('REVIEW_RUN_INPUT_INVALID', `${label} 必须是非空字符串`);
  }
  return value;
};

/** 为独立复核计划一个平级 Run：
 *  - workId 保持与生产同一 Work；runId 新生成且与所有生产 Run 不同（冲突即 REVIEW_RUN_ID_COLLISION）；
 *  - identity / session（rootSessionId 新建）/ roleBinding 全部独立；
 *  - visibleInputs 只含获准输入清单与候选，是否含基准件由 baselineAvailable 决定，永不含生产者推理；
 *  - toolSurface 固定只读；route 带复核者模型族与同族标记；
 *  - 入参不变动；复核者兼任本修订生产者或批准者 → REVIEWER_NOT_INDEPENDENT；与生产者同
 *    模型族且无显式 waiver → REVIEWER_MODEL_FAMILY_SAME（带 waiver 则放行并留痕）。 */
export function planReviewRun(input: PlanReviewRunInput): ReviewRunSpec {
  const workId = requireText(input.workId, 'workId');
  const principalId = requireText(input.reviewer.principalId, 'reviewer.principalId');
  const roleId = requireText(input.reviewer.roleId, 'reviewer.roleId');
  const modelFamily = requireText(input.reviewer.modelFamily, 'reviewer.modelFamily');
  if (!Number.isSafeInteger(input.candidateRevision) || input.candidateRevision < 1) {
    throw new ReviewRunError('REVIEW_RUN_INPUT_INVALID', 'candidateRevision 必须是不小于 1 的整数');
  }
  const producerConflict = input.producers.find((producer) => producer.principalId === principalId);
  if (producerConflict !== undefined) {
    throw new ReviewRunError(
      'REVIEWER_NOT_INDEPENDENT',
      `复核者 ${principalId} 是本修订的生产者（Run ${producerConflict.runId}），不能兼任复核`,
    );
  }
  if (input.approvers.some((approver) => approver.principalId === principalId)) {
    throw new ReviewRunError('REVIEWER_NOT_INDEPENDENT', `复核者 ${principalId} 是本修订的批准者，不能兼任复核`);
  }
  const sameFamilyAsProducers = input.producers.some((producer) => producer.modelFamily === modelFamily);
  if (sameFamilyAsProducers && input.modelFamilyWaiver === undefined) {
    throw new ReviewRunError(
      'REVIEWER_MODEL_FAMILY_SAME',
      `复核者与生产者同模型族 ${modelFamily}，需要显式 waiver 才能放行`,
    );
  }
  const runId = `review-${randomUUID()}`;
  if (input.producers.some((producer) => producer.runId === runId)) {
    throw new ReviewRunError('REVIEW_RUN_ID_COLLISION', `复核 Run 号与生产 Run 冲突: ${runId}`);
  }
  const sessionId = randomUUID();
  return {
    workId,
    runId,
    candidateRevision: input.candidateRevision,
    identity: { runId, sessionId, principalId, roleId },
    session: { rootSessionId: sessionId },
    roleBinding: { roleId, principalId, kind: 'review', toolSurface: 'read-only' },
    visibleInputs: {
      scope: 'approved-input-manifest',
      candidate: true,
      baseline: input.baselineAvailable,
      producerReasoning: false,
    },
    toolSurface: 'read-only',
    route: { modelFamily, sameFamilyAsProducers },
    modelFamilyWaiver: input.modelFamilyWaiver,
  };
}

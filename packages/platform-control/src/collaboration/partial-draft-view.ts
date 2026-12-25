/** PARTIAL_DRAFT 派生只读视图（EL-04）：从队形步骤、进展与已发回执派生部分工件视图。
 *
 *  PARTIAL_DRAFT 只是显示态：授权用户可查看初稿缺项、已完成/运行中/待办步骤、最后进展与已有回执，
 *  不挡查看；显式 scorable:false / releasable:false / qcStatus:'NOT_QC' / final:false，
 *  部分工件不冒充终稿、不进入终稿评分、不可放行；受控接管开启新 reviewAttempt（新暂存、新预留键），
 *  旧 attempt 只读留痕。
 */
import { randomUUID } from 'node:crypto';
import { PlatformError } from '../registry.js';
import type { FinalReceiptV1 } from '../delivery/final-receipt.js';

export const PARTIAL_DRAFT_VIEW_STATE = 'PARTIAL_DRAFT' as const;

export type FormationStepStatus = 'COMPLETED' | 'RUNNING' | 'PENDING' | 'FAILED' | 'TIMEOUT' | 'DEGRADED';

export interface FormationStepInput {
  stepId: string;
  roleId: string;
  title?: string;
  status: FormationStepStatus;
}

export interface PartialDraftMissingItemInput {
  itemId?: string;
  code: string;
  description: string;
  roleId?: string;
  stepId?: string;
}

/** 派生输入：队形步骤 + 缺项 + 最后进展 + 已发回执 + 可选部分工件引用。 */
export interface PartialDraftSource {
  formationId: string;
  runId: string;
  reviewAttemptId: string;
  steps: readonly FormationStepInput[];
  missingItems?: readonly PartialDraftMissingItemInput[];
  lastProgress?: { at: string; summary: string; stepId?: string } | null;
  receipts?: readonly FinalReceiptV1[];
  artifact?: { path: string; sha256?: string } | null;
}

export interface PartialDraftStepView {
  stepId: string;
  roleId: string;
  title: string | null;
  status: FormationStepStatus;
}

export interface PartialDraftMissingView {
  itemId: string;
  code: string;
  description: string;
  roleId: string | null;
  stepId: string | null;
}

export interface PartialDraftReceiptView {
  receiptId: string;
  receiptType: string;
  revision: number;
  sha256: string;
  state: string;
}

export interface PartialDraftView {
  displayState: typeof PARTIAL_DRAFT_VIEW_STATE;
  readonly: true;
  formationId: string;
  runId: string;
  reviewAttemptId: string;
  steps: {
    completed: PartialDraftStepView[];
    running: PartialDraftStepView[];
    pending: PartialDraftStepView[];
  };
  missingItems: PartialDraftMissingView[];
  lastProgress: { at: string; summary: string } | null;
  receipts: PartialDraftReceiptView[];
  artifact: { path: string; sha256: string | null } | null;
  scorable: false;
  releasable: false;
  qcStatus: 'NOT_QC';
  final: false;
  notice: string;
}

const nonEmpty = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlatformError('FINAL_RECEIPT_INVALID', `${field}:shape`);
  }
  return value;
};

const stepViewOf = (step: FormationStepInput): PartialDraftStepView => ({
  stepId: step.stepId,
  roleId: step.roleId,
  title: step.title ?? null,
  status: step.status,
});

/** 派生 PARTIAL_DRAFT 只读视图：缺项包含显式缺项与未完成步骤。 */
export function derivePartialDraftView(source: PartialDraftSource): PartialDraftView {
  const formationId = nonEmpty(source?.formationId, 'formationId');
  const runId = nonEmpty(source?.runId, 'runId');
  const reviewAttemptId = nonEmpty(source?.reviewAttemptId, 'reviewAttemptId');
  if (!Array.isArray(source.steps)) throw new PlatformError('FINAL_RECEIPT_INVALID', 'steps:shape');
  const completed: PartialDraftStepView[] = [];
  const running: PartialDraftStepView[] = [];
  const pending: PartialDraftStepView[] = [];
  for (const step of source.steps) {
    const view = stepViewOf(step);
    if (step.status === 'COMPLETED') completed.push(view);
    else if (step.status === 'RUNNING') running.push(view);
    else pending.push(view);
  }
  const explicitMissing: PartialDraftMissingView[] = (source.missingItems ?? []).map((item, index) => ({
    itemId: item.itemId ?? `missing-${index + 1}`,
    code: nonEmpty(item.code, 'missingItems.code'),
    description: nonEmpty(item.description, 'missingItems.description'),
    roleId: item.roleId ?? null,
    stepId: item.stepId ?? null,
  }));
  const coveredSteps = new Set(explicitMissing.map((item) => item.stepId).filter((id): id is string => id !== null));
  const derivedMissing: PartialDraftMissingView[] = [];
  for (const step of source.steps) {
    if (step.status === 'COMPLETED' || coveredSteps.has(step.stepId)) continue;
    derivedMissing.push({
      itemId: `step-${step.stepId}`,
      code: 'STEP_NOT_COMPLETED',
      description: `${step.title ?? step.stepId} 尚未完成（${step.status}）`,
      roleId: step.roleId,
      stepId: step.stepId,
    });
  }
  const receipts: PartialDraftReceiptView[] = (source.receipts ?? []).map((receipt) => ({
    receiptId: receipt.receiptId,
    receiptType: receipt.receiptType,
    revision: receipt.revision,
    sha256: receipt.artifact.sha256,
    state: receipt.state,
  }));
  const lastProgress = source.lastProgress
    ? {
      at: nonEmpty(source.lastProgress.at, 'lastProgress.at'),
      summary: nonEmpty(source.lastProgress.summary, 'lastProgress.summary'),
    }
    : null;
  return {
    displayState: PARTIAL_DRAFT_VIEW_STATE,
    readonly: true,
    formationId,
    runId,
    reviewAttemptId,
    steps: { completed, running, pending },
    missingItems: [...explicitMissing, ...derivedMissing],
    lastProgress,
    receipts,
    artifact: source.artifact
      ? { path: nonEmpty(source.artifact.path, 'artifact.path'), sha256: source.artifact.sha256 ?? null }
      : null,
    scorable: false,
    releasable: false,
    qcStatus: 'NOT_QC',
    final: false,
    notice: 'PARTIAL_DRAFT：部分工件只读初稿，未 QC、不可评分、不可放行，不冒充终稿；纠错请走受控接管开启新 reviewAttempt。',
  };
}

export type PartialDraftAction = 'partial_draft.read' | 'partial_draft.takeover';

export interface PartialDraftPrincipal {
  actorId: string;
  authorized: boolean;
}

export type PartialDraftAuthorizer = (principal: PartialDraftPrincipal, action: PartialDraftAction) => void;

export interface PartialDraftViewServiceOptions {
  loadSource(formationId: string): PartialDraftSource;
  authorize?: PartialDraftAuthorizer;
  now?: () => string;
  uuid?: () => string;
}

export interface PartialDraftAttemptTrace {
  reviewAttemptId: string;
  formationId: string;
  runId: string;
  createdAt: string;
  closedAt: string | null;
  closeReason: string | null;
  supersededByAttemptId: string | null;
}

export interface PartialDraftTakeoverInput {
  reasonCode: string;
}

/** 受控接管结果：新 reviewAttempt 使用新暂存与新预留键，不复用旧写权。 */
export interface PartialDraftTakeoverResult {
  formationId: string;
  runId: string;
  previousReviewAttemptId: string;
  newReviewAttemptId: string;
  reviewAttemptId: string;
  stagingDir: string;
  reservationKey: string;
  createdAt: string;
  previousAttempt: {
    reviewAttemptId: string;
    preservedAs: 'TRACE_ONLY';
    closedAt: string;
    closeReason: string;
  };
}

interface CurrentAttempt {
  reviewAttemptId: string;
  createdAt: string;
}

const defaultAuthorize: PartialDraftAuthorizer = (principal, action) => {
  if (!principal || principal.authorized !== true) {
    throw new PlatformError('PARTIAL_DRAFT_ACCESS_DENIED', action);
  }
};

/** 内存 PARTIAL_DRAFT 视图服务：授权查看 + 受控接管（旧 attempt 留痕只读）。 */
export class InMemoryPartialDraftViewService {
  private readonly loadSource: (formationId: string) => PartialDraftSource;
  private readonly authorize: PartialDraftAuthorizer;
  private readonly now: () => string;
  private readonly uuid: () => string;
  private readonly currentAttempts = new Map<string, CurrentAttempt>();
  private readonly attemptTraces: PartialDraftAttemptTrace[] = [];

  constructor(options: PartialDraftViewServiceOptions) {
    if (typeof options?.loadSource !== 'function') {
      throw new PlatformError('FINAL_RECEIPT_INVALID', 'loadSource required');
    }
    this.loadSource = options.loadSource;
    this.authorize = options.authorize ?? defaultAuthorize;
    this.now = options.now ?? (() => new Date().toISOString());
    this.uuid = options.uuid ?? (() => randomUUID());
  }

  /** 授权用户查看 PARTIAL_DRAFT 只读视图（不改任何状态）。 */
  view(principal: PartialDraftPrincipal, formationId: string): PartialDraftView {
    this.authorize(principal, 'partial_draft.read');
    const source = this.sourceOf(formationId);
    const overlay = this.currentAttempts.get(source.formationId);
    return derivePartialDraftView({
      ...source,
      reviewAttemptId: overlay ? overlay.reviewAttemptId : source.reviewAttemptId,
    });
  }

  /** 受控接管：生成新 reviewAttemptId 与新暂存/预留键；旧 attempt 记录只读留痕。 */
  takeover(
    principal: PartialDraftPrincipal,
    formationId: string,
    input: PartialDraftTakeoverInput,
  ): PartialDraftTakeoverResult {
    this.authorize(principal, 'partial_draft.takeover');
    const source = this.sourceOf(formationId);
    const reasonCode = nonEmpty(input?.reasonCode, 'reasonCode');
    const current = this.currentAttempts.get(source.formationId);
    const previousReviewAttemptId = current ? current.reviewAttemptId : source.reviewAttemptId;
    let newReviewAttemptId = this.uuid();
    while (newReviewAttemptId === previousReviewAttemptId) newReviewAttemptId = this.uuid();
    const createdAt = this.now();
    const previousTrace: PartialDraftAttemptTrace = {
      reviewAttemptId: previousReviewAttemptId,
      formationId: source.formationId,
      runId: source.runId,
      createdAt: current ? current.createdAt : createdAt,
      closedAt: createdAt,
      closeReason: reasonCode,
      supersededByAttemptId: newReviewAttemptId,
    };
    this.attemptTraces.push(previousTrace);
    this.attemptTraces.push({
      reviewAttemptId: newReviewAttemptId,
      formationId: source.formationId,
      runId: source.runId,
      createdAt,
      closedAt: null,
      closeReason: null,
      supersededByAttemptId: null,
    });
    this.currentAttempts.set(source.formationId, { reviewAttemptId: newReviewAttemptId, createdAt });
    const stagingDir = `workspace/${source.runId}/attempts/${newReviewAttemptId}/staging`;
    const reservationKey = `attempt:${newReviewAttemptId}`;
    return {
      formationId: source.formationId,
      runId: source.runId,
      previousReviewAttemptId,
      newReviewAttemptId,
      reviewAttemptId: newReviewAttemptId,
      stagingDir,
      reservationKey,
      createdAt,
      previousAttempt: {
        reviewAttemptId: previousReviewAttemptId,
        preservedAs: 'TRACE_ONLY',
        closedAt: createdAt,
        closeReason: reasonCode,
      },
    };
  }

  /** 某队形的 reviewAttempt 留痕（旧 attempt 只读保留）。 */
  attemptsOf(formationId: string): PartialDraftAttemptTrace[] {
    const id = nonEmpty(formationId, 'formationId');
    return this.attemptTraces.filter((item) => item.formationId === id).map((item) => ({ ...item }));
  }

  private sourceOf(formationId: string): PartialDraftSource {
    const id = nonEmpty(formationId, 'formationId');
    const source = this.loadSource(id);
    if (!source || source.formationId !== id) {
      throw new PlatformError('FINAL_RECEIPT_INVALID', `formation not found: ${id}`);
    }
    return source;
  }
}

/** UNKNOWN 自动对账内核：Run 逾期重派后结局不明时，逐项核对结算判据与退出证据。证据齐全则
 *  自动结清为 FAILED 或 CANCELLED（审计码恒为 RUN_EXPIRED_LAUNCH_RECONCILED，一律不自动重派）；
 *  证据不足则列出缺口，并生成只能裁定终态、不能据此恢复会话的转人工裁定（A1）事项。
 *  纯函数，不碰存储与进程。 */
import type { RunState } from '../run.js';

/** 对账缺口码：六项结算判据各对应一枚，事实未知（null）或为假都落到对应缺口。 */
export type ReconcileGap =
  | 'EXIT_EVIDENCE_MISSING'
  | 'PROCESS_TREE_NOT_EXITED'
  | 'EVENTS_NOT_PERSISTED'
  | 'ARTIFACT_MANIFEST_NOT_RECOMPUTABLE'
  | 'INPUTS_NOT_CONSUMED'
  | 'SUBTASKS_UNSETTLED';

/** 一次 UNKNOWN 对账的证据集：各项 null 表示该事实未知，按缺口处理。 */
export interface ReconcileEvidence {
  readonly runId: string;
  readonly launchId: string;
  readonly exitEvidence: {
    readonly kind: 'process-tree';
    readonly reference: string;
    readonly observedAt: string;
  } | null;
  readonly processTreeExited: boolean | null;
  readonly eventsPersisted: boolean | null;
  readonly artifactManifest: {
    readonly recomputable: boolean;
    readonly artifactCount: number;
    readonly digest: string;
  } | null;
  readonly inputsConsumed: boolean | null;
  readonly subtasksSettled: boolean | null;
  readonly cancelRequested: boolean;
  readonly since: string;
}

/** 转人工裁定事项：供控制面生成 A1 决定包——事项、证据引用、只能裁定终态、不能据此恢复会话。 */
export interface HumanReconcileDecision {
  readonly subject: string;
  readonly evidenceRefs: string[];
  readonly requiredOutcome: 'FAILED' | 'CANCELLED' | 'RESUME_NOT_ALLOWED';
  readonly reason: string;
}

/** 对账裁定：automatic 为 true 时直接结清（missing 恒为空）；否则记 UNKNOWN，附缺口与人工事项。 */
export type ReconcileVerdict =
  | {
    readonly settle: 'FAILED' | 'CANCELLED';
    readonly automatic: true;
    readonly auditCode: 'RUN_EXPIRED_LAUNCH_RECONCILED';
    readonly redispatch: 'none';
    readonly missing: [];
  }
  | {
    readonly settle: 'UNKNOWN';
    readonly automatic: false;
    readonly auditCode: 'RUN_EXPIRED_LAUNCH_RECONCILED';
    readonly redispatch: 'none';
    readonly missing: ReconcileGap[];
    readonly humanDecision: HumanReconcileDecision;
  };

/** 对账专用错误：断言失败（如状态不是 UNKNOWN）时抛出，code 供上游按码处置。 */
export class ReconcileError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

/** 结清与转人工共用的审计码。 */
const AUDIT_CODE: 'RUN_EXPIRED_LAUNCH_RECONCILED' = 'RUN_EXPIRED_LAUNCH_RECONCILED';

/** 逐项核对六项结算判据：未知（null）或为假都记缺口；工件清单为 null 或不可复算都记
 *  ARTIFACT_MANIFEST_NOT_RECOMPUTABLE；顺序按 ReconcileGap 枚举顺序。 */
export function collectReconcileGaps(evidence: ReconcileEvidence): ReconcileGap[] {
  const gaps: ReconcileGap[] = [];
  if (evidence.exitEvidence === null) gaps.push('EXIT_EVIDENCE_MISSING');
  if (evidence.processTreeExited !== true) gaps.push('PROCESS_TREE_NOT_EXITED');
  if (evidence.eventsPersisted !== true) gaps.push('EVENTS_NOT_PERSISTED');
  if (evidence.artifactManifest === null || !evidence.artifactManifest.recomputable) {
    gaps.push('ARTIFACT_MANIFEST_NOT_RECOMPUTABLE');
  }
  if (evidence.inputsConsumed !== true) gaps.push('INPUTS_NOT_CONSUMED');
  if (evidence.subtasksSettled !== true) gaps.push('SUBTASKS_UNSETTLED');
  return gaps;
}

/** 整理证据原文引用：非空的退出证据 reference 与工件清单 digest 原样列出（非 run:<runId>/ 形式），
 *  缺失或为空串的跳过；纯整理，不校验格式。 */
export function evidenceRefOf(evidence: ReconcileEvidence): string[] {
  const refs: string[] = [];
  if (evidence.exitEvidence !== null && evidence.exitEvidence.reference.length > 0) {
    refs.push(evidence.exitEvidence.reference);
  }
  if (evidence.artifactManifest !== null && evidence.artifactManifest.digest.length > 0) {
    refs.push(evidence.artifactManifest.digest);
  }
  return refs;
}

/** 未知 Run 对账：缺口为空 → 自动结清（cancelRequested 为 true 结 CANCELLED，否则 FAILED，
 *  不自动重派）；否则 → UNKNOWN + 缺口清单 + A1 人工裁定事项（requiredOutcome 只给终态，
 *  reason 写明全部缺口并声明不得据此恢复会话）。 */
export function reconcileUnknownRun(evidence: ReconcileEvidence): ReconcileVerdict {
  const missing = collectReconcileGaps(evidence);
  if (missing.length === 0) {
    return {
      settle: evidence.cancelRequested ? 'CANCELLED' : 'FAILED',
      automatic: true,
      auditCode: AUDIT_CODE,
      redispatch: 'none',
      missing: [],
    };
  }
  const reason = [
    'UNKNOWN 结局证据不足，缺口：',
    missing.join('、'),
    '；只能裁定终态（FAILED/CANCELLED），不得据此恢复会话。',
  ].join('');
  return {
    settle: 'UNKNOWN',
    automatic: false,
    auditCode: AUDIT_CODE,
    redispatch: 'none',
    missing,
    humanDecision: {
      subject: `run:${evidence.runId}/launch:${evidence.launchId}`,
      evidenceRefs: evidenceRefOf(evidence),
      requiredOutcome: evidence.cancelRequested ? 'CANCELLED' : 'FAILED',
      reason,
    },
  };
}

/** 断言当前状态可对账：只有 UNKNOWN 可以；其他状态抛 ReconcileError，code 为
 *  RECONCILE_NOT_UNKNOWN。 */
export function assertReconcilable(state: RunState): void {
  if (state !== 'UNKNOWN') {
    throw new ReconcileError('RECONCILE_NOT_UNKNOWN', `只有 UNKNOWN 可对账，当前状态为 ${state}`);
  }
}

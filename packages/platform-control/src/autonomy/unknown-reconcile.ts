/** UNKNOWN 对账：把 runtime 的对账内核接到控制面的证据端口与动作端口上的薄胶水。
 *  本文件只做「逐项取证据 → 交内核判定 → 按 automatic 结清或记缺口 → 审计」；
 *  判定、缺口码与审计码全部以内核为准，不重复实现判据。模块不提供任何重派入口：
 *  内核判定里的 redispatch 恒为 'none'，本文件也没有 dispatch/retry 类端口或函数。 */
import {
  collectReconcileGaps,
  reconcileUnknownRun as reconcileVerdictOf,
  type ReconcileEvidence,
  type ReconcileGap,
  type ReconcileVerdict,
} from '@ec-clinical/platform-runtime';

/** 待对账的 UNKNOWN Run：归属与请求取消事实、证据窗口起点、调用方期望的修订号（随 run 原样传给动作端口）。
 *  expectedRevision 可选：给了就在结清前与当前快照比对，不一致即不结清；不给则不做过期比对。 */
export interface UnknownRunForReconcile {
  runId: string;
  launchId: string;
  cancelRequested: boolean;
  since: string;
  expectedRevision?: number;
}

/** 证据端口：六项结算判据各一个读取口；未知（null）按缺口处理，端口抛错也按未知处理。 */
export interface ReconcileEvidencePorts {
  exitEvidence(launchId: string): ReconcileEvidence['exitEvidence'];
  processTreeExited(launchId: string): boolean | null;
  eventsPersisted(runId: string): boolean | null;
  artifactManifest(runId: string): ReconcileEvidence['artifactManifest'];
  inputsConsumed(runId: string): boolean | null;
  subtasksSettled(runId: string): boolean | null;
}

/** 自动结清的判定：只有证据齐全时内核才会给出，settle 为 FAILED 或 CANCELLED。 */
export type AutomaticReconcileVerdict = Extract<ReconcileVerdict, { automatic: true }>;

/** 结清尝试的结局：SETTLED 表示 Run 已离开未对账状态；REFUSED 表示迁移被拒、状态未变。 */
export type SettleOutcome = 'SETTLED' | 'REFUSED';

/** 结清被拒时记入缺口审计的固定原因码。 */
export const SETTLE_REFUSED = 'SETTLE_REFUSED';

/** 一次对账的结局：outcome 是结果本身；reason 只在结清被拒时给出；staleRevision 标记拒因是修订过期。 */
export interface ReconcileOutcome {
  outcome: 'SETTLED' | 'UNKNOWN';
  reason?: typeof SETTLE_REFUSED;
  staleRevision?: true;
}

/** 动作端口：自动结清、记缺口与审计；三者都由调用方注入，本文件不直接碰存储。 */
export interface ReconcileActionPorts {
  /** 结清一个 UNKNOWN Run：成功时记已对账、把判定交给 audit 端口并返回 SETTLED；迁移被拒时
   *  不写已结清审计，返回 REFUSED。只有 UNKNOWN 可结清，其余状态抛错。 */
  settle(run: UnknownRunForReconcile, verdict: AutomaticReconcileVerdict): SettleOutcome;
  /** 记缺口；refusal 非空时是结清被拒的原因码，随缺口一起落库。一次对账只调一次，即只写一条
   *  RUN_RECONCILE_UNKNOWN 审计。 */
  noteGaps(run: UnknownRunForReconcile, gaps: readonly ReconcileGap[], refusal?: string): void;
  /** 读该 Run 当前快照的 revision；Run 不存在或读不到时返回 null（按过期处理）。 */
  currentRevision(runId: string): number | null;
  audit(event: unknown): void;
}

/** 对账审计事件：结清与转未知各一条，缺口与重派事实随判定走（redispatch 恒为 none）。 */
export interface UnknownReconcileAuditEvent {
  type: 'RUN_RECONCILED' | 'RUN_RECONCILE_UNKNOWN';
  runId: string;
  launchId: string;
  settle: 'FAILED' | 'CANCELLED' | 'UNKNOWN';
  automatic: boolean;
  missing: readonly ReconcileGap[];
  redispatch: 'none';
  since: string;
  /** 内核审计码，随判定原样带出。 */
  auditCode?: 'RUN_EXPIRED_LAUNCH_RECONCILED';
  /** 结清被拒的原因码。 */
  refusal?: string;
}

/** 取一项证据：端口抛错或返回 undefined 都按 null（未知）处理，不把异常带出去影响其余证据。 */
const readEvidence = <T>(read: () => T | null | undefined): T | null => {
  try {
    const value = read();
    return value === undefined ? null : value;
  } catch {
    return null;
  }
};

/** 逐项取六项证据；每项独立读取，任一项失败只让它自己变成 null（未知），不中断其余项。 */
export function collectReconcileEvidence(
  ports: ReconcileEvidencePorts,
  run: UnknownRunForReconcile,
): ReconcileEvidence {
  return {
    runId: run.runId,
    launchId: run.launchId,
    exitEvidence: readEvidence(() => ports.exitEvidence(run.launchId)),
    processTreeExited: readEvidence(() => ports.processTreeExited(run.launchId)),
    eventsPersisted: readEvidence(() => ports.eventsPersisted(run.runId)),
    artifactManifest: readEvidence(() => ports.artifactManifest(run.runId)),
    inputsConsumed: readEvidence(() => ports.inputsConsumed(run.runId)),
    subtasksSettled: readEvidence(() => ports.subtasksSettled(run.runId)),
    cancelRequested: run.cancelRequested,
    since: run.since,
  };
}

/** 入参带了期望修订号且与当前快照不一致即视为过期；没带期望修订号时不做比对，恒为 false。
 *  读不到当前 revision（Run 已不在或读口失败）按过期处理。 */
const isStaleRevision = (ports: ReconcileActionPorts, run: UnknownRunForReconcile): boolean => {
  if (run.expectedRevision === undefined) return false;
  let current: number | null;
  try {
    current = ports.currentRevision(run.runId);
  } catch {
    current = null;
  }
  return current !== run.expectedRevision;
};

/** 对账一个 UNKNOWN Run：证据交内核；automatic 为真时先比修订号，过期则零写入直接返回带
 *  staleRevision 的 SETTLE_REFUSED 结果；未过期才 settle，结清成功返回 'SETTLED'（已结清审计由
 *  settle 端口在迁移成功后写入），被拒则记一条带 refusal 的缺口审计并返回 'UNKNOWN'。
 *  证据不足时只记一条缺口审计（即唯一一条 RUN_RECONCILE_UNKNOWN）并返回 'UNKNOWN'。
 *  全程没有任何重派动作。 */
export function reconcileUnknownRun(
  ports: ReconcileEvidencePorts & ReconcileActionPorts,
  run: UnknownRunForReconcile,
): ReconcileOutcome {
  const evidence = collectReconcileEvidence(ports, run);
  const verdict = reconcileVerdictOf(evidence);
  if (!verdict.automatic) {
    ports.noteGaps(run, collectReconcileGaps(evidence));
    return { outcome: 'UNKNOWN' };
  }
  if (isStaleRevision(ports, run)) {
    return { outcome: 'UNKNOWN', reason: SETTLE_REFUSED, staleRevision: true };
  }
  if (ports.settle(run, verdict) !== 'SETTLED') {
    ports.noteGaps(run, collectReconcileGaps(evidence), SETTLE_REFUSED);
    return { outcome: 'UNKNOWN', reason: SETTLE_REFUSED };
  }
  return { outcome: 'SETTLED' };
}

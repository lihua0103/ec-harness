/** ENG-08 升级回归门禁 + 回退演练：应用新版本进入 ACTIVE/默认指针前，必须有与目标发布摘要相同的
 *  回归通过记录，以及 30 天内、目标版本可回退的演练记录；缺一即拒并给稳定错误码
 *  APP_UPGRADE_GATE_BLOCKED。本模块只做判定与内存台账，不读时钟（now 由调用方给），
 *  审计由调用方注入的事件回调写出，台账持久化留给启动层。 */
import { PlatformError } from '../registry.js';

/** 一次回归运行记录：验证了哪个发布摘要、是否通过。 */
export interface RegressionRunRecord {
  runId: string;
  appId: string;
  /** 被回归验证的应用版本（升级目标版本）。 */
  appVersion: string;
  /** 被回归验证的发布摘要；必须与目标版本登记摘要一致。 */
  releaseDigest: string;
  passed: boolean;
  executedAt: string;
}

/** 一次回退演练记录：从哪个版本演练回退到哪个版本、是否通过、证据在哪。 */
export interface RollbackDrillRecord {
  drillId: string;
  appId: string;
  /** 演练起点版本（即准备升级到的新版本）。 */
  appVersion: string;
  /** 演练验证可回退到的版本。 */
  rollbackTarget: string;
  passed: boolean;
  /** 证据位置；没有证据的演练不算数。 */
  evidenceRef: string;
  executedAt: string;
}

/** 升级门禁的唯一拒绝码：回归或缺回退演练任一不满足。 */
export const UPGRADE_GATE_BLOCKED_CODE = 'APP_UPGRADE_GATE_BLOCKED';

/** 回退演练的有效期：判定时刻往前 30 天内。 */
export const ROLLBACK_DRILL_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = ROLLBACK_DRILL_WINDOW_DAYS * DAY_MS;

/** 门禁失败项：属于哪道门、原因标识与可选摘要。 */
export interface UpgradeGateFailure {
  gateId: 'regression' | 'rollback-drill';
  reason:
    | 'REGRESSION_RUN_MISSING'
    | 'REGRESSION_RUN_NOT_PASSED'
    | 'ROLLBACK_DRILL_MISSING'
    | 'ROLLBACK_DRILL_STALE'
    | 'ROLLBACK_DRILL_NOT_PASSED'
    | 'ROLLBACK_TARGET_UNREACHABLE';
  detail?: string;
}

/** 判定结论：passed=true 时 failures 为空、无 code；否则 code 固定为 APP_UPGRADE_GATE_BLOCKED。 */
export interface UpgradeGateDecision {
  passed: boolean;
  code?: string;
  failures: UpgradeGateFailure[];
}

/** 判定入参：目标版本与其发布摘要、两类记录、判定时刻。 */
export interface UpgradeGateInput {
  appId: string;
  fromVersion: string;
  toVersion: string;
  /** 目标版本登记时的 releaseDigest；回归记录必须与之相同。 */
  releaseDigest: string;
  regression: { runs: readonly RegressionRunRecord[] };
  rollbackDrill: { records: readonly RollbackDrillRecord[] };
  /** 判定时刻（ISO 时间）；本模块不读系统时钟。 */
  now: string;
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

/** 判定时刻是否在 30 天有效期内；未来时间与超窗都算超期。 */
const withinDrillWindow = (executedAt: string, now: string): boolean => {
  const age = Date.parse(now) - Date.parse(executedAt);
  return Number.isFinite(age) && age >= 0 && age <= WINDOW_MS;
};

/** 判定回归与回退演练两类证据：回归看同 releaseDigest 的通过记录，演练看 30 天内、可回退到
 *  fromVersion 的通过记录。纯函数，不写库、不读时钟；入参形状不合法抛 UPGRADE_GATE_RECORD_INVALID。 */
export function decideUpgradeGate(input: UpgradeGateInput): UpgradeGateDecision {
  if (!nonEmpty(input.appId) || !nonEmpty(input.fromVersion) || !nonEmpty(input.toVersion)
    || !nonEmpty(input.releaseDigest) || !nonEmpty(input.now) || !Number.isFinite(Date.parse(input.now))) {
    throw new PlatformError('UPGRADE_GATE_RECORD_INVALID', 'appId/fromVersion/toVersion/releaseDigest/now');
  }
  if (!Array.isArray(input.regression?.runs) || !Array.isArray(input.rollbackDrill?.records)) {
    throw new PlatformError('UPGRADE_GATE_RECORD_INVALID', 'regression.runs / rollbackDrill.records');
  }
  const failures: UpgradeGateFailure[] = [];
  const targetRuns = input.regression.runs.filter(
    (run) => run.appId === input.appId && run.appVersion === input.toVersion,
  );
  const matchedRuns = targetRuns.filter((run) => run.releaseDigest === input.releaseDigest);
  if (matchedRuns.length === 0) {
    failures.push(targetRuns.length === 0
      ? { gateId: 'regression', reason: 'REGRESSION_RUN_MISSING', detail: `${input.appId}@${input.toVersion}` }
      : { gateId: 'regression', reason: 'REGRESSION_RUN_NOT_PASSED', detail: '没有与目标 releaseDigest 相同的回归记录' });
  } else if (!matchedRuns.some((run) => run.passed)) {
    failures.push({ gateId: 'regression', reason: 'REGRESSION_RUN_NOT_PASSED', detail: `${input.appId}@${input.toVersion}` });
  }
  const targetDrills = input.rollbackDrill.records.filter(
    (drill) => drill.appId === input.appId && drill.appVersion === input.toVersion,
  );
  if (targetDrills.length === 0) {
    failures.push({ gateId: 'rollback-drill', reason: 'ROLLBACK_DRILL_MISSING', detail: `${input.appId}@${input.toVersion}` });
  } else {
    const freshDrills = targetDrills.filter((drill) => withinDrillWindow(drill.executedAt, input.now));
    if (freshDrills.length === 0) {
      failures.push({ gateId: 'rollback-drill', reason: 'ROLLBACK_DRILL_STALE', detail: `超过 ${ROLLBACK_DRILL_WINDOW_DAYS} 天` });
    } else if (!freshDrills.some((drill) => drill.rollbackTarget === input.fromVersion)) {
      failures.push({ gateId: 'rollback-drill', reason: 'ROLLBACK_TARGET_UNREACHABLE', detail: `目标回退版本 ${input.fromVersion}` });
    } else if (!freshDrills.some((drill) => drill.rollbackTarget === input.fromVersion && drill.passed)) {
      failures.push({ gateId: 'rollback-drill', reason: 'ROLLBACK_DRILL_NOT_PASSED', detail: `${input.appId}@${input.toVersion}` });
    }
  }
  return failures.length === 0 ? { passed: true, failures } : { passed: false, code: UPGRADE_GATE_BLOCKED_CODE, failures };
}

/** 审计事件回调：由启动层注入，本模块只调用不落库。 */
export type UpgradeGateAuditSink = (action: string, target: string, details: Record<string, unknown>) => void;

/** 把判定结论转成硬门禁：通过时无副作用；被拒时抛稳定错误码 APP_UPGRADE_GATE_BLOCKED，
 *  消息带全部未过项，供调用方在不写指针/不放行时如实失败。 */
export function assertUpgradeGatePassed(decision: UpgradeGateDecision): void {
  if (decision.passed) return;
  throw new PlatformError('APP_UPGRADE_GATE_BLOCKED', decision.failures.map((item) => `${item.gateId}:${item.reason}`).join(', '));
}

/** 记录登记与查询的公开方法面；同 ID 重复登记以首见为准（幂等）。 */
export interface UpgradeGateLedger {
  recordRegressionRun(record: RegressionRunRecord): RegressionRunRecord;
  recordRollbackDrill(record: RollbackDrillRecord): RollbackDrillRecord;
  listRegressionRuns(appId?: string, appVersion?: string): RegressionRunRecord[];
  listRollbackDrills(appId?: string, appVersion?: string): RollbackDrillRecord[];
}

/** 创建内存台账：所有写入口先校验，非法记录抛 UPGRADE_GATE_RECORD_INVALID，零写入；成功后写审计。 */
export function createUpgradeGateLedger(audit?: UpgradeGateAuditSink): UpgradeGateLedger {
  const runs = new Map<string, RegressionRunRecord>();
  const drills = new Map<string, RollbackDrillRecord>();
  const cloneRun = (record: RegressionRunRecord): RegressionRunRecord => ({ ...record });
  const cloneDrill = (record: RollbackDrillRecord): RollbackDrillRecord => ({ ...record });
  const validTime = (value: unknown): value is string => nonEmpty(value) && Number.isFinite(Date.parse(value));
  return {
    recordRegressionRun(record) {
      if (!nonEmpty(record.runId) || !nonEmpty(record.appId) || !nonEmpty(record.appVersion)
        || !nonEmpty(record.releaseDigest)) {
        throw new PlatformError('UPGRADE_GATE_RECORD_INVALID', 'runId/appId/appVersion/releaseDigest');
      }
      if (typeof record.passed !== 'boolean') throw new PlatformError('UPGRADE_GATE_RECORD_INVALID', 'passed');
      if (!validTime(record.executedAt)) throw new PlatformError('UPGRADE_GATE_RECORD_INVALID', 'executedAt');
      const existing = runs.get(record.runId);
      if (existing !== undefined) return cloneRun(existing);
      runs.set(record.runId, cloneRun(record));
      audit?.('APP_REGRESSION_RUN_RECORDED', `${record.appId}@${record.appVersion}`, {
        runId: record.runId,
        releaseDigest: record.releaseDigest,
        passed: record.passed,
        executedAt: record.executedAt,
      });
      return cloneRun(record);
    },
    recordRollbackDrill(record) {
      if (!nonEmpty(record.drillId) || !nonEmpty(record.appId) || !nonEmpty(record.appVersion)
        || !nonEmpty(record.rollbackTarget) || !nonEmpty(record.evidenceRef)) {
        throw new PlatformError('UPGRADE_GATE_RECORD_INVALID', 'drillId/appId/appVersion/rollbackTarget/evidenceRef');
      }
      if (typeof record.passed !== 'boolean') throw new PlatformError('UPGRADE_GATE_RECORD_INVALID', 'passed');
      if (!validTime(record.executedAt)) throw new PlatformError('UPGRADE_GATE_RECORD_INVALID', 'executedAt');
      const existing = drills.get(record.drillId);
      if (existing !== undefined) return cloneDrill(existing);
      drills.set(record.drillId, cloneDrill(record));
      audit?.('APP_ROLLBACK_DRILL_RECORDED', `${record.appId}@${record.appVersion}`, {
        drillId: record.drillId,
        rollbackTarget: record.rollbackTarget,
        passed: record.passed,
        evidenceRef: record.evidenceRef,
        executedAt: record.executedAt,
      });
      return cloneDrill(record);
    },
    listRegressionRuns(appId, appVersion) {
      return [...runs.values()]
        .filter((record) => (appId === undefined || record.appId === appId)
          && (appVersion === undefined || record.appVersion === appVersion))
        .sort((left, right) => left.executedAt.localeCompare(right.executedAt) || left.runId.localeCompare(right.runId))
        .map(cloneRun);
    },
    listRollbackDrills(appId, appVersion) {
      return [...drills.values()]
        .filter((record) => (appId === undefined || record.appId === appId)
          && (appVersion === undefined || record.appVersion === appVersion))
        .sort((left, right) => left.executedAt.localeCompare(right.executedAt) || left.drillId.localeCompare(right.drillId))
        .map(cloneDrill);
    },
  };
}

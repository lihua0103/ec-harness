/** REL-05：控制面接线紧急封禁（复用 platform-runtime 的 release-ban 效力判定）。
 *
 *  封禁登记后，派发与读取立即按 `releaseActionEffect` / `decideRequest` 阻断，并写审计；
 *  常规回滚不进入本登记表（它只切换新 Work 的默认指针）。本模块只在内存登记当前进程的封禁，
 *  重启后的封禁事实应由部署的发布台账重建——这里不把内存表伪装成持久事实。 */
import {
  decideRequest,
  releaseActionEffect,
  type BannedStepEvidence,
  type BannedStepVerdict,
  type BanLevel,
  type RequestKind,
  type RequestVerdict,
} from '@ec-clinical/platform-runtime';

export interface EmergencyBanInput {
  appId: string;
  appVersion: string;
  level: BanLevel;
  reason: string;
  actor: string;
  at: string;
}

export interface EmergencyBanRecord extends EmergencyBanInput {
  blocked: readonly RequestKind[];
  safetyCancellation: boolean;
}

/** 封禁登记与判定：key 为 `appId@version`；`*` 版本表示该应用全版本。 */
export class EmergencyBanRegistry {
  private readonly bans = new Map<string, EmergencyBanRecord>();

  constructor(private readonly audit?: (record: EmergencyBanRecord) => void) {}

  ban(input: EmergencyBanInput): EmergencyBanRecord {
    if (typeof input.appId !== 'string' || !input.appId.trim()) throw new Error('EMERGENCY_BAN_APP_REQUIRED');
    if (typeof input.appVersion !== 'string' || !input.appVersion.trim()) throw new Error('EMERGENCY_BAN_VERSION_REQUIRED');
    if (typeof input.reason !== 'string' || !input.reason.trim()) throw new Error('EMERGENCY_BAN_REASON_REQUIRED');
    if (input.level !== 'normal' && input.level !== 'safety') throw new Error('EMERGENCY_BAN_LEVEL_INVALID');
    const effect = releaseActionEffect({ kind: 'emergency-ban', level: input.level });
    const record: EmergencyBanRecord = {
      ...input,
      blocked: [...effect.blocked],
      safetyCancellation: effect.safetyCancellation,
    };
    this.bans.set(`${input.appId}@${input.appVersion}`, record);
    this.audit?.(record);
    return record;
  }

  list(): EmergencyBanRecord[] {
    return [...this.bans.values()];
  }

  /** 某应用某版本的请求裁定：命中精确版本或全版本封禁才判受影响；未封禁一律放行。 */
  verdict(appId: string, appVersion: string, kind: RequestKind): RequestVerdict {
    const record = this.bans.get(`${appId}@${appVersion}`) ?? this.bans.get(`${appId}@*`);
    if (record === undefined) return 'ALLOWED';
    const effect = releaseActionEffect({ kind: 'emergency-ban', level: record.level });
    return decideRequest(effect, { kind, affected: true });
  }

  blocked(appId: string, appVersion: string, kind: RequestKind): boolean {
    return this.verdict(appId, appVersion, kind) === 'BLOCKED_FROZEN_FOR_AUDIT';
  }
}

/** REL-05：在途封禁步骤的收口记录（封存于控制面：证据 + 结论 + 谁在何时收口）。
 *  verdict 为 UNKNOWN 即证据不足、禁止重派——封禁仍在，派发入口继续阻断。 */
export interface BannedStepSettle {
  runId: string;
  appId: string;
  appVersion: string;
  verdict: BannedStepVerdict;
  evidence: BannedStepEvidence;
  settledBy: string;
  settledAt: string;
}

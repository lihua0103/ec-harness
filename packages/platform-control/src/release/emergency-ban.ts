/** REL-05：控制面接线紧急封禁（复用 platform-runtime 的 release-ban 效力判定）。
 *
 *  封禁登记后，派发与读取立即按 `releaseActionEffect` / `decideRequest` 阻断，并写审计；
 *  常规回滚不进入本登记表（它只切换新 Work 的默认指针）。
 *  R3/r1（E301-306）：registry 可注入权威读（`emergency-ban-authority` 的 audit_events
 *  持久事实源）。注入后判定/清单一律走权威读、禁回退内存 Map，新写必须先持久成功才返回
 *  （不内存先行；持久事实源是唯一事实，不再写内存 Map）。未注入权威读时保持既有独立用法：
 *  本模块只在内存登记当前进程的封禁，重启后的封禁事实应由部署的发布台账重建——
 *  这里不把内存表伪装成持久事实。 */
import {
  decideRequest,
  releaseActionEffect,
  type BannedStepEvidence,
  type BannedStepVerdict,
  type BanLevel,
  type RequestKind,
  type RequestVerdict,
} from '@ec-clinical/platform-runtime';
import type { EmergencyBanAuthorityFact, EmergencyBanAuthorityReader } from './emergency-ban-authority.js';
import { selectEffectiveBanFact } from './emergency-ban-authority.js';
import { PlatformError } from '../registry.js';

/** 权威读故障固定异码（单出处；emergency-ban-service 复导出供既有调用点）。 */
export const EMERGENCY_BAN_AUTHORITY_UNAVAILABLE = 'APP_RELEASE_BAN_AUTHORITY_UNAVAILABLE';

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

/** 新写选项：注入权威读后必须提供 persist，先持久成功才返回（不写内存）。 */
export interface EmergencyBanWriteOptions {
  /** 持久化钩子：在受信 store 的同步事务内把封禁写入 audit_events 持久事实源
   *  （`emergencyBanRegisterInTransaction`）。抛错即登记失败（不返回）；
   *  持久审计行由此钩子写入，registry 不再重复触发 audit 回调。 */
  persist: (record: EmergencyBanRecord) => void;
}

/** 封禁登记与判定：key 为 `appId@version`；`*` 版本表示该应用全版本。 */
export class EmergencyBanRegistry {
  private readonly bans = new Map<string, EmergencyBanRecord>();

  /** audit：独立用法（未注入权威读）的审计回调。authority：注入后判定只走权威读。 */
  constructor(
    private readonly audit?: (record: EmergencyBanRecord) => void,
    private readonly authority?: EmergencyBanAuthorityReader,
  ) {}

  ban(input: EmergencyBanInput, options?: EmergencyBanWriteOptions): EmergencyBanRecord {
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
    if (this.authority !== undefined) {
      // 注入权威读后禁回退：新写必须先持久成功（audit_events 事实源），不写内存 Map；
      // 持久审计行由 persist 钩子在事务内写入，这里不再重复 audit 回调。
      if (options?.persist === undefined) throw new Error('EMERGENCY_BAN_PERSIST_REQUIRED');
      options.persist(record);
      return record;
    }
    // 独立用法：审计写成功才登记内存（审计失败不得留下已生效的内存登记，不内存先行）。
    this.audit?.(record);
    this.bans.set(`${input.appId}@${input.appVersion}`, record);
    return record;
  }

  /** 封禁清单：注入权威读后只读 audit_events 持久事实（不回退内存、不缓存）；权威读取/格式/
   *  checkpoint 失败映射固定异码 APP_RELEASE_BAN_AUTHORITY_UNAVAILABLE，WRITER_LEASE_LOST 原码透传。 */
  list(): EmergencyBanRecord[] {
    if (this.authority !== undefined) {
      let facts: readonly EmergencyBanAuthorityFact[];
      try {
        facts = this.authority.banFacts();
      } catch (error) {
        if (error instanceof PlatformError && error.code === 'WRITER_LEASE_LOST') throw error;
        throw new PlatformError(EMERGENCY_BAN_AUTHORITY_UNAVAILABLE, 'list');
      }
      return facts.map((fact) => ({
        appId: fact.appId,
        appVersion: fact.appVersion,
        level: fact.level,
        reason: fact.reason,
        actor: fact.actor,
        at: fact.at,
        blocked: [...fact.blocked],
        safetyCancellation: fact.safetyCancellation,
      }));
    }
    return [...this.bans.values()];
  }

  /** 某应用某版本的请求裁定：命中精确版本或全版本封禁才判受影响；未封禁一律放行。
   *  注入权威读后按 audit_events 持久事实源判定（safety>normal，同级精确优先通配），不回退内存 Map。 */
  verdict(appId: string, appVersion: string, kind: RequestKind): RequestVerdict {
    if (typeof appId !== 'string' || appId.trim() === '' || typeof appVersion !== 'string' || appVersion.trim() === '') {
      throw new Error('EMERGENCY_BAN_AUTHORITY_INPUT_INVALID');
    }
    if (this.authority !== undefined) {
      const fact = this.authority.banFactOf(appId, appVersion);
      if (fact === undefined) return 'ALLOWED';
      const effect = releaseActionEffect({ kind: 'emergency-ban', level: fact.level });
      return decideRequest(effect, { kind, affected: true });
    }
    const record = selectEffectiveBanFact(
      this.bans.get(`${appId}@${appVersion}`),
      this.bans.get(`${appId}@*`),
    );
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

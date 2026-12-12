/** R04 / KNW-25 / I18-02：跨区屏障（cross-region barrier）纯函数内核。
 *
 *  只做判定，不 import 服务、存储、网络：
 *  - 每个获准跨区域条目指定一个权利决定域；源方撤回、目标本地授权变化与最终消费
 *    都必须在该域按同一策略版本串行提交（BarrierEvent.seq 即决定域内的串行序号）；
 *  - 目标授权未接入该串行顺序即关闭该路径；目标未证明持权即拒读；
 *  - 撤回检查失效（权威水位不可知）或广播延迟（权威水位领先于本地日志）时立即拒读；
 *  - 撤回先提交：撤回之后的消费返回零正文且不得外发；
 *  - 消费先提交：保留受影响记录并召回，撤回之后仍发生的消费按违规证据列出；
 *  - 每个判定带 decisionDomain / policyVersion / headSeq，同一份日志与请求能还原出同一个决定。
 */

/** 跨区条目：权利决定域、策略版本与目标侧授权事实的静态登记。 */
export interface CrossRegionEntry {
  entryId: string;
  sourceRegion: string;
  targetRegion: string;
  /** 权利决定域：源撤回、目标授权变化与消费都在此域内串行提交。 */
  decisionDomain: string;
  policyVersion: number;
  approved: boolean;
  targetHoldsRight: boolean;
  targetJoinedDecisionOrder: boolean;
  /** 未声明时默认禁止外发；只有显式 true 才允许外发。 */
  outboundApproved?: boolean;
}

/** 决定域串行台账的事件类型：源检查、撤回提交、目标授权变化、消费提交、广播送达。 */
export type BarrierEventType =
  | 'SOURCE_CHECKED'
  | 'REVOCATION_COMMITTED'
  | 'TARGET_AUTH_CHANGED'
  | 'CONSUMPTION_COMMITTED'
  | 'BROADCAST_DELIVERED';

/** 决定域内的一条串行事件：seq 从 1 起严格递增，at 为非递减的 ISO 时间。 */
export interface BarrierEvent {
  seq: number;
  at: string;
  type: BarrierEventType;
  region?: string;
  /** 仅 TARGET_AUTH_CHANGED 携带：目标在本次授权变化后是否仍持权。 */
  holdsRight?: boolean;
}

/** 拒绝码：每个码对应一种失败关闭的拒读原因；拒绝一律零正文且禁止外发。 */
export type BarrierDenyCode =
  | 'LOG_INVALID'
  | 'NOT_APPROVED'
  | 'PATH_CLOSED'
  | 'TARGET_NO_RIGHT'
  | 'POLICY_VERSION_MISMATCH'
  | 'CHECK_UNAVAILABLE'
  | 'SYNC_WATERMARK_UNTRUSTED'
  | 'REVOCATION_COMMITTED_FIRST';

/** 消费判定结论：放行时正文是否允许、外发是否允许；拒绝时两者恒为 false。
 *  decisionDomain / policyVersion / headSeq 使同一份日志与请求可还原同一个决定：
 *  policyVersion 一律取条目登记的策略版本；headSeq 取本地日志最大 seq（日志不合法时为 null）。 */
export type ConsumptionVerdict =
  | {
      ok: true;
      code: 'SERVE';
      bodyAllowed: true;
      outboundAllowed: boolean;
      decisionDomain: string;
      policyVersion: number;
      headSeq: number;
    }
  | {
      ok: false;
      code: BarrierDenyCode;
      bodyAllowed: false;
      outboundAllowed: false;
      decisionDomain: string;
      policyVersion: number;
      headSeq: number | null;
    };

/** 反序影响面：消费先提交时先前的消费提交列入 toRecall（保留受影响记录并召回）；
 *  撤回之后仍发生的消费提交列入 afterRevocation（违规证据）。 */
export interface ConsumptionImpact {
  revocationSeq: number | null;
  toRecall: readonly number[];
  afterRevocation: readonly number[];
}

/** 深冻结返回对象，保证判定结论不可被调用方原地改写。 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

/** 校验日志合法性：seq 必须从 1 起严格递增，at 必须可解析且非递减。 */
function logIsValid(log: readonly BarrierEvent[]): boolean {
  let previousMs = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < log.length; index += 1) {
    const event = log[index];
    if (event.seq !== index + 1) return false;
    const atMs = Date.parse(event.at);
    if (Number.isNaN(atMs) || atMs < previousMs) return false;
    previousMs = atMs;
  }
  return true;
}

/** 取本地日志的最大 seq；空日志的水位为 0。 */
function maxSeqOf(log: readonly BarrierEvent[]): number {
  let max = 0;
  for (const event of log) if (event.seq > max) max = event.seq;
  return max;
}

/** 取日志中最近一次目标授权变化；没有时为 null。 */
function latestAuthChange(log: readonly BarrierEvent[]): BarrierEvent | null {
  for (let index = log.length - 1; index >= 0; index -= 1) {
    if (log[index].type === 'TARGET_AUTH_CHANGED') return log[index];
  }
  return null;
}

/** 统一构造拒绝结论：零正文、禁止外发，携带决定域还原字段。 */
function deny(entry: CrossRegionEntry, code: BarrierDenyCode, headSeq: number | null): ConsumptionVerdict {
  return deepFreeze({
    ok: false,
    code,
    bodyAllowed: false,
    outboundAllowed: false,
    decisionDomain: entry.decisionDomain,
    policyVersion: entry.policyVersion,
    headSeq,
  });
}

/** 跨区消费判定请求：条目登记、本地台账、消费时刻、请求侧策略版本与权威水位。 */
export interface CrossRegionConsumptionRequest {
  entry: CrossRegionEntry;
  log: readonly BarrierEvent[];
  at: string;
  policyVersion: number;
  authorityHeadSeq: number | null;
}

/** 判定一次跨区域消费是否放行。
 *
 *  判定顺序（前面不过就不进后面）：日志合法 → 条目获批 → 目标已接入决定域串行顺序
 *  → 目标持权（登记为真且最近一次授权变化未失权）→ 策略版本一致 → 撤回检查可用
 *  → 同步水位可信 → 无撤回提交。任何一步命中即返回该步的拒绝码（零正文、禁止外发）；
 *  全部通过才 SERVE，且外发只在条目显式 outboundApproved 时允许。
 *
 *  @param input.entry 跨区条目登记。
 *  @param input.log 决定域串行台账（本地已收到的部分）。
 *  @param input.at 本次消费请求的提交时刻（请求身份的一部分，参与决定可还原）。
 *  @param input.policyVersion 请求侧策略版本，须与条目登记一致。
 *  @param input.authorityHeadSeq 权威端决定域水位；null 表示撤回检查失效。
 *  @returns 放行或带稳定拒绝码的结论。不抛异常。 */
export function decideCrossRegionConsumption(input: CrossRegionConsumptionRequest): ConsumptionVerdict {
  const { entry, log, policyVersion, authorityHeadSeq } = input;
  // ① 台账不合法即无法还原权利决定，失败关闭。
  if (!logIsValid(log)) return deny(entry, 'LOG_INVALID', null);
  const headSeq = maxSeqOf(log);
  // ② 授权三闸：未获批、目标未接入串行顺序、目标未持权（含最近一次授权变化失权）。
  if (!entry.approved) return deny(entry, 'NOT_APPROVED', headSeq);
  if (!entry.targetJoinedDecisionOrder) return deny(entry, 'PATH_CLOSED', headSeq);
  const latestAuth = latestAuthChange(log);
  if (!entry.targetHoldsRight || latestAuth?.holdsRight === false) {
    return deny(entry, 'TARGET_NO_RIGHT', headSeq);
  }
  // ③ 策略版本必须与条目登记一致，否则该路径不按当前策略裁决。
  if (policyVersion !== entry.policyVersion) return deny(entry, 'POLICY_VERSION_MISMATCH', headSeq);
  // ④ 撤回检查失效或广播延迟（权威水位领先本地）时立即拒读。
  if (authorityHeadSeq === null) return deny(entry, 'CHECK_UNAVAILABLE', headSeq);
  if (authorityHeadSeq > headSeq) return deny(entry, 'SYNC_WATERMARK_UNTRUSTED', headSeq);
  // ⑤ 撤回先提交：撤回之后的一切消费零正文、零外发。
  if (log.some((event) => event.type === 'REVOCATION_COMMITTED')) {
    return deny(entry, 'REVOCATION_COMMITTED_FIRST', headSeq);
  }
  // ⑥ 放行：正文允许；外发只在条目显式批准时允许，否则禁止。
  return deepFreeze({
    ok: true,
    code: 'SERVE',
    bodyAllowed: true,
    outboundAllowed: entry.outboundApproved === true,
    decisionDomain: entry.decisionDomain,
    policyVersion: entry.policyVersion,
    headSeq,
  });
}

/** 由决定域台账计算反序影响面（消费先提交时的召回与违规清单）。
 *  revocationSeq 取第一条撤回提交的序号；本函数不做日志合法性校验，
 *  调用方应先用 decideCrossRegionConsumption 确认日志合法。
 *  @param log 决定域串行台账。
 *  @returns 撤回序号、须召回的消费序号、撤回后仍发生的消费序号（违规证据）。 */
export function consumptionImpactOf(log: readonly BarrierEvent[]): ConsumptionImpact {
  let revocationSeq: number | null = null;
  for (const event of log) {
    if (event.type === 'REVOCATION_COMMITTED') {
      revocationSeq = event.seq;
      break;
    }
  }
  const toRecall: number[] = [];
  const afterRevocation: number[] = [];
  for (const event of log) {
    if (event.type !== 'CONSUMPTION_COMMITTED') continue;
    if (revocationSeq !== null && event.seq < revocationSeq) toRecall.push(event.seq);
    if (revocationSeq !== null && event.seq > revocationSeq) afterRevocation.push(event.seq);
  }
  return deepFreeze({ revocationSeq, toRecall, afterRevocation });
}

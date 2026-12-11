/** 决策等待接线的小工具：待决原因码、待决错误的构造与识别，以及「门因缺人工批准被拒 → 幂等开一个
 *  A1 决定包」的判定。纯函数：不持服务、不碰存储、不读系统时钟；开包动作由调用方以回调注入。 */
import { PlatformError } from '../registry.js';

/** 待决原因码：该 Run 已有未决决定包，派发前必须等人裁决。 */
export const RUN_DECISION_PENDING = 'RUN_DECISION_PENDING';

/** 待决原因码：本次写操作要等决定包裁决后才生效（发布批准 / 默认发布）。 */
export const DECISION_PACKAGE_PENDING = 'DECISION_PACKAGE_PENDING';

/** 决策门缺人工批准时的拒绝码：只有它触发自动开包，其余拒绝照旧向上抛。 */
export const HUMAN_APPROVAL_REQUIRED = 'AUTONOMY_HUMAN_APPROVAL_REQUIRED';

/** 待决消息的挂起时长（毫秒）：到期前不重复派发，也不消耗重试预算。 */
export const DECISION_PARK_MS = 15_000;

/** 抽检挂起时的 outbox 挂起原因码。 */
export const SPOT_CHECK_HOLD_REASON = 'SPOT_CHECK_HOLD';

/** 全局停止挡下派发时的原因码：必须与内核 / 解除重启的取值逐字一致（解除时按它重新武装）。 */
export const GLOBAL_STOP_DISPATCH_BLOCKED = 'GLOBAL_STOP_DISPATCH_BLOCKED';

/** 包号在待决错误正文里的标记；控制面 PlatformError 不带附加字段，故写进正文。 */
const PACKAGE_TAG = 'packageId=';

/** 错误对象上的字符串 code（不要求是控制面错误类，内核错误也走这里）。只读。 */
export const codeOfError = (error: unknown): string | null => {
  if (!(error instanceof Error)) return null;
  const code = (error as Error & { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
};

/** 构造待决错误：code 为两个待决码之一，正文固定带 packageId 标记。 */
export const pendingDecisionError = (
  code: typeof RUN_DECISION_PENDING | typeof DECISION_PACKAGE_PENDING,
  packageId: string,
): PlatformError => new PlatformError(code, `${PACKAGE_TAG}${packageId}`);

/** 从待决错误里取包号：先认附加字段 packageId，再认正文里的 packageId= 标记；取不到返回 null。 */
export const packageIdOfError = (error: unknown): string | null => {
  if (!(error instanceof Error)) return null;
  const attached = (error as Error & { packageId?: unknown }).packageId;
  if (typeof attached === 'string' && attached !== '') return attached;
  const match = new RegExp(`${PACKAGE_TAG}([^\\s,;]+)`).exec(error.message);
  return match === null ? null : match[1] ?? null;
};

/** 开包请求：被拒动作的归属与主题；发布类动作没有 Run，由调用方给稳定的占位归属。 */
export interface DecisionOpenRequest {
  runId: string;
  workId?: string | null;
  scenarioId: string;
  /** 被拒绝的动作名，写进正方证据。 */
  action: string;
  /** 一句话主题。 */
  subject: string;
}

/** 交给开包回调的完整请求：拒绝原因与依据文本取门错误正文，没有正文时退回动作名。 */
export interface DecisionOpenCommand extends DecisionOpenRequest {
  reason: string;
  basis: string;
}

/** 门被拒 → 开包的判定：不是缺人工批准就返回 null（调用方照旧抛原错误）；是则调开包回调，
 *  返回新开或复用的包号。开包回调自身的失败原样向上抛，不吞。 */
export function openPackageForRejection(
  error: unknown,
  request: DecisionOpenRequest,
  open: (command: DecisionOpenCommand) => { package: { packageId: string } },
): string | null {
  if (codeOfError(error) !== HUMAN_APPROVAL_REQUIRED) return null;
  const detail = error instanceof Error && error.message.trim() !== '' ? error.message : request.action;
  return open({ ...request, reason: detail, basis: detail }).package.packageId;
}

/** 发布类动作没有 Run：以 app@version 合成稳定的包归属，保证同一发布被拒只开一个包。 */
export const releaseDecisionRunId = (appId: string, appVersion: string): string => `release:${appId}@${appVersion}`;

/** 绑定命令端口的错误映射（bind-attempt）：把「同步绑定核心抛出的错误」按三值 BindAttempt
 *  落定——服务不可达类（错误码或 socket/undici 网络码）折算 unavailable 重试；绑定拒绝码以
 *  RUN_KNOWLEDGE_BINDING_ 开头的原样透传，其余折算通用码按 invalid 失败关闭。纯函数：不判
 *  策略、不碰存储、不读时钟。 */
import { PlatformError } from '../registry.js';
import type { BindAttempt } from './bind-knowledge-handler.js';

/** 服务不可达的判定码：控制面知识面与绑定面共用的两个 UNAVAILABLE 码（知识访问面未装配、
 *  绑定器未装配）。命中即按服务不可用重试，不触碰 Run 终态。 */
const UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'KNOWLEDGE_SERVICE_UNAVAILABLE',
  'KNOWLEDGE_BIND_SERVICE_UNAVAILABLE',
  'RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE',
]);

/** socket/undici 层的网络失败码：连接被拒、重置、域名解析不了与超时；undici 客户端错误以
 *  UND_ERR_ 前缀整族归入不可达。 */
const NETWORK_CODES: ReadonlySet<string> = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT']);

/** 用途：取错误的稳定码文本；控制面 PlatformError 与带 code 字段的错误取码，其余空串。
 *  参数：error 为捕获到的任意抛出值。
 *  返回：错误码文本（可能为空串）。 */
const codeOf = (error: unknown): string => {
  if (error instanceof PlatformError) return error.code;
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : '';
};

/** 用途：把绑定核心抛出的错误映射成一次绑定尝试的落点。
 *  参数：error 为绑定器或冻结校验抛出的任意错误。
 *  返回：unavailable（命令重试）或 invalid（失败关闭；拒绝码透传，无码折算通用码）。 */
export function bindAttemptOf(error: unknown): BindAttempt {
  // HTTP fetch 的网络故障在 cause，服务端的短错误码则可能在 message。重试记录只留稳定码。
  const code = codeOf(error) || codeOf((error as { cause?: unknown } | null)?.cause);
  if (error instanceof Error && (UNAVAILABLE_CODES.has(error.message)
      || /^KNOWLEDGE_HTTP_STATUS_(?:408|429|5[0-9]{2})$/.test(error.message))) {
    return { kind: 'unavailable', detail: error.message };
  }
  if (UNAVAILABLE_CODES.has(code) || NETWORK_CODES.has(code) || code.startsWith('UND_ERR_')) {
    return { kind: 'unavailable', detail: code.slice(0, 100) };
  }
  if (code.startsWith('RUN_KNOWLEDGE_BINDING_')) return { kind: 'invalid', code };
  return { kind: 'invalid', code: 'RUN_KNOWLEDGE_BINDING_INVALID' };
}

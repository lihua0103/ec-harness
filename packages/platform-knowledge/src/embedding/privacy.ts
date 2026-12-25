/** 隐私硬门禁（KNOWLEDGE-UPGRADE-PLAN-20261221 D1 / 产品-2 / 医统-2）：
 *  embedding/rerank 外呼前置硬门禁。默认仅允许 loopback（127.0.0.1/localhost/::1）与
 *  RFC1918 私网段（10/8、172.16/12、192.168/16）；任何非本地端点必须同时显式声明
 *  `allowExternal: true` 与非空 `privacyApprovalRef`（数据分级审批引用），缺一拒绝。
 *  失败关闭：端点非法/审批缺失一律拒绝启用与调用，不静默放行；
 *  外部通道还必须在调用面配脱敏钩子（未脱敏文本禁止出域，见 http-provider 的调用期复检）。
 *  说明：本门禁按端点字面主机判定；部署层须保证本地主机名不指向公网地址（DNS 重绑定不在本门禁射程）。 */

export type PrivacyScope = 'loopback' | 'private' | 'external';

export type PrivacyGateInput = {
  endpoint: string;
  allowExternal?: boolean;
  privacyApprovalRef?: string;
};

export type PrivacyGateResult =
  | { allowed: true; scope: PrivacyScope; hostname: string }
  | { allowed: false; scope: PrivacyScope; code: 'PRIVACY_ENDPOINT_INVALID' | 'PRIVACY_EXTERNAL_NOT_ALLOWED' | 'PRIVACY_APPROVAL_REF_MISSING'; reason: string };

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function isPrivateIpv4(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  const octets = match.slice(1).map((o) => Number(o));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  const [a, b] = octets;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** 端点字面主机分类：loopback / private（RFC1918）/ external。非法 URL/协议 → external + 非法码。 */
export function classifyEndpoint(endpoint: string): { scope: PrivacyScope; hostname: string } {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return { scope: 'external', hostname: '' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { scope: 'external', hostname: '' };
  const hostname = parsed.hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(hostname) || hostname === '[::1]') return { scope: 'loopback', hostname };
  if (isPrivateIpv4(hostname) || hostname.endsWith('.local')) return { scope: 'private', hostname };
  return { scope: 'external', hostname };
}

/** 启用/调用前统一门禁：external 必须 allowExternal===true 且 privacyApprovalRef 非空（去空白）。 */
export function checkPrivacyGate(input: PrivacyGateInput): PrivacyGateResult {
  const { scope, hostname } = classifyEndpoint(input.endpoint);
  if (scope === 'external') {
    if (!input.endpoint || hostname === '') {
      return { allowed: false, scope, code: 'PRIVACY_ENDPOINT_INVALID', reason: `端点不是合法 http(s) URL：${JSON.stringify(input.endpoint)}` };
    }
    if (input.allowExternal !== true) {
      return {
        allowed: false,
        scope,
        code: 'PRIVACY_EXTERNAL_NOT_ALLOWED',
        reason: `端点 ${hostname} 不在 loopback/私网白名单且未显式声明 allowExternal:true（D1：默认本地/私有，禁云 API 传知识正文）`,
      };
    }
    const ref = input.privacyApprovalRef;
    if (typeof ref !== 'string' || ref.trim() === '') {
      return {
        allowed: false,
        scope,
        code: 'PRIVACY_APPROVAL_REF_MISSING',
        reason: '外部通道必须携带非空 privacyApprovalRef（脱敏+数据分级审批引用），缺失/为空一律拒绝',
      };
    }
    return { allowed: true, scope, hostname };
  }
  return { allowed: true, scope, hostname };
}

/** 脱敏钩子最小接口：外部通道调用前对每条文本生效（提供方实现具体脱敏策略，如 deid-service）。 */
export type SanitizeTextHook = (text: string) => string;

/** 外部通道调用前置：门禁通过且必须装配脱敏钩子；本地/私网通道不强制（正文不出域）。 */
export function checkPrivacyForCall(
  input: PrivacyGateInput & { sanitize?: SanitizeTextHook },
): { allowed: true } | { allowed: false; code: 'PRIVACY_ENDPOINT_INVALID' | 'PRIVACY_EXTERNAL_NOT_ALLOWED' | 'PRIVACY_APPROVAL_REF_MISSING' | 'PRIVACY_SANITIZE_HOOK_MISSING'; reason: string } {
  const gate = checkPrivacyGate(input);
  if (!gate.allowed) return gate;
  if (gate.scope === 'external' && typeof input.sanitize !== 'function') {
    return {
      allowed: false,
      code: 'PRIVACY_SANITIZE_HOOK_MISSING',
      reason: '外部通道必须在调用面配置脱敏钩子（未脱敏文本禁止出域）；本地/私网通道无此要求',
    };
  }
  return { allowed: true };
}

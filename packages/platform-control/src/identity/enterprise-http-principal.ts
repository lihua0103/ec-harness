/** HTTP 鉴权只使用验签后的单个受信平台角色。roles 缺省不能进入旧 operator 的全权兼容路径。 */
import { resolveIdentityAuthenticator } from '@ec-clinical/platform-identity';
import { isPlatformRole } from '../dev-accounts.js';
import { AuthorizationError, type KnowledgeDeploymentScope, type Principal } from '../policy.js';
import type { ResolvedEnterpriseIdentity } from './enterprise-identity-config.js';

export function enterpriseHttpPrincipal(enterprise: ResolvedEnterpriseIdentity, scope?: KnowledgeDeploymentScope) {
  const { runtime, idp } = enterprise;
  const checkIssuer = () => {
    // 密钥定时整体替换。启动时和每次同步验签前均核对最新密钥所属签发方。
    const keys = runtime.verifier?.trustedKeys;
    if (runtime.mode !== 'enterprise' || !keys?.length || keys.some(key => !idp.issuerAllowlist.includes(key.issuer))) {
      throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED');
    }
  };
  checkIssuer();
  const { authenticate } = resolveIdentityAuthenticator(runtime);
  return (request: Parameters<typeof authenticate>[0]): Principal => {
    checkIssuer();
    const { actorId, kind, orgId, roles } = authenticate(request);
    if (kind !== 'operator' || !orgId || roles?.length !== 1 || !isPlatformRole(roles[0])) {
      throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED');
    }
    // 断言不携带地区。只有受信部署声明了与验签机构一致的区域时才能补入。
    if (scope?.mode === 'enterprise' && scope.orgId && scope.orgId !== orgId) {
      throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED');
    }
    const region = scope?.mode === 'enterprise' && scope.orgId === orgId ? scope.region : undefined;
    return { actorId, kind, orgId, role: roles[0], ...(region ? { region } : {}) };
  };
}

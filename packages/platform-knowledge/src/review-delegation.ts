/** 审核请求只接收宿主安装的签发端口。复用 IDN-06，与知识服务验签器共用签名字段。 */
import { createHash } from 'node:crypto';
import type { HttpKnowledgeAccessOptions } from './access.js';
import type { KnowledgeServicePresentation, KnowledgeServiceServerOptions } from './http.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import { identifier, type KnowledgeContext } from './schema.js';

type VerifiedRequest = Parameters<NonNullable<KnowledgeServiceServerOptions['verifyServiceSignature']>>[0];
type ReviewCredential = Readonly<{ token: string; signature: string }>;
export const REVIEW_PURPOSES = Object.freeze({
  '/review/candidates': 'knowledge.review.read',
  '/review/candidates/accept': 'knowledge.review.accept',
  '/review/candidates/detail': 'knowledge.review.detail',
  '/review/candidates/state': 'knowledge.review.state',
  // KG5 r1 AC3：候选隔离/恢复与候选状态处置同一显式映射——purpose 字符串不扩大，仅扩登记键；
  // 未登记路径在 reviewHeaders 走 denied()，不存在「普通 token 静默复用」。
  '/review/candidates/hold': 'knowledge.review.state',
});
export type ReviewPath = keyof typeof REVIEW_PURPOSES;
export const isReviewPath = (path: string): path is ReviewPath => Object.hasOwn(REVIEW_PURPOSES, path);

export interface KnowledgeReviewDelegation {
  /** 签发器独立绑定知识服务源，禁止仅根据请求或部署 JSON 选择凭据接收方。 */
  readonly origin: string;
  readonly subjectService: string;
  readonly keyId: string;
  readonly audience: string;
  /** 安装方核对授权，按实际操作者取得独立凭据并签名。scope 供签发方查权限，不增加协议字段。 */
  sign(
    request: Omit<VerifiedRequest, 'signature'>,
    scope: Readonly<{
      orgId: string; region: string; projectId: string; pluginId: string;
      knowledgeId?: string; revision?: number;
    }>,
  ): ReviewCredential | Promise<ReviewCredential>;
}

/** hosted CLI 与受信预加载程序都从同一个 /access 子路径导入。启动后不保留可查询的签发器。 */
let pending: KnowledgeReviewDelegation | undefined;
let consumed = false;
export function installKnowledgeReviewDelegation(installed: KnowledgeReviewDelegation): void {
  if (consumed || pending || typeof installed?.sign !== 'function')
    throw new Error('KNOWLEDGE_CONFIG_INVALID:reviewDelegation');
  pending = installed;
}

export function takeKnowledgeReviewDelegation(): KnowledgeReviewDelegation | undefined {
  const installed = pending;
  pending = undefined;
  consumed = true;
  return installed;
}

const denied = () => new Error('KNOWLEDGE_SERVICE_PRESENTATION_DENIED');
const headerToken = (value: unknown): value is string => typeof value === 'string' && /^[!-~]+$/.test(value);

/** 对实际发送的同一份 UTF-8 正文签名。签发器异常、凭据或输入异常均不回显。 */
export async function reviewHeaders(
  url: URL, path: ReviewPath, principal: KnowledgePrincipal | undefined, body: string,
  credentials: HttpKnowledgeAccessOptions,
): Promise<Record<string, string>> {
  try {
    const issuer = credentials.reviewDelegation;
    if (!issuer || principal?.kind !== 'operator' || issuer.origin !== url.origin ||
        url.username || url.password || !(url.protocol === 'https:' ||
          (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))) throw denied();
    const { actorId, kind, orgId, region } = principal;
    const raw = JSON.parse(body) as {
      context: KnowledgeContext; projectId?: string; candidateId?: string; expectedRevision?: number;
      knowledgeId?: string; revision?: number; expectedVersion?: number; held?: boolean;
    };
    const { projectId, pluginId } = raw.context;
    identifier(actorId);
    identifier(orgId);
    identifier(region);
    identifier(projectId);
    identifier(pluginId);
    if (raw.context.orgId !== orgId || raw.context.region !== region ||
        (path === '/review/candidates' && raw.projectId !== projectId)) throw denied();
    const { subjectService, audience, keyId } = issuer;
    if (![subjectService, audience, keyId].every(headerToken)) throw denied();
    const purpose = REVIEW_PURPOSES[path];
    const detail = path === '/review/candidates/detail';
    if (detail) {
      identifier(raw.candidateId);
      if (typeof raw.expectedRevision !== 'number' || !Number.isSafeInteger(raw.expectedRevision) ||
          raw.expectedRevision < 1) throw denied();
    }
    // KG5 r1 AC3：隔离/恢复命令的签发面校验——主体/租户逐字一致已在上方核对，这里只核对
    // 命令标识（knowledgeId/revision/held/expectedVersion）形状，语义与 held 行版本并发由权威服务裁决。
    const hold = path === '/review/candidates/hold';
    if (hold) {
      identifier(raw.knowledgeId);
      if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 1) throw denied();
      if (typeof raw.expectedVersion !== 'number' || !Number.isSafeInteger(raw.expectedVersion) ||
          raw.expectedVersion < 0) throw denied();
      if (typeof raw.held !== 'boolean') throw denied();
    }
    const now = Date.now();
    const presentation = JSON.stringify({
      subjectService, audience, keyId, purposes: [purpose],
      notBefore: new Date(now).toISOString(), notAfter: new Date(now + 60_000).toISOString(),
      delegation: { subject: actorId, kind, projectId },
    } satisfies KnowledgeServicePresentation);
    const { token, signature } = await issuer.sign(Object.freeze({
      presentation, purpose, method: 'POST', path, bodySha256: createHash('sha256').update(body).digest('hex'),
      actorId, kind,
    }), Object.freeze({
      orgId, region, projectId, pluginId,
      ...(detail ? { knowledgeId: raw.candidateId, revision: raw.expectedRevision } : {}),
      ...(hold ? { knowledgeId: raw.knowledgeId, revision: raw.revision } : {}),
    }));
    if (!headerToken(token) || !headerToken(signature) ||
        [credentials.token, credentials.serviceToken, credentials.validatorToken].includes(token)) throw denied();
    return {
      authorization: 'Bearer ' + token,
      'x-dsh-service-presentation': presentation,
      'x-dsh-purpose': purpose,
      'x-dsh-service-signature': signature,
    };
  } catch {
    throw denied();
  }
}

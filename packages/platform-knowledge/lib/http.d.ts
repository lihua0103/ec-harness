/** L1 权威服务 HTTP 面（§1/§3：不同客户端经认证访问同一权威服务）。
 *  行为合同（§5）：请求主体、租户和区域来自验证过的身份连接（authenticator），不来自请求体；
 *  普通授权读取不加人工审批；越权与不存在对无权限方不可区分（404 掩蔽）；
 *  错误日志只记代码与路径，不记录查询词或正文。 */
import { type IncomingMessage, type Server } from 'node:http';
import type { KnowledgeService } from './service.js';
import type { KnowledgePrincipal } from './identity-scope.js';
export type KnowledgeAuthenticator = (request: IncomingMessage) => KnowledgePrincipal | Promise<KnowledgePrincipal>;
/** 默认身份适配：部署通道验证连接后转发主体断言（x-dsh-subject/org/region）。
 *  token 校验通道本身；主体断言的强度由控制面（上游认证方）负责——合同见 ADR-0004。 */
export declare function headerIdentityAuthenticator(options?: {
    token?: string;
}): KnowledgeAuthenticator;
/** 服务间凭据条目（DSH-006）：token → 固定主体的封闭映射。主体种类/身份完全来自此配置，
 *  连接转发头与请求体一律不参与——绝不信任客户端自报的 kind/actor/org。 */
export interface KnowledgeServiceCredential {
    token: string;
    principal: KnowledgePrincipal;
}
/** 服务间路由 authenticator（DSH-006/007）：Bearer token 精确匹配封闭凭据集，命中即返回
 *  配置的固定 principal；缺失/未命中一律 KNOWLEDGE_AUTH_REQUIRED（不泄露失败细节）。
 *  与 headerIdentityAuthenticator 分通道使用：员工通道 token 与服务凭据必须不同值
 *  （resolveHttpConfig 启动时强制），否则普通 token 会进入服务专属路由。 */
export declare function credentialAuthenticator(credentials: readonly KnowledgeServiceCredential[]): KnowledgeAuthenticator;
export declare function knowledgeErrorStatus(code: string): number;
export interface KnowledgeServiceServerOptions {
    service: KnowledgeService;
    authenticator: KnowledgeAuthenticator;
    /** 服务间路由（/binding/*、/snapshot/resolve、发布写操作）的独立凭据。
     *  配置后这些路由只接受服务身份，员工/模型入口的 token 不再可用（D05 §2.3 分权）。
     *  未配置 = 本地开发模式：服务路由回落到同一 authenticator（D05 §4 的显式开发态）。 */
    serviceAuthenticator?: KnowledgeAuthenticator;
    /** /snapshot/resolve 的只读文件口是否可用。缺省：仅在未配置 serviceAuthenticator（开发态）时开启；
     *  企业态默认关闭——鉴权或绑定失败绝不回落到本地文件快照。 */
    allowLocalSnapshot?: boolean;
    /** 请求体上限（字节）。默认 1MB。 */
    maxBodyBytes?: number;
    /** /templates/register 专用的放宽上限（字节）：母本工作簿经 base64 上行，默认 32MB。
     *  只放宽该路由，其余路由仍受 maxBodyBytes 约束。 */
    templateMaxBodyBytes?: number;
    /** IDN-06：服务凭据通道的验签信任配置。配置后，服务间路由必须携带可验证的服务凭据表现
     *  （`x-dsh-service-presentation` JSON + `x-dsh-purpose`），按受众/用途/有效期/委托逐个核对；
     *  未配置 = 开发态，仍只靠 serviceAuthenticator（与既有行为一致）。 */
    serviceTrust?: KnowledgeServiceTrust;
    /** 可选验签器：生产接线可注入 identity 包的 verifyServicePresentation；缺省用本文件内
     *  shape 相同的同语义内核（知识包不依赖 identity 包）。 */
    servicePresentationVerifier?: KnowledgeServicePresentationVerifier;
}
/** 服务调用方身份表现：签名已由上游网关校验，本层只核对声明内容（IDN-06）。 */
export interface KnowledgeServicePresentation {
    subjectService: string;
    audience: string;
    keyId: string;
    purposes: readonly string[];
    notBefore: string;
    notAfter: string;
    delegation: {
        subject: string;
        kind: 'operator' | 'service';
        projectId?: string;
    } | null;
}
/** 本服务接受的信任配置：可信上游、期望受众、可服务的用途。 */
export interface KnowledgeServiceTrust {
    trustedUpstreams: readonly string[];
    audience: string;
    acceptedPurposes: readonly string[];
}
/** 验签器签名面：与 identity 的 verifyServicePresentation 同形，便于直接注入。 */
export type KnowledgeServicePresentationVerifier = (input: {
    presentation: KnowledgeServicePresentation;
    trust: KnowledgeServiceTrust;
    request: {
        purpose: string;
        at: string;
    };
}) => {
    accepted: boolean;
    code?: string;
};
export declare function verifyKnowledgeServicePresentation(input: {
    presentation: KnowledgeServicePresentation;
    trust: KnowledgeServiceTrust;
    request: {
        purpose: string;
        at: string;
    };
}): {
    accepted: boolean;
    code?: string;
};
/** 服务间路由：绑定/回执/发布写操作。员工/模型入口不得挂这些路径（D05 §2.3）。
 *  导出给 HTTP 客户端（HttpKnowledgeAccess）做凭据路由：这些路径使用服务凭据而非员工 token。 */
export declare const SERVICE_ROUTES: ReadonlySet<string>;
export declare function createKnowledgeServiceServer(options: KnowledgeServiceServerOptions): Server;

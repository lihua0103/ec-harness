/** L1 权威服务 HTTP 面（§1/§3：不同客户端经认证访问同一权威服务）。
 *  行为合同（§5）：请求主体、租户和区域来自验证过的身份连接（authenticator），不来自请求体；
 *  普通授权读取不加人工审批；越权与不存在对无权限方不可区分（404 掩蔽）；
 *  错误日志只记代码与路径，不记录查询词或正文。 */
import { type IncomingMessage, type Server } from 'node:http';
import type { KnowledgeService } from './service.js';
import type { KnowledgePrincipal } from './identity-scope.js';
import { type KnowledgeContext } from './schema.js';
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
/** 服务端从连接身份派生学习上下文的租户（orgId/region），拒绝请求体越权携带。
 *  EL-08/CR02：学习面岗位只依服务端来源核实——请求体自报 roleId/roleVersion 一律先与
 *  resolveTrustedLearningRole 的受信值核对；未配置核实来源或无法核实（含受信版本缺省）即
 *  KNOWLEDGE_SCOPE_ESCALATION（记录即拒绝，不采信自报、不硬编码 authorized）；核实一致或
 *  受信来源单独给出岗位时按服务端值盖章，正常可信写入不受影响。
 *  G6/CR06：受信值按「已认证主体 + 请求 runId」逐请求从同一实例权威 Run 登记解析。
 *  G10（CR03）：同时传请求项目 projectId（请求上下文）供登记核验运行授权事实；
 *  runId 仅作查找键，不授权。 */
export declare function contextFrom(principal: KnowledgePrincipal, body: Record<string, unknown>, options?: Pick<KnowledgeServiceServerOptions, 'resolveTrustedLearningRole'>): KnowledgeContext;
export type KnowledgeHttpSecurity = Pick<KnowledgeServiceServerOptions, 'authenticator' | 'serviceAuthenticator' | 'serviceTrust' | 'verifyServiceSignature' | 'servicePresentationVerifier' | 'serviceDecisionSink'>;
export interface KnowledgeServiceServerOptions {
    service: KnowledgeService;
    authenticator: KnowledgeAuthenticator;
    /** 服务间路由（/binding/*、/snapshot/resolve、发布写操作）的独立凭据。
     *  配置后这些路由只接受服务身份，员工/模型入口的 token 不再可用（D05 §2.3 分权）。
     *  未配置 = 本地开发模式：服务路由回落到同一 authenticator（D05 §4 的显式开发态）。 */
    serviceAuthenticator?: KnowledgeAuthenticator;
    /** EL-08/CR02：学习面受信岗位来源（仅受信宿主代码装配，非请求体）。请求自报 role 必须与其
     *  核对一致才写入上下文；未配置或返回无法核实的形状时自报岗位一律 KNOWLEDGE_SCOPE_ESCALATION。
     *  G7（CR-G2）：请求类型补齐 runId——与 retrieval/learning-role-resolver.LearningRoleRequest
     *  及 contextFrom/决策证据路由实际传入的请求 run（body.runId/sourceRunId/input.sourceRunId，
     *  可能缺省）一致；runId 只是权威 Run 登记查找键，不是授权本身。
     *  G17（CR03）：补齐请求声明的临床岗位 role/roleVersion——只与运行授权事实逐项比对，
     *  绝不作为岗位来源或填充；operator 是主体种类不是临床岗位。 */
    resolveTrustedLearningRole?: (request: Readonly<{
        actorId: string;
        kind: NonNullable<KnowledgePrincipal['kind']>;
        orgId: string;
        region: string;
        projectId?: string;
        role?: string;
        roleVersion?: string;
        runId?: string;
    }>) => {
        roleId: string;
        roleVersion?: string;
        projectId?: string;
    } | null | undefined;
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
    /** 生产服务通道必须由安装代码验证签名，覆盖原始表现、用途、HTTP 方法、路径、请求体摘要和认证主体。
     * 不接受仅凭签名头存在的断言。验签失败、异常、异步结果均拒绝。 */
    verifyServiceSignature?: (input: Readonly<{
        presentation: string;
        signature: string;
        purpose: string;
        path: string;
        method: 'POST';
        bodySha256: string;
        actorId: string;
        kind: NonNullable<KnowledgePrincipal['kind']>;
    }>) => boolean;
    /** 可选验签器：生产接线可注入 identity 包的 verifyServicePresentation；缺省用本文件内
     *  shape 相同的同语义内核（知识包不依赖 identity 包）。 */
    servicePresentationVerifier?: KnowledgeServicePresentationVerifier;
    /** IDN-04：服务间调用的授权决策记录口。每次带凭据表现的调用（接受与拒绝）都以同一决策号
     *  回调一次；部署据此把知识侧审计与控制面审计对到同一次判定。 */
    serviceDecisionSink?: (decision: KnowledgeServiceDecisionRecord) => void;
}
/** IDN-04 的知识侧授权决策记录：决策号与控制面同公式，两侧可对账。 */
export interface KnowledgeServiceDecisionRecord {
    decisionId: string;
    accepted: boolean;
    subjectService: string;
    purpose: string;
    at: string;
    code?: string;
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
/** IDN-04：授权决策号。与控制面 identity/service-presentation 的 serviceCallDecisionIdOf 同一
 *  公式（主体服务、受众、用途、时刻、委托主体/种类/项目，排序后逐行 sha256），两侧同值。
 *  纯函数，不读时钟。 */
export declare function knowledgeServiceDecisionIdOf(input: {
    presentation: KnowledgeServicePresentation;
    request: {
        purpose: string;
        at: string;
    };
}): string;
/** 服务间路由的验签前置：配置 serviceTrust 后调用方必须带可核对的服务凭据表现；
 *  返回 undefined 表示放行，否则返回拒绝码（HTTP 403）。两条路都把决策记录交给
 *  serviceDecisionSink（IDN-04），使知识侧审计带上与控制面相同的授权决策号。 */
export declare function servicePresentationDenial(options: KnowledgeServiceServerOptions, request: IncomingMessage, at: string): {
    denial?: string;
    decisionId?: string;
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
/** 控制面只读回查与模板注册路由（operator/service 专用）：凭据认证器始终参与，
 *  header-only 认证器只在非生产环境参与。导出给 HTTP 客户端做凭据路由。 */
export declare const CONTROL_READ_ROUTES: ReadonlySet<string>;
export declare const SERVICE_ROUTES: ReadonlySet<string>;
/** 生产启动在打开数据库之前执行。既有通道令牌仍然是前置条件，不能替代身份验证。 */
export declare function installedHttpSecurity(config: {
    token?: string;
    enforceReleasePolicy?: boolean;
    releasePolicy?: unknown;
}, installed?: KnowledgeHttpSecurity, credentialChannel?: KnowledgeAuthenticator): KnowledgeHttpSecurity;
export declare function createKnowledgeServiceServer(options: KnowledgeServiceServerOptions): Server;

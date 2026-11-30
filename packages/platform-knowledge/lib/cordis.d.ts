/** Platform adapter: installed once as its own Cordis bundle, independent of any business plugin.
 *  M1-01：工具参数只能收窄查询；插件身份/租户/区域/允许项目来自部署装配方声明的可信范围，
 *  未声明范围的插件调用一律失败关闭（KNOWLEDGE_SCOPE_UNAVAILABLE），不回落到模型自报身份。 */
import type { Context } from '@deepseek-ai/cordis';
import { KnowledgeService } from './service.js';
import type { SafetyChecker } from './safety.js';
import { type KnowledgeScopeDeclaration } from './scope.js';
import { type KnowledgeConsumeConfig } from './consume.js';
export declare const name = "ec-platform-knowledge";
export declare const inject: string[];
declare module '@deepseek-ai/cordis' {
    interface Context {
        clinicalKnowledge: KnowledgeService;
        /** Installed code only; absence disables experience writes, not ordinary task tools. */
        clinicalKnowledgeSafetyChecker: SafetyChecker;
    }
}
export interface KnowledgeServiceCredentialConfig {
    /** Bearer 凭据值；支持 `env:VAR` 引用环境变量（DSH-007：实际密钥只在启动解析结果中，不写配置、不进日志）。 */
    token: string;
    /** 凭据映射的固定主体标识；客户端自报的 kind/actor/org 一律不采信（DSH-006）。 */
    actorId: string;
    /** 固定主体种类（封闭集合）；模型面 agent 不在服务间凭据的合法种类内。 */
    kind: 'operator' | 'service' | 'validator';
    orgId?: string;
    region?: string;
}
export interface ResolvedHttpConfig {
    port: number;
    host?: string;
    token?: string;
    serviceCredentials?: KnowledgeServiceCredentialConfig[];
}
export interface Config {
    /** Absolute, or relative to `DSH_HOME`. Defaults to `platform/knowledge.sqlite`. */
    storePath?: string;
    /** 可信授权范围（按插件）。未列出的插件不可通过工具访问知识服务。 */
    scopes?: KnowledgeScopeDeclaration[];
    /** 语料入口默认前缀；每个 scope 可覆盖。未声明则语料检索整体拒绝。 */
    corpusDocPrefixes?: string[];
    /** L1 权威服务 HTTP 面（可选）：让控制面/工作台经认证访问同一服务实例（§3）。
     *  token 校验通道；主体来自上游认证方转发的 x-dsh-subject 头（合同见 ADR-0004）。
     *  serviceCredentials（DSH-006）：服务间路由（绑定/发布写/回执）的封闭凭据映射，
     *  配置后这些路由只接受映射主体，员工通道 token 不再可用（分权）。
     *  非回环监听必须带 token；无 token 仅显式受控回环开发模式（DSH-007，启动时强制）。 */
    http?: {
        port: number;
        token?: string;
        host?: string;
        serviceCredentials?: KnowledgeServiceCredentialConfig[];
    };
    /** D17 Worker 固定消费（跨 home/机器）：配置后本进程不建/不读本机活库，
     *  知识检索只走中心服务的 R-01 readPinned。未配置 knowledgePluginId = 应用声明不消费知识。 */
    consume?: KnowledgeConsumeConfig;
}
/** DSH-007 启动前解析与校验（在 validateConfig/apply 内强制执行，配置错误拒绝启动）：
 *  - `env:VAR` secretRef 就地解析；env 缺失拒绝。解析值只存在于返回对象，不写回配置、不进日志。
 *  - 非回环监听必须带通道 token；无 token 仅显式受控回环开发模式（缺省绑 127.0.0.1）。
 *  - 服务凭据映射封闭校验：1..N、kind ∈ operator/service/validator、actorId/org/region 非空有界、
 *    解析后 token 不重复、员工通道与服务凭据不同值（通道隔离是"普通 token 不进服务路由"的前提）。
 *  返回解析后的 http 配置段；`config.http` 未配置时返回 undefined。 */
export declare function resolveHttpConfig(config: Config): ResolvedHttpConfig | undefined;
export declare function apply(ctx: Context, config?: Config): void;

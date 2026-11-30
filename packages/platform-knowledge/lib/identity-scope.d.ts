import { type KnowledgeScopeDeclaration } from './scope.js';
/** 主体种类：由部署通道从已验证的身份断言映射，模型/员工不能自报。
 *  - operator：人工/控制面操作者（可签发验证请求、发布/撤回由控制面角色再裁定）
 *  - agent：普通知识智能体/受管 Worker（可提交候选与学习个案，不得签发验证请求、不得激活）
 *  - validator：独立验证执行域的执行实例（唯一可提交回执并触发 CAS 激活的身份）
 *  - service：服务间通道（控制面派发/绑定）；不因服务身份自动获得激活权 */
export type KnowledgePrincipalKind = 'operator' | 'agent' | 'validator' | 'service';
export interface KnowledgePrincipal {
    /** 已验证的主体标识（由平台身份服务派生，不是模型自报）。 */
    actorId: string;
    /** 主体种类（D03/D23 分权依据）；缺省按最小权限 agent 处理。 */
    kind?: KnowledgePrincipalKind;
    /** 组织/区域（可选，来自身份断言）。 */
    orgId?: string;
    region?: string;
    /** 主体被授权的插件集合；模型不能扩大。 */
    pluginIds?: readonly string[];
}
export interface ScopeBinding {
    /** 绑定键：插件身份。 */
    pluginId: string;
    /** 该插件允许的项目集合；与 allProjects 二选一。 */
    projectIds?: readonly string[];
    allProjects?: boolean;
    /** 该插件允许的组织/区域（可空 = 继承 Principal）。 */
    orgId?: string;
    region?: string;
    locale?: string;
    /** 语料入口前缀（可空 = 该插件不可检索语料）。 */
    corpusDocPrefixes?: readonly string[];
}
export interface IdentityScopeConfig {
    schemaVersion: 1;
    bindings: readonly ScopeBinding[];
}
/** 严格解析部署配置：未知字段、重复插件、缺授权来源一律拒绝。 */
export declare function parseIdentityScopeConfig(value: unknown): IdentityScopeConfig;
/** 从可信 Principal 与部署配置派生某个插件的检索范围。
 *  规则：Principal 的 pluginIds 是上限（未授权插件直接拒绝）；
 *  组织/区域来自 Principal（可空 = 不约束）；项目来自绑定声明。
 *  任何越界都显式失败，不做静默补全。 */
export declare function deriveScope(config: IdentityScopeConfig, principal: KnowledgePrincipal, pluginId: string): KnowledgeScopeDeclaration;

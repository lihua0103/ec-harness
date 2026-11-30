/** D17 Worker 固定消费（跨 home/机器）：
 *  知识检索只经中心服务的 R-01 readPinned（按受信 Run 引用，服务端解析固定修订集合）。
 *  本进程不创建、不打开、不读取本机 knowledge.sqlite，也不回落活库 FTS 或客户端自带快照；
 *  绑定缺失/过期/跨 scope/服务不可达一律返回结构化失败（errorDetail.fallback 恒为 'NONE'）。
 *
 *  应用声明不消费知识（配置里没有 knowledgePluginId）时，工具如实返回 applicable:false，
 *  而不是伪装成“查过了”的空结果或报错。绑定由控制面/中心服务生成，本类只读。
 */
import { type KnowledgeAccess } from './access.js';
export declare const CONSUME_MODE: "PINNED_SERVICE";
export interface KnowledgeConsumeConfig {
    /** 中心知识服务 HTTP 面（服务凭据通道）。 */
    baseUrl: string;
    /** 服务凭据 token（中心 authenticator 校验；缺省=无 token 的受控开发态）。 */
    token?: string;
    /** 本应用声明的知识插件身份；缺省=声明不消费知识（declared-none）。 */
    knowledgePluginId?: string;
    /** 受信主体（部署装配方声明，模型参数不可改写）。org/region 必填：绑定按租户校验。 */
    principal: {
        actorId: string;
        orgId: string;
        region: string;
    };
}
export type ConsumeErrorFamily = 'BINDING' | 'AUTH' | 'SCOPE' | 'SERVICE' | 'CONSUME' | 'OTHER';
export interface ConsumeErrorDetail {
    code: string;
    family: ConsumeErrorFamily;
    /** 同一请求重试可能成功（仅服务不可达类）；绑定缺失/过期不重试。 */
    retryable: boolean;
    /** 固定消费绝不回落：恒为 'NONE'，字段存在以便调用方与日志机械核对。 */
    fallback: 'NONE';
    message: string;
}
export interface ConsumeFailure {
    ok: false;
    error: string;
    errorDetail: ConsumeErrorDetail;
}
export interface ConsumeNotApplicable {
    ok: true;
    applicable: false;
    mode: typeof CONSUME_MODE;
    message: string;
}
export interface ConsumeStatus {
    ok: true;
    applicable: boolean;
    mode: typeof CONSUME_MODE;
    knowledgePluginId?: string;
    localStore: 'none';
    bindingSource: 'center:readPinned';
    message?: string;
}
export interface ConsumeSearchParams {
    runId: string;
    /** 只能等于部署声明的 knowledgePluginId（模型不能自报插件身份）。 */
    pluginId?: string;
    projectId?: string;
    scenario?: string;
    edc?: string;
    locale?: string;
    query?: string;
    topic?: string;
    offset?: number;
    limit?: number;
}
export declare function validateConsumeConfig(config: KnowledgeConsumeConfig): void;
export declare function consumeFailure(code: string, message?: string): ConsumeFailure;
/** 固定消费端：只持有中心访问面与受信主体；没有 storePath，也就没有可回落的活库。 */
export declare class PinnedKnowledgeConsumer {
    readonly mode: "PINNED_SERVICE";
    readonly knowledgePluginId?: string;
    private readonly access;
    private readonly principal;
    constructor(config: KnowledgeConsumeConfig, access?: KnowledgeAccess);
    get applicable(): boolean;
    notApplicable(): ConsumeNotApplicable;
    status(): ConsumeStatus;
    /** 活库检索在固定消费模式下不存在：显式拒绝，指向按 Run 读取。 */
    liveSearchRefused(): ConsumeFailure | ConsumeNotApplicable;
    /** 客户端自带快照在固定消费模式下不可信：显式拒绝，只接受服务端按 Run 解析。 */
    localSnapshotRefused(): ConsumeFailure | ConsumeNotApplicable;
    private input;
    /** R-01：按受信 Run 引用读取固定修订集合；失败一律结构化，绝不回落。 */
    searchRun(params: ConsumeSearchParams): Promise<Record<string, unknown> | ConsumeFailure | ConsumeNotApplicable>;
}

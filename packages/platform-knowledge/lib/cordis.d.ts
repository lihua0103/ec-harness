/** Platform adapter: installed once as its own Cordis bundle, independent of any business plugin.
 *  M1-01：工具参数只能收窄查询；插件身份/租户/区域/允许项目来自部署装配方声明的可信范围，
 *  未声明范围的插件调用一律失败关闭（KNOWLEDGE_SCOPE_UNAVAILABLE），不回落到模型自报身份。 */
import type { Context } from '@deepseek-ai/cordis';
import { KnowledgeService, type SearchOptions } from './service.js';
import type { SafetyChecker } from './safety.js';
import { type KnowledgeScopeDeclaration } from './scope.js';
import { type KnowledgeContext } from './schema.js';
import { type KnowledgeHttpSecurity } from './http.js';
import { type KnowledgeConsumeConfig } from './consume.js';
import type { RunBindingResolution } from './binding.js';
import type { NextRoundAuthorityLookup } from './feedback/next-round-authority.js';
import { type ClinicalConsumer, type PinnedCitationAuthority } from './consume-plugin.js';
import { type HybridSearchConfigInput, type EmbeddingEndpointConfigInput, type RerankEndpointConfigInput } from './embedding/index.js';
export { createPinnedCitationAuthority, type RegisteredRunGrant } from './consume-plugin.js';
export declare const name = "ec-platform-knowledge";
export declare const inject: string[];
type PluginTemplateByShaInput = {
    pluginId: string;
    sha256: string;
    includeAsset?: boolean;
};
type PluginTemplateLatestInput = {
    pluginId: string;
    orgId?: string;
    region?: string;
};
/** A01-01 r8 裁决：宿主按实际 bindingPath 显式声明给插件的检索上下文（只读）。
 *  NOT_APPLICABLE 只能由宿主装配闭包给出（无 bindingPath，cordis 装配处统一构造）；
 *  有绑定则走与 clinicalWorkerKnowledge 相同的权威绑定 reader，读取异常一律拒绝——
 *  插件门禁不得以「reader 读不到」自行推断非 Run。 */
export type KnowledgeRetrievalContext = {
    status: 'NOT_APPLICABLE';
} | {
    status: 'BOUND';
    runId: string;
    retrievalCalls: (runId: string) => unknown;
};
interface PluginTemplateMethods {
    templateBySha(input: PluginTemplateByShaInput): {
        template: ReturnType<KnowledgeService['templateBySha']>;
    };
    templateLatest(input: PluginTemplateLatestInput): ReturnType<KnowledgeService['templateLatest']>;
}
type PluginKnowledge = Pick<KnowledgeService, 'registerContribution' | 'registerAgentManifest' | 'registerValidator' | 'importSeeds' | 'validatorIds' | 'search' | 'searchPinnedForRun' | 'unifiedPluginSearch' | 'unifiedCaptureSafeAbstract' | 'events' | 'get' | 'validate' | 'recordFeedback'> & PluginTemplateMethods & {
    retrievalContext?: () => KnowledgeRetrievalContext;
};
/** 非生产插件面：保留 KnowledgeService 全部能力，只把模板查询替换为绑定 Run 租户的单参形状。 */
/** A01-01 r8 导出供宿主适配与测试：非生产插件面（检索调用账按绑定隐藏，见 get 陷阱）；
 *  retrievalContext 由装配闭包注入（bindingPath 为空明示 NOT_APPLICABLE），未注入即裸面
 *  （属性缺席 → 插件门禁按未知宿主拒绝，绝不代推非 Run）。 */
export declare function pluginKnowledgeFacade(service: KnowledgeService, bindingPath?: string, retrievalContext?: () => KnowledgeRetrievalContext): KnowledgeService;
export declare function productionPluginKnowledge(service: KnowledgeService, bindingPath?: string, retrievalContext?: () => KnowledgeRetrievalContext): PluginKnowledge;
declare module '@deepseek-ai/cordis' {
    interface Context {
        clinicalKnowledge: KnowledgeService | PluginKnowledge | ClinicalConsumer;
        clinicalPinnedCitationAuthority: PinnedCitationAuthority;
        /** 由企业受信适配器在安装此 bundle 之前提供，不能写进模型或部署 JSON。 */
        clinicalKnowledgeHttpSecurity: KnowledgeHttpSecurity;
        /** Optional worker-only port. Tool parameters may check but never select the binding. */
        clinicalWorkerKnowledge: ReturnType<typeof createWorkerKnowledgeReader>;
        /** 由控制面或受信宿主按 Run 核对当前有效登记，只通过代码装配。 */
        clinicalKnowledgeRunResolver: (runId: string) => RunBindingResolution | undefined;
        /** Installed code only; absence disables experience writes, not ordinary task tools. */
        clinicalKnowledgeSafetyChecker: SafetyChecker;
        /** Approved catalogue topic union; installed code only. */
        clinicalKnowledgeTopicVocabulary: ReadonlySet<string>;
        /** DE-08：下一轮验证回执独立服务端只读查证端口；仅受信宿主安装代码注入，不能写进模型或部署 JSON。 */
        clinicalKnowledgeNextRoundAuthority: NextRoundAuthorityLookup;
    }
}
type WorkerKnowledgeService = Pick<KnowledgeService, 'readPinned'> & Partial<Pick<KnowledgeService, 'retrievalCalls' | 'recordFeedback' | 'unifiedPluginSearch'>>;
interface WorkerRetrievalCallView {
    callId: string;
    runId: string;
    roleId: string;
    query: string;
    hits: Array<{
        knowledgeId: string;
        revision: number;
    }>;
    loaded: Array<{
        knowledgeId: string;
        revision: number;
    }>;
    createdAt: string;
}
/**
 * The deployment chooses one binding per worker. Keep the file fixed for its lifetime,
 * revalidate expiry for each call and use the guarded readPinned path even for legacy
 * embedded snapshots. A missing scope or changed job never falls back to a live search.
 */
export declare function createWorkerKnowledgeReader(path: string, service: WorkerKnowledgeService, scopes: readonly KnowledgeScopeDeclaration[], options?: {
    trustDeliveredServiceBinding?: boolean;
}): {
    /** 绑定文件顶层 runId；缺失/损坏/空值返回空字符串，插件据此判断是否在 Run 内。 */
    readonly runId: string;
    /** 绑定文件的岗位维度；缺失或形状非法返回 undefined。 */
    readonly roleId: string | undefined;
    readonly roleVersion: string | undefined;
    /** Only the fixed job may supply missing identity fields. Never return internal bind metadata. */
    searchPinnedForRun(request: KnowledgeContext, runId: string, options?: SearchOptions): {
        reason?: import("./retrieval.js").ZeroMatchReason | undefined;
        escalations?: import("./authority/escalation.ts").AuthorityEscalation[] | undefined;
        contextAssembly?: import("./context-assembly.ts").ContextAssembly | undefined;
        evidence: import("./evidence.ts").KnowledgeEvidence;
        matched: number;
        ranking: "slots-scenario-topics" | "scenario-topics" | "topics-only";
        inputManifest: {
            digest: string;
            artifacts: string[];
        } | null;
        missingSlots: import("./retrieval.js").MissingSlotDisclosure[];
        conflicts: import("./retrieval.js").ConflictDisclosure[];
        semanticMatched?: string[] | undefined;
        roleFilter?: import("./applicability/role-narrowing.ts").RoleFilterMeta | undefined;
        profileBasis?: {
            revision: number;
            status: "draft" | "confirmed";
            pendingRevision?: number;
        } | undefined;
        pendingEvidence?: {
            knowledgeId: string;
            revision: number;
            fields: string[];
        }[] | undefined;
        applicabilityUnknown?: Pick<import("./applicability/profile-narrowing.ts").ApplicabilityUnknown, "knowledgeId" | "revision" | "reason">[] | undefined;
        items: (import("./schema.js").KnowledgeRecord & {
            currencyUnknown?: true;
        } & {
            applicabilityUnknown?: true;
        } & {
            sourceCount?: 0;
            redacted?: true;
        })[];
        total: number;
        offset: number;
        nextOffset: number | null;
        resultDigest: string;
        searchMode: "PINNED_SNAPSHOT";
        excludedReasons: Pick<import("./applicability/profile-narrowing.ts").ApplicabilityExclusion, "knowledgeId" | "revision" | "reason">[];
    };
    /** KNW-23：非固定消费模式下按 Run 读回检索调用账（只读）；只允许读取自身绑定的 runId。 */
    retrievalCalls(runId: string): Promise<WorkerRetrievalCallView[]>;
    /** Phase 0 反馈账生产写入（worker 面）：插件回执按绑定文件盖章租户/项目后落服务反馈账。
     *  文件变更、绑定失效、插件越权一律失败关闭（KNOWLEDGE_RUN_BINDING_UNAVAILABLE /
     *  KNOWLEDGE_SCOPE_ESCALATION）；主体固定 service 种类、actorId 取绑定校验后的插件身份。 */
    recordFeedback(context: {
        pluginId: string;
        projectId?: string;
    }, _principal: {
        actorId?: string;
        kind?: string;
    }, input: Parameters<KnowledgeService["recordFeedback"]>[2]): ReturnType<KnowledgeService["recordFeedback"]>;
    /** M3/D04：插件统一知识适配——固定绑定文件校验（摘要/作用域/上下文一致）后，
     *  经服务端统一知识库按同一 Run 绑定检索；不经旧库 readPinned，不回落活库。 */
    unifiedPluginSearch(request: KnowledgeContext, expectedRun: string, options?: SearchOptions): import("./index.ts").UnifiedPluginPage;
    read(pluginId: string, topics: string[]): {
        knowledgeId: string;
        revision: number;
        contentDigest: string;
        method: string;
        preconditions: string[];
        notApplicable: string[];
        edcFamilies: readonly string[];
    }[] | undefined;
};
export declare function isClinicalConsumer(knowledge: Context['clinicalKnowledge'], pluginId: string): knowledge is ClinicalConsumer;
/** 插件固定快照消费页形状（统一库适配层输出；与既有插件消费面兼容）。 */
export interface PluginPinnedItem {
    knowledgeId: string;
    revision: number;
    contentDigest: string;
    state?: string;
    scope?: string;
    projectId?: string;
    pluginId?: string;
    kind?: string;
    title?: string;
    method?: string;
    scenarios?: string[];
    edc?: string[];
    topics?: string[];
    preconditions?: string[];
    notApplicable?: string[];
    counterexamples?: string[];
    sources?: string[];
    cardMeta?: {
        scenarioFamily: string;
        appliesTo?: {
            edcFamilies?: string[];
        };
    };
    [key: string]: unknown;
}
export interface PluginPinnedPage {
    items: PluginPinnedItem[];
    total: number;
    offset?: number;
    nextOffset: number | null;
    missingSlots?: Array<{
        knowledgeId: string;
    }>;
    conflicts?: Array<{
        knowledgeId: string;
        with: string;
    }>;
    inputManifest?: {
        digest: string;
        artifacts: string[];
    } | null;
    evidence?: unknown;
    [key: string]: unknown;
}
/** M3/D04：插件固定快照消费统一走统一知识库适配层（同一授权/同一快照引用），
 *  不再回退旧 knowledge_revisions 检索或活库；适配层缺席一律失败关闭。 */
export declare function searchPluginPinned(ctx: Context, request: KnowledgeContext, runId: string, options: SearchOptions, _legacyTopic?: string): PluginPinnedPage;
export interface KnowledgeServiceCredentialConfig {
    /** Bearer 凭据值；支持 `env:VAR` 引用环境变量（DSH-007：实际密钥只在启动解析结果中，不写配置、不进日志）。 */
    token: string;
    /** 凭据映射的固定主体标识；客户端自报的 kind/actor/org 一律不采信（DSH-006）。 */
    actorId: string;
    /** 固定主体种类（封闭集合）；模型面 agent 不在服务间凭据的合法种类内。 */
    kind: 'operator' | 'service' | 'validator';
    /** 结构化临床纠正投递须显式授权插件；旧通道可缺省。 */
    pluginIds?: readonly string[];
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
    /** Absolute, or relative to `DSH_HOME`. 显式传入按该路径派生 PG 命名空间（KnowledgeStore 门面命名契约）；
     *  缺省走权威存储工厂（PG：KNOWLEDGE_PG_URL / EC_CLINICAL_PG_URL），缺配置插件初始化显式失败。 */
    storePath?: string;
    /** H04-01：组织发布策略（生产部署必须显式给出，否则自动晋级/缩减保护不可达）。 */
    releasePolicy?: unknown;
    /** H04-01：强制策略模式。开启后无策略即拒绝发布。
     *
     *  REG-02：受控回环开发模式（未配置 http，或 http 不带 token）缺省为 false；**其余部署必须显式声明**，
     *  缺省即拒绝启动——此前缺省 false，导致三道闸门（策略/缩减/指针 CAS）在任何生产装配里都不生效。
     *  生产应设 true 并在 `releasePolicy` 给出已签策略；确需关闭的组织兼容路径必须显式写 false。 */
    enforceReleasePolicy?: boolean;
    /** 部署级模板租户：模板是插件资产（计划 §6），生成端不带租户时按此对齐注册记录。 */
    templateTenant?: {
        orgId?: string;
        region?: string;
    };
    /** H02-01 / REG-07：审计链独立受控锚点的库外文件（只增、自带哈希链）。应位于知识服务数据库
     *  之外的受控位置（独立盘/只增存储，由运维提供）。相对路径按 DSH_HOME 解析。未配置 = 只有库内锚点。 */
    auditAnchorFile?: string;
    /** 复盘工具面开关（默认关闭）：工具面捕获（platform_knowledge_capture_safe）只在显式复盘 profile 放行。
     *  只在操作者复盘 profile 显式开启。生成面（web/worker）不开启时，模型在生成阶段无法读取候选/个案元数据，
     *  候选与个案的阅读收口到操作者复盘 principal，而不是靠提示词自律。 */
    reviewTools?: boolean;
    /** 可信投递 service 绑定开关（默认 false）：开启后允许控制面随单投递、本地校验通过（格式/有效期/
     *  快照摘要匹配）的 service 绑定文件作为快照投影使用；默认严格拒绝直配绑定文件充当 Run 登记。 */
    trustDeliveredServiceBinding?: boolean;
    /** KNW-08：强制套件批准目录（默认 false；开启后未入目录的套件不登记也不参与验证）。 */
    requireApprovedValidators?: boolean;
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
    /** KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1（D1/D2/D5）：混合检索特征开关与 embedding/rerank 通道配置。
     *  默认关闭（未配置 = disabled，flag off 时检索行为与现状一致）；外部端点必须 allowExternal:true +
     *  非空 privacyApprovalRef（隐私硬门禁，失败关闭，非法形状/未审批外部端点拒绝启动）。
     *  本单（第一批）只做配置解析与校验；search()/service.ts 检索融合接线在下一单。 */
    hybridSearch?: HybridSearchConfigInput['hybridSearch'];
    embedding?: EmbeddingEndpointConfigInput;
    rerank?: RerankEndpointConfigInput;
    /** Phase 1 评测门禁（QA-5）：召回评测基线文件路径（fixtures/knowledge/knowledge-recall-baseline-*.json）。
     *  配置后在装配期读入并注入 KnowledgeService；hybrid flag 开启而基线缺失/不达门禁 → 服务拒绝启用
     *  hybrid（词法 + DEGRADED，fail-closed）。文件不可读/不可解析在装配期显式失败（配置错误，不静默）。 */
    evalBaselineFile?: string;
    /** 语义命中相似度下限（0..1，可选）：固定快照补召回与活库向量通道共用；缺省 0.55。 */
    semanticMinScore?: number;
    /** (i) 执行端 Run 绑定随单投递：dispatch 把本 Run 的知识绑定（只含标识与摘要）写进 job
     *  目录，并经 per-run cordis patch 把该路径注入本 bundle（worker profile 中真实存在、
     *  承载快照解析器的实体）。配置后，Run 快照解析器本地未命中时同步读该文件还原绑定，
     *  与对话路径同源；缺省不启用（web 宿主本地即可解析，行为不变）。
     *  失败关闭：文件缺失/损坏/形状不符或 `runId` 与请求不符 → 绑定不可用（不静默造快照）。 */
    runBindingFile?: string;
    /** 同 runBindingFile 的目录形态（可选）：无 runBindingFile 时按 `worker-<runId>-…/knowledge-binding.json`
     *  查找本 Run 的绑定文件（取 mtime 最新），供未逐单注入路径的宿主回落解析；缺省不启用。 */
    runBindingDir?: string;
}
/** DSH-007 启动前解析与校验（在 validateConfig/apply 内强制执行，配置错误拒绝启动）：
 *  - `env:VAR` secretRef 就地解析；env 缺失拒绝。解析值只存在于返回对象，不写回配置、不进日志。
 *  - 非回环监听必须带通道 token；无 token 仅显式受控回环开发模式（缺省绑 127.0.0.1）。
 *  - 服务凭据映射封闭校验：1..N、kind ∈ operator/service/validator、actorId/org/region 非空有界、
 *    解析后 token 不重复、员工通道与服务凭据不同值（通道隔离是"普通 token 不进服务路由"的前提）。
 *  返回解析后的 http 配置段；`config.http` 未配置时返回 undefined。 */
export declare function resolveHttpConfig(config: Config): ResolvedHttpConfig | undefined;
/** EL-08：search_run 真实纯页包装（withCards + withOutcome）——不依赖授权上下文、不调用服务，
 *  供 search_run 执行与纯页测试共用同一真实包装；原页字段原样保留。 */
export declare function searchRunPage<T extends {
    items: ReadonlyArray<{
        knowledgeId: string;
        revision: number;
        cardMeta?: unknown;
    }>;
}>(page: T): T & {
    cards: Array<{
        knowledgeId: string;
        revision: number;
        isCard: boolean;
        scenarioFamily: string | null;
    }>;
} & {
    outcomeCode: string | null;
    countedAsNoHit: boolean;
    hitCount: number | null;
};
/** EL-08F6：文件绑定岗位决策的生产共用工厂（live/混合、search_pinned、searchBound 三入口共用）。
 *  依赖可注入（读 runId、严格解析绑定、权威授岗源、绑定租户）供测试直接驱动同一真实逻辑，不启动 apply；
 *  生产装配仍注入真实 readRunBindingRunId / resolveRunBindingFile / authoritativeGrantedRole / bindingTemplateTenant。
 *  规则：缺 runId 或解析失败一律拒 KNOWLEDGE_RUN_BINDING_UNAVAILABLE；role 只取严格解析对象，绝不回读 raw；
 *  无岗不派生 roleId；有授予时绑定岗位不属于授予拒 TRUSTED_ROLE_MISMATCH，无授予源沿用 resolveTrustedRole 原判。 */
export interface FileBindingDecisionDeps {
    readRunId: (bindingPath: string) => string | undefined;
    resolveBinding: (bindingPath: string, runId: string, requireService: boolean) => (RunBindingResolution & {
        role?: unknown;
    }) | undefined;
    grantedRole: (runId: string) => string | undefined;
    bindingTenant: (bindingPath: string | undefined) => {
        orgId: string;
        region: string;
    } | undefined;
}
export declare function createFileBindingDecision(deps: FileBindingDecisionDeps, requireService: boolean): (bindingPath: string) => {
    runId: string;
    resolved: RunBindingResolution;
    roleId: SearchOptions["roleId"];
};
export declare function apply(ctx: Context, config?: Config): void;

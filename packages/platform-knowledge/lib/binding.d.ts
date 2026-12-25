/** D11 中心知识固定绑定服务（K 泳道）。按 docs/DEV-D05-KNOWLEDGE-BINDING-CONTRACT.md 的实施基线，
 *  这里只提供【服务端纯函数与类型】：内容寻址的绑定引用（KnowledgeBind）、摘要公式、幂等摘要、scope/时效判定。
 *
 *  设计边界（诚实声明）：
 *  - 绑定是引用快照（records=固定修订集合 + snapshotDigest + 可选发布指针），一经发出不可变；
 *  - 绑定由中心 KnowledgeService 生成与持有，本模块不认证身份、不发网络请求、不写 SQLite；
 *  - 快照的计算复用 snapshot-readonly.readSnapshot（发布感知/撤回排除/只读），保证与服务端 snapshot 逐字节一致；
 *  - 绑定台账的持久化由 service.ts 复用既有 knowledge_snapshots 键值口完成（不改 schema）；
 *  - KNW-03/KNW-12 的 Work 基线与 bindId→runId 权威登记面也在本入口再导出：连接由控制面注入，
 *    本模块自身仍不打开连接、不读系统时钟。
 */
import { type KnowledgeContext } from './schema.js';
import type { KnowledgeRef } from './evidence.js';
/** 绑定声明的消费意图：consumes=应用声明消费知识；declared-none=显式声明不消费（仍可拿到空绑定）。 */
export type BindDeclaration = 'consumes' | 'declared-none';
/** 绑定条目的排除理由：逐条给出，绝不把被剔除的正文冒充为“可用”。 */
export type BindExclusionReason = 'WITHDRAWN' | 'NOT_VISIBLE' | 'UNAVAILABLE' | 'TAMPERED' | 'NON_ACTIVE' | 'AUDIENCE_MISMATCH';
export interface BindScope {
    orgId: string;
    region: string;
    projectId: string;
    pluginId: string;
    scenario?: string;
    edc?: string;
    locale?: string;
}
export interface BindApp {
    appId: string;
    appVersion: string;
    releaseDigest: string;
}
/** 固定快照：context 与 scopeToContext(scope) 必须逐字段一致，snapshotDigest 由 records 重算校验。 */
export interface BindSnapshot {
    context: KnowledgeContext;
    records: KnowledgeRef[];
    snapshotDigest: string;
    total: number;
}
export interface BindRelease {
    releaseId: string;
    version: number;
    manifestDigest: string;
    audience: string;
}
export interface BindExcluded {
    knowledgeId: string;
    revision: number;
    reason: BindExclusionReason;
}
/** 档案正文只在中心保存。null 表示签发时无档案，缺字段仅用于兼容旧绑定。 */
export interface BindProfileBasis {
    revision: number;
    status: 'draft' | 'confirmed';
    profileDigest: string;
    edcFamily: string | null;
}
/** B-01 返回结构（D05 §2.1）。 */
export interface KnowledgeBind {
    bindId: string;
    bindingEpoch: number;
    bindDigest: string;
    issuedAt: string;
    validUntil: string;
    scope: BindScope;
    app: BindApp;
    snapshot: BindSnapshot;
    profileBasis?: BindProfileBasis | null;
    release?: BindRelease;
    excluded: BindExcluded[];
    policy: {
        declaration: BindDeclaration;
        mode: 'PINNED' | 'EMPTY_PINNED';
    };
}
/** B-01 输入（主体之外的显式作用域与请求控制；主体 org/region/actor 来自连接，不在此处）。 */
export interface BindInput {
    pluginId: string;
    projectId: string;
    scenario?: string;
    edc?: string;
    locale?: string;
    appId: string;
    appVersion: string;
    releaseDigest: string;
    idempotencyKey?: string;
    requestedTtlSeconds?: number;
    expectedReleaseVersion?: number;
    declaration?: BindDeclaration;
}
/** B-03 复核结果（不改写已绑定 Run 的引用）。 */
export interface RevalidateResult {
    valid: boolean;
    bindingEpoch?: number;
    currentReleaseVersion?: number;
    reason?: 'EXPIRED' | 'RELEASE_MOVED' | 'WITHDRAWN_ENTRIES' | 'AUTH_REVOKED';
    affected?: Array<{
        knowledgeId: string;
        revision: number;
    }>;
}
/** R-01 readPinned 的请求收窄面（context 由服务端从身份派生，客户端只能收窄）。 */
export interface ReadPinnedInput {
    runId: string;
    pluginId: string;
    projectId?: string;
    scenario?: string;
    edc?: string;
    locale?: string;
    query?: string;
    topics?: string[];
    scenarioFamilies?: readonly import('./safety.js').CardScenarioFamily[];
    offset?: number;
    limit?: number;
    /** KNW-22：消费身份——已登记消费许可的修订必须带身份并通过判定才返回正文（其余修订不受影响）。 */
    consumer?: import('./consumption/read-guard.js').ConsumptionConsumer;
}
/** 服务端按 runId 还原的关联：legacy=内嵌快照；binding=引用中心绑定（readPinned 用）。
 *  control 平面持有 Run 存储，经 setRunSnapshotResolver/setRunBindingResolver 注入。
 *  KT-2：`inputManifest` 是 Run 创建时冻结的输入工件清单（只含类型标签与摘要），
 *  槽位可满足性**只**按它评估；缺省 = 未声明，检索如实降级为 scenario/topics 排序。 */
export interface RunBindingIdentity {
    bindId: string;
    bindDigest: string;
    bindingEpoch: number;
}
/** Run 的临床岗位：随单投递，学习个案按真实岗位归属；非临床角色不带。 */
export interface RunBindingRole {
    roleId: string;
    roleVersion?: string;
}
export type RunBindingResolution = (RunBindingIdentity & {
    snapshot: import('./snapshot-readonly.js').KnowledgeSnapshot;
    snapshotDigest: string;
    context: KnowledgeContext;
    role?: RunBindingRole;
    inputManifest?: import('./retrieval.js').RunInputManifest;
}) | {
    snapshot: import('./snapshot-readonly.js').KnowledgeSnapshot;
    context: KnowledgeContext;
    role?: RunBindingRole;
    inputManifest?: import('./retrieval.js').RunInputManifest;
} | {
    bindId: string;
    bindDigest?: string;
    bindingEpoch?: number;
    snapshotDigest?: string;
    context: KnowledgeContext;
    role?: RunBindingRole;
    inputManifest?: import('./retrieval.js').RunInputManifest;
};
/** 只有历史无身份文件允许省略全部字段。部分身份或伪造的降级标志一律拒绝。 */
export declare function runBindingIdentity(value: object, requireService?: boolean): RunBindingIdentity | undefined;
/** Worker 的快照副本仅供完整性核对。服务收到双形态时，去掉副本，
 *  只允许沿 bindId 读取中心持有的绑定并核对摘要和代次；不允许走内嵌快照分支。
 *  已由受信中心注入的纯引用保留原契约。 */
export declare function authoritativeRunBinding(resolved: RunBindingResolution | undefined): RunBindingResolution | undefined;
/** bindingEpoch = 发布指针版本（无指针=0）· 100000 + 绑定序号。序号在同一服务进程内单调递增。 */
export declare function bindingEpochFor(releaseVersion: number | undefined, seq: number): number;
export declare function validateBindScope(scope: BindScope): void;
/** scope → 可信上下文。绑定快照的 context 与它必须一致（readPinned 据此重建并重算摘要）。 */
export declare function scopeToContext(scope: BindScope): KnowledgeContext;
export declare function bindScopeOf(orgId: string, region: string, projectId: string, pluginId: string, scenario?: string): BindScope;
export interface BuildBindInput {
    bindId: string;
    bindingEpoch: number;
    issuedAt: string;
    validUntil: string;
    scope: BindScope;
    app: BindApp;
    snapshot: BindSnapshot;
    profileBasis?: BindProfileBasis | null;
    release?: BindRelease;
    excluded?: BindExcluded[];
    declaration?: BindDeclaration;
}
/** 生成不可变、内容寻址的绑定。bindDigest 覆盖身份/版本/作用域/快照/发布/排除/策略，任何字段变化都换摘要。 */
export declare function buildBind(input: BuildBindInput): KnowledgeBind;
/** B-01 幂等内容摘要：同 idempotencyKey 同内容 → 复用；异内容 → 冲突。 */
export declare function idempotencyContentDigest(input: {
    orgId: string;
    region: string;
    projectId: string;
    pluginId: string;
    scenario?: string;
    appId: string;
    appVersion: string;
    releaseDigest: string;
    expectedReleaseVersion?: number;
    requestedTtlSeconds?: number;
    declaration?: BindDeclaration;
    edc?: string;
    locale?: string;
}): string;
export declare function isExpired(bind: Pick<KnowledgeBind, 'validUntil'>, nowMs?: number): boolean;
/** 进程内绑定台账：按 bindId 只读返回；幂等键→内容摘要映射用于 B-01 去重。
 *  持久化（跨重启）由 service.ts 把绑定写入既有 knowledge_snapshots 键值口完成，本类只保管内存副本。 */
export type { KnowledgeBindingRecord, KnowledgeBindingStatus, RegisterKnowledgeBindingInput, } from './binding/authoritative-binding-schema.js';
export declare class BindingRegistry {
    private readonly binds;
    private readonly idempotency;
    get(bindId: string): KnowledgeBind | undefined;
    put(bind: KnowledgeBind): void;
    lookupKey(key: string): {
        contentDigest: string;
        bindId: string;
    } | undefined;
    rememberKey(key: string, contentDigest: string, bindId: string): void;
}

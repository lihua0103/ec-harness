import { type CardMeta } from './safety.js';
import { type KnowledgeAuthority } from './authority/authority-meta.js';
import { type EvidenceAttributes } from './applicability/evidence-tags.js';
import type { ExperiencePatternV1 } from './experience/pattern-v1.js';
export type Scope = 'shared' | 'plugin' | 'project';
export type State = 'CANDIDATE' | 'ACTIVE' | 'CONFLICT' | 'SUPERSEDED' | 'REVOKED';
export type KnowledgeKind = 'technical_method' | 'edc_method' | 'scenario_method' | 'project_decision';
export interface KnowledgeContext {
    pluginId: string;
    projectId?: string;
    scenario?: string;
    /** 学习链岗位维度：capture/propose 携带处理岗位与方案版本；缺省不参与指纹与行为。 */
    roleId?: string;
    roleVersion?: string;
    edc?: string;
    /** 租户与区域（KA07/08）：服务端从 Principal 派生；工具参数只能收窄，永不扩大。 */
    orgId?: string;
    region?: string;
    /** 查询语言面（KA09）：'zh-CN' / 'en-US' 等；缺失时不按语言过滤。 */
    locale?: string;
}
/** 语言面（KA09）：语言与作用域正交；别名只参与检索召回，不替代正文。 */
export interface KnowledgeI18n {
    primaryLocale: string;
    locales: string[];
    aliases: Record<string, string[]>;
    /** KNW-24：可读版本（译文/可读摘要）自带来源与摘要版本——fromRevision+sourceDigest 缺一即无法核对。 */
    translation?: {
        fromLocale: string;
        fromRevision: number;
        state: 'authored' | 'translated' | 'stale';
        sourceDigest?: string;
    };
}
/** 运行事件绑定（KA12）：候选必须带真实 runId 与输入/产物摘要，模型不能自报事件。 */
export interface KnowledgeEventRef {
    kind: 'run.failed' | 'run.unknown' | 'program.revised' | 'qc.completed' | 'business.clarified' | 'run.succeeded' | 'decision.approved' | 'revision.manual_edited' | 'review.commented';
    runId: string;
    inputDigest?: string;
    artifactDigest?: string;
    at?: string;
}
export interface KnowledgeDraft {
    knowledgeId: string;
    scope: Scope;
    pluginId?: string;
    projectId?: string;
    orgId?: string;
    region?: string;
    i18n?: KnowledgeI18n;
    eventRef?: KnowledgeEventRef;
    kind: KnowledgeKind;
    title: string;
    problemSignal: string;
    cause: string;
    method: string;
    scenarios: string[];
    edc: string[];
    topics: string[];
    /** 岗位维度（Phase 0 role 贯通）：capture 上下文 roleId 写入；缺省/空 = 未声明岗位维度，
     *  检索 role 过滤视为全岗位适用（存量兼容，不因过滤消失）。写入时排序去重，保证摘要稳定。 */
    roles?: string[];
    preconditions: string[];
    notApplicable: string[];
    counterexamples: string[];
    sources: string[];
    derivedFrom?: string;
    /** Machine-reproducible assertions this knowledge makes. Activation is limited to these claims;
     *  a method without claims may still be captured and reviewed but cannot become ACTIVE. */
    claims?: string[];
    /** KT-1 场景判定卡元数据（封闭键，由 safety.parseCardMeta 单点校验）：只做检索/分流元数据，
     *  不携带权限或激活语义；缺省 = 非卡（不落盘 null，检索体按 isCard:false 标注）。 */
    cardMeta?: CardMeta;
    /** 权威元数据（KNW-21，封闭键，由 authority/authority-meta.parseKnowledgeAuthority 单点校验）：
     *  只做检索适用性元数据，不参与排序或加权；显式 null 与缺省同义，不写入记录体。 */
    authority?: KnowledgeAuthority;
    /** KNW-15：修订侧去项目化属性组合（EDC 族、分期、研究类型）；不记项目名与编号。 */
    evidenceAttributes?: EvidenceAttributes;
    /** 由 evidenceAttributes 派生的 edc-family/phase/study-type 标签；写入时重算，调用方提供值被忽略。 */
    evidenceTags?: readonly string[];
    /** EL-10：显式完整 ExperiencePattern v1（封闭 schema 单点校验；随候选同事务落库；
     *  缺省兼容历史无模式候选，不补默认字段）。 */
    pattern?: ExperiencePatternV1;
}
export interface KnowledgeRecord extends KnowledgeDraft {
    revision: number;
    contentDigest: string;
    state: State;
    createdAt: string;
}
export interface PluginContribution {
    pluginId: string;
    scenarioAliases: Record<string, string[]>;
}
export type CaseGroup = 'positive' | 'negative' | 'boundary';
export interface MethodCase {
    id: string;
    group: CaseGroup;
    input: unknown;
    expected: unknown;
}
export interface ClaimEvidence {
    /** 该 claim 必须由哪条已安装套件的哪些用例证明。模型不能自行提供 expected 或 execute。 */
    suiteId: string;
    suiteVersion: string;
    caseIds: readonly string[];
}
/** H03-02：claim 的可执行断言映射——每条 claim 一个稳定 claimId，绑定已注册 check 类型/参数。
 *  由已安装目录（插件代码/批准目录）提供，绝不来自候选正文或模型输入；正文改了而 checks 没改
 *  就不能晋级（candidateDigest 绑定），漏/重复/未知断言一律拒绝。 */
export interface ClaimCheck {
    /** 稳定 claim 标识（同一 claim 文本跨修订保持不变）。 */
    claimId: string;
    /** claim 原文（必须与候选 claims 之一逐字一致）。 */
    claim: string;
    /** 已注册断言类型（如 'json-pointer-eq' / 'case-eq'）。执行器按类型解析，不接受任意代码。 */
    checkType: string;
    /** 断言参数（只能是标量/字面量；执行器不 eval）。 */
    checkArgs?: Readonly<Record<string, unknown>>;
    /** 证明此断言的用例 id（须属于本套件且全部通过）。 */
    caseIds: readonly string[];
}
export interface ClaimCoverage {
    knowledgeId: string;
    candidateDigest: string;
    claims: readonly string[];
    evidence?: readonly ClaimEvidence[];
    /** H03-02：claim→结构化断言映射。缺省时沿用旧 claims/evidence 语义；声明后必须全覆盖。 */
    claimChecks?: readonly ClaimCheck[];
}
export interface ValidationSuite {
    id: string;
    version: string;
    knowledgeIds: readonly string[];
    cases: readonly MethodCase[];
    /** Claims reproduced for one exact normalized candidate draft. A missing or mismatched binding
     *  makes this suite tool-regression-only; bindings are installed metadata, never model input. */
    coverage?: readonly ClaimCoverage[];
    /** Installed code supplies actual execution; not callable or replaceable from model JSON. */
    execute: (record: Readonly<KnowledgeRecord>, testCase: Readonly<MethodCase>) => Promise<unknown>;
}
export declare const digest: (value: unknown) => string;
export declare function canonical(value: unknown): string;
export declare function identifier(value: unknown): asserts value is string;
export declare function validateContext(context: KnowledgeContext): void;
export declare function normalizeDraft(value: KnowledgeDraft): KnowledgeDraft;
export declare function draftFromRecord(record: KnowledgeRecord): KnowledgeDraft;

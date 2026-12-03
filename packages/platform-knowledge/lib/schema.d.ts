import { type CardMeta } from './safety.js';
export type Scope = 'shared' | 'plugin' | 'project';
export type State = 'CANDIDATE' | 'ACTIVE' | 'CONFLICT' | 'SUPERSEDED' | 'REVOKED';
export type KnowledgeKind = 'technical_method' | 'edc_method' | 'scenario_method' | 'project_decision';
export interface KnowledgeContext {
    pluginId: string;
    projectId?: string;
    scenario?: string;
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
    translation?: {
        fromLocale: string;
        fromRevision: number;
        state: 'authored' | 'translated' | 'stale';
    };
}
/** 运行事件绑定（KA12）：候选必须带真实 runId 与输入/产物摘要，模型不能自报事件。 */
export interface KnowledgeEventRef {
    kind: 'run.failed' | 'program.revised' | 'qc.completed' | 'business.clarified';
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
export interface ClaimCoverage {
    knowledgeId: string;
    candidateDigest: string;
    claims: readonly string[];
    evidence?: readonly ClaimEvidence[];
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

import { selectClinicalRoles, type ClinicalRoleSelection, type ClinicalRoleSnapshot } from './clinicalRoles.js';
import { type ArtifactSpec } from './unified/artifact-spec.js';
import type { DecisionPointDeclaration, RetrievalRequirement } from './unified/types.js';
/** 当前写入/推荐的清单版本：第 3 版新增决策点声明、适用维度与统一主题映射；第 2 版继续有效。 */
export declare const KNOWLEDGE_MANIFEST_SCHEMA_VERSION: 2;
export declare const KNOWLEDGE_MANIFEST_SCHEMA_VERSIONS: readonly [2, 3];
export type KnowledgeManifestSchemaVersion = 2 | 3;
export declare const DECISION_RETRIEVAL_REQUIREMENTS: readonly RetrievalRequirement[];
export declare const APPLICABILITY_DIMENSION_NAMES: readonly ["edcFamilies", "scenarioFamilies", "pageSets", "studyDesigns", "analysisApproaches", "dataStandardVersions", "businessRoles"];
export type FeedbackEventKind = 'run.failed' | 'run.succeeded' | 'qc.completed' | 'program.revised' | 'business.clarified';
export interface KnowledgeSeedDeclaration {
    knowledgeId: string;
    topics: string[];
    claims?: number;
    validator?: string;
}
export interface KnowledgeValidatorDeclaration {
    id: string;
    version: string;
    covers: string[];
}
export interface GoldenCase {
    query: string;
    expect: string[];
    /** 允许的负例：查询应返回空集合（未命中诚实性）。 */
    expectEmpty?: boolean;
}
export interface ClinicalRoleDeclaration {
    id: string;
    version: string;
    topics: string[];
    capabilities: string[];
    priority: number;
    guidance: string;
}
export interface ManifestClinicalRoleRequirement {
    id: string;
    version: string;
}
export interface KnowledgeAgentDeclaration {
    /** 智能体身份（与插件身份分离）与定义版本；Run 按发布版本解析，不默认换用新版。 */
    id: string;
    version: string;
    owner: string;
    topics: string[];
    tools: Array<{
        tool: string;
        topics: string[];
    }>;
    noMethodTools: Array<{
        tool: string;
        reason: string;
    }>;
}
export interface KnowledgeScopeDeclarationV2 {
    orgId?: string;
    region?: string;
    /** 'all' 仅用于显式声明的平台级插件；具体项目列表用于项目级智能体。 */
    projects?: 'all' | string[];
}
export interface KnowledgeManifest {
    schemaVersion: KnowledgeManifestSchemaVersion;
    pluginId: string;
    owner: string;
    source: string;
    /** 主题数据面：topics 为声明主题全集；topicGroups（可选）为插件自定义的方法主题分组，
     *  每个组内的主题必须在该插件 taxonomy.topics 中声明（D07：主题分组是数据，不在代码里另抄常量）。 */
    taxonomy: {
        topics: string[];
        scenarioAliases?: Record<string, string[]>;
        topicGroups?: Record<string, string[]>;
    };
    seeds: KnowledgeSeedDeclaration[];
    validators: KnowledgeValidatorDeclaration[];
    capabilities: Array<{
        tool: string;
        topics: string[];
    }>;
    noMethodKnowledge: Array<{
        tool: string;
        reason: string;
    }>;
    agent: KnowledgeAgentDeclaration;
    feedback: {
        events: FeedbackEventKind[];
        projectionVersion: string;
    };
    goldenSet: {
        id: string;
        version: string;
        cases: GoldenCase[];
    };
    corpus?: {
        source: string;
        docPrefixes: string[];
    };
    scope: KnowledgeScopeDeclarationV2;
    clinicalRoles?: ClinicalRoleDeclaration[];
    clinicalRoleRequirements?: ManifestClinicalRoleRequirement[];
    pluginVersion?: string;
    /** 第 3 版：决策点声明（阶段、主题路由、适用维度、检索要求与失败策略）。 */
    decisionPoints?: DecisionPointDeclaration[];
    /** 第 3 版：插件现有主题名 → 统一主题 ID 的显式映射（缺省按平台统一主题表别名解析）。 */
    topicMap?: Record<string, string>;
    /** 第 3 版：该插件声明/使用的适用维度清单。 */
    applicabilityDimensions?: string[];
    /** 第 3 版：应用交付规格 + 校验器引用（D07：用数据声明替代固定输出契约；缺关键项只可出草稿）。 */
    artifactSpec?: ArtifactSpec;
}
/** 严格解析：未知字段、空定义、断链的验证器/黄金集都拒绝，不把“缺声明”当作无方法。 */
export declare function parseKnowledgeManifest(value: unknown): KnowledgeManifest;
/** 清单的决策点声明：第 3 版用显式声明；第 2 版/未声明的插件按既有工具—主题映射生成默认决策点
 *  （设计 7.3：第 2 版清单继续有效，未声明决策点的插件按现有工具映射生成默认决策点）。 */
export declare function decisionPointsOfManifest(manifest: KnowledgeManifest): DecisionPointDeclaration[];
/** 按场景筛选清单决策点：精确场景 + 通配 `*` 默认点。 */
export declare function decisionPointsForScenario(manifest: KnowledgeManifest, scenario: string): DecisionPointDeclaration[];
export declare function manifestDigest(manifest: KnowledgeManifest): string;
export declare function readKnowledgeManifest(path: string): KnowledgeManifest;
export interface RegisteredKnowledgeAgent {
    manifest: KnowledgeManifest;
    digest: string;
    registeredAt: string;
}
export type AgentRegistryEvent = {
    operation: 'REGISTERED';
    pluginId: string;
    version: string;
    digest: string;
    at: string;
} | {
    operation: 'DUPLICATE_IGNORED';
    pluginId: string;
    version: string;
    digest: string;
    at: string;
} | {
    operation: 'ACTIVATED';
    pluginId: string;
    version: string;
    at: string;
} | {
    operation: 'UNREGISTERED';
    pluginId: string;
    version: string;
    at: string;
};
/** 注册表：同一插件可并存多个智能体版本（蓝绿/新旧同时运行），Run 按显式版本解析；
 *  重复的 (pluginId, agentVersion) 只有内容一致才算幂等，内容不同直接拒绝。 */
export declare class KnowledgeAgentRegistry {
    private readonly versions;
    private readonly active;
    private readonly log;
    register(value: unknown, options?: {
        activate?: boolean;
    }): {
        pluginId: string;
        version: string;
        digest: string;
        status: 'REGISTERED' | 'EXISTING';
    };
    /** 显式激活某版本（蓝绿切换）；Run 创建时必须按发布版本显式解析，不能依赖“最新”。 */
    activate(pluginId: string, version: string): void;
    unregister(pluginId: string, version?: string): number;
    clinicalRoleSnapshot(): ClinicalRoleSnapshot;
    selectClinicalRoles(input: Parameters<typeof selectClinicalRoles>[1]): ClinicalRoleSelection;
    /** 不传版本时只解析“当前激活版本”；没有激活版本就不猜最新。 */
    resolve(pluginId: string, version?: string): KnowledgeManifest | undefined;
    activeVersion(pluginId: string): string | undefined;
    list(): Array<{
        pluginId: string;
        version: string;
        digest: string;
        active: boolean;
        owner: string;
        registeredAt: string;
    }>;
    history(): AgentRegistryEvent[];
}

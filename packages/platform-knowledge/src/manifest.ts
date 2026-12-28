/** M2-01：插件知识智能体注册合同（schemaVersion 2）。
 *  一个纳管插件身份对应一个可发现、可版本化、可独立验收的智能体定义；本模块只做定义的解析/校验、
 *  版本并存与注册表，不认证调用者身份（注册权限由平台装配方提供）。
 *  定义缺失、字段未知或证据不足一律拒绝，不做静默补全。 */
import { readFileSync } from 'node:fs';
import { digest, identifier } from './schema.js';
import { createClinicalRoleSnapshot, selectClinicalRoles, type ClinicalRoleManifestInput, type ClinicalRoleSelection, type ClinicalRoleSnapshot } from './clinicalRoles.js';
import { resolveManifestTopics, resolveUnifiedTopic } from './unified/topics.js';
import { parseArtifactSpec, type ArtifactSpec } from './unified/artifact-spec.js';
import type {
  ApplicabilityDimensions,
  DecisionPointDeclaration,
  RetrievalRequirement,
} from './unified/types.js';

/** 当前写入/推荐的清单版本：第 3 版新增决策点声明、适用维度与统一主题映射；第 2 版继续有效。 */
export const KNOWLEDGE_MANIFEST_SCHEMA_VERSION = 2 as const;
export const KNOWLEDGE_MANIFEST_SCHEMA_VERSIONS = Object.freeze([2, 3] as const);
export type KnowledgeManifestSchemaVersion = 2 | 3;
export const DECISION_RETRIEVAL_REQUIREMENTS: readonly RetrievalRequirement[] = Object.freeze([
  'REQUIRED', 'CONDITIONAL', 'NEVER',
]);
export const APPLICABILITY_DIMENSION_NAMES = Object.freeze([
  'edcFamilies', 'scenarioFamilies', 'pageSets', 'studyDesigns', 'analysisApproaches', 'dataStandardVersions', 'businessRoles',
] as const);

export type FeedbackEventKind =
  | 'run.failed'
  | 'run.succeeded'
  | 'qc.completed'
  | 'program.revised'
  | 'business.clarified';
const FEEDBACK_EVENTS: readonly FeedbackEventKind[] = [
  'run.failed',
  'run.succeeded',
  'qc.completed',
  'program.revised',
  'business.clarified',
];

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
  tools: Array<{ tool: string; topics: string[] }>;
  noMethodTools: Array<{ tool: string; reason: string }>;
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
  taxonomy: { topics: string[]; scenarioAliases?: Record<string, string[]>; topicGroups?: Record<string, string[]> };
  seeds: KnowledgeSeedDeclaration[];
  validators: KnowledgeValidatorDeclaration[];
  capabilities: Array<{ tool: string; topics: string[] }>;
  noMethodKnowledge: Array<{ tool: string; reason: string }>;
  agent: KnowledgeAgentDeclaration;
  feedback: { events: FeedbackEventKind[]; projectionVersion: string };
  goldenSet: { id: string; version: string; cases: GoldenCase[] };
  corpus?: { source: string; docPrefixes: string[] };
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

const TOP_LEVEL_V2 = new Set([
  'schemaVersion', 'pluginId', 'owner', 'source', 'taxonomy', 'seeds', 'validators',
  'capabilities', 'noMethodKnowledge', 'agent', 'feedback', 'goldenSet', 'corpus', 'scope',
  'clinicalRoles', 'clinicalRoleRequirements', 'pluginVersion',
]);
const TOP_LEVEL_V3 = new Set([...TOP_LEVEL_V2, 'decisionPoints', 'topicMap', 'applicabilityDimensions', 'artifactSpec']);
function fail(code: string): never {
  throw new Error(code);
}
const object = (value: unknown, code: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype)
    fail(code);
  return value as Record<string, unknown>;
};
const unknownKeys = (value: Record<string, unknown>, allowed: ReadonlySet<string>, code: string): void => {
  for (const key of Object.keys(value)) if (!allowed.has(key)) fail(`${code}:${key}`);
};
const nonEmpty = (value: unknown, max = 4096): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail('KNOWLEDGE_MANIFEST_TEXT_INVALID');
  return value.trim();
};
const identifierList = (value: unknown, code: string, max = 128): string[] => {
  if (!Array.isArray(value) || value.length > max) fail(code);
  for (const item of value) identifier(item);
  return [...new Set(value as string[])];
};
const identifierValue = (value: unknown): string => {
  identifier(value);
  return value;
};
const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};

/** 严格解析：未知字段、空定义、断链的验证器/黄金集都拒绝，不把“缺声明”当作无方法。 */
export function parseKnowledgeManifest(value: unknown): KnowledgeManifest {
  const raw = object(value, 'KNOWLEDGE_MANIFEST_INVALID');
  if (raw.schemaVersion !== 2 && raw.schemaVersion !== 3) fail('KNOWLEDGE_MANIFEST_SCHEMA_UNSUPPORTED');
  const schemaVersion = raw.schemaVersion as KnowledgeManifestSchemaVersion;
  unknownKeys(raw, schemaVersion === 3 ? TOP_LEVEL_V3 : TOP_LEVEL_V2, 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
  const pluginId = identifierValue(raw.pluginId);
  const owner = nonEmpty(raw.owner, 200);
  const source = nonEmpty(raw.source, 512);

  // 第 3 版：统一主题映射（别名 → 统一主题 ID）；值可以是统一主题 ID 或可解析的别名。
  const topicMap: Record<string, string> = {};
  if (raw.topicMap !== undefined) {
    if (schemaVersion !== 3) fail('KNOWLEDGE_MANIFEST_UNKNOWN_FIELD:topicMap');
    const mapRaw = object(raw.topicMap, 'KNOWLEDGE_MANIFEST_TOPIC_MAP_INVALID');
    for (const [alias, target] of Object.entries(mapRaw)) {
      identifier(alias);
      if (typeof target !== 'string' || !target.trim()) fail('KNOWLEDGE_MANIFEST_TOPIC_MAP_INVALID');
      try {
        topicMap[alias] = resolveUnifiedTopic(target, pluginId);
      } catch {
        fail('KNOWLEDGE_MANIFEST_TOPIC_MAP_INVALID');
      }
    }
  }

  const taxonomyRaw = object(raw.taxonomy, 'KNOWLEDGE_MANIFEST_TAXONOMY_INVALID');
  unknownKeys(taxonomyRaw, new Set(['topics', 'scenarioAliases', 'topicGroups']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
  const topics = identifierList(taxonomyRaw.topics, 'KNOWLEDGE_MANIFEST_TOPICS_INVALID');
  if (!topics.length) fail('KNOWLEDGE_MANIFEST_TOPICS_INVALID');
  if (schemaVersion === 3) {
    for (const topic of topics) {
      try {
        resolveManifestTopics(pluginId, [topic], topicMap);
      } catch {
        fail('KNOWLEDGE_MANIFEST_TOPIC_UNKNOWN');
      }
    }
  }
  const scenarioAliases: Record<string, string[]> = {};
  if (taxonomyRaw.scenarioAliases !== undefined) {
    const aliases = object(taxonomyRaw.scenarioAliases, 'KNOWLEDGE_MANIFEST_ALIAS_INVALID');
    for (const [key, values] of Object.entries(aliases)) {
      identifier(key);
      scenarioAliases[key] = identifierList(values, 'KNOWLEDGE_MANIFEST_ALIAS_INVALID');
    }
  }
  const topicGroups: Record<string, string[]> = {};
  if (taxonomyRaw.topicGroups !== undefined) {
    const groups = object(taxonomyRaw.topicGroups, 'KNOWLEDGE_MANIFEST_TOPIC_GROUPS_INVALID');
    const entries = Object.entries(groups);
    if (!entries.length || entries.length > 64) fail('KNOWLEDGE_MANIFEST_TOPIC_GROUPS_INVALID');
    const declared = new Set(topics);
    for (const [key, values] of entries) {
      if (typeof key !== 'string' || !key.trim() || key.length > 160) fail('KNOWLEDGE_MANIFEST_TOPIC_GROUPS_INVALID');
      if (!Array.isArray(values) || !values.length || values.length > 64) fail('KNOWLEDGE_MANIFEST_TOPIC_GROUPS_INVALID');
      const groupTopics: string[] = [];
      for (const value of values) {
        if (typeof value !== 'string' || !value.trim() || !declared.has(value.trim()))
          fail('KNOWLEDGE_MANIFEST_TOPIC_GROUPS_INVALID');
        groupTopics.push(value.trim());
      }
      topicGroups[key.trim()] = [...new Set(groupTopics)];
    }
  }

  const seedsRaw = raw.seeds;
  if (!Array.isArray(seedsRaw) || seedsRaw.length > 512) fail('KNOWLEDGE_MANIFEST_SEEDS_INVALID');
  const seeds: KnowledgeSeedDeclaration[] = [];
  for (const entry of seedsRaw) {
    const seed = object(entry, 'KNOWLEDGE_MANIFEST_SEEDS_INVALID');
    unknownKeys(seed, new Set(['knowledgeId', 'topics', 'claims', 'validator']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
    const knowledgeId = identifierValue(seed.knowledgeId);
    const seedTopics = identifierList(seed.topics, 'KNOWLEDGE_MANIFEST_SEEDS_INVALID');
    if (seed.claims !== undefined && (!Number.isSafeInteger(seed.claims) || (seed.claims as number) < 0))
      fail('KNOWLEDGE_MANIFEST_SEEDS_INVALID');
    if (seed.validator !== undefined) identifier(seed.validator);
    seeds.push({
      knowledgeId,
      topics: seedTopics,
      ...(seed.claims !== undefined ? { claims: seed.claims as number } : {}),
      ...(seed.validator !== undefined ? { validator: seed.validator as string } : {}),
    });
  }
  if (new Set(seeds.map((seed) => seed.knowledgeId)).size !== seeds.length) fail('KNOWLEDGE_MANIFEST_SEEDS_DUPLICATE');

  const validatorsRaw = raw.validators;
  if (!Array.isArray(validatorsRaw) || validatorsRaw.length > 64) fail('KNOWLEDGE_MANIFEST_VALIDATORS_INVALID');
  const validators: KnowledgeValidatorDeclaration[] = [];
  for (const entry of validatorsRaw) {
    const validator = object(entry, 'KNOWLEDGE_MANIFEST_VALIDATORS_INVALID');
    unknownKeys(validator, new Set(['id', 'version', 'covers']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
    const covers = identifierList(validator.covers, 'KNOWLEDGE_MANIFEST_VALIDATORS_INVALID');
    if (!covers.length) fail('KNOWLEDGE_MANIFEST_VALIDATORS_INVALID');
    validators.push({
      id: identifierValue(validator.id),
      version: identifierValue(validator.version),
      covers,
    });
  }
  if (new Set(validators.map((validator) => validator.id)).size !== validators.length)
    fail('KNOWLEDGE_MANIFEST_VALIDATORS_DUPLICATE');
  for (const seed of seeds) {
    if (!seed.validator) continue;
    // 声明了验证器的种子必须由该验证器覆盖，不能指向不存在的套件。
    const validator = validators.find((entry) => entry.id === seed.validator);
    if (!validator || !validator.covers.includes(seed.knowledgeId)) fail('KNOWLEDGE_MANIFEST_VALIDATOR_UNBOUND');
  }

  const capabilitiesRaw = raw.capabilities;
  if (!Array.isArray(capabilitiesRaw) || capabilitiesRaw.length > 128) fail('KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID');
  const capabilities = capabilitiesRaw.map((entry) => {
    const capability = object(entry, 'KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID');
    unknownKeys(capability, new Set(['tool', 'topics']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
    return { tool: identifierValue(capability.tool), topics: identifierList(capability.topics, 'KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID') };
  });
  const noMethodRaw = raw.noMethodKnowledge ?? [];
  if (!Array.isArray(noMethodRaw) || noMethodRaw.length > 128) fail('KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID');
  const noMethodKnowledge = noMethodRaw.map((entry) => {
    const capability = object(entry, 'KNOWLEDGE_MANIFEST_CAPABILITIES_INVALID');
    unknownKeys(capability, new Set(['tool', 'reason']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
    return { tool: identifierValue(capability.tool), reason: nonEmpty(capability.reason, 512) };
  });
  // “无方法知识”是逐能力说明，不能让整插件跳过接入。
  if (!seeds.length && !capabilities.length) fail('KNOWLEDGE_MANIFEST_EMPTY');

  const agentRaw = object(raw.agent, 'KNOWLEDGE_MANIFEST_AGENT_INVALID');
  unknownKeys(agentRaw, new Set(['id', 'version', 'owner', 'topics', 'tools', 'noMethodTools']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
  const agentTopics = identifierList(agentRaw.topics, 'KNOWLEDGE_MANIFEST_AGENT_INVALID');
  if (!agentTopics.length) fail('KNOWLEDGE_MANIFEST_AGENT_INVALID');
  const agentTools = Array.isArray(agentRaw.tools) ? agentRaw.tools.map((entry) => {
    const tool = object(entry, 'KNOWLEDGE_MANIFEST_AGENT_INVALID');
    unknownKeys(tool, new Set(['tool', 'topics']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
    return { tool: identifierValue(tool.tool), topics: identifierList(tool.topics, 'KNOWLEDGE_MANIFEST_AGENT_INVALID') };
  }) : fail('KNOWLEDGE_MANIFEST_AGENT_INVALID');
  const agentNoMethod = Array.isArray(agentRaw.noMethodTools) ? agentRaw.noMethodTools.map((entry) => {
    const tool = object(entry, 'KNOWLEDGE_MANIFEST_AGENT_INVALID');
    unknownKeys(tool, new Set(['tool', 'reason']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
    return { tool: identifierValue(tool.tool), reason: nonEmpty(tool.reason, 512) };
  }) : fail('KNOWLEDGE_MANIFEST_AGENT_INVALID');
  const agent: KnowledgeAgentDeclaration = {
    id: identifierValue(agentRaw.id),
    version: identifierValue(agentRaw.version),
    owner: nonEmpty(agentRaw.owner, 200),
    topics: agentTopics,
    tools: agentTools,
    noMethodTools: agentNoMethod,
  };

  const feedbackRaw = object(raw.feedback, 'KNOWLEDGE_MANIFEST_FEEDBACK_INVALID');
  unknownKeys(feedbackRaw, new Set(['events', 'projectionVersion']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
  if (!Array.isArray(feedbackRaw.events) || !feedbackRaw.events.length) fail('KNOWLEDGE_MANIFEST_FEEDBACK_INVALID');
  for (const event of feedbackRaw.events) {
    if (!FEEDBACK_EVENTS.includes(event as FeedbackEventKind)) fail('KNOWLEDGE_MANIFEST_FEEDBACK_INVALID');
  }
  const feedback = {
    events: [...new Set(feedbackRaw.events as FeedbackEventKind[])],
    projectionVersion: identifierValue(feedbackRaw.projectionVersion),
  };

  const goldenRaw = object(raw.goldenSet, 'KNOWLEDGE_MANIFEST_GOLDEN_INVALID');
  unknownKeys(goldenRaw, new Set(['id', 'version', 'cases']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
  if (!Array.isArray(goldenRaw.cases) || !goldenRaw.cases.length || goldenRaw.cases.length > 256)
    fail('KNOWLEDGE_MANIFEST_GOLDEN_INVALID');
  const cases = goldenRaw.cases.map((entry) => {
    const item = object(entry, 'KNOWLEDGE_MANIFEST_GOLDEN_INVALID');
    unknownKeys(item, new Set(['query', 'expect', 'expectEmpty']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
    const query = nonEmpty(item.query, 512);
    const expect = item.expect === undefined ? [] : identifierList(item.expect, 'KNOWLEDGE_MANIFEST_GOLDEN_INVALID');
    const expectEmpty = item.expectEmpty === true;
    if (!expect.length && !expectEmpty) fail('KNOWLEDGE_MANIFEST_GOLDEN_INVALID');
    if (expect.length && expectEmpty) fail('KNOWLEDGE_MANIFEST_GOLDEN_INVALID');
    return { query, expect, ...(expectEmpty ? { expectEmpty } : {}) };
  });

  let corpus: KnowledgeManifest['corpus'];
  if (raw.corpus !== undefined) {
    const corpusRaw = object(raw.corpus, 'KNOWLEDGE_MANIFEST_CORPUS_INVALID');
    unknownKeys(corpusRaw, new Set(['source', 'docPrefixes']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
    const docPrefixes = nonEmptyList(corpusRaw.docPrefixes, 'KNOWLEDGE_MANIFEST_CORPUS_INVALID');
    corpus = { source: nonEmpty(corpusRaw.source, 512), docPrefixes };
  }

  const scopeRaw = object(raw.scope, 'KNOWLEDGE_MANIFEST_SCOPE_INVALID');
  unknownKeys(scopeRaw, new Set(['orgId', 'region', 'projects']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
  const scope: KnowledgeScopeDeclarationV2 = {};
  if (scopeRaw.orgId !== undefined) scope.orgId = identifierValue(scopeRaw.orgId);
  if (scopeRaw.region !== undefined) scope.region = identifierValue(scopeRaw.region);
  if (scopeRaw.projects !== undefined) {
    if (scopeRaw.projects === 'all') scope.projects = 'all';
    else {
      const projects = identifierList(scopeRaw.projects, 'KNOWLEDGE_MANIFEST_SCOPE_INVALID');
      if (!projects.length) fail('KNOWLEDGE_MANIFEST_SCOPE_INVALID');
      scope.projects = projects;
    }
  }
  if (!scope.orgId && !scope.region && scope.projects === undefined) fail('KNOWLEDGE_MANIFEST_SCOPE_INVALID');

  const clinicalRoles = raw.clinicalRoles === undefined ? undefined : (() => {
    if (!Array.isArray(raw.clinicalRoles) || raw.clinicalRoles.length > 128)
      fail('KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID');
    const roles = raw.clinicalRoles.map((entry) => {
      const role = object(entry, 'KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID');
      unknownKeys(role, new Set(['id', 'version', 'topics', 'capabilities', 'priority', 'guidance']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
      if (!Number.isSafeInteger(role.priority)) fail('KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID');
      return {
        id: identifierValue(role.id),
        version: identifierValue(role.version),
        topics: identifierList(role.topics, 'KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID'),
        capabilities: identifierList(role.capabilities, 'KNOWLEDGE_MANIFEST_CLINICAL_ROLES_INVALID'),
        priority: role.priority as number,
        guidance: nonEmpty(role.guidance, 4096),
      };
    });
    if (new Set(roles.map((role) => `${role.id}@${role.version}`)).size !== roles.length)
      fail('KNOWLEDGE_MANIFEST_CLINICAL_ROLE_DUPLICATE');
    return roles;
  })();
  const clinicalRoleRequirements = raw.clinicalRoleRequirements === undefined ? undefined : (() => {
    if (!Array.isArray(raw.clinicalRoleRequirements) || raw.clinicalRoleRequirements.length > 128)
      fail('KNOWLEDGE_MANIFEST_CLINICAL_ROLE_REQUIREMENTS_INVALID');
    const requirements = raw.clinicalRoleRequirements.map((entry) => {
      const requirement = object(entry, 'KNOWLEDGE_MANIFEST_CLINICAL_ROLE_REQUIREMENTS_INVALID');
      unknownKeys(requirement, new Set(['id', 'version']), 'KNOWLEDGE_MANIFEST_UNKNOWN_FIELD');
      return { id: identifierValue(requirement.id), version: identifierValue(requirement.version) };
    });
    if (new Set(requirements.map((item) => `${item.id}@${item.version}`)).size !== requirements.length)
      fail('KNOWLEDGE_MANIFEST_CLINICAL_ROLE_REQUIREMENTS_INVALID');
    return requirements;
  })();

  // 第 3 版：决策点声明、适用维度与统一主题校验（声明主题必须存在于统一主题表）。
  let decisionPoints: DecisionPointDeclaration[] | undefined;
  if (raw.decisionPoints !== undefined) {
    if (schemaVersion !== 3) fail('KNOWLEDGE_MANIFEST_UNKNOWN_FIELD:decisionPoints');
    if (!Array.isArray(raw.decisionPoints) || raw.decisionPoints.length > 256)
      fail('KNOWLEDGE_MANIFEST_DECISION_POINT_INVALID');
    const parsedPoints: DecisionPointDeclaration[] = [];
    for (const entry of raw.decisionPoints) {
      const point = object(entry, 'KNOWLEDGE_MANIFEST_DECISION_POINT_INVALID');
      unknownKeys(point, new Set(['id', 'scenario', 'stage', 'retrievalRequirement', 'topics', 'applicability', 'failurePolicy']),
        'KNOWLEDGE_MANIFEST_DECISION_POINT_INVALID');
      const id = identifierValue(point.id);
      const scenario = identifierValue(point.scenario);
      const stage = nonEmpty(point.stage, 160);
      const requirement = point.retrievalRequirement;
      if (typeof requirement !== 'string' || !DECISION_RETRIEVAL_REQUIREMENTS.includes(requirement as RetrievalRequirement))
        fail('KNOWLEDGE_MANIFEST_DECISION_POINT_INVALID');
      const rawTopics = identifierList(point.topics, 'KNOWLEDGE_MANIFEST_DECISION_POINT_INVALID');
      if (!rawTopics.length) fail('KNOWLEDGE_MANIFEST_DECISION_POINT_INVALID');
      let resolvedTopics: string[];
      try {
        resolvedTopics = resolveManifestTopics(pluginId, rawTopics, topicMap);
      } catch {
        fail('KNOWLEDGE_MANIFEST_TOPIC_UNKNOWN');
      }
      const applicability = point.applicability === undefined
        ? undefined
        : parseApplicabilityDimensions(point.applicability);
      const failurePolicy = point.failurePolicy === undefined ? undefined : nonEmpty(point.failurePolicy, 512);
      if (requirement === 'REQUIRED' && failurePolicy === undefined)
        fail('KNOWLEDGE_MANIFEST_DECISION_POINT_FAILURE_POLICY_REQUIRED');
      parsedPoints.push({
        id, scenario, stage,
        retrievalRequirement: requirement as RetrievalRequirement,
        topics: resolvedTopics,
        ...(applicability !== undefined ? { applicability } : {}),
        ...(failurePolicy !== undefined ? { failurePolicy } : {}),
      });
    }
    if (new Set(parsedPoints.map((point) => point.id)).size !== parsedPoints.length)
      fail('KNOWLEDGE_MANIFEST_DECISION_POINT_DUPLICATE');
    decisionPoints = parsedPoints;
  }
  let artifactSpec: ArtifactSpec | undefined;
  if (raw.artifactSpec !== undefined) {
    if (schemaVersion !== 3) fail('KNOWLEDGE_MANIFEST_UNKNOWN_FIELD:artifactSpec');
    try { artifactSpec = parseArtifactSpec(raw.artifactSpec); } catch { fail('KNOWLEDGE_MANIFEST_ARTIFACT_SPEC_INVALID'); }
  }
  let applicabilityDimensions: string[] | undefined;
  if (raw.applicabilityDimensions !== undefined) {
    if (schemaVersion !== 3) fail('KNOWLEDGE_MANIFEST_UNKNOWN_FIELD:applicabilityDimensions');
    if (!Array.isArray(raw.applicabilityDimensions) || !raw.applicabilityDimensions.length
        || raw.applicabilityDimensions.length > APPLICABILITY_DIMENSION_NAMES.length)
      fail('KNOWLEDGE_MANIFEST_APPLICABILITY_DIMENSIONS_INVALID');
    for (const name of raw.applicabilityDimensions) {
      if (typeof name !== 'string' || !APPLICABILITY_DIMENSION_NAMES.includes(name as typeof APPLICABILITY_DIMENSION_NAMES[number]))
        fail('KNOWLEDGE_MANIFEST_APPLICABILITY_DIMENSIONS_INVALID');
    }
    applicabilityDimensions = [...new Set(raw.applicabilityDimensions as string[])];
  }

  return deepFreeze({
    schemaVersion,
    pluginId,
    owner,
    source,
    taxonomy: {
      topics,
      ...(Object.keys(scenarioAliases).length ? { scenarioAliases } : {}),
      ...(Object.keys(topicGroups).length ? { topicGroups } : {}),
    },
    seeds,
    validators,
    capabilities,
    noMethodKnowledge,
    agent,
    feedback,
    goldenSet: {
      id: identifierValue(goldenRaw.id),
      version: identifierValue(goldenRaw.version),
      cases,
    },
    ...(corpus ? { corpus } : {}),
    scope,
    ...(clinicalRoles !== undefined ? { clinicalRoles } : {}),
    ...(clinicalRoleRequirements !== undefined ? { clinicalRoleRequirements } : {}),
    ...(raw.pluginVersion !== undefined ? { pluginVersion: identifierValue(raw.pluginVersion) } : {}),
    ...(Object.keys(topicMap).length ? { topicMap } : {}),
    ...(decisionPoints !== undefined ? { decisionPoints } : {}),
    ...(applicabilityDimensions !== undefined ? { applicabilityDimensions } : {}),
    ...(artifactSpec !== undefined ? { artifactSpec } : {}),
  });
}

function parseApplicabilityDimensions(value: unknown): ApplicabilityDimensions {
  const raw = object(value, 'KNOWLEDGE_MANIFEST_DECISION_POINT_INVALID');
  unknownKeys(raw, new Set<string>(APPLICABILITY_DIMENSION_NAMES), 'KNOWLEDGE_MANIFEST_DECISION_POINT_INVALID');
  const out: ApplicabilityDimensions = {};
  for (const dimension of APPLICABILITY_DIMENSION_NAMES) {
    if (raw[dimension] === undefined) continue;
    if (!Array.isArray(raw[dimension]) || !(raw[dimension] as unknown[]).length || (raw[dimension] as unknown[]).length > 64)
      fail('KNOWLEDGE_MANIFEST_DECISION_POINT_INVALID');
    const values = (raw[dimension] as unknown[]).map((item) => nonEmpty(item, 160));
    out[dimension] = [...new Set(values)];
  }
  return out;
}

/** 清单的决策点声明：第 3 版用显式声明；第 2 版/未声明的插件按既有工具—主题映射生成默认决策点
 *  （设计 7.3：第 2 版清单继续有效，未声明决策点的插件按现有工具映射生成默认决策点）。 */
export function decisionPointsOfManifest(manifest: KnowledgeManifest): DecisionPointDeclaration[] {
  if (manifest.decisionPoints !== undefined) return manifest.decisionPoints.map((point) => ({ ...point }));
  const topicMap = manifest.topicMap ?? {};
  const points: DecisionPointDeclaration[] = [];
  const seen = new Set<string>();
  for (const capability of manifest.capabilities) {
    let topics: string[];
    try {
      topics = resolveManifestTopics(manifest.pluginId, capability.topics, topicMap);
    } catch {
      continue;
    }
    const id = `${manifest.pluginId}:${capability.tool}`;
    if (seen.has(id)) continue;
    seen.add(id);
    points.push({
      id,
      scenario: '*',
      stage: 'tool',
      retrievalRequirement: 'CONDITIONAL',
      topics,
      failurePolicy: 'CONTINUE_WITH_ANNOTATION',
    });
  }
  return points;
}

/** 按场景筛选清单决策点：精确场景 + 通配 `*` 默认点。 */
export function decisionPointsForScenario(
  manifest: KnowledgeManifest,
  scenario: string,
): DecisionPointDeclaration[] {
  return decisionPointsOfManifest(manifest).filter((point) => point.scenario === scenario || point.scenario === '*');
}

function nonEmptyList(value: unknown, code: string): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 64) fail(code);
  const list = value.map((item) => nonEmpty(item, 512));
  return [...new Set(list)];
}

export function manifestDigest(manifest: KnowledgeManifest): string {
  return digest(manifest);
}

export function readKnowledgeManifest(path: string): KnowledgeManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('KNOWLEDGE_MANIFEST_UNREADABLE');
  }
  return parseKnowledgeManifest(parsed);
}

export interface RegisteredKnowledgeAgent {
  manifest: KnowledgeManifest;
  digest: string;
  registeredAt: string;
}
export type AgentRegistryEvent =
  | { operation: 'REGISTERED'; pluginId: string; version: string; digest: string; at: string }
  | { operation: 'DUPLICATE_IGNORED'; pluginId: string; version: string; digest: string; at: string }
  | { operation: 'ACTIVATED'; pluginId: string; version: string; at: string }
  | { operation: 'UNREGISTERED'; pluginId: string; version: string; at: string };

/** 注册表：同一插件可并存多个智能体版本（蓝绿/新旧同时运行），Run 按显式版本解析；
 *  重复的 (pluginId, agentVersion) 只有内容一致才算幂等，内容不同直接拒绝。 */
export class KnowledgeAgentRegistry {
  private readonly versions = new Map<string, Map<string, RegisteredKnowledgeAgent>>();
  private readonly active = new Map<string, string>();
  private readonly log: AgentRegistryEvent[] = [];

  register(value: unknown, options: { activate?: boolean } = {}): { pluginId: string; version: string; digest: string; status: 'REGISTERED' | 'EXISTING' } {
    // 无论调用方传的是 JSON 还是已解析对象，都重新走完整校验（不接受未校验的强制断言）。
    const checked = parseKnowledgeManifest(value);
    const pluginId = checked.pluginId;
    const version = checked.agent.version;
    const hash = manifestDigest(checked);
    const byVersion = this.versions.get(pluginId) ?? new Map<string, RegisteredKnowledgeAgent>();
    const existing = byVersion.get(version);
    const at = new Date().toISOString();
    if (existing) {
      if (existing.digest !== hash) throw new Error('KNOWLEDGE_AGENT_VERSION_CONFLICT');
      this.log.push({ operation: 'DUPLICATE_IGNORED', pluginId, version, digest: hash, at });
      return { pluginId, version, digest: hash, status: 'EXISTING' };
    }
    byVersion.set(version, { manifest: checked, digest: hash, registeredAt: at });
    this.versions.set(pluginId, byVersion);
    this.log.push({ operation: 'REGISTERED', pluginId, version, digest: hash, at });
    if (options.activate !== false && !this.active.has(pluginId)) {
      this.active.set(pluginId, version);
      this.log.push({ operation: 'ACTIVATED', pluginId, version, at });
    }
    return { pluginId, version, digest: hash, status: 'REGISTERED' };
  }

  /** 显式激活某版本（蓝绿切换）；Run 创建时必须按发布版本显式解析，不能依赖“最新”。 */
  activate(pluginId: string, version: string): void {
    identifier(pluginId);
    identifier(version);
    if (!this.versions.get(pluginId)?.has(version)) throw new Error('KNOWLEDGE_AGENT_NOT_REGISTERED');
    this.active.set(pluginId, version);
    this.log.push({ operation: 'ACTIVATED', pluginId, version, at: new Date().toISOString() });
  }

  unregister(pluginId: string, version?: string): number {
    identifier(pluginId);
    const byVersion = this.versions.get(pluginId);
    if (!byVersion) return 0;
    const targets = version === undefined ? [...byVersion.keys()] : (identifier(version), [version]);
    let removed = 0;
    for (const target of targets) {
      if (byVersion.delete(target)) {
        removed++;
        this.log.push({ operation: 'UNREGISTERED', pluginId, version: target, at: new Date().toISOString() });
      }
      if (this.active.get(pluginId) === target) this.active.delete(pluginId);
    }
    if (!byVersion.size) this.versions.delete(pluginId);
    return removed;
  }

  clinicalRoleSnapshot(): ClinicalRoleSnapshot {
    const manifests: ClinicalRoleManifestInput[] = [];
    for (const byVersion of this.versions.values()) {
      for (const entry of byVersion.values()) manifests.push({ manifest: entry.manifest, pluginVersion: entry.manifest.pluginVersion ?? entry.manifest.agent.version });
    }
    return createClinicalRoleSnapshot(manifests);
  }

  selectClinicalRoles(input: Parameters<typeof selectClinicalRoles>[1]): ClinicalRoleSelection {
    return selectClinicalRoles(this.clinicalRoleSnapshot(), input);
  }

  /** 不传版本时只解析“当前激活版本”；没有激活版本就不猜最新。 */
  resolve(pluginId: string, version?: string): KnowledgeManifest | undefined {
    const byVersion = this.versions.get(pluginId);
    if (!byVersion) return undefined;
    if (version !== undefined) return byVersion.get(version)?.manifest;
    const active = this.active.get(pluginId);
    return active === undefined ? undefined : byVersion.get(active)?.manifest;
  }

  activeVersion(pluginId: string): string | undefined {
    return this.active.get(pluginId);
  }

  list(): Array<{ pluginId: string; version: string; digest: string; active: boolean; owner: string; registeredAt: string }> {
    const rows: Array<{ pluginId: string; version: string; digest: string; active: boolean; owner: string; registeredAt: string }> = [];
    for (const [pluginId, byVersion] of this.versions) {
      for (const [version, entry] of byVersion) {
        rows.push({
          pluginId,
          version,
          digest: entry.digest,
          active: this.active.get(pluginId) === version,
          owner: entry.manifest.agent.owner,
          registeredAt: entry.registeredAt,
        });
      }
    }
    return rows.sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.version.localeCompare(b.version));
  }

  history(): AgentRegistryEvent[] {
    return this.log.map((entry) => ({ ...entry }));
  }
}
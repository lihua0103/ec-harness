/** Scenario 对象（架构 §4.6）的封闭合同：封闭键 + 必备字段 + 枚举校验。
 *  一切畸形声明在登记前以 SCENARIO_INVALID 拒绝，不在使用处兜底。 */
import { PlatformError } from '../registry.js';
import type { AutonomyLevel } from '@ec-clinical/platform-runtime';
import { EDC_BUILDER_ROLE_ALIASES } from './edc-build-roles.js';
import { isFormationId, type FormationId } from './formations.js';

/** 场景可声明的默认自治档位（SCN-01 / AUT-07）：A0–A3 封闭清单。 */
export const SCENARIO_AUTONOMY_LEVELS: readonly AutonomyLevel[] = ['A0', 'A1', 'A2', 'A3'];

/** 场景 ID 与应用/工件/岗位标识共用平台标识形状。 */
export const SCENARIO_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
/** 场景、风险等级都是部署元数据里的短标签，不是自由文本。 */
const SCENARIO_LABEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

export interface CoauthorLeadAuthor {
  /** 主笔岗位：起草并整合，不可降级。 */
  roleId: string;
  /** 主笔负责的文档部分。 */
  section: string;
  /** 主笔带入的经验（待业务核验的描述性文字）。 */
  experience?: string;
}

export interface CoauthorContribution {
  /** 文档部分（该行供稿岗位负责的范围）。 */
  section: string;
  /** 供稿岗位（每个岗位是一个独立 Run，不是给主笔戴帽子）。 */
  contributorRoles: string[];
  /** 分歧裁决岗位（如数据管理负责人对质疑规则裁决）。 */
  arbitrationRole?: string;
  /** 供稿岗位带入的经验。 */
  experience?: string;
  /** 可否降级；可降级行降级后由主笔补位并标注。 */
  degradable: boolean;
}

export interface CoauthorStructure {
  leadAuthor: CoauthorLeadAuthor;
  /** 供稿行：行数大于零即合著队形。 */
  contributions: CoauthorContribution[];
  /** 独立复核岗位：没有复核不放行，不可降级。 */
  independentReview?: { roleId: string; experience?: string };
}

/** 核验事实：业务与 QA 核验未发生前一律 { status: 'pending' }，不得写成已核验。 */
export interface ScenarioVerification {
  status: 'pending' | 'verified';
  verifiedBy?: string;
  verifiedAt?: string;
}

/** 独立性约束（SCN-01 / 架构 §4.6）：复核岗位与编写岗位的分离要求，以及复核是否必须是
 *  同 Work 的平级 Run。声明为 false 表示该场景不主张独立复核——放行判定按无独立 QC 处理，
 *  不得由调用方口头保证独立性。 */
export interface ScenarioIndependenceConstraints {
  reviewerMustDifferFromWritingRoles: boolean;
  reviewerMustBePeerRun: boolean;
}

/** 知识策略（SCN-01 / 架构 §4.6）：本场景允许的知识主题、候选知识的可用性与证据要求。
 *  镜头只在此策略内组织既有适用性字段；候选一律不进生产检索，故 candidatesExcluded 缺省 true
 *  且声明 false 按 SCENARIO_INVALID 拒绝（配置不能放宽知识诚实）。 */
export interface ScenarioKnowledgePolicy {
  /** 主题限制；缺省或空数组表示不限制，检索按角色知识镜头与任务需要自选。 */
  allowedTopics?: string[];
  candidatesExcluded: boolean;
  citationsRequired: boolean;
}

/** 知识策略里唯一允许的取值：候选不进生产检索（PLT-04 / SCN-01）。 */
const CANDIDATES_EXCLUDED = true;

export interface Scenario {
  id: string;
  /** 适用应用（appId 列表）。 */
  apps: string[];
  /** 输入工件类型（与 Run 的 inputManifest.artifacts 同一口径）。 */
  inputArtifacts: string[];
  /** 交付物类型。 */
  deliverables: string[];
  /** 合著结构：供稿岗位数大于零即合著队形。 */
  coauthorStructure?: CoauthorStructure;
  /** 模板场景的默认队形；自主规划场景可省略（队形由计划图推导）。 */
  defaultFormation?: FormationId;
  /** 规划模式：autonomous=Harness 规划器从岗位目录自主选角出步骤；template=按场景模板生成步骤。
   *  缺省 template（兼容仅声明模板结构的历史场景）。 */
  planningMode?: 'autonomous' | 'template';
  /** 必备角色（下限）；自主场景不声明。 */
  requiredRoles?: string[];
  /** 允许角色（上限）；缺省或空数组表示未设上限。 */
  allowedRoles?: string[];
  /** 供材角色（冻结声明，仅 edc.build 可声明）：只用于冻结计划的供材/执行分列，
   *  不是执行角色，不进计划步骤、不占 allowedRoles 上限、不新增任何权限。 */
  supplyRoles?: string[];
  /** 风险等级（D20 准入标签口径）。 */
  riskLevel: string;
  /** 默认自治档位（SCN-01 / AUT-07）：缺省时回退全局保守默认 A1 并带标注。 */
  defaultAutonomy?: AutonomyLevel;
  /** 场景预算声明（ORC-06 / NFR-13）：未声明时计划与降级判定沿用固定缺省倍数。 */
  budget?: ScenarioBudget;
  /** 独立性约束（SCN-01）：未声明时放行判定按「有独立复核」的既有口径，缺口如实标注。 */
  independenceConstraints?: ScenarioIndependenceConstraints;
  /** 知识策略（SCN-01）：未声明时按全局保守默认（候选不进检索、要求引用），缺口如实标注。 */
  knowledgePolicy?: ScenarioKnowledgePolicy;
  /** 待核验事项等说明；不编造未核验的事实。 */
  notes?: string;
  verification: ScenarioVerification;
}

/** 场景预算声明：单步 token 上限、场景总 token 上限、墙钟总时长上限（均为正整数），
 *  以及 ORC-06 的最大深度限额（依赖链步数上限，声明时为正整数）。 */
export interface ScenarioBudget {
  maxTokensPerStep: number;
  maxTotalTokens: number;
  maxWallMs: number;
  maxDepth?: number;
}

const SCENARIO_KEYS = [
  'id', 'apps', 'inputArtifacts', 'deliverables', 'coauthorStructure', 'defaultFormation', 'planningMode',
  'requiredRoles', 'allowedRoles', 'supplyRoles', 'riskLevel', 'defaultAutonomy', 'budget',
  'independenceConstraints', 'knowledgePolicy', 'notes', 'verification',
] as const;
const INDEPENDENCE_KEYS = ['reviewerMustDifferFromWritingRoles', 'reviewerMustBePeerRun'] as const;
const KNOWLEDGE_POLICY_KEYS = ['allowedTopics', 'candidatesExcluded', 'citationsRequired'] as const;
const COAUTHOR_KEYS = ['leadAuthor', 'contributions', 'independentReview'] as const;
const LEAD_KEYS = ['roleId', 'section', 'experience'] as const;
const CONTRIBUTION_KEYS = ['section', 'contributorRoles', 'arbitrationRole', 'experience', 'degradable'] as const;
const REVIEW_KEYS = ['roleId', 'experience'] as const;
const VERIFICATION_KEYS = ['status', 'verifiedBy', 'verifiedAt'] as const;

function fail(detail: string): never {
  throw new PlatformError('SCENARIO_INVALID', detail);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const closedKeys = (value: Record<string, unknown>, allowed: readonly string[], what: string): void => {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${what}.unknownKey:${key}`);
  }
};

const label = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !SCENARIO_LABEL.test(value)) fail(`${what}`);
  return value;
};

const labelList = (value: unknown, what: string, min: number): string[] => {
  if (!Array.isArray(value) || value.length < min || value.length > 64) fail(what);
  return value.map((item) => label(item, `${what}[]`));
};

/** 交付物类型沿用应用的 resultTypes 口径（业务命名文本），不是 ASCII 标签。 */
const textList = (value: unknown, what: string): string[] => {
  if (!Array.isArray(value) || value.length > 64) fail(what);
  return value.map((item) => {
    if (typeof item !== 'string' || !item.trim() || item.length > 200) fail(`${what}[]`);
    return item;
  });
};

const optionalText = (value: unknown, what: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > 500) fail(what);
  return value;
};

const parseLeadAuthor = (value: unknown): CoauthorLeadAuthor => {
  if (!isPlainObject(value)) fail('coauthorStructure.leadAuthor');
  closedKeys(value, LEAD_KEYS, 'coauthorStructure.leadAuthor');
  if (typeof value.roleId !== 'string' || !SCENARIO_ID.test(value.roleId)) fail('coauthorStructure.leadAuthor.roleId');
  if (typeof value.section !== 'string' || !value.section.trim() || value.section.length > 200) {
    fail('coauthorStructure.leadAuthor.section');
  }
  return {
    roleId: value.roleId,
    section: value.section,
    experience: optionalText(value.experience, 'coauthorStructure.leadAuthor.experience'),
  };
};

const parseContribution = (value: unknown): CoauthorContribution => {
  if (!isPlainObject(value)) fail('coauthorStructure.contributions[]');
  closedKeys(value, CONTRIBUTION_KEYS, 'coauthorStructure.contributions[]');
  if (typeof value.section !== 'string' || !value.section.trim() || value.section.length > 200) {
    fail('coauthorStructure.contributions[].section');
  }
  const contributorRoles = labelList(value.contributorRoles, 'coauthorStructure.contributions[].contributorRoles', 1);
  if (typeof value.degradable !== 'boolean') fail('coauthorStructure.contributions[].degradable');
  return {
    section: value.section,
    contributorRoles,
    arbitrationRole: value.arbitrationRole === undefined ? undefined : label(value.arbitrationRole, 'coauthorStructure.contributions[].arbitrationRole'),
    experience: optionalText(value.experience, 'coauthorStructure.contributions[].experience'),
    degradable: value.degradable,
  };
};

const parseCoauthorStructure = (value: unknown): CoauthorStructure => {
  if (!isPlainObject(value)) fail('coauthorStructure');
  closedKeys(value, COAUTHOR_KEYS, 'coauthorStructure');
  if (!Array.isArray(value.contributions) || value.contributions.length < 1 || value.contributions.length > 32) {
    fail('coauthorStructure.contributions');
  }
  const independentReviewRaw = value.independentReview;
  let independentReview: CoauthorStructure['independentReview'];
  if (independentReviewRaw !== undefined) {
    if (!isPlainObject(independentReviewRaw)) fail('coauthorStructure.independentReview');
    closedKeys(independentReviewRaw, REVIEW_KEYS, 'coauthorStructure.independentReview');
    if (typeof independentReviewRaw.roleId !== 'string' || !SCENARIO_ID.test(independentReviewRaw.roleId)) {
      fail('coauthorStructure.independentReview.roleId');
    }
    independentReview = {
      roleId: independentReviewRaw.roleId,
      experience: optionalText(independentReviewRaw.experience, 'coauthorStructure.independentReview.experience'),
    };
  }
  return {
    leadAuthor: parseLeadAuthor(value.leadAuthor),
    contributions: value.contributions.map(parseContribution),
    independentReview,
  };
};

const parseVerification = (value: unknown): ScenarioVerification => {
  if (!isPlainObject(value)) fail('verification');
  closedKeys(value, VERIFICATION_KEYS, 'verification');
  if (value.status !== 'pending' && value.status !== 'verified') fail('verification.status');
  if (value.status === 'verified') {
    if (typeof value.verifiedBy !== 'string' || !value.verifiedBy.trim() || value.verifiedBy.length > 100) {
      fail('verification.verifiedBy');
    }
    if (typeof value.verifiedAt !== 'string' || Number.isNaN(Date.parse(value.verifiedAt))) {
      fail('verification.verifiedAt');
    }
    return { status: 'verified', verifiedBy: value.verifiedBy, verifiedAt: value.verifiedAt };
  }
  for (const key of ['verifiedBy', 'verifiedAt'] as const) {
    if (value[key] !== undefined) fail(`verification.${key} requires status=verified`);
  }
  return { status: 'pending' };
};

/** 封闭解析：未知键、缺必备字段、非法枚举、畸形结构一律 SCENARIO_INVALID（带字段定位）。 */
export function parseScenario(value: unknown): Scenario {
  if (!isPlainObject(value)) fail('scenario');
  closedKeys(value, SCENARIO_KEYS, 'scenario');
  for (const key of ['id', 'apps', 'inputArtifacts', 'deliverables', 'riskLevel', 'verification'] as const) {
    if (value[key] === undefined) fail(`missing:${key}`);
  }
  if (typeof value.id !== 'string' || !SCENARIO_ID.test(value.id)) fail('id');
  if (value.defaultFormation !== undefined && !isFormationId(value.defaultFormation)) fail('defaultFormation');
  if (value.planningMode !== undefined && value.planningMode !== 'autonomous' && value.planningMode !== 'template') fail('planningMode');
  const scenario: Scenario = {
    id: value.id,
    apps: labelList(value.apps, 'apps', 1),
    inputArtifacts: labelList(value.inputArtifacts, 'inputArtifacts', 0),
    deliverables: textList(value.deliverables, 'deliverables'),
    ...(value.defaultFormation === undefined ? {} : { defaultFormation: value.defaultFormation as FormationId }),
    ...(value.planningMode === undefined ? {} : { planningMode: value.planningMode as 'autonomous' | 'template' }),
    ...(value.requiredRoles === undefined ? {} : { requiredRoles: labelList(value.requiredRoles, 'requiredRoles', 0) }),
    riskLevel: label(value.riskLevel, 'riskLevel'),
    verification: parseVerification(value.verification),
  };
  if (value.coauthorStructure !== undefined) scenario.coauthorStructure = parseCoauthorStructure(value.coauthorStructure);
  if (value.allowedRoles !== undefined) scenario.allowedRoles = labelList(value.allowedRoles, 'allowedRoles', 0);
  if (value.supplyRoles !== undefined) {
    // 供材字段只给 edc.build：其他场景声明一律拒绝，旧场景不声明保持兼容。
    if (scenario.id !== 'edc.build') fail('supplyRoles');
    const supplyRoles = labelList(value.supplyRoles, 'supplyRoles', 1);
    if (new Set(supplyRoles).size !== supplyRoles.length) fail('supplyRoles.duplicate');
    for (const roleId of supplyRoles) {
      // 登记即校验别名白名单：执行角色（如 clinical.qa）不得混入供材声明。
      if (!(EDC_BUILDER_ROLE_ALIASES as readonly string[]).includes(roleId)) fail('supplyRoles.alias');
    }
    scenario.supplyRoles = supplyRoles;
  }
  if (value.defaultAutonomy !== undefined) {
    if (typeof value.defaultAutonomy !== 'string'
      || !SCENARIO_AUTONOMY_LEVELS.includes(value.defaultAutonomy as AutonomyLevel)) {
      fail('defaultAutonomy');
    }
    scenario.defaultAutonomy = value.defaultAutonomy as AutonomyLevel;
  }
  if (value.budget !== undefined) scenario.budget = parseBudget(value.budget);
  if (value.independenceConstraints !== undefined) {
    scenario.independenceConstraints = parseIndependenceConstraints(value.independenceConstraints);
  }
  if (value.knowledgePolicy !== undefined) scenario.knowledgePolicy = parseKnowledgePolicy(value.knowledgePolicy);
  if (value.notes !== undefined) scenario.notes = optionalText(value.notes, 'notes');
  return scenario;
}

/** 独立性约束解析：封闭键 + 两个布尔；缺任一字段即拒（独立性不能靠缺省猜）。 */
const parseIndependenceConstraints = (value: unknown): ScenarioIndependenceConstraints => {
  if (!isPlainObject(value)) fail('independenceConstraints');
  closedKeys(value, INDEPENDENCE_KEYS, 'independenceConstraints');
  for (const key of INDEPENDENCE_KEYS) {
    if (typeof value[key] !== 'boolean') fail(`independenceConstraints.${key}`);
  }
  return {
    reviewerMustDifferFromWritingRoles: value.reviewerMustDifferFromWritingRoles as boolean,
    reviewerMustBePeerRun: value.reviewerMustBePeerRun as boolean,
  };
};

/** 知识策略解析：封闭键 + 主题清单 + 两个布尔；候选不入生产检索是平台不变量，
 *  声明 candidatesExcluded=false 直接拒绝，不因场景声明放宽知识诚实。 */
const parseKnowledgePolicy = (value: unknown): ScenarioKnowledgePolicy => {
  if (!isPlainObject(value)) fail('knowledgePolicy');
  closedKeys(value, KNOWLEDGE_POLICY_KEYS, 'knowledgePolicy');
  const allowedTopics = value.allowedTopics === undefined
    ? undefined
    : labelList(value.allowedTopics, 'knowledgePolicy.allowedTopics', 0);
  for (const key of ['candidatesExcluded', 'citationsRequired'] as const) {
    if (typeof value[key] !== 'boolean') fail(`knowledgePolicy.${key}`);
  }
  if (value.candidatesExcluded !== CANDIDATES_EXCLUDED) {
    fail('knowledgePolicy.candidatesExcluded');
  }
  return {
    ...(allowedTopics === undefined ? {} : { allowedTopics }),
    candidatesExcluded: CANDIDATES_EXCLUDED,
    citationsRequired: value.citationsRequired as boolean,
  };
};

const BUDGET_KEYS = ['maxTokensPerStep', 'maxTotalTokens', 'maxWallMs', 'maxDepth'] as const;

/** 预算声明解析：封闭键 + 正整数；畸形声明按 SCENARIO_INVALID 拒绝。
 *  ORC-06：maxDepth 为可选的最大深度限额，声明时同样必须是正整数。 */
const parseBudget = (value: unknown): ScenarioBudget => {
  if (!isPlainObject(value)) fail('budget');
  closedKeys(value, BUDGET_KEYS, 'budget');
  const positive = (field: 'maxTokensPerStep' | 'maxTotalTokens' | 'maxWallMs' | 'maxDepth'): number => {
    const fieldValue = value[field];
    if (typeof fieldValue !== 'number' || !Number.isSafeInteger(fieldValue) || fieldValue < 1) fail(`budget.${field}`);
    return fieldValue;
  };
  const parsed: ScenarioBudget = {
    maxTokensPerStep: positive('maxTokensPerStep'),
    maxTotalTokens: positive('maxTotalTokens'),
    maxWallMs: positive('maxWallMs'),
  };
  if (value.maxDepth !== undefined) parsed.maxDepth = positive('maxDepth');
  return parsed;
};

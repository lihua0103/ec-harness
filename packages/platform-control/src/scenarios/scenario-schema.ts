/** Scenario 对象（架构 §4.6）的封闭合同：封闭键 + 必备字段 + 枚举校验。
 *  一切畸形声明在登记前以 SCENARIO_INVALID 拒绝，不在使用处兜底。 */
import { PlatformError } from '../registry.js';
import type { AutonomyLevel } from '@ec-clinical/platform-runtime';
import { isFormationId, type FormationId } from './formations.js';

/** 场景可声明的默认自治档位（SCN-01 / AUT-07）：A0–A3 封闭清单。 */
export const SCENARIO_AUTONOMY_LEVELS: readonly AutonomyLevel[] = ['A0', 'A1', 'A2', 'A3'];

/** 场景 ID 与应用/工件/岗位标识共用平台标识形状。 */
const SCENARIO_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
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
  /** 默认队形（无合著结构时生效）。 */
  defaultFormation: FormationId;
  /** 必备角色（下限）。 */
  requiredRoles: string[];
  /** 允许角色（上限）；缺省或空数组表示未设上限。 */
  allowedRoles?: string[];
  /** 风险等级（D20 准入标签口径）。 */
  riskLevel: string;
  /** 默认自治档位（SCN-01 / AUT-07）：缺省时回退全局保守默认 A1 并带标注。 */
  defaultAutonomy?: AutonomyLevel;
  /** 场景预算声明（ORC-06 / NFR-13）：未声明时计划与降级判定沿用固定缺省倍数。 */
  budget?: ScenarioBudget;
  /** 待核验事项等说明；不编造未核验的事实。 */
  notes?: string;
  verification: ScenarioVerification;
}

/** 场景预算声明：单步 token 上限、场景总 token 上限、墙钟总时长上限（均为正整数）。 */
export interface ScenarioBudget {
  maxTokensPerStep: number;
  maxTotalTokens: number;
  maxWallMs: number;
}

const SCENARIO_KEYS = [
  'id', 'apps', 'inputArtifacts', 'deliverables', 'coauthorStructure', 'defaultFormation',
  'requiredRoles', 'allowedRoles', 'riskLevel', 'defaultAutonomy', 'budget', 'notes', 'verification',
] as const;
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
  for (const key of ['id', 'apps', 'inputArtifacts', 'deliverables', 'defaultFormation', 'requiredRoles', 'riskLevel', 'verification'] as const) {
    if (value[key] === undefined) fail(`missing:${key}`);
  }
  if (typeof value.id !== 'string' || !SCENARIO_ID.test(value.id)) fail('id');
  if (!isFormationId(value.defaultFormation)) fail('defaultFormation');
  const scenario: Scenario = {
    id: value.id,
    apps: labelList(value.apps, 'apps', 1),
    inputArtifacts: labelList(value.inputArtifacts, 'inputArtifacts', 0),
    deliverables: textList(value.deliverables, 'deliverables'),
    defaultFormation: value.defaultFormation,
    requiredRoles: labelList(value.requiredRoles, 'requiredRoles', 1),
    riskLevel: label(value.riskLevel, 'riskLevel'),
    verification: parseVerification(value.verification),
  };
  if (value.coauthorStructure !== undefined) scenario.coauthorStructure = parseCoauthorStructure(value.coauthorStructure);
  if (value.allowedRoles !== undefined) scenario.allowedRoles = labelList(value.allowedRoles, 'allowedRoles', 0);
  if (value.defaultAutonomy !== undefined) {
    if (typeof value.defaultAutonomy !== 'string'
      || !SCENARIO_AUTONOMY_LEVELS.includes(value.defaultAutonomy as AutonomyLevel)) {
      fail('defaultAutonomy');
    }
    scenario.defaultAutonomy = value.defaultAutonomy as AutonomyLevel;
  }
  if (value.budget !== undefined) scenario.budget = parseBudget(value.budget);
  if (value.notes !== undefined) scenario.notes = optionalText(value.notes, 'notes');
  return scenario;
}

const BUDGET_KEYS = ['maxTokensPerStep', 'maxTotalTokens', 'maxWallMs'] as const;

/** 预算声明解析：封闭键 + 三个正整数；畸形声明按 SCENARIO_INVALID 拒绝。 */
const parseBudget = (value: unknown): ScenarioBudget => {
  if (!isPlainObject(value)) fail('budget');
  closedKeys(value, BUDGET_KEYS, 'budget');
  const positive = (field: 'maxTokensPerStep' | 'maxTotalTokens' | 'maxWallMs'): number => {
    const fieldValue = value[field];
    if (typeof fieldValue !== 'number' || !Number.isSafeInteger(fieldValue) || fieldValue < 1) fail(`budget.${field}`);
    return fieldValue;
  };
  return {
    maxTokensPerStep: positive('maxTokensPerStep'),
    maxTotalTokens: positive('maxTotalTokens'),
    maxWallMs: positive('maxWallMs'),
  };
};

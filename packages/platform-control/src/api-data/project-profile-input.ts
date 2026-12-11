/** 控制面 → 工作台的项目档案入参纯映射（只做字段映射，不读库、不写库、无副作用）。
 *
 *  合同来源：packages/platform-workbench/src/view-models/project-profile-panel.ts 的
 *  `ProjectProfileInput`（`buildProjectProfilePanel` 的入参同构）。控制面不 import
 *  工作台包，这里只做结构相同的镜像；档案形状同知识包的检索档案（同构镜像，不 import
 *  知识包）。字段值、置信度、证据位置缺记录的如实不设；形状对不上的字段按
 *  PROJECT_PROFILE_SHAPE_INVALID 拒收，不猜、不补造。
 */
import { PlatformError } from '../registry.js';

/** 证据位置（同知识包 ProfileEvidence 的镜像形状）。 */
export interface ProfileEvidence {
  /** 来源种类：方案或 ALS。 */
  readonly kind: 'protocol' | 'als';
  /** 页码/单元格定位。 */
  readonly locator: string;
  /** 来源工件内容摘要。 */
  readonly digest: string;
}

/** 单个档案字段（同知识包 ProfileField 的镜像形状）；value 为 null 表示未抽到。 */
export interface ProfileField {
  readonly value: string | null;
  readonly confidence: 'high' | 'low' | 'unknown';
  readonly evidence: readonly ProfileEvidence[];
}

/** 档案固定十字段之一的键（同知识包 ProfileFieldKey）。 */
export type ProfileFieldKey =
  | 'edcFamily' | 'edcVersion' | 'studyType' | 'phase' | 'design'
  | 'visitStructureSummary' | 'therapeuticArea' | 'deliveryLanguage' | 'protocolVersion' | 'alsVersion';

/** 档案固定十字段（同知识包 ProjectProfile 的镜像形状）。 */
export type ProjectProfile = Record<ProfileFieldKey, ProfileField>;

/** 检索档案（同知识包 RetrievalProfile 的镜像形状）。 */
export interface RetrievalProfile {
  readonly profile: ProjectProfile;
  /** 档案所属的检索修订号。 */
  readonly revision: number;
  /** 档案状态：draft 未确认，confirmed 已确认。 */
  readonly status: 'draft' | 'confirmed';
  /** 待确认的新修订号（缺省表示没有待确认版本）。 */
  readonly pendingRevision?: number;
}

/** 档案字段种类（工作台 ProfileFieldKind 的镜像形状）。 */
export type ProfileFieldKind =
  | 'edc-family-version' | 'study-type' | 'phase' | 'design' | 'visit-structure-summary'
  | 'therapeutic-area' | 'delivery-language' | 'protocol-version' | 'als-version';

/** 一条档案字段输入（工作台 ProfileFieldInput 的镜像形状）。 */
export interface ProfileFieldInput {
  /** 字段种类。 */
  readonly kind: ProfileFieldKind;
  /** 字段值（未抽到不给）。 */
  readonly value?: string;
  /** 置信度 0..1（unknown 不给：缺省即由工作台按未记录置信处理）。 */
  readonly confidence?: number;
  /** 证据定位：方案页码或 ALS 单元格（无证据不给）。 */
  readonly evidenceLocation?: string;
}

/** 项目档案输入（工作台 ProjectProfileInput 的镜像形状）。 */
export interface ProjectProfileInput {
  /** 项目 id。 */
  readonly projectId?: string;
  /** 档案字段。 */
  readonly fields?: readonly ProfileFieldInput[];
}

/** 档案十字段的工作台种类：EDC 族与版本共用一种，其余一一对应。 */
const KIND_BY_KEY: Record<ProfileFieldKey, ProfileFieldKind> = {
  edcFamily: 'edc-family-version',
  edcVersion: 'edc-family-version',
  studyType: 'study-type',
  phase: 'phase',
  design: 'design',
  visitStructureSummary: 'visit-structure-summary',
  therapeuticArea: 'therapeutic-area',
  deliveryLanguage: 'delivery-language',
  protocolVersion: 'protocol-version',
  alsVersion: 'als-version',
};

/** 十字段键，固定顺序（同知识包 PROFILE_FIELD_KEYS）。 */
const FIELD_KEYS: readonly ProfileFieldKey[] = [
  'edcFamily', 'edcVersion', 'studyType', 'phase', 'design',
  'visitStructureSummary', 'therapeuticArea', 'deliveryLanguage', 'protocolVersion', 'alsVersion',
];

/** 置信度枚举 → 0..1 数值：high 进已确认（1），low 待确认（0.5，低于工作台 0.8 阈值），
 *  unknown 无记录（不给，由工作台按缺置信处理）。 */
const CONFIDENCE_BY_LEVEL: Record<ProfileField['confidence'], number | undefined> = {
  high: 1,
  low: 0.5,
  unknown: undefined,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function shapeError(field: string, what: string): PlatformError {
  return new PlatformError('PROJECT_PROFILE_SHAPE_INVALID', `档案字段 ${field} ${what}`);
}

/** 校验并映射单个档案字段；形状对不上抛 PROJECT_PROFILE_SHAPE_INVALID。 */
function profileFieldInputOf(key: ProfileFieldKey, value: unknown): ProfileFieldInput {
  const field = `profile.${key}`;
  if (!isRecord(value)) throw shapeError(field, '必须为对象');
  if (value.value !== null && typeof value.value !== 'string') throw shapeError(field, 'value 非字符串');
  if (value.confidence !== 'high' && value.confidence !== 'low' && value.confidence !== 'unknown') {
    throw shapeError(field, '置信度非枚举');
  }
  if (!Array.isArray(value.evidence)) throw shapeError(field, '证据必须为数组');
  const locators: string[] = [];
  for (const entry of value.evidence) {
    if (!isRecord(entry) || typeof entry.locator !== 'string') throw shapeError(field, '证据条目定位非字符串');
    locators.push(entry.locator);
  }
  const input: { -readonly [K in keyof ProfileFieldInput]: ProfileFieldInput[K] } = { kind: KIND_BY_KEY[key] };
  if (typeof value.value === 'string' && value.value.trim() !== '') input.value = value.value;
  const confidence = CONFIDENCE_BY_LEVEL[value.confidence as ProfileField['confidence']];
  if (confidence !== undefined) input.confidence = confidence;
  if (locators.length > 0 && locators[0].trim() !== '') input.evidenceLocation = locators[0];
  return input;
}

/** 由检索档案推导工作台项目档案入参：没有档案只含 projectId；有档案则把十字段逐个映射
 *  （种类按键对应，value/confidence/evidenceLocation 有记录才给，证据取第一条定位）。
 *  形状对不上的字段抛 PlatformError('PROJECT_PROFILE_SHAPE_INVALID')。 */
export function projectProfileInputOf(projectId: string, profile: RetrievalProfile | undefined): ProjectProfileInput {
  if (profile === undefined) return { projectId };
  if (!isRecord(profile)) throw new PlatformError('PROJECT_PROFILE_SHAPE_INVALID', '检索档案必须为对象');
  if (profile.status !== 'draft' && profile.status !== 'confirmed') {
    throw new PlatformError('PROJECT_PROFILE_SHAPE_INVALID', '检索档案状态非枚举');
  }
  if (!isRecord(profile.profile)) throw new PlatformError('PROJECT_PROFILE_SHAPE_INVALID', '档案十字段必须为对象');
  return {
    projectId,
    fields: FIELD_KEYS.map((key) => profileFieldInputOf(key, profile.profile[key])),
  };
}

/** 项目档案（ProjectProfile）的版本化对象与处置规则（PRJ-01/03/04/06）。
 *
 *  字段清单取自需求 PRJ-01（方案与 ALS 抽取的固定十字段：EDC 族与版本、研究类型、分期、
 *  设计、访视结构摘要、治疗领域、交付语言、方案版本、ALS 版本；形状同
 *  `api-data/project-profile-input.ts` 的镜像）。档案由执行域抽取产生，不由用户填写。
 *
 *  - PRJ-03 低置信项标「待确认」，整档案只进草稿：不参与绑定收窄、路由或任何正式判定。
 *  - PRJ-04 方案/ALS 新版本触发重抽，产生版本号 +1 的新修订，旧修订保留不改。
 *  - PRJ-06 档案只允许三种用途：绑定收窄、覆盖统计、使用账维度。
 *
 *  本文件自带独立入口（含落库 store），不改 store.ts / projects.ts 的既有实现。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import { applyProjectProfileSchema } from './profile-schema.js';

/** 档案固定十字段键，顺序与需求 PRJ-01 逐项对应。 */
export const PROFILE_FIELD_KEYS = [
  'edcFamily',
  'edcVersion',
  'studyType',
  'phase',
  'design',
  'visitStructureSummary',
  'therapeuticArea',
  'deliveryLanguage',
  'protocolVersion',
  'alsVersion',
] as const;

export type ProfileFieldKey = (typeof PROFILE_FIELD_KEYS)[number];

/** 证据位置：方案页码或 ALS 单元格；digest 是来源工件内容的摘要。 */
export interface ProfileEvidence {
  readonly kind: 'protocol' | 'als';
  readonly locator: string;
  readonly digest: string;
}

/** 单个档案字段：未抽到的值保持 null，不补造；低置信或未知一律待确认。 */
export interface ProfileField {
  readonly value: string | null;
  /** 置信度 0..1；unknown 与低置信都在阈值以下。 */
  readonly confidence: number;
  readonly needsConfirmation: boolean;
  readonly evidence: readonly ProfileEvidence[];
}

export type ProfileFields = Readonly<Record<ProfileFieldKey, ProfileField>>;

/** 来源修订：方案与 ALS 各自带版本标识，任一变化都要重抽（PRJ-04）。 */
export interface SourceRevision {
  readonly protocolVersion: string;
  readonly alsVersion: string;
}

export type ProfileStatus = 'draft' | 'confirmed';

/** PRJ-08：版本适用分片与业务生效时点。未声明适用范围＝UNKNOWN，不按「全中心全时点」
 *  自动采用；要显式声明全部中心须写通配 `'*'`。 */
export interface ProfileApplicability {
  readonly centerIds?: readonly string[];
  readonly effectiveFrom?: string;
  readonly effectiveTo?: string;
}

/** PRJ-08：适用范围判定三态。 */
export type ProfileApplicabilityVerdict = 'APPLICABLE' | 'NOT_APPLICABLE' | 'UNKNOWN';

/** 一个档案版本。旧版本永不改写：重抽只追加 version + 1 的新对象。 */
export interface ProjectProfileVersion {
  readonly projectId: string;
  readonly version: number;
  readonly status: ProfileStatus;
  readonly fields: ProfileFields;
  readonly sources: SourceRevision;
  readonly applicability?: ProfileApplicability;
  readonly createdAt: string;
}

/** 工作台现行阈值 0.8：低于该值的字段必须标待确认。 */
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.8;

/** 档案允许的用途（PRJ-06）：绑定收窄输入、覆盖统计、使用账维度，此外一律拒绝。 */
export const ARCHIVE_USAGE_PURPOSES = ['binding-narrowing', 'statistics', 'usage-ledger'] as const;
export type ArchiveUsagePurpose = (typeof ARCHIVE_USAGE_PURPOSES)[number];

const USAGE_PURPOSE_SET: ReadonlySet<string> = new Set(ARCHIVE_USAGE_PURPOSES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(field: string): PlatformError {
  return new PlatformError('PROJECT_PROFILE_INVALID', field);
}

function checkThreshold(threshold: number): void {
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw invalid('threshold');
  }
}

function checkSourceRevision(source: unknown): SourceRevision {
  if (!isRecord(source)) throw invalid('sources');
  const protocolVersion = source.protocolVersion;
  const alsVersion = source.alsVersion;
  if (typeof protocolVersion !== 'string' || protocolVersion.trim() === '' || protocolVersion.length > 200) {
    throw invalid('sources.protocolVersion');
  }
  if (typeof alsVersion !== 'string' || alsVersion.trim() === '' || alsVersion.length > 200) {
    throw invalid('sources.alsVersion');
  }
  return { protocolVersion: protocolVersion.trim(), alsVersion: alsVersion.trim() };
}

/** 校验证据：定位与摘要非空；字段有值时必须能回溯到方案页码或 ALS 单元格（PRJ-01）。 */
function checkEvidenceOf(key: ProfileFieldKey, value: unknown): readonly ProfileEvidence[] {
  if (!Array.isArray(value)) throw invalid(`fields.${key}.evidence`);
  const evidence: ProfileEvidence[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) throw invalid(`fields.${key}.evidence`);
    if (entry.kind !== 'protocol' && entry.kind !== 'als') throw invalid(`fields.${key}.evidence.kind`);
    if (typeof entry.locator !== 'string' || entry.locator.trim() === '') {
      throw invalid(`fields.${key}.evidence.locator`);
    }
    if (typeof entry.digest !== 'string' || entry.digest.trim() === '') {
      throw invalid(`fields.${key}.evidence.digest`);
    }
    evidence.push({ kind: entry.kind, locator: entry.locator.trim(), digest: entry.digest.trim() });
  }
  return evidence;
}

/** 校验并规范化抽取出的十字段；形状对不上直接拒收，不猜、不补造。 */
export function validateProfileFields(value: unknown): ProfileFields {
  if (!isRecord(value)) throw invalid('fields');
  const fields: Partial<Record<ProfileFieldKey, ProfileField>> = {};
  for (const key of PROFILE_FIELD_KEYS) {
    const field = value[key];
    if (!isRecord(field)) throw invalid(`fields.${key}`);
    const rawValue = field.value;
    if (rawValue !== null && typeof rawValue !== 'string') throw invalid(`fields.${key}.value`);
    if (typeof field.confidence !== 'number' || !Number.isFinite(field.confidence)
      || field.confidence < 0 || field.confidence > 1) {
      throw invalid(`fields.${key}.confidence`);
    }
    const evidence = checkEvidenceOf(key, field.evidence);
    const trimmed = rawValue === null ? null : rawValue.trim();
    if (trimmed !== null && trimmed !== '' && evidence.length === 0) {
      throw invalid(`fields.${key}.evidence`);
    }
    fields[key] = {
      value: trimmed === '' ? null : trimmed,
      confidence: field.confidence,
      needsConfirmation: field.needsConfirmation === true,
      evidence,
    };
  }
  return fields as ProfileFields;
}

/** PRJ-03：低于阈值的字段标 needsConfirmation:true，未抽到的未知字段同样待确认；
 *  整档案强制 status='draft'，只进草稿，不参与收窄/路由/正式判定。纯函数，不改入参。 */
export function markLowConfidenceDraft(
  profile: ProjectProfileVersion,
  threshold: number = DEFAULT_CONFIDENCE_THRESHOLD,
): ProjectProfileVersion {
  checkThreshold(threshold);
  const fields: Partial<Record<ProfileFieldKey, ProfileField>> = {};
  for (const key of PROFILE_FIELD_KEYS) {
    const field = profile.fields[key];
    if (!field) throw invalid(`fields.${key}`);
    const needsConfirmation = field.value === null || field.confidence < threshold;
    fields[key] = { ...field, needsConfirmation };
  }
  return { ...profile, status: 'draft', fields: fields as ProfileFields };
}

/** PRJ-04：比较方案/ALS 修订，返回是否需要重抽及变化的来源。 */
export interface SourceRevisionChange {
  readonly reExtractRequired: boolean;
  readonly changedSources: readonly ('protocol' | 'als')[];
}

export function detectSourceRevisionChange(
  oldRevision: SourceRevision,
  newRevision: SourceRevision,
): SourceRevisionChange {
  const before = checkSourceRevision(oldRevision);
  const after = checkSourceRevision(newRevision);
  const changedSources: ('protocol' | 'als')[] = [];
  if (before.protocolVersion !== after.protocolVersion) changedSources.push('protocol');
  if (before.alsVersion !== after.alsVersion) changedSources.push('als');
  return { reExtractRequired: changedSources.length > 0, changedSources };
}

/** PRJ-08：按中心与业务时点判定版本适用性。未声明适用范围返回 UNKNOWN（不自动采用）；
 *  显式 `'*'` 表示全部中心；生效时点为闭区间。 */
export function centerApplicabilityOf(
  version: Pick<ProjectProfileVersion, 'applicability'>,
  centerId: string,
  at: string,
): ProfileApplicabilityVerdict {
  const scope = version.applicability;
  if (scope === undefined) return 'UNKNOWN';
  if (scope.centerIds !== undefined && !scope.centerIds.includes('*') && !scope.centerIds.includes(centerId)) {
    return 'NOT_APPLICABLE';
  }
  if (scope.effectiveFrom && at < scope.effectiveFrom) return 'NOT_APPLICABLE';
  if (scope.effectiveTo && at > scope.effectiveTo) return 'NOT_APPLICABLE';
  return 'APPLICABLE';
}

/** PRJ-08：按中心与业务时点判定版本适用性；只有明确适用才返回 true，未声明按不适用处理。 */
export function profileAppliesToCenter(version: ProjectProfileVersion, centerId: string, at: string): boolean {
  return centerApplicabilityOf(version, centerId, at) === 'APPLICABLE';
}

/** 抽取器：给定新来源修订，返回十字段（形状由 validateProfileFields 校验）。 */
export type FieldExtractor = (source: SourceRevision) => ProfileFields;

/** PRJ-04：新版本到来时重抽，产生 version + 1 的新档案；旧档案对象不被改写（保留旧修订）。
 *  新档案未经确认，一律先落草稿；低置信/未知字段按阈值标待确认（PRJ-03）。 */
export function reExtract(
  previous: ProjectProfileVersion,
  newSource: SourceRevision,
  extractor: FieldExtractor,
  options: { threshold?: number; now?: Date } = {},
): ProjectProfileVersion {
  if (typeof extractor !== 'function') throw invalid('extractor');
  const source = checkSourceRevision(newSource);
  const threshold = options.threshold ?? DEFAULT_CONFIDENCE_THRESHOLD;
  checkThreshold(threshold);
  if (!Number.isInteger(previous.version) || previous.version < 1) throw invalid('previous.version');
  const createdAt = (options.now ?? new Date()).toISOString();
  const extracted = validateProfileFields(extractor(source));
  const next: ProjectProfileVersion = {
    projectId: previous.projectId,
    version: previous.version + 1,
    status: 'draft',
    fields: extracted,
    sources: source,
    applicability: previous.applicability,
    createdAt,
  };
  return markLowConfidenceDraft(next, threshold);
}

/** PRJ-06：档案只允许三种用途；其他用途一律拒绝。 */
export function assertArchiveUsage(purpose: string): ArchiveUsagePurpose {
  if (typeof purpose !== 'string' || !USAGE_PURPOSE_SET.has(purpose)) {
    throw new PlatformError('PROJECT_PROFILE_USAGE_FORBIDDEN', String(purpose));
  }
  return purpose as ArchiveUsagePurpose;
}

interface ProjectProfileRow {
  project_id: string;
  version: number;
  profile: string;
  confidence: string;
  status: ProfileStatus;
  created_at: string;
  applicability: string | null;
}

/** 档案版本的持久化入口：只追加新版本，旧版本保持只读；不触碰控制面 store.ts。 */
export class ProjectProfileStore {
  constructor(private readonly db: PgConnection) {
    if (!db.migratedControlSchema) applyProjectProfileSchema(db);
  }

  /** 取某项目的最新版本；没有档案返回 undefined。 */
  latest(projectId: string): ProjectProfileVersion | undefined {
    const row = this.db
      .prepare('SELECT project_id, version, profile, confidence, status, created_at, applicability FROM project_profile WHERE project_id = ? ORDER BY version DESC LIMIT 1')
      .get(projectId) as ProjectProfileRow | undefined;
    return row === undefined ? undefined : this.decode(row);
  }

  get(projectId: string, version: number): ProjectProfileVersion | undefined {
    const row = this.db
      .prepare('SELECT project_id, version, profile, confidence, status, created_at, applicability FROM project_profile WHERE project_id = ? AND version = ?')
      .get(projectId, version) as ProjectProfileRow | undefined;
    return row === undefined ? undefined : this.decode(row);
  }

  /** 已登记的版本号列表（升序），用于证明旧修订仍在。 */
  versions(projectId: string): number[] {
    const rows = this.db
      .prepare('SELECT version FROM project_profile WHERE project_id = ? ORDER BY version ASC')
      .all(projectId) as { version: number }[];
    return rows.map((row) => row.version);
  }

  /** PRJ-08：把某中心钉到某档案版本（版本必须已登记）；同中心重复绑定覆盖旧绑定。
   *  不同中心可以各钉不同版本。 */
  bindCenter(projectId: string, centerId: string, version: number, boundBy: string, boundAt: string): void {
    if (typeof centerId !== 'string' || !centerId.trim()) throw invalid('centerId');
    if (typeof boundBy !== 'string' || !boundBy.trim()) throw invalid('boundBy');
    if (this.get(projectId, version) === undefined) {
      throw new PlatformError('PROJECT_PROFILE_VERSION_NOT_FOUND', `${projectId}@${version}`);
    }
    this.db.prepare(
      `INSERT INTO project_profile_center_bindings(project_id,center_id,version,bound_by,bound_at)
       VALUES(?,?,?,?,?)
       ON CONFLICT(project_id,center_id) DO UPDATE SET version=excluded.version,
         bound_by=excluded.bound_by, bound_at=excluded.bound_at`,
    ).run(projectId, centerId.trim(), version, boundBy.trim(), boundAt);
  }

  /** PRJ-08：某中心当前钉住的版本号；未绑定返回 undefined（不回落最新版本）。 */
  centerVersion(projectId: string, centerId: string): number | undefined {
    const row = this.db.prepare(
      'SELECT version FROM project_profile_center_bindings WHERE project_id=? AND center_id=?',
    ).get(projectId, centerId) as { version: number } | undefined;
    return row === undefined ? undefined : Number(row.version);
  }

  /** PRJ-08：某中心当前钉住的档案版本；未绑定或版本缺失返回 undefined，绝不代用最新版本。 */
  forCenter(projectId: string, centerId: string): ProjectProfileVersion | undefined {
    const version = this.centerVersion(projectId, centerId);
    return version === undefined ? undefined : this.get(projectId, version);
  }

  /** 追加一个档案版本；同项目同版本号重复登记拒绝（版本只增不改）。 */
  append(profile: ProjectProfileVersion): void {    if (!Number.isInteger(profile.version) || profile.version < 1) throw invalid('version');
    const fields = validateProfileFields(profile.fields);
    const confidence: Record<string, number> = {};
    for (const key of PROFILE_FIELD_KEYS) confidence[key] = fields[key].confidence;
    try {
      this.db
        .prepare('INSERT INTO project_profile(project_id, version, profile, confidence, status, created_at, applicability) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          profile.projectId,
          profile.version,
          JSON.stringify(fields),
          JSON.stringify(confidence),
          profile.status,
          profile.createdAt,
          profile.applicability === undefined ? null : JSON.stringify(profile.applicability),
        );
    } catch (error) {
      throw new PlatformError('PROJECT_PROFILE_VERSION_EXISTS', `${profile.projectId}@${profile.version}`);
    }
  }

  /** 来源修订由十字段里的 protocolVersion / alsVersion 还原（与抽取字段同源）。
   *  PRJ-08：适用范围随版本一起读回；历史行没有该列值时为 undefined（按 UNKNOWN 判定）。 */
  private decode(row: ProjectProfileRow): ProjectProfileVersion {
    const fields = validateProfileFields(JSON.parse(row.profile));
    return {
      projectId: row.project_id,
      version: row.version,
      status: row.status,
      fields,
      sources: {
        protocolVersion: fields.protocolVersion.value ?? '',
        alsVersion: fields.alsVersion.value ?? '',
      },
      ...(row.applicability === null || row.applicability === undefined
        ? {}
        : { applicability: JSON.parse(row.applicability) as ProfileApplicability }),
      createdAt: row.created_at,
    };
  }
}

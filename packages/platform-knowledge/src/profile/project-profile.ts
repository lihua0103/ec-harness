/** 项目档案对象（PRJ-01/03）：固定十字段、逐字段置信度与证据位置；低置信项只进草稿，
 *  不用于知识收窄、不用于路由、不驱动任何判定（按未知口径走显式通配并标注）。
 *  字段清单见架构 §5.9（2）与知识合同 §2：EDC 族与版本、研究类型、分期、设计、访视结构摘要、
 *  治疗领域、交付语言、方案版本、ALS 版本。 */

/** 档案字段置信度：high 进已确认事实，low 进待确认清单，unknown 不参与任何判定。 */
export type ProfileConfidence = 'high' | 'low' | 'unknown';

/** 证据位置：kind 区分方案与 ALS，locator 回溯到页码/单元格，digest 固定来源工件内容。 */
export interface ProfileEvidence {
  kind: 'protocol' | 'als';
  locator: string;
  digest: string;
}

/** 单个档案字段：值 + 置信度 + 证据位置；value 为 null 表示未抽到，不补造。 */
export interface ProfileField {
  value: string | null;
  confidence: ProfileConfidence;
  evidence: ProfileEvidence[];
}

/** 档案固定十字段键。 */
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

/** 档案固定十字段之一的键名（PROFILE_FIELD_KEYS 的成员，如 'edcFamily'）。 */
export type ProfileFieldKey = (typeof PROFILE_FIELD_KEYS)[number];

/** 项目档案：固定十字段，封闭键（未知字段拒收，缺失字段拒收）。 */
export interface ProjectProfile {
  edcFamily: ProfileField;
  edcVersion: ProfileField;
  studyType: ProfileField;
  phase: ProfileField;
  design: ProfileField;
  visitStructureSummary: ProfileField;
  therapeuticArea: ProfileField;
  deliveryLanguage: ProfileField;
  protocolVersion: ProfileField;
  alsVersion: ProfileField;
}

/** 正式判定门控结果（PRJ-03）：allowed=false 时 pending 列出阻断该判定的低置信字段；
 *  PRJ-08：带中心判定时附适用范围三态（UNKNOWN 表示版本未声明适用范围，不自动采用）。 */
export interface ProfileGateResult {
  allowed: boolean;
  pending: ProfileFieldKey[];
  applicability?: ApplicabilityVerdict;
}

/** 各正式判定依赖的档案字段（PRJ-03）：放行看版本基线，适用性看 EDC 族与版本，执行看设计与访视结构。 */
const DECISION_FIELDS: Record<'release' | 'applicability' | 'execution', readonly ProfileFieldKey[]> = {
  release: ['protocolVersion', 'alsVersion'],
  applicability: ['edcFamily', 'edcVersion'],
  execution: ['design', 'visitStructureSummary'],
};

function profileError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** 对象类型守卫：对象（含空对象）为真，数组与 null 为假；后续按键访问走 Record 索引。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 封闭键校验：对象键恰好等于允许集合（不多、不少）。 */
function assertClosedKeys(value: object, allowed: readonly string[]): void {
  const expected = [...allowed].sort().join(',');
  const actual = Object.keys(value).sort().join(',');
  if (actual !== expected) throw profileError('PROFILE_INVALID', `档案键封闭（期望 ${expected}，实际 ${actual || '空'}）`);
}

/** 解析并校验证据位置数组（PRJ-01）：kind 封闭为 protocol/als，locator/digest 必须为非空字符串。 */
export function parseProfileEvidence(value: unknown): ProfileEvidence[] {
  if (!Array.isArray(value)) throw profileError('PROFILE_INVALID', '档案字段证据必须为数组');
  return value.map((item) => {
    if (!isRecord(item)) throw profileError('PROFILE_INVALID', '档案证据条目必须为对象');
    assertClosedKeys(item, ['kind', 'locator', 'digest']);
    if (item.kind !== 'protocol' && item.kind !== 'als') throw profileError('PROFILE_INVALID', '档案证据 kind 只允许 protocol/als');
    if (typeof item.locator !== 'string' || !item.locator.trim()) throw profileError('PROFILE_INVALID', '档案证据 locator 必须为非空字符串');
    if (typeof item.digest !== 'string' || !item.digest.trim()) throw profileError('PROFILE_INVALID', '档案证据 digest 必须为非空字符串');
    return { kind: item.kind, locator: item.locator, digest: item.digest };
  });
}

function parseField(key: ProfileFieldKey, value: unknown): ProfileField {
  if (!isRecord(value)) throw profileError('PROFILE_INVALID', `档案字段 ${key} 必须为对象`);
  assertClosedKeys(value, ['value', 'confidence', 'evidence']);
  if (typeof value.value !== 'string' && value.value !== null) throw profileError('PROFILE_INVALID', `档案字段 ${key} 的 value 非字符串`);
  if (value.confidence !== 'high' && value.confidence !== 'low' && value.confidence !== 'unknown')
    throw profileError('PROFILE_INVALID', `档案字段 ${key} 的置信度非枚举`);
  return { value: value.value, confidence: value.confidence, evidence: parseProfileEvidence(value.evidence) };
}

/** 解析项目档案文档（PRJ-01）：封闭键、固定十字段；置信度非枚举或 value 非字符串→ PROFILE_INVALID。 */
export function parseProjectProfile(document: unknown): ProjectProfile {
  if (!isRecord(document)) throw profileError('PROFILE_INVALID', '项目档案必须为对象');
  assertClosedKeys(document, PROFILE_FIELD_KEYS);
  return {
    edcFamily: parseField('edcFamily', document.edcFamily),
    edcVersion: parseField('edcVersion', document.edcVersion),
    studyType: parseField('studyType', document.studyType),
    phase: parseField('phase', document.phase),
    design: parseField('design', document.design),
    visitStructureSummary: parseField('visitStructureSummary', document.visitStructureSummary),
    therapeuticArea: parseField('therapeuticArea', document.therapeuticArea),
    deliveryLanguage: parseField('deliveryLanguage', document.deliveryLanguage),
    protocolVersion: parseField('protocolVersion', document.protocolVersion),
    alsVersion: parseField('alsVersion', document.alsVersion),
  };
}

/** 已确认事实（PRJ-03）：只返回高置信字段的值；低置信/未知一律不出现在判定输入里。 */
export function confirmedFacts(profile: ProjectProfile): Partial<Record<ProfileFieldKey, string>> {
  const facts: Partial<Record<ProfileFieldKey, string>> = {};
  for (const key of PROFILE_FIELD_KEYS) {
    const field = profile[key];
    if (field.confidence === 'high' && field.value !== null) facts[key] = field.value;
  }
  return facts;
}

/** 待确认清单（PRJ-03）：低置信字段列表，供调用方走待确认通道。 */
export function pendingConfirmations(profile: ProjectProfile): ProfileFieldKey[] {
  return PROFILE_FIELD_KEYS.filter((key) => profile[key].confidence === 'low');
}

/** EDC 收窄口径（CD-07/PRJ-03）：edcFamily 为高置信才给确定族；低置信/未知按项目族未知处理，只走显式通配。 */
export function toEdcProjectContext(profile: ProjectProfile): { edcFamily: string | null } {
  const field = profile.edcFamily;
  return { edcFamily: field.confidence === 'high' && field.value !== null ? field.value : null };
}

/** PRJ-08：中心级适用范围与业务生效时点。未声明适用范围＝UNKNOWN，不得按「全中心全时点」
 *  自动采用；要声明适用于全部中心须显式写通配 `'*'`。 */
export interface CenterApplicability {
  centerIds?: string[];
  effectiveFrom?: string;
  effectiveTo?: string;
}

/** PRJ-08：适用范围判定三态——适用 / 不适用 / 未声明（未知）。 */
export type ApplicabilityVerdict = 'APPLICABLE' | 'NOT_APPLICABLE' | 'UNKNOWN';

/** PRJ-08：按中心与业务时点判定适用性。未声明适用范围返回 UNKNOWN（不自动采用）；
 *  显式 `'*'` 表示全部中心；dated 边界按业务时点闭区间。 */
export function centerApplicabilityOf(
  scope: CenterApplicability | undefined,
  centerId: string,
  at: string,
): ApplicabilityVerdict {
  if (!scope) return 'UNKNOWN';
  if (scope.centerIds !== undefined && !scope.centerIds.includes('*') && !scope.centerIds.includes(centerId)) {
    return 'NOT_APPLICABLE';
  }
  if (scope.effectiveFrom && at < scope.effectiveFrom) return 'NOT_APPLICABLE';
  if (scope.effectiveTo && at > scope.effectiveTo) return 'NOT_APPLICABLE';
  return 'APPLICABLE';
}

/** PRJ-08：按中心与业务时点判定适用性；只有明确适用才返回 true，未声明按不适用处理。 */
export function profileAppliesToCenter(scope: CenterApplicability | undefined, centerId: string, at: string): boolean {
  return centerApplicabilityOf(scope, centerId, at) === 'APPLICABLE';
}

/** 正式判定门控（PRJ-03）：该判定依赖的档案字段为低置信→ 停该动作并给出待确认清单。
 *  PRJ-08：提供中心与业务时点时先判版本适用范围；未声明适用范围按 UNKNOWN 拒绝并标明，
 *  不按「全中心全时点」放行。 */
export function gateOnProfile(
  profile: ProjectProfile,
  decision: 'release' | 'applicability' | 'execution',
  center?: { applicability?: CenterApplicability; centerId: string; at: string },
): ProfileGateResult {
  const verdict = center === undefined
    ? undefined
    : centerApplicabilityOf(center.applicability, center.centerId, center.at);
  if (verdict !== undefined && verdict !== 'APPLICABLE') {
    return { allowed: false, pending: [], applicability: verdict };
  }
  const pending = DECISION_FIELDS[decision].filter((key) => profile[key].confidence === 'low');
  return {
    allowed: pending.length === 0,
    pending,
    ...(verdict === undefined ? {} : { applicability: verdict }),
  };
}

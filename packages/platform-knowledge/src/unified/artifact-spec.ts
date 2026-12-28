/** 统一应用交付规格 + 校验器引用（M3/D07：替代固定输出契约）。
 *  应用（插件/场景）以数据声明交付件必须具备的要求与校验器；Run 完成、交付合格、批准发布分别记录：
 *  - 关键要求缺失或校验器未通过 → 只可出 DRAFT（草稿），不得放行正式交付；
 *  - 业务证据缺失/不完整 → 同样只可出 DRAFT（与检索是否命中无关）；
 *  - 知识经验不是交付合格必需项：零命中不阻断业务校验（A06）。
 *  提示只写目标与验收事实，本模块只做确定性判定，不执行模型自评。 */
import { digest } from '../schema.js';

export type ArtifactRequirementKind = 'content' | 'coverage' | 'validation' | 'citation' | 'evidence';

export interface ArtifactRequirement {
  id: string;
  description: string;
  /** 关键要求：缺失即只可草稿。 */
  key?: boolean;
  required?: boolean;
  kind?: ArtifactRequirementKind;
}

export interface ArtifactValidatorRef {
  id: string;
  version: string;
  kind?: 'deterministic' | 'schema' | 'suite';
}

export interface ArtifactSpec {
  specId: string;
  version: string;
  requirements: ArtifactRequirement[];
  validatorRefs: ArtifactValidatorRef[];
}

export interface ArtifactValidatorResult {
  id: string;
  version?: string;
  passed: boolean;
  detail?: string;
}

export interface ArtifactDeliveryInput {
  /** 交付件中可观察到的字段/要求：presentRequirements 显式列出的要求 id，或 fields 中非空键。 */
  artifact: {
    presentRequirements?: string[];
    fields?: Record<string, unknown>;
    contentDigest?: string;
  };
  /** 校验器执行结果（只认确定性校验器/套件实际输出，不认模型自报）。 */
  validatorResults?: ArtifactValidatorResult[];
  /** 业务证据是否完整（false/未给=false → 只可草稿；与知识检索结果无关）。 */
  businessEvidenceComplete: boolean;
}

export interface ArtifactDeliveryVerdict {
  specId: string;
  specVersion: string;
  specDigest: string;
  status: 'QUALIFIED' | 'DRAFT_ONLY';
  /** 是否允许正式放行（仅 QUALIFIED 为 true；草稿状态不得放行）。 */
  releaseAllowed: boolean;
  missingRequirements: string[];
  missingKeyRequirements: string[];
  missingValidators: string[];
  failedValidators: string[];
  reasons: string[];
}

const SPEC_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const VALIDATOR_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const VERSION = /^[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,63}$/;

function fail(code: string, detail: string): never {
  throw new Error(`${code}:${detail}`);
}

/** 解析并校验 artifactSpec 数据（封闭形状：未知键拒绝；id 唯一）。 */
export function parseArtifactSpec(value: unknown): ArtifactSpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('ARTIFACT_SPEC_INVALID', 'shape');
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!['specId', 'version', 'requirements', 'validatorRefs'].includes(key)) fail('ARTIFACT_SPEC_INVALID', `unknown:${key}`);
  }
  if (typeof raw.specId !== 'string' || !SPEC_ID.test(raw.specId)) fail('ARTIFACT_SPEC_INVALID', 'specId');
  if (typeof raw.version !== 'string' || !VERSION.test(raw.version)) fail('ARTIFACT_SPEC_INVALID', 'version');
  if (!Array.isArray(raw.requirements) || raw.requirements.length === 0 || raw.requirements.length > 128) {
    fail('ARTIFACT_SPEC_INVALID', 'requirements');
  }
  const requirements: ArtifactRequirement[] = [];
  const seen = new Set<string>();
  for (const item of raw.requirements) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail('ARTIFACT_SPEC_INVALID', 'requirement');
    const entry = item as Record<string, unknown>;
    for (const key of Object.keys(entry)) {
      if (!['id', 'description', 'key', 'required', 'kind'].includes(key)) fail('ARTIFACT_SPEC_INVALID', `unknown:${key}`);
    }
    if (typeof entry.id !== 'string' || !SPEC_ID.test(entry.id)) fail('ARTIFACT_SPEC_INVALID', 'requirement.id');
    if (seen.has(entry.id)) fail('ARTIFACT_SPEC_INVALID', 'requirement.duplicate');
    seen.add(entry.id);
    if (typeof entry.description !== 'string' || !entry.description.trim()) fail('ARTIFACT_SPEC_INVALID', 'requirement.description');
    if (entry.key !== undefined && typeof entry.key !== 'boolean') fail('ARTIFACT_SPEC_INVALID', 'requirement.key');
    if (entry.required !== undefined && typeof entry.required !== 'boolean') fail('ARTIFACT_SPEC_INVALID', 'requirement.required');
    if (entry.kind !== undefined && !['content', 'coverage', 'validation', 'citation', 'evidence'].includes(String(entry.kind))) {
      fail('ARTIFACT_SPEC_INVALID', 'requirement.kind');
    }
    requirements.push({
      id: entry.id,
      description: entry.description.trim(),
      ...(entry.key === true ? { key: true } : {}),
      ...(entry.required !== undefined ? { required: entry.required as boolean } : { required: true }),
      ...(entry.kind !== undefined ? { kind: entry.kind as ArtifactRequirementKind } : {}),
    });
  }
  const refsRaw = raw.validatorRefs ?? [];
  if (!Array.isArray(refsRaw) || refsRaw.length > 64) fail('ARTIFACT_SPEC_INVALID', 'validatorRefs');
  const validatorRefs: ArtifactValidatorRef[] = [];
  const seenRefs = new Set<string>();
  for (const item of refsRaw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail('ARTIFACT_SPEC_INVALID', 'validatorRef');
    const ref = item as Record<string, unknown>;
    for (const key of Object.keys(ref)) {
      if (!['id', 'version', 'kind'].includes(key)) fail('ARTIFACT_SPEC_INVALID', `unknown:${key}`);
    }
    if (typeof ref.id !== 'string' || !VALIDATOR_ID.test(ref.id)) fail('ARTIFACT_SPEC_INVALID', 'validatorRef.id');
    if (typeof ref.version !== 'string' || !VERSION.test(ref.version)) fail('ARTIFACT_SPEC_INVALID', 'validatorRef.version');
    if (ref.kind !== undefined && !['deterministic', 'schema', 'suite'].includes(String(ref.kind))) {
      fail('ARTIFACT_SPEC_INVALID', 'validatorRef.kind');
    }
    if (seenRefs.has(ref.id)) fail('ARTIFACT_SPEC_INVALID', 'validatorRef.duplicate');
    seenRefs.add(ref.id);
    validatorRefs.push({
      id: ref.id,
      version: ref.version,
      ...(ref.kind !== undefined ? { kind: ref.kind as ArtifactValidatorRef['kind'] } : {}),
    });
  }
  return { specId: raw.specId, version: raw.version, requirements, validatorRefs };
}

export function artifactSpecDigest(spec: ArtifactSpec): string {
  return digest({
    specId: spec.specId,
    version: spec.version,
    requirements: spec.requirements.map((item) => ({
      id: item.id, description: item.description, key: item.key === true, required: item.required !== false,
      ...(item.kind ? { kind: item.kind } : {}),
    })),
    validatorRefs: spec.validatorRefs.map((item) => ({ id: item.id, version: item.version, ...(item.kind ? { kind: item.kind } : {}) })),
  });
}

const nonEmptyField = (value: unknown): boolean => {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
};

/** 确定性交付判定：关键要求缺失 / 校验器未通过或未执行 / 业务证据不完整 → DRAFT_ONLY。
 *  只有全部必需要求出现、全部声明校验器通过且业务证据完整才 QUALIFIED。 */
export function evaluateArtifactDelivery(spec: ArtifactSpec, input: ArtifactDeliveryInput): ArtifactDeliveryVerdict {
  const present = new Set<string>(Array.isArray(input.artifact?.presentRequirements)
    ? input.artifact.presentRequirements.filter((item): item is string => typeof item === 'string')
    : []);
  const fields = input.artifact?.fields ?? {};
  const hasRequirement = (requirement: ArtifactRequirement): boolean => {
    if (present.has(requirement.id)) return true;
    return nonEmptyField(fields[requirement.id]);
  };
  const missingRequirements: string[] = [];
  const missingKeyRequirements: string[] = [];
  for (const requirement of spec.requirements) {
    if (requirement.required === false) continue;
    if (!hasRequirement(requirement)) {
      missingRequirements.push(requirement.id);
      if (requirement.key === true) missingKeyRequirements.push(requirement.id);
    }
  }
  const results = Array.isArray(input.validatorResults) ? input.validatorResults : [];
  const missingValidators: string[] = [];
  const failedValidators: string[] = [];
  for (const ref of spec.validatorRefs) {
    const result = results.find((item) => item && item.id === ref.id);
    if (!result) { missingValidators.push(ref.id); continue; }
    if (result.version !== undefined && result.version !== ref.version) { failedValidators.push(ref.id); continue; }
    if (result.passed !== true) failedValidators.push(ref.id);
  }
  const reasons: string[] = [];
  if (input.businessEvidenceComplete !== true) reasons.push('业务证据不完整：只可生成草稿');
  if (missingKeyRequirements.length > 0) reasons.push(`关键要求缺失：${missingKeyRequirements.join(',')}`);
  if (missingRequirements.length > 0) reasons.push(`必需要求缺失：${missingRequirements.join(',')}`);
  if (failedValidators.length > 0) reasons.push(`校验器未通过：${failedValidators.join(',')}`);
  if (missingValidators.length > 0) reasons.push(`校验器未执行：${missingValidators.join(',')}`);
  const qualified = reasons.length === 0;
  return {
    specId: spec.specId,
    specVersion: spec.version,
    specDigest: artifactSpecDigest(spec),
    status: qualified ? 'QUALIFIED' : 'DRAFT_ONLY',
    releaseAllowed: qualified,
    missingRequirements,
    missingKeyRequirements,
    missingValidators,
    failedValidators,
    reasons,
  };
}

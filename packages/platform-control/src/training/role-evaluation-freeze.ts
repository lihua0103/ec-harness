/** W5B 独立冻结：冻结方与登记人分离，把三源、全簇属性、样本五字段配对、分层与三臂完整原件
 *  与密封登记逐项比对后一次性封存；臂摘要由服务端对完整原件做规范化 sha256，不采信传入摘要。
 *  坏形、缺项、多项、重复一律拒绝（fail-closed），冻结后任何原件漂移即不可复算。 */
import { PlatformError } from '../registry.js';
import { computePreregistrationDigest } from './preregistration.js';
import {
  isPlainRecord,
  isStrictInstant,
  isTokenOf,
  sha256Canonical,
  type EvaluationFactScope,
  type FactSources,
  type FreezeArmPayload,
  type FreezeClusterPayload,
  type FreezePayload,
  type FreezeSample,
  type FreezeStrataLayer,
} from './role-evaluation-fact-ports.js';

/** 可锁的同域密封登记（由组合根/生产适配器实现，须在事务锁内返回）。 */
export interface LockedPreregistrationRecord {
  readonly tenantId: string;
  readonly projectId: string;
  readonly preregistrationId: string;
  readonly evaluationSetId: string;
  readonly registrantId: string;
  readonly preregistration: Record<string, unknown>;
}

export type FreezeDeclaration = {
  readonly sources: FactSources;
  readonly strata: readonly FreezeStrataLayer[];
  readonly samples: readonly FreezeSample[];
  readonly arms: readonly { readonly armId: string; readonly kind: string; readonly config: Record<string, unknown> }[];
  readonly clusters: readonly FreezeClusterPayload[];
  readonly declaredDigest?: string;
};

const HEX64 = /^[0-9a-f]{64}$/;
const ARM_CONFIG_FIELDS = ['model', 'role', 'release', 'knowledge'] as const;

function reject(message: string): never {
  throw new PlatformError('PREREGISTRATION_MISMATCH', message);
}
function insufficient(message: string): never {
  throw new PlatformError('INSUFFICIENT_EVIDENCE', message);
}
function invalid(message: string): never {
  throw new PlatformError('ROLE_EVALUATION_INPUT_INVALID', message);
}
function keysExactly(value: Record<string, unknown>, required: readonly string[], optional: readonly string[], label: string): void {
  for (const key of required) if (!(key in value)) invalid(`${label} 缺字段: ${key}`);
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) invalid(`${label} 含未知字段: ${key}`);
  }
}
function textArray(value: unknown, label: string, allowEmpty = true): readonly string[] {
  if (!Array.isArray(value)) invalid(`${label} 必须是数组`);
  if (!allowEmpty && value.length === 0) invalid(`${label} 不能为空`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || item !== item.trim()) invalid(`${label} 条目非法`);
    out.push(item);
  }
  if (new Set(out).size !== out.length) invalid(`${label} 含重复项`);
  return Object.freeze(out);
}
function nonEmptyValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainRecord(value)) return Object.keys(value).length > 0;
  return false;
}
function canonical(value: unknown): string {
  return sha256Canonical(value);
}

/** 校验密封登记的形状、封存标记与可复算摘要；任何不合法一律拒绝。 */
export function validateLockedRegistration(record: unknown, scope: EvaluationFactScope): LockedPreregistrationRecord {
  if (!isPlainRecord(record)) insufficient('锁定登记非对象');
  for (const field of ['tenantId', 'projectId', 'preregistrationId', 'evaluationSetId', 'registrantId'] as const) {
    if (!isTokenOf(record[field])) insufficient(`锁定登记缺少合法字段: ${field}`);
  }
  if (record.tenantId !== scope.tenantId || record.projectId !== scope.projectId
      || record.preregistrationId !== scope.preregistrationId
      || record.evaluationSetId !== scope.evaluationSetId) {
    throw new PlatformError('PREREGISTRATION_MISMATCH', '锁定登记与事实域不一致');
  }
  const prereg = record.preregistration;
  if (!isPlainRecord(prereg)) insufficient('锁定登记缺少预登记原件');
  if (prereg.sealed !== true) reject('预登记未封存');
  if (prereg.schemaVersion !== 'preregistration/v1') reject('预登记版本不符');
  if ((prereg.preregistrationId as unknown) !== scope.preregistrationId) reject('预登记身份与事实域不符');
  const digest = prereg.preregistrationDigest;
  if (typeof digest !== 'string' || !HEX64.test(digest)) reject('预登记摘要非法');
  if (computePreregistrationDigest(prereg) !== digest) reject('预登记摘要不可复算');
  return record as unknown as LockedPreregistrationRecord;
}

function parseRegistrationSources(value: unknown): FactSources {
  if (!isPlainRecord(value)) insufficient('预登记缺密封污染基准声明');
  const sources = {
    seenIds: textArray(value.seenIds, '预登记污染基准 seenIds'),
    knownMasterDigests: textArray(value.knownMasterDigests, '预登记污染基准 knownMasterDigests'),
    knownAuthors: textArray(value.knownAuthors, '预登记污染基准 knownAuthors'),
  };
  const noHistory = value.noHistory;
  if (!isPlainRecord(noHistory)) insufficient('预登记污染基准缺无历史声明');
  for (const field of ['seenIds', 'knownMasterDigests', 'knownAuthors'] as const) {
    if (typeof noHistory[field] !== 'boolean') insufficient(`预登记无历史声明非法: ${field}`);
    if (sources[field].length === 0 && noHistory[field] !== true) {
      insufficient(`污染来源 ${field} 为空但预登记未声明无历史`);
    }
  }
  return sources;
}

function parseRegistrationStrata(value: unknown): readonly FreezeStrataLayer[] {
  let layers: unknown;
  if (isPlainRecord(value) && Array.isArray(value.layers)) layers = value.layers;
  else if (Array.isArray(value)) layers = value;
  else insufficient('预登记缺分层映射（旧字符串数组不可用）');
  if (!Array.isArray(layers) || layers.length === 0) insufficient('预登记分层映射为空');
  const out: FreezeStrataLayer[] = [];
  const seen = new Set<string>();
  for (const item of layers) {
    if (!isPlainRecord(item) || !isTokenOf(item.layer)) insufficient('预登记分层条目非法');
    if (seen.has(item.layer)) reject(`预登记分层重复: ${item.layer}`);
    seen.add(item.layer);
    const caseIds = textArray(item.caseIds, `预登记分层 ${item.layer} caseIds`, false);
    for (const caseId of caseIds) if (!isTokenOf(caseId)) insufficient('预登记分层 caseId 非法');
    out.push(Object.freeze({ layer: item.layer, caseIds }));
  }
  return Object.freeze(out);
}

function parseRegistrationSamples(evaluationSet: unknown): readonly FreezeSample[] {
  if (!isPlainRecord(evaluationSet)) insufficient('预登记缺评测集样本');
  let cases: unknown = evaluationSet.cases;
  if (cases === undefined && isPlainRecord(evaluationSet.entries)) cases = evaluationSet.entries.cases;
  if (!Array.isArray(cases) || cases.length === 0) insufficient('预登记评测集缺用例清单');
  const out: FreezeSample[] = [];
  const caseIds = new Set<string>();
  const pairKeys = new Set<string>();
  for (const item of cases) {
    if (!isPlainRecord(item)) insufficient('预登记用例条目非法');
    const fields: Record<string, string> = {};
    for (const field of ['sourceFamilyId', 'caseId', 'inputDigest', 'template', 'scenario'] as const) {
      const value = item[field];
      if (typeof value !== 'string' || value.trim() === '' || value !== value.trim()) insufficient(`预登记用例缺五字段配对: ${field}`);
      fields[field] = value;
    }
    if (!isTokenOf(fields.caseId)) insufficient('预登记用例 caseId 非法');
    if (caseIds.has(fields.caseId)) reject(`预登记用例重复: ${fields.caseId}`);
    caseIds.add(fields.caseId);
    const pairKey = JSON.stringify([fields.sourceFamilyId, fields.caseId, fields.inputDigest, fields.template, fields.scenario]);
    if (pairKeys.has(pairKey)) reject('预登记配对键重复');
    pairKeys.add(pairKey);
    out.push(Object.freeze({
      sourceFamilyId: fields.sourceFamilyId, caseId: fields.caseId, inputDigest: fields.inputDigest,
      template: fields.template, scenario: fields.scenario,
    }));
  }
  return Object.freeze(out);
}

function registrationArmConfig(arm: Record<string, unknown>): Record<string, unknown> {
  const rest: Record<string, unknown> = {};
  for (const key of Object.keys(arm)) {
    if (key === 'armId' || key === 'kind') continue;
    rest[key] = arm[key];
  }
  if (isPlainRecord(rest.config) && ['model', 'role', 'release', 'knowledge'].every((key) => key in (rest.config as Record<string, unknown>))) {
    return rest.config;
  }
  return rest;
}

function parseRegistrationArms(value: unknown): readonly { armId: string; kind: string; config: Record<string, unknown> }[] {
  if (!Array.isArray(value) || value.length === 0) insufficient('预登记臂清单为空');
  const out: { armId: string; kind: string; config: Record<string, unknown> }[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    if (!isPlainRecord(item)) insufficient('预登记臂条目非法');
    if (!isTokenOf(item.armId) || !isTokenOf(item.kind)) insufficient('预登记臂身份非法');
    if (ids.has(item.armId)) reject(`预登记臂重复: ${item.armId}`);
    ids.add(item.armId);
    const config = registrationArmConfig(item);
    for (const field of ARM_CONFIG_FIELDS) {
      if (!(field in config) || !nonEmptyValue(config[field])) insufficient(`预登记臂原件缺配置: ${field}`);
    }
    out.push({ armId: item.armId, kind: item.kind, config });
  }
  return out;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...left].sort();
  const b = [...right].sort();
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function readDeclaration(declaration: unknown): FreezeDeclaration {
  if (!isPlainRecord(declaration)) invalid('冻结声明非对象');
  keysExactly(declaration, ['sources', 'strata', 'samples', 'arms', 'clusters'], ['declaredDigest'], '冻结声明');
  if (!isPlainRecord(declaration.sources)) invalid('冻结三源非对象');
  keysExactly(declaration.sources, ['seenIds', 'knownMasterDigests', 'knownAuthors'], [], '冻结三源');
  const sources: FactSources = {
    seenIds: textArray(declaration.sources.seenIds, '冻结三源 seenIds'),
    knownMasterDigests: textArray(declaration.sources.knownMasterDigests, '冻结三源 knownMasterDigests'),
    knownAuthors: textArray(declaration.sources.knownAuthors, '冻结三源 knownAuthors'),
  };
  if (!Array.isArray(declaration.strata) || declaration.strata.length === 0) invalid('冻结分层为空');
  const strata: FreezeStrataLayer[] = declaration.strata.map((item) => {
    if (!isPlainRecord(item)) invalid('冻结分层条目非法');
    keysExactly(item, ['layer', 'caseIds'], [], '冻结分层');
    if (!isTokenOf(item.layer)) invalid('冻结分层 layer 非法');
    const caseIds = textArray(item.caseIds, '冻结分层 caseIds', false);
    for (const caseId of caseIds) if (!isTokenOf(caseId)) invalid('冻结分层 caseId 非法');
    return Object.freeze({ layer: item.layer, caseIds });
  });
  if (new Set(strata.map((item) => item.layer)).size !== strata.length) invalid('冻结分层重复');
  if (!Array.isArray(declaration.samples) || declaration.samples.length === 0) invalid('冻结样本为空');
  const samples: FreezeSample[] = declaration.samples.map((item) => {
    if (!isPlainRecord(item)) invalid('冻结样本条目非法');
    keysExactly(item, ['sourceFamilyId', 'caseId', 'inputDigest', 'template', 'scenario'], [], '冻结样本');
    for (const field of ['sourceFamilyId', 'caseId', 'inputDigest', 'template', 'scenario'] as const) {
      const value = item[field];
      if (typeof value !== 'string' || value.trim() === '' || value !== value.trim()) invalid(`冻结样本字段非法: ${field}`);
    }
    if (!isTokenOf(item.caseId)) invalid('冻结样本 caseId 非法');
    return Object.freeze({
      sourceFamilyId: item.sourceFamilyId as string, caseId: item.caseId as string,
      inputDigest: item.inputDigest as string, template: item.template as string,
      scenario: item.scenario as string,
    });
  });
  if (new Set(samples.map((item) => item.caseId)).size !== samples.length) invalid('冻结样本 caseId 重复');
  if (new Set(samples.map((item) => JSON.stringify([
    item.sourceFamilyId, item.caseId, item.inputDigest, item.template, item.scenario,
  ]))).size !== samples.length) invalid('冻结样本配对键重复');
  if (!Array.isArray(declaration.arms) || declaration.arms.length === 0) invalid('冻结臂为空');
  const arms = declaration.arms.map((item) => {
    if (!isPlainRecord(item)) invalid('冻结臂条目非法');
    keysExactly(item, ['armId', 'kind', 'config'], [], '冻结臂');
    if (!isTokenOf(item.armId) || !isTokenOf(item.kind)) invalid('冻结臂身份非法');
    if (!isPlainRecord(item.config) || Object.keys(item.config).length === 0) invalid('冻结臂 config 非法');
    for (const field of ARM_CONFIG_FIELDS) {
      if (!(field in item.config) || !nonEmptyValue(item.config[field])) invalid(`冻结臂 config 缺字段: ${field}`);
    }
    return { armId: item.armId, kind: item.kind, config: item.config as Record<string, unknown> };
  });
  if (new Set(arms.map((item) => item.armId)).size !== arms.length) invalid('冻结臂重复');
  if (!Array.isArray(declaration.clusters) || declaration.clusters.length === 0) invalid('冻结簇属性为空');
  const clusters: FreezeClusterPayload[] = declaration.clusters.map((item) => {
    if (!isPlainRecord(item)) invalid('冻结簇条目非法');
    keysExactly(item, ['clusterId', 'sampleIds', 'seenIds', 'masterDigests', 'authors'], ['independentMasterDigest'], '冻结簇');
    if (!isTokenOf(item.clusterId)) invalid('冻结簇 clusterId 非法');
    const sampleIds = textArray(item.sampleIds, '冻结簇 sampleIds', false);
    for (const sampleId of sampleIds) if (!isTokenOf(sampleId)) invalid('冻结簇 sampleId 非法');
    const independent = item.independentMasterDigest;
    if (independent !== undefined && (typeof independent !== 'string' || independent.trim() === '' || independent !== independent.trim())) {
      invalid('冻结簇 independentMasterDigest 非法');
    }
    const base = {
      clusterId: item.clusterId, sampleIds,
      seenIds: textArray(item.seenIds, '冻结簇 seenIds'),
      masterDigests: textArray(item.masterDigests, '冻结簇 masterDigests'),
      authors: textArray(item.authors, '冻结簇 authors'),
    };
    return Object.freeze(independent === undefined ? base : { ...base, independentMasterDigest: independent });
  });
  if (new Set(clusters.map((item) => item.clusterId)).size !== clusters.length) invalid('冻结簇重复');
  const declaredDigest = declaration.declaredDigest;
  if (declaredDigest !== undefined && (typeof declaredDigest !== 'string' || !HEX64.test(declaredDigest))) {
    invalid('冻结声明摘要非法');
  }
  return {
    sources, strata: Object.freeze(strata), samples: Object.freeze(samples), arms,
    clusters: Object.freeze(clusters),
    ...(declaredDigest === undefined ? {} : { declaredDigest }),
  };
}

/** 独立冻结：全项与密封登记逐项比对，服务端复算规范摘要并产出 FREEZE 载荷。 */
export function buildFreezePayload(input: {
  readonly registration: LockedPreregistrationRecord;
  readonly declaration: unknown;
  readonly scope: EvaluationFactScope;
  readonly actorId: string;
  readonly now: string;
}): FreezePayload {
  const registration = validateLockedRegistration(input.registration, input.scope);
  if (input.actorId === registration.registrantId) reject('冻结方不得是登记人');
  if (!isTokenOf(input.actorId)) invalid('冻结方身份非法');
  if (!isStrictInstant(input.now)) invalid('冻结时刻非法');
  const prereg = registration.preregistration;
  const declaration = readDeclaration(input.declaration);

  const regSources = parseRegistrationSources(prereg.contaminationDeclaration);
  for (const field of ['seenIds', 'knownMasterDigests', 'knownAuthors'] as const) {
    if (!sameSet(regSources[field], declaration.sources[field])) reject(`冻结三源与登记不一致: ${field}`);
  }
  const regStrata = parseRegistrationStrata(prereg.strata);
  if (regStrata.length !== declaration.strata.length) reject('冻结分层与登记层数不一致');
  for (const layer of regStrata) {
    const claimed = declaration.strata.find((item) => item.layer === layer.layer);
    if (claimed === undefined) reject(`冻结分层缺登记已注册层: ${layer.layer}`);
    if (!sameSet(layer.caseIds, claimed.caseIds)) reject(`冻结分层与登记不一致: ${layer.layer}`);
  }
  for (const layer of declaration.strata) {
    if (!regStrata.some((item) => item.layer === layer.layer)) reject(`冻结分层多出未注册层: ${layer.layer}`);
  }
  const regSamples = parseRegistrationSamples(prereg.evaluationSet);
  if (regSamples.length !== declaration.samples.length) reject('冻结样本数与登记不一致');
  const sampleKeyOf = (sample: FreezeSample) => JSON.stringify([
    sample.sourceFamilyId, sample.caseId, sample.inputDigest, sample.template, sample.scenario,
  ]);
  const regSampleKeys = regSamples.map(sampleKeyOf).sort();
  const claimedSampleKeys = declaration.samples.map(sampleKeyOf).sort();
  if (regSampleKeys.some((item, index) => item !== claimedSampleKeys[index])) reject('冻结样本配对与登记不一致');
  const sampleIds = declaration.samples.map((item) => item.caseId);
  for (const layer of declaration.strata) {
    for (const caseId of layer.caseIds) {
      if (!sampleIds.includes(caseId)) reject(`冻结分层含未知样本: ${caseId}`);
    }
  }
  const regArms = parseRegistrationArms(prereg.arms);
  if (regArms.length !== declaration.arms.length) reject('冻结臂数与登记不一致');
  const arms: FreezeArmPayload[] = [];
  for (const regArm of regArms) {
    const claimed = declaration.arms.find((item) => item.armId === regArm.armId);
    if (claimed === undefined) reject(`冻结臂缺登记臂: ${regArm.armId}`);
    if (claimed.kind !== regArm.kind) reject(`冻结臂 kind 与登记不一致: ${regArm.armId}`);
    if (canonical(claimed.config) !== canonical(regArm.config)) reject(`冻结臂原件与登记不一致: ${regArm.armId}`);
    arms.push(Object.freeze({
      armId: regArm.armId, kind: regArm.kind, config: regArm.config,
      snapshotDigest: sha256Canonical({ armId: regArm.armId, kind: regArm.kind, config: regArm.config }),
    }));
  }
  for (const claimed of declaration.arms) {
    if (!regArms.some((item) => item.armId === claimed.armId)) reject(`冻结臂多出未登记臂: ${claimed.armId}`);
  }
  const member = declaration.clusters.flatMap((cluster) => [...cluster.sampleIds]);
  if (new Set(member).size !== member.length) invalid('冻结簇样本归属重复');
  for (const sampleId of member) if (!sampleIds.includes(sampleId)) invalid(`冻结簇含未知样本: ${sampleId}`);
  for (const sampleId of sampleIds) if (!member.includes(sampleId)) invalid(`冻结簇漏样本: ${sampleId}`);
  const preregistrationDigest = prereg.preregistrationDigest as string;
  const content = {
    preregistrationDigest, sources: declaration.sources, strata: declaration.strata,
    samples: declaration.samples, arms, clusters: declaration.clusters,
  };
  const frozenDigest = sha256Canonical(content);
  if (declaration.declaredDigest !== undefined && declaration.declaredDigest !== frozenDigest) {
    reject('冻结声明摘要与服务端复算不符');
  }
  return Object.freeze({
    scope: input.scope, frozenDigest, preregistrationDigest, sources: declaration.sources,
    strata: declaration.strata, samples: declaration.samples, arms: Object.freeze(arms),
    clusters: declaration.clusters, frozenAt: input.now,
  });
}

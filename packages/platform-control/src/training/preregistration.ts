/** EL-16 预登记评测计划：运行前冻结评测集、配对键、臂、分层、主指标、δ、停止/功效规则、
 *  种子、B、最小簇数、敏感性计划与锁定字段；哈希可复算且封存后不可改。
 *
 *  - B ≥ 2000 否则 INSUFFICIENT_EVIDENCE；
 *  - preregistrationDigest = sha256(规范化排序 JSON)，可随时复算；
 *  - seal() 后任何顶层或嵌套修改抛 PREREGISTRATION_SEALED；
 *  - verifyPreregistration 逐项对账 Run ID、样本 ID、评分回执与锁定字段，事后改判据拒绝；
 *  - strata 支持以 { layers: [{ layer, caseIds }] } 声明 case→strata 映射并与评测集用例对账；
 *    旧版字符串数组仍可封存但无映射，评测闸按证据不足拒绝，禁止用总平均替代分层；
 *  - contaminationDeclaration 密封污染基准三源（seenIds/knownMasterDigests/knownAuthors）；
 *    任一来源为空集合时必须显式声明该源无历史，否则拒绝封存；
 *  - expandChain 只把 sourceFamilyId + caseId + inputDigest + template + scenario 计入配对键，
 *    处理臂与知识差异不进入配对键；
 *  - 开关 EVAL_PREREG_V1 默认关（导出 evalPreregV1Enabled）。纯函数，不读库不写盘。 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';

export const EVAL_PREREG_FLAG = 'EVAL_PREREG_V1';

/** 开关判定：默认关；未设、空串、'0'、'false'、'off'、'no' 视为关闭。 */
export function evalPreregV1Enabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env[EVAL_PREREG_FLAG];
  if (typeof raw !== 'string') return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
}

export const PREREGISTRATION_SCHEMA_VERSION = 'preregistration/v1';
export const MIN_BOOTSTRAP_RESAMPLES = 2000;
export const MIN_PAIRED_SAMPLES_PER_ARM = 20;

export const PAIRING_KEY_FIELDS = [
  'sourceFamilyId', 'caseId', 'inputDigest', 'template', 'scenario',
] as const;
export type PairingKeyField = (typeof PAIRING_KEY_FIELDS)[number];

/** 预登记样本五字段配对锁中 caseId 之外的四个配对字段（预登记评测集 cases 需五个字段齐全）。 */
export const SAMPLE_PAIRING_FIELDS = ['sourceFamilyId', 'inputDigest', 'template', 'scenario'] as const;
export type SamplePairingField = (typeof SAMPLE_PAIRING_FIELDS)[number];

/** 预登记样本五字段配对锁：五字段逐项锁定，缺一不得进入评测闸。 */
export interface SamplePairing {
  readonly sourceFamilyId: string;
  readonly caseId: string;
  readonly inputDigest: string;
  readonly template: string;
  readonly scenario: string;
}

/** 配对键规范编码：按固定五字段顺序做 JSON 数组编码，不靠分隔符拼接，杜绝跨源/输入/模板/场景
 *  或字段边界字符导致的配对键碰撞；处理臂与知识差异不进入配对键。 */
export function pairingKeyOf(parts: Readonly<Record<PairingKeyField, string>>): string {
  return JSON.stringify(PAIRING_KEY_FIELDS.map((field) => parts[field]));
}

export const REQUIRED_ARM_KINDS = ['collaboration', 'single-run', 'fixed-script'] as const;
export type RequiredArmKind = (typeof REQUIRED_ARM_KINDS)[number];

export const REQUIRED_SENSITIVITY_METHODS = ['exclude', 'worst-case', 'best-case'] as const;

export const DEFAULT_PAIRING_KEY_SPEC = Object.freeze({ fields: Object.freeze([...PAIRING_KEY_FIELDS]) });

export interface StrataLayerDeclaration {
  layer: string;
  caseIds: readonly string[];
}

export interface StrataDeclaration {
  layers: readonly StrataLayerDeclaration[];
}

export interface ContaminationDeclaration {
  seenIds: readonly string[];
  knownMasterDigests: readonly string[];
  knownAuthors: readonly string[];
  noHistory: {
    seenIds: boolean;
    knownMasterDigests: boolean;
    knownAuthors: boolean;
  };
}

export interface PreregistrationInput {
  evaluationSet: string | Record<string, unknown>;
  pairingKeySpec: string | readonly string[] | { fields: readonly string[] };
  arms: readonly ({ armId: string; kind: string } & Record<string, unknown>)[];
  strata: readonly string[] | StrataDeclaration | readonly StrataLayerDeclaration[] | Record<string, unknown>;
  contaminationDeclaration?: unknown;
  primaryMetric: string | Record<string, unknown>;
  /** 预登记临床意义 δ；未预登记为 null/缺省。 */
  delta?: number | null;
  stoppingRule: string | Record<string, unknown>;
  power: number | Record<string, unknown>;
  seed: number;
  B: number;
  minClusters: number | Record<string, unknown> | readonly number[];
  sensitivityPlan: readonly string[] | { methods: readonly string[] };
  lockedData: string;
  lockedApp: string;
  lockedBudget: string;
  lockedModelPolicy: string;
  lockedKnowledgeVersion: string;
  lockedRoleVersions: readonly { roleId: string; version: string }[] | Record<string, unknown>;
  now?: string | Date | number;
}

export interface Preregistration {
  schemaVersion: typeof PREREGISTRATION_SCHEMA_VERSION;
  preregistrationId: string;
  preregistrationDigest: string;
  sealed: boolean;
  evaluationSet: unknown;
  pairingKeySpec: unknown;
  arms: unknown;
  strata: unknown;
  contaminationDeclaration?: ContaminationDeclaration;
  primaryMetric: unknown;
  delta: number | null;
  stoppingRule: unknown;
  power: unknown;
  seed: number;
  B: number;
  minClusters: unknown;
  sensitivityPlan: unknown;
  lockedData: string;
  lockedApp: string;
  lockedBudget: string;
  lockedModelPolicy: string;
  lockedKnowledgeVersion: string;
  lockedRoleVersions: unknown;
  now: string;
  seal(): Preregistration;
}

export interface ScoringReceiptInput {
  receiptId: string;
  sampleId: string;
  armId: string;
  /** 该样本×臂评分的可信 Run 事实 id：必须非空、已登记且全局唯一绑定（缺失/错配/复用均拒绝）。 */
  runId: string;
  score?: number;
}

export interface PreregistrationCriteriaInput {
  evaluationSet?: unknown;
  pairingKeySpec?: unknown;
  arms?: unknown;
  strata?: unknown;
  primaryMetric?: unknown;
  delta?: unknown;
  stoppingRule?: unknown;
  power?: unknown;
  seed?: unknown;
  B?: unknown;
  minClusters?: unknown;
  sensitivityPlan?: unknown;
}

export interface PreregistrationActual {
  runIds: readonly string[];
  sampleIds: readonly string[];
  scoringReceipts: readonly ScoringReceiptInput[];
  lockedData?: string;
  lockedApp?: string;
  lockedBudget?: string;
  lockedModelPolicy?: string;
  lockedKnowledgeVersion?: string;
  lockedRoleVersions?: unknown;
  /** 实际沿用的判据快照；与预登记不一致即视为事后改判据。 */
  criteria?: PreregistrationCriteriaInput;
  evaluationSet?: unknown;
}

export interface PreregistrationVerification {
  ok: true;
  reconciled: {
    runIdCount: number;
    sampleIdCount: number;
    receiptCount: number;
    armCount: number;
    preregistrationDigest: string;
  };
}

export interface PairingChainInput {
  sourceFamilyId: string;
  caseId: string;
  inputDigest: string;
  template: string;
  scenario: string;
  /** 处理臂、知识版本等差异字段可传入，但不进入配对键。 */
  [key: string]: unknown;
}

export interface ExpandedPairingChain {
  pairingKey: string;
  parts: Readonly<Record<PairingKeyField, string>>;
  /** 被排除在配对键之外的字段名（去重排序）。 */
  excludedFields: readonly string[];
}

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
const ABSOLUTE_PATH = /(?:^|[\s"'`(])(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|users|var|tmp|etc|opt|mnt|root)\/)/i;

const DIGEST_FIELDS = [
  'schemaVersion', 'evaluationSet', 'pairingKeySpec', 'arms', 'strata', 'contaminationDeclaration',
  'primaryMetric', 'delta', 'stoppingRule', 'power', 'seed', 'B', 'minClusters', 'sensitivityPlan',
  'lockedData', 'lockedApp', 'lockedBudget', 'lockedModelPolicy', 'lockedKnowledgeVersion',
  'lockedRoleVersions', 'now',
] as const;

const LOCK_FIELDS = [
  'lockedData', 'lockedApp', 'lockedBudget', 'lockedModelPolicy', 'lockedKnowledgeVersion',
  'lockedRoleVersions',
] as const;

const CRITERIA_FIELDS = [
  'evaluationSet', 'pairingKeySpec', 'arms', 'strata', 'primaryMetric', 'delta', 'stoppingRule',
  'power', 'seed', 'B', 'minClusters', 'sensitivityPlan',
] as const;

const SENSITIVITY_ALIASES: Readonly<Record<string, string>> = {
  exclude: 'exclude', exclusion: 'exclude', '排除法': 'exclude', '排除': 'exclude',
  'worst-case': 'worst-case', worst: 'worst-case', worstcase: 'worst-case', '最差法': 'worst-case',
  'best-case': 'best-case', best: 'best-case', bestcase: 'best-case', '最优法': 'best-case',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function invalid(message: string): never {
  throw new PlatformError('PREREGISTRATION_INVALID', message);
}

function rejectPathText(value: string): boolean {
  return ABSOLUTE_PATH.test(value) || /^[A-Za-z]:[\\/]/.test(value) || value.includes('\\');
}

function requireToken(value: unknown, field: string): string {
  if (typeof value !== 'string' || !TOKEN.test(value) || rejectPathText(value)) invalid(field);
  return value;
}

function requireNonEmptyText(value: unknown, field: string, max = 300): string {
  if (typeof value !== 'string') invalid(field);
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.length > max || CONTROL_CHARS.test(trimmed) || rejectPathText(trimmed)) {
    invalid(field);
  }
  return trimmed;
}

function cloneData(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid('non-finite number');
    return Object.is(value, -0) ? 0 : value;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) invalid('date');
    return value.toISOString();
  }
  if (Array.isArray(value)) return value.map((item) => cloneData(item));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const item = value[key];
      if (item === undefined) continue;
      out[key] = cloneData(item);
    }
    return out;
  }
  invalid('non-json value');
}

/** 规范化排序 JSON：对象键按字典序，数组保序；用于可复算摘要。 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid('non-finite number');
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  invalid('non-json value');
}

function pickDigestFields(source: Record<string, unknown>): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const field of DIGEST_FIELDS) picked[field] = source[field];
  return picked;
}

function digestOf(source: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(pickDigestFields(source))).digest('hex');
}

/** 复算预登记摘要：只取预登记内容字段做规范化排序 JSON + sha256，不含派生展示字段。 */
export function computePreregistrationDigest(prereg: Preregistration | Record<string, unknown>): string {
  const source = prereg as unknown as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const field of DIGEST_FIELDS) picked[field] = source[field];
  return digestOf(picked);
}

function validatePairingKeySpec(spec: unknown): unknown {
  let fields: readonly unknown[] | undefined;
  if (typeof spec === 'string') {
    requireNonEmptyText(spec, 'pairingKeySpec');
    for (const field of PAIRING_KEY_FIELDS) {
      if (!spec.includes(field)) invalid('pairingKeySpec');
    }
    return spec;
  }
  if (Array.isArray(spec)) fields = spec;
  else if (isPlainObject(spec) && Array.isArray(spec.fields)) fields = spec.fields;
  else invalid('pairingKeySpec');
  if (fields.length !== PAIRING_KEY_FIELDS.length) invalid('pairingKeySpec');
  const names = fields.map((field) => {
    if (typeof field !== 'string') invalid('pairingKeySpec');
    return field;
  });
  const expected = new Set<string>(PAIRING_KEY_FIELDS);
  if (new Set(names).size !== names.length || names.some((name) => !expected.has(name))) {
    invalid('pairingKeySpec');
  }
  return cloneData(spec);
}

function validateArms(arms: unknown): unknown {
  if (!Array.isArray(arms) || arms.length === 0) invalid('arms');
  const ids = new Set<string>();
  const kinds = new Set<string>();
  const normalized: Record<string, unknown>[] = [];
  for (const raw of arms) {
    if (!isPlainObject(raw)) invalid('arms');
    const armId = requireToken(raw.armId, 'arms.armId');
    const kind = requireNonEmptyText(raw.kind, 'arms.kind', 80);
    if (ids.has(armId)) invalid('arms duplicate');
    ids.add(armId);
    kinds.add(kind);
    normalized.push(cloneData(raw) as Record<string, unknown>);
  }
  for (const required of REQUIRED_ARM_KINDS) {
    if (!kinds.has(required)) invalid(`arms missing ${required}`);
  }
  return normalized;
}

function validateSensitivityPlan(plan: unknown): unknown {
  let methods: readonly unknown[] | undefined;
  if (Array.isArray(plan)) methods = plan;
  else if (isPlainObject(plan) && Array.isArray(plan.methods)) methods = plan.methods;
  else invalid('sensitivityPlan');
  const normalized = methods.map((method) => {
    if (typeof method !== 'string') invalid('sensitivityPlan');
    const key = method.trim().toLowerCase();
    return SENSITIVITY_ALIASES[key] ?? SENSITIVITY_ALIASES[method.trim()] ?? key;
  });
  for (const required of REQUIRED_SENSITIVITY_METHODS) {
    if (!normalized.includes(required)) invalid(`sensitivityPlan missing ${required}`);
  }
  return cloneData(plan);
}

function validateMinClusters(value: unknown): unknown {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) invalid('minClusters');
    if (value < 1) throw new PlatformError('INSUFFICIENT_EVIDENCE', 'minClusters 不足');
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) throw new PlatformError('INSUFFICIENT_EVIDENCE', 'minClusters 缺失');
    const numbers = value.map((item) => {
      if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', 'minClusters 不足');
      }
      return item;
    });
    return numbers;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) throw new PlatformError('INSUFFICIENT_EVIDENCE', 'minClusters 缺失');
    for (const key of keys) {
      const item = value[key];
      if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', 'minClusters 不足');
      }
    }
    return cloneData(value);
  }
  invalid('minClusters');
}

function validateEvaluationSet(value: unknown): unknown {
  if (typeof value === 'string') return requireToken(value, 'evaluationSet');
  if (!isPlainObject(value)) invalid('evaluationSet');
  requireToken(value.setId, 'evaluationSet.setId');
  let declaredCaseIds: string[] | undefined;
  if (value.caseIds !== undefined) {
    if (!Array.isArray(value.caseIds) || value.caseIds.length === 0) invalid('evaluationSet.caseIds');
    const ids = value.caseIds.map((id) => requireToken(id, 'evaluationSet.caseId'));
    if (new Set(ids).size !== ids.length) invalid('evaluationSet.caseIds duplicate');
    declaredCaseIds = ids;
  }
  if (value.cases !== undefined) {
    if (!Array.isArray(value.cases) || value.cases.length === 0) invalid('evaluationSet.cases');
    const ids: string[] = [];
    const pairingKeys = new Set<string>();
    for (const item of value.cases) {
      if (typeof item === 'string') {
        ids.push(requireToken(item, 'evaluationSet.caseId'));
        continue;
      }
      if (!isPlainObject(item)) invalid('evaluationSet.cases');
      const caseId = requireToken(item.caseId, 'evaluationSet.caseId');
      const declaredFields = SAMPLE_PAIRING_FIELDS.filter((field) => item[field] !== undefined);
      if (declaredFields.length !== 0 && declaredFields.length !== SAMPLE_PAIRING_FIELDS.length) {
        invalid('evaluationSet.cases pairing incomplete');
      }
      if (declaredFields.length === SAMPLE_PAIRING_FIELDS.length) {
        const pairingKey = pairingKeyOf({
          sourceFamilyId: requireToken(item.sourceFamilyId, 'evaluationSet.sourceFamilyId'),
          caseId,
          inputDigest: requireToken(item.inputDigest, 'evaluationSet.inputDigest'),
          template: requireToken(item.template, 'evaluationSet.template'),
          scenario: requireToken(item.scenario, 'evaluationSet.scenario'),
        });
        if (pairingKeys.has(pairingKey)) invalid('evaluationSet.cases pairing duplicate');
        pairingKeys.add(pairingKey);
      }
      ids.push(caseId);
    }
    if (new Set(ids).size !== ids.length) invalid('evaluationSet.cases duplicate');
    if (declaredCaseIds !== undefined) {
      const declaredSet = new Set(declaredCaseIds);
      if (declaredSet.size !== ids.length || ids.some((id) => !declaredSet.has(id))) {
        invalid('evaluationSet caseIds/cases inconsistent');
      }
    }
    declaredCaseIds = ids;
  }
  return cloneData(value);
}

/** strata 映射（canonical 形态）提取：仅接受 { layers: [{ layer, caseIds }] } 或同形数组；
 *  旧版字符串数组或缺失返回 undefined（评测闸按证据不足拒绝，禁止用总平均替代分层）。 */
export interface StrataMapping {
  readonly layers: readonly { readonly layer: string; readonly caseIds: readonly string[] }[];
  readonly caseToLayer: ReadonlyMap<string, string>;
}

export function resolveStrataMapping(value: unknown): StrataMapping | undefined {
  let rawLayers: readonly unknown[] | undefined;
  if (Array.isArray(value)) rawLayers = value;
  else if (isPlainObject(value) && Object.keys(value).length === 1 && Array.isArray(value.layers)) {
    rawLayers = value.layers;
  }
  if (rawLayers === undefined || rawLayers.length === 0) return undefined;
  const layers: { layer: string; caseIds: readonly string[] }[] = [];
  const caseToLayer = new Map<string, string>();
  const seenLayers = new Set<string>();
  for (const raw of rawLayers) {
    if (!isPlainObject(raw) || typeof raw.layer !== 'string' || !Array.isArray(raw.caseIds)
        || raw.caseIds.length === 0) return undefined;
    if (!TOKEN.test(raw.layer) || seenLayers.has(raw.layer)) return undefined;
    const caseIds: string[] = [];
    for (const caseId of raw.caseIds) {
      if (typeof caseId !== 'string' || !TOKEN.test(caseId) || caseToLayer.has(caseId)) return undefined;
      caseIds.push(caseId);
    }
    seenLayers.add(raw.layer);
    for (const caseId of caseIds) caseToLayer.set(caseId, raw.layer);
    layers.push({ layer: raw.layer, caseIds: Object.freeze(caseIds) });
  }
  return { layers: Object.freeze(layers), caseToLayer };
}

/** 标准化并校验 strata：旧版字符串数组仅校验层名（无映射，兼容历史封存）；映射形态校验
 *  已注册层唯一、case 唯一且非空，并与评测集声明用例对账一致（不一致按 PREREGISTRATION_MISMATCH 拒绝）。 */
function validateStrata(value: unknown, evaluationSet: unknown): unknown {
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    if (value.length === 0) invalid('strata');
    const names = value.map((name) => requireToken(name, 'strata'));
    if (new Set(names).size !== names.length) invalid('strata duplicate');
    return [...names];
  }
  let rawLayers: readonly unknown[] | undefined;
  if (Array.isArray(value)) rawLayers = value;
  else if (isPlainObject(value) && Object.keys(value).length === 1 && Array.isArray(value.layers)) {
    rawLayers = value.layers;
  }
  if (rawLayers === undefined || rawLayers.length === 0) invalid('strata');
  const layers: StrataLayerDeclaration[] = [];
  const seenLayers = new Set<string>();
  const seenCases = new Set<string>();
  for (const raw of rawLayers) {
    if (!isPlainObject(raw)) invalid('strata.layer');
    const layer = requireToken(raw.layer, 'strata.layer');
    if (seenLayers.has(layer)) invalid('strata.layer duplicate');
    if (!Array.isArray(raw.caseIds) || raw.caseIds.length === 0) invalid('strata.caseIds');
    const caseIds = raw.caseIds.map((caseId) => requireToken(caseId, 'strata.caseId'));
    for (const caseId of caseIds) {
      if (seenCases.has(caseId)) invalid('strata.caseId duplicate');
      seenCases.add(caseId);
    }
    seenLayers.add(layer);
    layers.push({ layer, caseIds });
  }
  const expectedCaseIds = extractCaseIds(evaluationSet);
  if (expectedCaseIds !== undefined) {
    const expected = new Set(expectedCaseIds);
    if (expected.size !== seenCases.size || [...expected].some((caseId) => !seenCases.has(caseId))) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', 'strata 映射与评测集用例不一致');
    }
  }
  return cloneData({ layers });
}

const CONTAMINATION_SOURCE_FIELDS = ['seenIds', 'knownMasterDigests', 'knownAuthors'] as const;

/** 读取并校验密封污染基准声明：三源必须为数组；任一来源为空集合时必须显式 noHistory=true，
 *  非空来源不得同时声明 noHistory=true；否则返回 undefined（缺失/非法一律按缺证处理）。 */
export function readContaminationDeclaration(value: unknown): ContaminationDeclaration | undefined {
  if (!isPlainObject(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).some((key) => key !== 'noHistory' && !(CONTAMINATION_SOURCE_FIELDS as readonly string[]).includes(key))) {
    return undefined;
  }
  const sources: Record<(typeof CONTAMINATION_SOURCE_FIELDS)[number], string[]> = {
    seenIds: [], knownMasterDigests: [], knownAuthors: [],
  };
  for (const field of CONTAMINATION_SOURCE_FIELDS) {
    const list = raw[field];
    if (!Array.isArray(list)) return undefined;
    const items: string[] = [];
    for (const item of list) {
      if (typeof item !== 'string' || item.trim() === '' || item.trim() !== item
          || item.length > 300 || CONTROL_CHARS.test(item)) return undefined;
      items.push(item);
    }
    if (new Set(items).size !== items.length) return undefined;
    sources[field] = items;
  }
  let noHistoryRaw: Record<string, unknown> = {};
  if (raw.noHistory !== undefined) {
    if (!isPlainObject(raw.noHistory)) return undefined;
    noHistoryRaw = raw.noHistory;
    if (Object.keys(noHistoryRaw).some((key) => !(CONTAMINATION_SOURCE_FIELDS as readonly string[]).includes(key))) {
      return undefined;
    }
  }
  const noHistory = { seenIds: false, knownMasterDigests: false, knownAuthors: false };
  for (const field of CONTAMINATION_SOURCE_FIELDS) {
    const flag = noHistoryRaw[field];
    if (flag !== undefined && typeof flag !== 'boolean') return undefined;
    const declared = flag === true;
    if (sources[field].length === 0 && !declared) return undefined;
    if (sources[field].length > 0 && declared) return undefined;
    noHistory[field] = declared;
  }
  return {
    seenIds: Object.freeze([...sources.seenIds]),
    knownMasterDigests: Object.freeze([...sources.knownMasterDigests]),
    knownAuthors: Object.freeze([...sources.knownAuthors]),
    noHistory: Object.freeze(noHistory),
  };
}

function validateContaminationDeclaration(value: unknown): ContaminationDeclaration {
  const declaration = readContaminationDeclaration(value);
  if (declaration === undefined) {
    invalid('contaminationDeclaration（空集合须显式声明 noHistory，三源不得缺失）');
  }
  return declaration;
}

function validateMinClustersWithStrata(minClusters: unknown, strata: unknown): void {
  const mapping = resolveStrataMapping(strata);
  if (mapping === undefined || !isPlainObject(minClusters)) return;
  const keys = Object.keys(minClusters);
  if (keys.length !== mapping.layers.length || keys.some((key) => !mapping.layers.some((item) => item.layer === key))) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', '最小簇数表须与已注册层逐层一致，缺层拒绝');
  }
}

function validateLockedRoleVersions(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length === 0) invalid('lockedRoleVersions');
    const seen = new Set<string>();
    for (const item of value) {
      if (!isPlainObject(item)) invalid('lockedRoleVersions');
      const roleId = requireToken(item.roleId, 'lockedRoleVersions.roleId');
      requireNonEmptyText(item.version, 'lockedRoleVersions.version', 80);
      if (seen.has(roleId)) invalid('lockedRoleVersions duplicate');
      seen.add(roleId);
    }
    return cloneData(value);
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) invalid('lockedRoleVersions');
    for (const [roleId, version] of entries) {
      requireToken(roleId, 'lockedRoleVersions.roleId');
      requireNonEmptyText(version, 'lockedRoleVersions.version', 80);
    }
    return cloneData(value);
  }
  invalid('lockedRoleVersions');
}

function requirePresent(value: unknown, field: string): unknown {
  if (value === undefined || value === null) invalid(field);
  if (typeof value === 'string') return requireNonEmptyText(value, field, 400);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid(field);
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) invalid(field);
    return cloneData(value);
  }
  if (isPlainObject(value)) {
    if (Object.keys(value).length === 0) invalid(field);
    return cloneData(value);
  }
  invalid(field);
}

function normalizeNow(now: unknown): string {
  if (now === undefined) return new Date().toISOString();
  if (now instanceof Date) {
    if (Number.isNaN(now.getTime())) invalid('now');
    return now.toISOString();
  }
  if (typeof now === 'string' || typeof now === 'number') {
    const date = new Date(now);
    if (Number.isNaN(date.getTime())) invalid('now');
    return date.toISOString();
  }
  invalid('now');
}

function createProxyRecord(core: Record<string, unknown>): Preregistration {
  const state = { sealed: false };
  const cache = new WeakMap<object, object>();
  const wrap = (value: unknown, root: boolean): unknown => {
    if (value === null || typeof value !== 'object') return value;
    const cached = cache.get(value as object);
    if (cached) return cached;
    const proxy = new Proxy(value as object, {
      get(target, prop, receiver) {
        if (prop === 'seal') {
          if (!root) return undefined;
          return () => {
            state.sealed = true;
            return receiver;
          };
        }
        if (root && prop === 'sealed') return state.sealed;
        if (root && prop === 'preregistrationDigest') return digestOf(target as Record<string, unknown>);
        const result = Reflect.get(target, prop, receiver) as unknown;
        if (result !== null && typeof result === 'object') return wrap(result, false);
        return result;
      },
      set(target, prop, next) {
        if (state.sealed) throw new PlatformError('PREREGISTRATION_SEALED');
        if (root && typeof prop === 'string'
            && (prop === 'sealed' || prop === 'seal' || prop === 'preregistrationDigest' || prop === 'preregistrationId')) {
          throw new PlatformError('PREREGISTRATION_SEALED', 'derived field immutable');
        }
        return Reflect.set(target, prop, next);
      },
      deleteProperty(target, prop) {
        if (state.sealed) throw new PlatformError('PREREGISTRATION_SEALED');
        return Reflect.deleteProperty(target, prop);
      },
      defineProperty(target, prop, descriptor) {
        if (state.sealed) throw new PlatformError('PREREGISTRATION_SEALED');
        return Reflect.defineProperty(target, prop, descriptor);
      },
      ownKeys(target) {
        const keys = Reflect.ownKeys(target);
        return root ? [...keys, 'preregistrationDigest', 'sealed'] : keys;
      },
      getOwnPropertyDescriptor(target, prop) {
        if (root && prop === 'preregistrationDigest') {
          return {
            configurable: true,
            enumerable: true,
            writable: false,
            value: digestOf(target as Record<string, unknown>),
          };
        }
        if (root && prop === 'sealed') {
          return { configurable: true, enumerable: true, writable: false, value: state.sealed };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    cache.set(value as object, proxy);
    return proxy;
  };
  return wrap(core, true) as Preregistration;
}

/** 创建并留存预登记；B < 2000 按 INSUFFICIENT_EVIDENCE 拒绝。返回对象可小于 seal 前读取/调整，
 *  seal() 后任何修改抛 PREREGISTRATION_SEALED。 */
export function createPreregistration(input: PreregistrationInput): Preregistration {
  if (!isPlainObject(input)) invalid('input');
  const value = input as unknown as Record<string, unknown>;
  if (value.schemaVersion !== undefined && value.schemaVersion !== PREREGISTRATION_SCHEMA_VERSION) {
    invalid('schemaVersion');
  }
  if (typeof value.B !== 'number' || !Number.isSafeInteger(value.B) || value.B < MIN_BOOTSTRAP_RESAMPLES) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', `B 必须为 ≥${String(MIN_BOOTSTRAP_RESAMPLES)} 的整数`);
  }
  const seed = value.seed;
  if (typeof seed !== 'number' || !Number.isSafeInteger(seed) || seed < 0) invalid('seed');
  const delta = value.delta === undefined || value.delta === null ? null : value.delta;
  if (delta !== null && (typeof delta !== 'number' || !Number.isFinite(delta) || delta <= 0)) {
    invalid('delta（须为有限正数）');
  }

  const evaluationSet = validateEvaluationSet(value.evaluationSet);
  const strata = validateStrata(value.strata, evaluationSet);
  const minClusters = validateMinClusters(value.minClusters);
  validateMinClustersWithStrata(minClusters, strata);
  const core: Record<string, unknown> = {
    schemaVersion: PREREGISTRATION_SCHEMA_VERSION,
    evaluationSet,
    pairingKeySpec: validatePairingKeySpec(value.pairingKeySpec),
    arms: validateArms(value.arms),
    strata,
    primaryMetric: requirePresent(value.primaryMetric, 'primaryMetric'),
    delta,
    stoppingRule: requirePresent(value.stoppingRule, 'stoppingRule'),
    power: requirePresent(value.power, 'power'),
    seed,
    B: value.B,
    minClusters,
    sensitivityPlan: validateSensitivityPlan(value.sensitivityPlan),
    lockedData: requireNonEmptyText(value.lockedData, 'lockedData'),
    lockedApp: requireNonEmptyText(value.lockedApp, 'lockedApp'),
    lockedBudget: requireNonEmptyText(value.lockedBudget, 'lockedBudget'),
    lockedModelPolicy: requireNonEmptyText(value.lockedModelPolicy, 'lockedModelPolicy'),
    lockedKnowledgeVersion: requireNonEmptyText(value.lockedKnowledgeVersion, 'lockedKnowledgeVersion'),
    lockedRoleVersions: validateLockedRoleVersions(value.lockedRoleVersions),
    now: normalizeNow(value.now),
  };
  if (value.contaminationDeclaration !== undefined) {
    core.contaminationDeclaration = validateContaminationDeclaration(value.contaminationDeclaration);
  }
  const hash = digestOf(core);
  const withId: Record<string, unknown> = {
    preregistrationId: `prereg-${hash.slice(0, 16)}`,
    ...core,
  };
  // 摘要由代理 get 复算返回，不写入底层内容，避免与派生字段混入规范化摘要。
  return createProxyRecord(withId);
}

function extractCaseIds(evaluationSet: unknown): readonly string[] | undefined {
  if (!isPlainObject(evaluationSet)) return undefined;
  if (Array.isArray(evaluationSet.caseIds)) {
    return evaluationSet.caseIds.filter((id): id is string => typeof id === 'string');
  }
  if (Array.isArray(evaluationSet.cases)) {
    return evaluationSet.cases.map((item) => {
      if (typeof item === 'string') return item;
      if (isPlainObject(item) && typeof item.caseId === 'string') return item.caseId;
      return '';
    }).filter((id) => id !== '');
  }
  return undefined;
}

/** 提取预登记样本五字段配对锁：任一用例缺少完整五字段即返回 undefined（评测闸按缺证拒绝，
 *  不得降级采信请求自报或仅 caseId 列表）。重复 caseId 或重复配对键一律拒绝。 */
export function extractSamplePairings(evaluationSet: unknown): readonly SamplePairing[] | undefined {
  if (!isPlainObject(evaluationSet) || !Array.isArray(evaluationSet.cases) || evaluationSet.cases.length === 0) {
    return undefined;
  }
  const pairings: SamplePairing[] = [];
  const seenCaseIds = new Set<string>();
  const seenKeys = new Set<string>();
  for (const item of evaluationSet.cases) {
    if (!isPlainObject(item)) return undefined;
    for (const field of PAIRING_KEY_FIELDS) {
      const value = item[field];
      if (typeof value !== 'string' || !TOKEN.test(value) || rejectPathText(value)) return undefined;
    }
    const pairing: SamplePairing = {
      sourceFamilyId: item.sourceFamilyId as string,
      caseId: item.caseId as string,
      inputDigest: item.inputDigest as string,
      template: item.template as string,
      scenario: item.scenario as string,
    };
    const key = pairingKeyOf(pairing);
    if (seenCaseIds.has(pairing.caseId) || seenKeys.has(key)) return undefined;
    seenCaseIds.add(pairing.caseId);
    seenKeys.add(key);
    pairings.push(Object.freeze(pairing));
  }
  return Object.freeze(pairings);
}

function singleArmIds(prereg: Preregistration): string[] {
  if (!Array.isArray(prereg.arms)) invalid('arms');
  const ids: string[] = [];
  for (const arm of prereg.arms) {
    if (!isPlainObject(arm) || typeof arm.armId !== 'string') invalid('arms');
    ids.push(arm.armId);
  }
  if (ids.length === 0) invalid('arms');
  return ids;
}

/** 对账预登记与实际运行：锁定字段不一致按 INCOMPARABLE_VERSION 拒绝；
 *  事后改判据/样本或回执不符按 PREREGISTRATION_MISMATCH 拒绝；缺运行、样本或回执按 INSUFFICIENT_EVIDENCE 拒绝。 */
export function verifyPreregistration(
  prereg: Preregistration | Record<string, unknown>,
  actual: PreregistrationActual,
): PreregistrationVerification {
  if (!prereg || typeof prereg !== 'object') invalid('prereg');
  const record = prereg as unknown as Record<string, unknown>;
  if (record.sealed !== true) invalid('preregistration must be sealed before verification');
  const digest = computePreregistrationDigest(record);
  // 摘要字段必须存在且为可复算的字符串；删除、改成非字符串或篡改一律拒绝，防止绕过验签。
  if (typeof record.preregistrationDigest !== 'string' || record.preregistrationDigest !== digest) {
    throw new PlatformError('PREREGISTRATION_DIGEST_INVALID', '预登记摘要缺失、类型非法或与复算值不一致');
  }
  if (!isPlainObject(actual)) invalid('actual');
  const actualRecord = actual as unknown as Record<string, unknown>;
  for (const field of LOCK_FIELDS) {
    const actualValue = actualRecord[field];
    if (actualValue === undefined || actualValue === null) {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', `缺少锁定字段 ${field}`);
    }
    if (canonicalJson(cloneData(actualValue)) !== canonicalJson(record[field])) {
      throw new PlatformError('INCOMPARABLE_VERSION', `锁定字段不一致: ${field}`);
    }
  }
  if (actual.criteria !== undefined) {
    if (!isPlainObject(actual.criteria)) invalid('criteria');
    for (const key of Object.keys(actual.criteria)) {
      if (!(CRITERIA_FIELDS as readonly string[]).includes(key)) {
        throw new PlatformError('PREREGISTRATION_MISMATCH', `未预登记判据: ${key}`);
      }
      const actualValue = (actual.criteria as Record<string, unknown>)[key];
      if (actualValue === undefined) continue;
      if (canonicalJson(cloneData(actualValue)) !== canonicalJson(record[key])) {
        throw new PlatformError('PREREGISTRATION_MISMATCH', `判据与预登记不一致: ${key}`);
      }
    }
  }
  if (actual.evaluationSet !== undefined) {
    if (canonicalJson(cloneData(actual.evaluationSet)) !== canonicalJson(record.evaluationSet)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '评测集与预登记不一致');
    }
  }
  if (!Array.isArray(actual.runIds) || actual.runIds.length === 0) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', '缺少 Run ID');
  }
  const runIds = actual.runIds.map((id) => requireToken(id, 'runId'));
  if (new Set(runIds).size !== runIds.length) {
    throw new PlatformError('PREREGISTRATION_MISMATCH', 'Run ID 重复');
  }
  if (!Array.isArray(actual.sampleIds) || actual.sampleIds.length === 0) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', '缺少样本 ID');
  }
  const sampleIds = actual.sampleIds.map((id) => requireToken(id, 'sampleId'));
  const sampleSet = new Set(sampleIds);
  if (sampleSet.size !== sampleIds.length) {
    throw new PlatformError('PREREGISTRATION_MISMATCH', '样本 ID 重复');
  }
  const expectedCaseIds = extractCaseIds(record.evaluationSet);
  if (expectedCaseIds !== undefined) {
    const expectedSet = new Set(expectedCaseIds);
    if (expectedSet.size !== sampleSet.size || [...expectedSet].some((id) => !sampleSet.has(id))) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '样本 ID 与预登记评测集不一致');
    }
  }
  if (!Array.isArray(actual.scoringReceipts) || actual.scoringReceipts.length === 0) {
    throw new PlatformError('INSUFFICIENT_EVIDENCE', '缺少评分回执');
  }
  const armIds = singleArmIds(prereg as Preregistration);
  const armSet = new Set(armIds);
  const runSet = new Set(runIds);
  const receiptIds = new Set<string>();
  const pairs = new Set<string>();
  const runBindings = new Map<string, string>();
  for (const raw of actual.scoringReceipts) {
    if (!isPlainObject(raw)) invalid('scoringReceipts');
    const receiptId = requireToken(raw.receiptId, 'receiptId');
    const sampleId = requireToken(raw.sampleId, 'receipt.sampleId');
    const armId = requireToken(raw.armId, 'receipt.armId');
    if (!sampleSet.has(sampleId) || !armSet.has(armId)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', '评分回执引用未登记样本或臂');
    }
    // S5/r2：评分回执必须携带非空 runId，逐 (sample,arm) 绑定可信 Run 事实且不得跨回执复用。
    if (typeof raw.runId !== 'string' || raw.runId.trim() === '') {
      throw new PlatformError('INSUFFICIENT_EVIDENCE', '评分回执缺少 runId（须非空并绑定可信 Run 事实）');
    }
    const runId = requireToken(raw.runId, 'receipt.runId');
    if (!runSet.has(runId)) throw new PlatformError('PREREGISTRATION_MISMATCH', '评分回执引用未登记 Run ID');
    if (raw.score !== undefined && (typeof raw.score !== 'number' || !Number.isFinite(raw.score))) {
      invalid('receipt.score');
    }
    if (receiptIds.has(receiptId)) throw new PlatformError('PREREGISTRATION_MISMATCH', '评分回执重复');
    receiptIds.add(receiptId);
    const pair = JSON.stringify([sampleId, armId]);
    if (pairs.has(pair)) throw new PlatformError('PREREGISTRATION_MISMATCH', '同一样本同臂评分回执重复');
    if (runBindings.has(runId)) {
      throw new PlatformError('PREREGISTRATION_MISMATCH', `评分回执复用同一 Run ID: ${runId}`);
    }
    pairs.add(pair);
    runBindings.set(runId, `${sampleId}/${armId}`);
  }
  for (const sampleId of sampleIds) {
    for (const armId of armIds) {
      if (!pairs.has(JSON.stringify([sampleId, armId]))) {
        throw new PlatformError('INSUFFICIENT_EVIDENCE', `缺少评分回执: ${armId}`);
      }
    }
  }
  return Object.freeze({
    ok: true,
    reconciled: Object.freeze({
      runIdCount: runIds.length,
      sampleIdCount: sampleIds.length,
      receiptCount: receiptIds.size,
      armCount: armIds.length,
      preregistrationDigest: digest,
    }),
  });
}

/** 配对键规则：sourceFamilyId + caseId + inputDigest + template + scenario；
 *  处理臂与知识差异即便传入也不进入配对键。 */
export function expandChain(input: PairingChainInput): ExpandedPairingChain {
  if (!isPlainObject(input)) invalid('chain');
  const sourceFamilyId = requireToken(input.sourceFamilyId, 'sourceFamilyId');
  const caseId = requireToken(input.caseId, 'caseId');
  const inputDigest = requireToken(input.inputDigest, 'inputDigest');
  const template = requireToken(input.template, 'template');
  const scenario = requireToken(input.scenario, 'scenario');
  const parts: Record<PairingKeyField, string> = {
    sourceFamilyId, caseId, inputDigest, template, scenario,
  };
  const pairingKey = pairingKeyOf(parts);
  if (input.pairingKey !== undefined && input.pairingKey !== pairingKey) {
    invalid('pairingKey mismatch');
  }
  const excludedFields = Object.keys(input)
    .filter((key) => key !== 'pairingKey' && !(PAIRING_KEY_FIELDS as readonly string[]).includes(key))
    .sort();
  return Object.freeze({
    pairingKey,
    parts: Object.freeze(parts),
    excludedFields: Object.freeze(excludedFields),
  });
}

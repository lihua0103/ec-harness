/** 具体 EDC 族适配器（TRN-04）：在通用契约之上补族特有归一名、字段别名与适用性规则。
 *  首批落地两个族：rave 与 taimei；第二个族（taimei）用于验证「接入新 EDC 须独立验证字段映射」。
 *  族特有归一只认本族别名，跨族写法回落到九族注册表；未知写法拒写，不按字面兜底。 */
import {
  EDC_FAMILIES_V1,
  EDC_WILDCARD,
  createEdcFamilyRegistry,
  type EdcFamilyRegistry,
} from './edc-families.js';
import {
  narrowByEdc,
  type EdcApplicabilityCard,
  type EdcApplicabilityReason,
  type EdcProjectContext,
} from './edc-narrowing.js';

/** 族原始记录：字段名随族而异；id 必填，其余字段由适配器映射，未识别字段列入 unmapped。 */
export type EdcFamilyRecord = Readonly<Record<string, unknown>> & { id: string };

/** 族适配器规格：族内字段名、族名归一名与展示名。 */
export interface EdcFamilyAdapterSpec {
  familyId: string;
  names: { zh: string; en: string };
  /** 族名声明字段（按顺序取第一个非空值）。 */
  familyFields: readonly string[];
  /** 适用族声明字段（字符串或字符串数组）。 */
  appliesToFields: readonly string[];
  /** 旧式 EDC 字段。 */
  legacyFields: readonly string[];
  /** 族特有归一名：只把本族别名收拢为规范 id，不认识返回 null（由注册表兜底或拒写）。 */
  canonicalizeFamilyName(value: string): string | null;
}

/** 字段映射结果：实际命中的族内字段名、未识别字段与规范卡。 */
export interface EdcFieldMapping {
  familyField: string | null;
  appliesToField: string | null;
  legacyField: string | null;
  unmappedFields: string[];
}

/** 单条记录的适配结果。 */
export interface EdcAdaptedRecord {
  card: EdcApplicabilityCard;
  mapping: EdcFieldMapping;
}

/** 收窄结果：保留与排除都以原始族记录为单位，排除带适用性原因。 */
export interface EdcAdaptedFilterResult<T extends EdcFamilyRecord> {
  kept: T[];
  excluded: Array<{ record: T; reason: EdcApplicabilityReason }>;
}

/** 具体族适配器：只处理本族记录；族名冲突与未知写法直接拒写。 */
export interface ConcreteEdcAdapter {
  readonly familyId: string;
  readonly names: { zh: string; en: string };
  readonly fields: { family: readonly string[]; appliesTo: readonly string[]; legacy: readonly string[] };
  normalizeFamily(value: string): string;
  toApplicabilityCard(record: EdcFamilyRecord): EdcAdaptedRecord;
  narrow<T extends EdcFamilyRecord>(records: readonly T[], project: EdcProjectContext): EdcAdaptedFilterResult<T>;
}

/** 具体适配器注册表：只列出已落地的族；未落地族按 EDC_ADAPTER_NOT_IMPLEMENTED 拒绝。 */
export interface ConcreteEdcAdapterRegistry {
  families(): readonly string[];
  adapterFor(familyId: string): ConcreteEdcAdapter;
}

/** 适配器错误：携带稳定错误码。 */
export class EdcFamilyAdapterError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const failure = (code: string, detail: string): never => {
  throw new EdcFamilyAdapterError(code, detail);
};

/** 归一键：NFKC + 折叠空白 + 小写，族字段名与族值共用。 */
const normalizeKey = (value: string): string => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

/** 读取族内字段：键名按归一键匹配，取第一个非空字符串。 */
const readField = (
  record: EdcFamilyRecord,
  fields: readonly string[],
): { field: string; value: unknown } | null => {
  const entries = Object.entries(record).map(([key, value]) => [normalizeKey(key), key, value] as const);
  for (const field of fields) {
    const want = normalizeKey(field);
    const hit = entries.find(([key]) => key === want);
    if (hit !== undefined && hit[2] !== undefined && hit[2] !== null && String(hit[2]).trim() !== '') {
      return { field: hit[1], value: hit[2] };
    }
  }
  return null;
};

/** 读取字符串列表字段：接受字符串或非空字符串数组；类型不符按 EDC_ADAPTER_FIELD_INVALID 拒写。 */
const readStringList = (
  record: EdcFamilyRecord,
  fields: readonly string[],
): { field: string; values: string[] } | null => {
  const hit = readField(record, fields);
  if (hit === null) return null;
  const { value } = hit;
  if (typeof value === 'string') return { field: hit.field, values: [value] };
  if (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string' && entry.trim() !== '')) {
    return { field: hit.field, values: value as string[] };
  }
  return failure('EDC_ADAPTER_FIELD_INVALID', `字段 ${hit.field} 须为非空字符串或非空字符串数组`);
};

const RAVE_ALIASES: ReadonlySet<string> = new Set(['rave', 'rave edc', 'medidata rave', 'edit checks rave']);
const TAIMEI_ALIASES: ReadonlySet<string> = new Set(['taimei', 'taimei edc', '太美', '太美edc', '太美 edc', 'tai mei']);

/** 首批两个族的规格：字段名与归一名都用可核对的字面表，不靠模糊匹配。 */
export const EDC_CONCRETE_ADAPTER_SPECS: readonly EdcFamilyAdapterSpec[] = [
  {
    familyId: 'rave',
    names: { zh: 'Rave', en: 'Medidata Rave' },
    familyFields: ['edcSystem', 'edc_system', 'system'],
    appliesToFields: ['appliesTo', 'applies_to'],
    legacyFields: ['legacyEdc', 'legacy_edc'],
    canonicalizeFamilyName: (value) => (RAVE_ALIASES.has(normalizeKey(value)) ? 'rave' : null),
  },
  {
    familyId: 'taimei',
    names: { zh: '太美', en: 'Taimei' },
    familyFields: ['systemName', '系统名称', '系统'],
    appliesToFields: ['applicability', '适用族'],
    legacyFields: ['旧系统', 'legacyEdc'],
    canonicalizeFamilyName: (value) => (TAIMEI_ALIASES.has(normalizeKey(value)) ? 'taimei' : null),
  },
];

/** 从注册表与规格创建单个具体适配器。 */
export function createConcreteEdcAdapter(
  registry: EdcFamilyRegistry,
  spec: EdcFamilyAdapterSpec,
): ConcreteEdcAdapter {
  /** 族值归一：本族别名优先，再看九族注册表；`any` 原样保留；未知写法拒写。 */
  const canonicalizeValue = (value: string): string => {
    const key = normalizeKey(value);
    if (key === EDC_WILDCARD) return EDC_WILDCARD;
    const specific = spec.canonicalizeFamilyName(value);
    if (specific !== null) return specific;
    try {
      return registry.normalize(value);
    } catch {
      return failure('EDC_ADAPTER_FAMILY_VALUE_UNKNOWN', `族 ${spec.familyId} 不认识的值: ${value}`);
    }
  };

  function toApplicabilityCard(record: EdcFamilyRecord): EdcAdaptedRecord {
    const familyHit = readField(record, spec.familyFields);
    if (familyHit !== null) {
      const declaredFamily = canonicalizeValue(String(familyHit.value));
      if (declaredFamily !== spec.familyId) {
        return failure(
          'EDC_ADAPTER_FAMILY_MISMATCH',
          `记录 ${record.id} 声明族 ${String(familyHit.value)}，不属于 ${spec.familyId} 适配器`,
        );
      }
    }
    const appliesTo = readStringList(record, spec.appliesToFields);
    const legacy = readStringList(record, spec.legacyFields);
    if (legacy !== null && legacy.values.length !== 1) {
      return failure('EDC_ADAPTER_FIELD_INVALID', `记录 ${record.id} 的旧值字段必须是单个字符串`);
    }
    const declaredFamilies = appliesTo === null ? null : appliesTo.values.map(canonicalizeValue);
    const legacyValue = legacy === null ? null : canonicalizeValue(legacy.values[0]);
    const card: EdcApplicabilityCard = declaredFamilies === null
      ? (legacyValue === null ? {} : { legacyEdc: legacyValue })
      : { appliesTo: { edcFamilies: declaredFamilies }, ...(legacyValue === null ? {} : { legacyEdc: legacyValue }) };

    const known = new Set([...spec.familyFields, ...spec.appliesToFields, ...spec.legacyFields].map(normalizeKey));
    const unmappedFields = Object.keys(record).filter((key) => normalizeKey(key) !== 'id' && !known.has(normalizeKey(key)));
    return {
      card,
      mapping: {
        familyField: familyHit?.field ?? null,
        appliesToField: appliesTo?.field ?? null,
        legacyField: legacy?.field ?? null,
        unmappedFields,
      },
    };
  }

  function narrow<T extends EdcFamilyRecord>(records: readonly T[], project: EdcProjectContext): EdcAdaptedFilterResult<T> {
    const kept: T[] = [];
    const excluded: Array<{ record: T; reason: EdcApplicabilityReason }> = [];
    for (const record of records) {
      const { card } = toApplicabilityCard(record);
      const result = narrowByEdc(card, project);
      // ARCH-07 三态：已知适用与未知（EDC_UNKNOWN）保留进 kept，已知不适用进 excluded。
      if (result.applicable) kept.push(record);
      else excluded.push({ record, reason: result.reason });
    }
    return { kept, excluded };
  }

  return {
    familyId: spec.familyId,
    names: { ...spec.names },
    fields: { family: [...spec.familyFields], appliesTo: [...spec.appliesToFields], legacy: [...spec.legacyFields] },
    normalizeFamily: canonicalizeValue,
    toApplicabilityCard,
    narrow,
  };
}

/** 具体适配器注册表：缺省九族注册表 + rave/taimei 两个已落地族。 */
export function createConcreteAdapterRegistry(
  registry: EdcFamilyRegistry = createEdcFamilyRegistry(EDC_FAMILIES_V1),
  specs: readonly EdcFamilyAdapterSpec[] = EDC_CONCRETE_ADAPTER_SPECS,
): ConcreteEdcAdapterRegistry {
  const adapters = new Map<string, ConcreteEdcAdapter>();
  for (const spec of specs) adapters.set(registry.normalize(spec.familyId), createConcreteEdcAdapter(registry, spec));
  return {
    families: () => [...adapters.keys()],
    adapterFor: (familyId: string) => {
      const id = registry.normalize(familyId);
      const adapter = adapters.get(id);
      if (adapter === undefined) return failure('EDC_ADAPTER_NOT_IMPLEMENTED', `EDC 族 ${id} 尚无具体适配器`);
      return adapter;
    },
  };
}

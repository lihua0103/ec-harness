/** L01 experience boundary. Shape validation is not a privacy detector. Only installed,
 * independent, non-logging checker code may allow an abstraction; absence fails closed. */
import type { HygieneHits } from './hygiene.js';

export interface SafeAbstraction {
  applicability: string[];
  method: string;
  validationStrategy: string;
  limitations: string[];
  syntheticCases: Array<{ input: string; expected: string }>;
  version: string;
}
/** KT-1 场景判定卡元数据（closed-key）。卡主体仍是 SafeAbstraction 六字段；cardMeta 只做检索与
 *  分流元数据，不携带权限、信任或激活语义（激活仍只走 claims/coverage 与操作者验收两道门）。
 *  场景族是开放词表（2026-12-27 用户裁定：不以写死枚举限制 Harness 可判定的场景）：族名是 Harness 对
 *  判定场景的命名，只做形状校验（小写 token，≤64 字符）；下列清单是内置族目录，供检索分组、专用物化
 *  口径与工具描述使用，不是封闭集合——内置族之外的场景族同样可登记、可检索、可物化。 */
export const CARD_SCENARIO_FAMILIES = [
  'visit-applicability', 'date-window', 'visit-design', 'form-design', 'field-design', 'rule-design',
] as const;
export type CardScenarioFamily = string;
export function isCardScenarioFamily(value: unknown): value is CardScenarioFamily {
  return typeof value === 'string' && /^[a-z][a-z0-9._:-]{0,63}$/.test(value);
}
export const CARD_PAGES = ['EC', 'FEC', 'MR', 'Dynamic', 'FORMAT'] as const;
export type CardPage = (typeof CARD_PAGES)[number];
export const CARD_CONFLICT_RELATIONS = ['conflicts', 'refines', 'variant-of'] as const;
export type CardConflictRelation = (typeof CARD_CONFLICT_RELATIONS)[number];
/** 取不到证据时的行为只有两种：留空进待确认清单，或把规则排除出本卡范围；不猜、不整列放弃。 */
export const CARD_SLOT_MISSING_BEHAVIORS = ['leave_blank_and_flag', 'exclude_rule_from_this_card_scope'] as const;
export type CardSlotMissingBehavior = (typeof CARD_SLOT_MISSING_BEHAVIORS)[number];
/** 证据槽位：{slot, sourcePriority[], requiredWhen}，可选 onMissing 声明取不到证据时的行为。 */
export interface CardEvidenceSlot {
  slot: string;
  sourcePriority: readonly string[];
  requiredWhen: string;
  onMissing?: CardSlotMissingBehavior;
}
/** 产物分流：判定结果落到哪个产物页、以什么行键形态。 */
export interface CardTriage {
  page: CardPage;
  rule: string;
  when?: string;
}
/** 冲突声明：目标在写入时核对存在且对本卡 scope 可达（服务层校验，见 D-GAP2 裁定）。 */
export interface CardConflictRef {
  knowledgeId: string;
  relation: CardConflictRelation;
}
export interface CardAppliesTo {
  pageSet: readonly CardPage[];
  edcFamilies: readonly string[];
}
export interface CardMeta {
  scenarioFamily: CardScenarioFamily;
  appliesTo: CardAppliesTo;
  evidenceSlots: readonly CardEvidenceSlot[];
  triage: readonly CardTriage[];
  conflictsWith: readonly CardConflictRef[];
}
export const KNOWLEDGE_CARD_META_INVALID = 'KNOWLEDGE_CARD_META_INVALID';
const CARD_TOKEN = /^[a-z][a-z0-9._:-]{0,63}$/;
const CARD_META_KEYS = ['scenarioFamily', 'appliesTo', 'evidenceSlots', 'triage', 'conflictsWith'] as const;
const CARD_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;
function cardToken(value: unknown): string | undefined {
  return typeof value === 'string' && CARD_TOKEN.test(value) ? value : undefined;
}
function cardTokens(value: unknown, max: number): string[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > max) return undefined;
  const out: string[] = [];
  for (const item of value) {
    const token = cardToken(item);
    if (!token || out.includes(token)) return undefined;
    out.push(token);
  }
  return out;
}
function cardPages(value: unknown): CardPage[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > CARD_PAGES.length) return undefined;
  const out: CardPage[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !(CARD_PAGES as readonly string[]).includes(item) || out.includes(item as CardPage))
      return undefined;
    out.push(item as CardPage);
  }
  return out;
}
/** cardMeta 封闭解析：null 表示"显式声明不是卡"（不设静默豁免）；对象则逐键校验，未知键整条拒绝。
 *  只报错误码，不回声任何正文；冲突目标的存活性由服务层核对（这里没有库）。 */
export function parseCardMeta(value: unknown): CardMeta | null {
  if (value === null) return null;
  const invalid = (): never => {
    throw new Error(KNOWLEDGE_CARD_META_INVALID);
  };
  if (!exact(value, CARD_META_KEYS)) return invalid();
  const meta = value as Record<string, unknown>;
  if (!isCardScenarioFamily(meta.scenarioFamily)) invalid();
  const appliesTo = meta.appliesTo;
  if (!exact(appliesTo, ['pageSet', 'edcFamilies'])) invalid();
  const applies = appliesTo as Record<string, unknown>;
  const pageSet = cardPages(applies.pageSet);
  const edcFamilies = cardTokens(applies.edcFamilies, 16);
  if (!pageSet || !edcFamilies) invalid();
  const rawSlots = meta.evidenceSlots;
  if (!Array.isArray(rawSlots) || !rawSlots.length || rawSlots.length > 16) invalid();
  const slots: CardEvidenceSlot[] = [];
  for (const raw of rawSlots as unknown[]) {
    if (!exactWithOptional(raw, ['slot', 'sourcePriority', 'requiredWhen'], ['onMissing'])) invalid();
    const entry = raw as Record<string, unknown>;
    const slot = cardToken(entry.slot);
    const sourcePriority = cardTokens(entry.sourcePriority, 16);
    const requiredWhen = cardToken(entry.requiredWhen);
    if (!slot || !sourcePriority || !requiredWhen || slots.some((held) => held.slot === slot)) invalid();
    if (entry.onMissing !== undefined && !(CARD_SLOT_MISSING_BEHAVIORS as readonly unknown[]).includes(entry.onMissing)) invalid();
    slots.push(Object.freeze({
      slot: slot!, sourcePriority: Object.freeze(sourcePriority!), requiredWhen: requiredWhen!,
      ...(entry.onMissing !== undefined ? { onMissing: entry.onMissing as CardSlotMissingBehavior } : {}),
    }));
  }
  const rawTriage = meta.triage;
  if (!Array.isArray(rawTriage) || !rawTriage.length || rawTriage.length > 16) invalid();
  const triage: CardTriage[] = [];
  for (const raw of rawTriage as unknown[]) {
    if (!exactWithOptional(raw, ['page', 'rule'], ['when'])) invalid();
    const entry = raw as Record<string, unknown>;
    const page = typeof entry.page === 'string' && (CARD_PAGES as readonly string[]).includes(entry.page)
      ? (entry.page as CardPage) : undefined;
    const rule = cardToken(entry.rule);
    const when = entry.when === undefined ? undefined : cardToken(entry.when);
    if (!page || !rule || (entry.when !== undefined && !when)
      || triage.some((held) => held.page === page && held.rule === rule)) invalid();
    triage.push(Object.freeze({ page: page!, rule: rule!, ...(when !== undefined ? { when } : {}) }));
  }
  const rawConflicts = meta.conflictsWith;
  if (!Array.isArray(rawConflicts) || rawConflicts.length > 16) invalid();
  const conflictsWith: CardConflictRef[] = [];
  for (const raw of rawConflicts as unknown[]) {
    if (!exact(raw, ['knowledgeId', 'relation'])) invalid();
    const entry = raw as Record<string, unknown>;
    const knowledgeId = typeof entry.knowledgeId === 'string' && CARD_ID.test(entry.knowledgeId) ? entry.knowledgeId : undefined;
    if (!knowledgeId || !(CARD_CONFLICT_RELATIONS as readonly unknown[]).includes(entry.relation)) invalid();
    if (conflictsWith.some((held) => held.knowledgeId === knowledgeId)) invalid();
    conflictsWith.push(Object.freeze({ knowledgeId: knowledgeId!, relation: entry.relation as CardConflictRelation }));
  }
  return Object.freeze({
    scenarioFamily: meta.scenarioFamily as CardScenarioFamily,
    appliesTo: Object.freeze({ pageSet: Object.freeze(pageSet!), edcFamilies: Object.freeze(edcFamilies!) }),
    evidenceSlots: Object.freeze(slots),
    triage: Object.freeze(triage),
    conflictsWith: Object.freeze(conflictsWith),
  });
}
/** Installed method seeds retain stable IDs and catalogue-authored facet topics.
 *  `topics` is independent catalogue metadata: it is never accepted from a request/model and
 *  must match the installed approved entry, so a caller cannot re-file a method under new facets.
 *  `cardMeta` 必须显式给出（对象或 null）：null = 非卡（检索体标 isCard:false），不设静默豁免。 */
export interface SafeSeed {
  knowledgeId: string;
  topics: readonly string[];
  cardMeta: CardMeta | null;
  abstraction: SafeAbstraction;
}
/** Facet topics are identifier-shaped, unique, and bounded; empty means "no facet". */
export const SAFE_SEED_TOPIC_LIMIT = 16;
const TOPIC = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/;
function parseSafeTopics(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > SAFE_SEED_TOPIC_LIMIT) return undefined;
  const topics: string[] = [];
  const seen = new Set<string>();
  for (const topic of value) {
    if (typeof topic !== 'string' || !TOPIC.test(topic) || seen.has(topic)) return undefined;
    seen.add(topic);
    topics.push(topic);
  }
  return topics;
}
export function parseSafeSeed(value: unknown): SafeSeed | undefined {
  try {
    if (!exact(value, ['knowledgeId', 'topics', 'cardMeta', 'abstraction']) || typeof value.knowledgeId !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(value.knowledgeId)) return undefined;
    const topics = parseSafeTopics(value.topics);
    if (!topics) return undefined;
    // 卡元数据与种子同一批封闭校验：形状非法整条拒绝（KNOWLEDGE_CARD_META_INVALID），不降级放行。
    const cardMeta = parseCardMeta(value.cardMeta);
    const parsed = parseSafeCapture({ schemaVersion: 1,
      idempotencyKey: '00000000-0000-4000-8000-000000000000', abstraction: value.abstraction });
    return parsed
      ? Object.freeze({ knowledgeId: value.knowledgeId, topics: Object.freeze(topics), cardMeta, abstraction: parsed.abstraction })
      : undefined;
  } catch (error) {
    if (error instanceof Error && error.message === KNOWLEDGE_CARD_META_INVALID) throw error;
    return undefined;
  }
}
export interface SafeCaptureInput {
  schemaVersion: 1;
  idempotencyKey: string;
  abstraction: SafeAbstraction;
  /** 可选卡元数据：候选可以是卡（复盘归并后走同一 cardMeta 校验）；缺省 = 非卡，不落盘 null。 */
  cardMeta?: CardMeta;
  /** P0-P4/AF-2 受控 topics 通道：调用方可声明 facet topics，但只有已安装目录检查器核准的
   *  (abstraction, topics) 对才生效——未装检查器或对未审定一律拒绝候选写入（installed code
   *  decides 不变：请求 topics 永远不能绕过目录白名单）。 */
  topics?: string[];
  /** ADR-0005 D3：学习候选的来源个案（PENDING_ANALYSIS）；缺失由服务层显式拒绝。 */
  sourceCaseId?: string;
  /** 内容化标题（可选）：缺省仍用 `Safe abstraction <version>`；提供时必须是 1–200 字符的
   *  去项目化文本。插件工具层可据此把 title 变成必填，平台只做形状校验、不改种子摘要绑定。 */
  title?: string;
}
/** The checker sees both the abstraction and its catalogue topics: installed code decides,
 *  request input never supplies topics. */
export type SafetyChecker = (
  value: Readonly<SafeAbstraction>,
  topics?: readonly string[],
) => 'ALLOW' | 'REJECT' | 'UNAVAILABLE';
/** One reviewed catalogue entry: abstraction plus its independently authored facet topics. */
export interface ApprovedAbstractionEntry {
  abstraction: SafeAbstraction;
  topics?: readonly string[];
}
/** Narrow installed checker: only independently authored, reviewed catalogue entries pass.
 * Never populate this catalogue from requests, captured incidents or model-provided approvals.
 * An abstraction alone approves only the empty topic set; topics are part of the allowlist key.
 * This is an exact allowlist, not a general privacy detector or a guarantee of safe authorship. */
export function createApprovedAbstractionChecker(
  catalogue: readonly (SafeAbstraction | ApprovedAbstractionEntry)[],
): SafetyChecker {
  const key = (a: Readonly<SafeAbstraction>) => JSON.stringify([
    a.applicability, a.method, a.validationStrategy, a.limitations,
    a.syntheticCases.map(c => [c.input, c.expected]), a.version,
  ]);
  const topicsKey = (topics: readonly string[]) => JSON.stringify([...topics].sort());
  const approved = new Set(catalogue.map(entry => {
    const isEntry = Boolean(entry) && typeof entry === 'object' && 'abstraction' in entry;
    const abstraction = isEntry ? (entry as ApprovedAbstractionEntry).abstraction : (entry as SafeAbstraction);
    const topics = isEntry ? ((entry as ApprovedAbstractionEntry).topics ?? []) : [];
    const parsed = parseSafeCapture({schemaVersion: 1,
      idempotencyKey: '00000000-0000-4000-8000-000000000000', abstraction});
    const parsedTopics = parseSafeTopics(topics);
    if (!parsed || !parsedTopics) throw new Error('KNOWLEDGE_SAFE_CATALOGUE_INVALID');
    return `${key(parsed.abstraction)}|${topicsKey(parsedTopics)}`;
  }));
  return (value, topics = []) => {
    const parsedTopics = parseSafeTopics([...topics]);
    if (!parsedTopics) return 'REJECT';
    return approved.has(`${key(value)}|${topicsKey(parsedTopics)}`) ? 'ALLOW' : 'REJECT';
  };
}
export type SafeCaptureResult =
  | { status: 'DELIVERED'; knowledgeId: string; revision: number; contentDigest?: string; duplicate: boolean }
  | { status: 'NO_OUTPUT'; code: 'KNOWLEDGE_SAFETY_REJECTED' | 'KNOWLEDGE_SAFE_SHAPE_INVALID' | 'KNOWLEDGE_SOURCE_CASE_REQUIRED' | 'HYGIENE_REJECTED' | 'LEARNING_DISABLED'; hits?: HygieneHits }
  | { status: 'UNAVAILABLE'; code: 'KNOWLEDGE_SAFETY_UNAVAILABLE' }
  | { status: 'RETRY'; code: 'KNOWLEDGE_CAPTURE_RETRY' };

function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(value).length === keys.length && keys.every(key =>
    descriptors[key] !== undefined && 'value' in descriptors[key]!);
}
/** exact 的可选键变体：键集合仍精确封闭（不允许白名单之外的键），可选键缺省合法、出现必须是字符串。
 *  `opaqueOptional` 是"只需要存在且带值描述符"的其它可选键（结构由各自解析器校验，如 cardMeta）。 */
function exactWithOptional(
  value: unknown,
  required: readonly string[],
  optionalKeys: readonly string[],
  opaqueOptional: readonly string[] = [],
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const own = Reflect.ownKeys(value);
  if (own.length > required.length + optionalKeys.length + opaqueOptional.length) return false;
  if (!required.every(key => descriptors[key] !== undefined && 'value' in descriptors[key]!)) return false;
  return own.every(key => {
    const name = String(key);
    if (required.includes(name)) return true;
    const descriptor = descriptors[name];
    if (opaqueOptional.includes(name)) return descriptor !== undefined && 'value' in descriptor;
    return optionalKeys.includes(name) && descriptor !== undefined && 'value' in descriptor && typeof descriptor.value === 'string';
  });
}
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const list = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.length <= 16 && value.every(item => text(item, 512));
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
export function parseSafeCapture(value: unknown): SafeCaptureInput | undefined {
  try {
    if (!exactWithOptional(value, ['schemaVersion', 'idempotencyKey', 'abstraction'], ['sourceCaseId', 'title'], ['cardMeta', 'topics']) || value.schemaVersion !== 1 ||
        typeof value.idempotencyKey !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value.idempotencyKey)) return undefined;
    if (value.sourceCaseId !== undefined && (typeof value.sourceCaseId !== 'string' || !value.sourceCaseId.trim() || value.sourceCaseId.length > 160)) return undefined;
    // 内容化标题：出现时必须是非空、≤200 字符的字符串（去项目化由卫生检查裁决）。
    if (value.title !== undefined && !text(value.title, 200)) return undefined;
    // P0-P4：受控 topics 形状校验（数量上限/词形/去重）；生效与否由服务层目录核准裁决。
    if (value.topics !== undefined && parseSafeTopics(value.topics) === undefined) return undefined;
    const a = value.abstraction;
    if (!exact(a, ['applicability', 'method', 'validationStrategy', 'limitations', 'syntheticCases', 'version']) ||
        !list(a.applicability) || !text(a.method, 4096) || !text(a.validationStrategy, 512) || !list(a.limitations) ||
        typeof a.version !== 'string' || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(a.version) ||
        !Array.isArray(a.syntheticCases) || !a.syntheticCases.length || a.syntheticCases.length > 16 ||
        !a.syntheticCases.every(c => exact(c, ['input', 'expected']) && text(c.input, 1024) && text(c.expected, 1024))) return undefined;
    // 卡元数据：出现时必须通过封闭键校验；显式 null 与缺省同义（非卡），不落盘空值。
    const parsedCard = value.cardMeta === undefined || value.cardMeta === null ? undefined : parseCardMeta(value.cardMeta);
    const result = structuredClone(value) as Record<string, unknown>;
    if (parsedCard === undefined) delete result.cardMeta;
    else result.cardMeta = parsedCard;
    return freeze(result) as unknown as SafeCaptureInput;
  } catch (error) {
    if (error instanceof Error && error.message === KNOWLEDGE_CARD_META_INVALID) throw error;
    return undefined;
  }
}
/** Never propagate checker diagnostics, source fragments, or self-reported approval. */
export function checkSafeAbstraction(
  value: SafeAbstraction,
  checker?: SafetyChecker,
  topics: readonly string[] = [],
): 'ALLOW' | 'REJECT' | 'UNAVAILABLE' {
  if (!checker) return 'UNAVAILABLE';
  try {
    const result: unknown = checker(freeze(structuredClone(value)), freeze([...topics]));
    if (result === 'ALLOW' || result === 'REJECT') return result;
    // An accidentally async checker cannot approve this synchronous boundary.
    if (result instanceof Promise) void result.catch(() => undefined);
    return 'UNAVAILABLE';
  } catch { return 'UNAVAILABLE'; }
}
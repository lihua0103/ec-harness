/** KT-2 场景检索合同（架构文档 §5.1 第 3/4 级、§13 D-GAP1）。
 *
 *  两件事分开：
 *  1) `RunInputManifest`：Run 创建时由控制面按**实际输入工件类型**声明的封闭清单。平台不内置业务
 *     工件枚举——工件类型只是小写 token，其语义由判定卡 `evidenceSlots[].sourcePriority` 词汇解释；
 *     因此这里只做"封闭形状 + 摘要可复算"，不做任何按名称/路径/类别拒绝读取的判定。
 *  2) 排序与披露：槽位可满足性 > 场景族精确 > 主题命中 > 修订新者优先；不可满足只披露，不丢卡、
 *     不回落活库、不猜。
 *
 *  数据纪律：本模块不读任何文件内容，只看调用方声明的工件类型标签与卡片元数据。
 */
import { createHash } from 'node:crypto';
import type { KnowledgeRecord } from './schema.js';
import {
  narrowByEdc,
  type EdcApplicabilityReason,
  type EdcFilterResult,
  type EdcProjectContext,
  type EdcUnknownEntry,
  type EdcUnknownSide,
} from './applicability/edc-narrowing.js';

export const RUN_INPUT_MANIFEST_INVALID = 'RUN_INPUT_MANIFEST_INVALID';
const MANIFEST_KEYS = ['artifacts', 'digest'] as const;
const ARTIFACT_TOKEN = /^[a-z][a-z0-9._:-]{0,63}$/;
const MANIFEST_MAX_ARTIFACTS = 64;

/** KNW-01：检索路径可收窄记录的最小切片——卡片声明的 EDC 适用族（声明优先）。 */
export interface EdcDeclaredRecord {
  cardMeta?: { appliesTo?: { edcFamilies?: readonly string[] } };
}

/** KNW-01/ARCH-07：单条记录的声明适用性判定（cardMeta.appliesTo 声明优先）。未声明或 project 为 null
 *  （本次检索无 EDC 上下文）时已知适用放行，行为与未接线前一致；已知不适用保留 narrowByEdc 原因；
 *  项目族未知的非通配声明按三态返回 UNKNOWN（保留为候选并披露 EDC_UNKNOWN）。
 *  档案收窄扫描（profile-narrowing）逐条复用同一判定，保证三路径口径一致。 */
export type DeclaredEdcVerdict =
  | { applicable: true; status: 'KNOWN_APPLICABLE' }
  | { applicable: true; status: 'UNKNOWN'; reason: 'EDC_UNKNOWN'; unknownSide: EdcUnknownSide }
  | { applicable: false; status: 'KNOWN_INAPPLICABLE'; reason: EdcApplicabilityReason };

export function declaredEdcVerdict(
  record: EdcDeclaredRecord,
  project: EdcProjectContext | null,
): DeclaredEdcVerdict {
  if (project === null || record.cardMeta?.appliesTo === undefined)
    return { applicable: true, status: 'KNOWN_APPLICABLE' };
  const result = narrowByEdc({ appliesTo: record.cardMeta.appliesTo }, project);
  if (!result.applicable) return { applicable: false, status: 'KNOWN_INAPPLICABLE', reason: result.reason };
  return result.status === 'UNKNOWN'
    ? { applicable: true, status: 'UNKNOWN', reason: 'EDC_UNKNOWN', unknownSide: result.unknownSide ?? 'project' }
    : { applicable: true, status: 'KNOWN_APPLICABLE' };
}

/** KNW-01/ARCH-07：按卡片 appliesTo 声明收窄检索结果（声明优先、族内优先、any 通配）。
 *  未声明 appliesTo 的记录原样保留，旧式 edc 标签收窄仍在档案收窄处生效；
 *  逐条判定与 declaredEdcVerdict 同口径；project 为 null（本次检索无 EDC 上下文）时原样返回，
 *  行为与未接线前一致；未知适用性按三态保留进 kept 并列 unknown 披露。 */
export function filterDeclaredEdc<T extends EdcDeclaredRecord>(
  records: readonly T[],
  project: EdcProjectContext | null,
): EdcFilterResult<T> {
  const kept: T[] = [];
  const excluded: { record: T; reason: EdcApplicabilityReason }[] = [];
  const unknown: EdcUnknownEntry<T>[] = [];
  for (const record of records) {
    const verdict = declaredEdcVerdict(record, project);
    if (verdict.applicable) {
      kept.push(record);
      if (verdict.status === 'UNKNOWN') {
        unknown.push({ record, reason: 'EDC_UNKNOWN', unknownSide: verdict.unknownSide });
      }
    } else excluded.push({ record, reason: verdict.reason });
  }
  return { kept, excluded, unknown };
}

/** Run 的输入工件清单：只含类型标签与摘要，不含文件名、路径或任何正文。 */
export interface RunInputManifest {
  artifacts: readonly string[];
  /** canonical(artifacts) 的 sha256：读取侧重算核对，任何漂移一律拒绝。 */
  digest: string;
}

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item as Record<string, unknown>)
          .sort()
          .map((key) => [key, (item as Record<string, unknown>)[key]]),
      );
    }
    return item;
  });

const sha256 = (value: unknown): string => createHash('sha256').update(canonicalJson(value)).digest('hex');

/** 规范化：去重（首次出现序）→ 排序。摘要只由规范化后的集合决定。 */
const normalizeArtifacts = (value: unknown): string[] => {
  if (!Array.isArray(value) || value.length < 1 || value.length > MANIFEST_MAX_ARTIFACTS) {
    throw new Error(RUN_INPUT_MANIFEST_INVALID);
  }
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !ARTIFACT_TOKEN.test(item)) throw new Error(RUN_INPUT_MANIFEST_INVALID);
    seen.add(item);
  }
  return [...seen].sort();
};

export function runInputManifestDigest(artifacts: readonly string[]): string {
  return sha256([...artifacts]);
}

/** 生产侧（控制面 Run 创建）：声明工件类型 → 封闭清单。非法形状抛 RUN_INPUT_MANIFEST_INVALID。 */
export function buildRunInputManifest(value: unknown): RunInputManifest {
  if (value === undefined || value === null) throw new Error(RUN_INPUT_MANIFEST_INVALID);
  const artifacts = normalizeArtifacts(value);
  return { artifacts, digest: sha256(artifacts) };
}

/** 消费侧：封闭键校验 + 摘要重算。未知键/缺键/非法 token/摘要不符 → 整条拒绝（不降级放行）。 */
export function parseRunInputManifest(value: unknown): RunInputManifest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(RUN_INPUT_MANIFEST_INVALID);
  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw).sort();
  if (keys.length !== MANIFEST_KEYS.length || keys.some((key) => !(MANIFEST_KEYS as readonly string[]).includes(key))) {
    throw new Error(RUN_INPUT_MANIFEST_INVALID);
  }
  const artifacts = normalizeArtifacts(raw.artifacts);
  if (typeof raw.digest !== 'string' || !/^[a-f0-9]{64}$/.test(raw.digest)) throw new Error(RUN_INPUT_MANIFEST_INVALID);
  if (raw.digest !== sha256(artifacts)) throw new Error(RUN_INPUT_MANIFEST_INVALID);
  return { artifacts, digest: raw.digest };
}

/** 排序口径（如实标注，不虚构"已按场景排序"）。 */
export const RETRIEVAL_RANKINGS = ['slots-scenario-topics', 'scenario-topics', 'topics-only'] as const;
export type RetrievalRanking = (typeof RETRIEVAL_RANKINGS)[number];

export type MissingSlotReason = 'ARTIFACT_TYPE_ABSENT' | 'MANIFEST_ABSENT';
/** 命中卡但槽位不可满足：只披露，不从结果里移除卡片，也不猜名补值。 */
export interface MissingSlotDisclosure {
  knowledgeId: string;
  revision: number;
  scenarioFamily: string;
  slot: string;
  sourcePriority: string[];
  requiredWhen: string;
  onMissing?: string;
  reason: MissingSlotReason;
}

export type ConflictStatus = 'PRESENT_IN_SNAPSHOT' | 'TARGET_NOT_IN_SNAPSHOT' | 'TARGET_NOT_VISIBLE';
/** 冲突声明披露：冲突双方都返回，另一方不可消费时显式说明，禁止静默丢弃。 */
export interface ConflictDisclosure {
  knowledgeId: string;
  revision: number;
  scenarioFamily: string;
  with: string;
  relation: string;
  status: ConflictStatus;
  exclusionReason?: string;
}

export interface RankInput {
  manifest?: RunInputManifest;
  /** 调用方声明的场景集合（含别名）；卡片的 scenarioFamily 命中即"场景族精确"。 */
  scenarios?: ReadonlySet<string>;
  topics?: readonly string[];
  /** 快照内被排除的条目（撤回/撤权/不可用/篡改），只用于解释冲突目标为何不可见。 */
  excluded?: readonly { knowledgeId: string; revision: number; reason: string }[];
}

export interface RankResult {
  items: KnowledgeRecord[];
  ranking: RetrievalRanking;
  missingSlots: MissingSlotDisclosure[];
  conflicts: ConflictDisclosure[];
}

/** KNW-24：调用方无权看来源时，来源标题/ID/计数一并置空并标 redacted。
 *  授权视角原样返回（同一对象引用，不复制、不改写）；与 missingSlots 一样只披露「不可见」的事实，不泄露被遮蔽内容。 */
export function withSourceDisclosure<T extends { sources: readonly string[] }>(
  record: T,
  discloseSources: boolean,
): T | (T & { sources: string[]; sourceCount: 0; redacted: true }) {
  if (discloseSources || record.sources.length === 0) return record;
  return { ...record, sources: [], sourceCount: 0, redacted: true };
}

const cardOf = (record: KnowledgeRecord) => record.cardMeta ?? null;

/** 快照内排序 + 缺证/冲突披露。纯函数：不访问存储，不改变条目集合（只排序）。 */
export function rankPinnedRecords(records: readonly KnowledgeRecord[], input: RankInput = {}): RankResult {
  const manifest = input.manifest;
  const artifactSet = manifest ? new Set(manifest.artifacts) : undefined;
  const scenarios = input.scenarios;
  const topics = input.topics ?? [];
  const hasCards = records.some((record) => cardOf(record) !== null);

  const missingOf = (record: KnowledgeRecord): { slots: MissingSlotDisclosure[]; satisfied: boolean } => {
    const meta = cardOf(record);
    if (!meta) return { slots: [], satisfied: false };
    const slots: MissingSlotDisclosure[] = [];
    for (const slot of meta.evidenceSlots) {
      const usable = artifactSet ? slot.sourcePriority.some((type) => artifactSet.has(type)) : false;
      if (usable) continue;
      slots.push({
        knowledgeId: record.knowledgeId,
        revision: record.revision,
        scenarioFamily: meta.scenarioFamily,
        slot: slot.slot,
        sourcePriority: [...slot.sourcePriority],
        requiredWhen: slot.requiredWhen,
        ...(slot.onMissing !== undefined ? { onMissing: slot.onMissing } : {}),
        reason: artifactSet ? 'ARTIFACT_TYPE_ABSENT' : 'MANIFEST_ABSENT',
      });
    }
    return { slots, satisfied: slots.length === 0 };
  };

  const missingByRecord = new Map<string, { slots: MissingSlotDisclosure[]; satisfied: boolean }>();
  for (const record of records) missingByRecord.set(`${record.knowledgeId}@${record.revision}`, missingOf(record));

  const familyMatch = (record: KnowledgeRecord): boolean => {
    const meta = cardOf(record);
    return Boolean(meta && scenarios && scenarios.has(meta.scenarioFamily));
  };
  const topicHits = (record: KnowledgeRecord): number =>
    topics.length === 0 ? 0 : topics.filter((topic) => record.topics.includes(topic)).length;

  const ranking: RetrievalRanking = hasCards
    ? manifest ? 'slots-scenario-topics' : 'scenario-topics'
    : 'topics-only';

  const ordered = [...records];
  if (!hasCards) {
    // 无卡世界保持既有排序（作用域细>粗、id 稳定序），不因本票改变历史行为。
    ordered.sort((a, b) => {
      const rank = (r: KnowledgeRecord) => (r.scope === 'project' ? 0 : r.scope === 'plugin' ? 1 : 2);
      return rank(a) - rank(b) || a.knowledgeId.localeCompare(b.knowledgeId);
    });
  } else {
    ordered.sort((a, b) => {
      if (manifest) {
        const sa = missingByRecord.get(`${a.knowledgeId}@${a.revision}`)?.satisfied ? 1 : 0;
        const sb = missingByRecord.get(`${b.knowledgeId}@${b.revision}`)?.satisfied ? 1 : 0;
        if (sa !== sb) return sb - sa;
      }
      const fa = familyMatch(a) ? 1 : 0;
      const fb = familyMatch(b) ? 1 : 0;
      if (fa !== fb) return fb - fa;
      const ta = topicHits(a);
      const tb = topicHits(b);
      if (ta !== tb) return tb - ta;
      if (a.revision !== b.revision) return b.revision - a.revision;
      return a.knowledgeId.localeCompare(b.knowledgeId);
    });
  }

  const missingSlots = ordered.flatMap((record) => missingByRecord.get(`${record.knowledgeId}@${record.revision}`)?.slots ?? []);

  const visible = new Map<string, KnowledgeRecord>();
  for (const record of records) visible.set(record.knowledgeId, record);
  const exclusionOf = new Map<string, string>();
  for (const entry of input.excluded ?? []) exclusionOf.set(entry.knowledgeId, entry.reason);

  const conflicts: ConflictDisclosure[] = [];
  const seenPairs = new Set<string>();
  for (const record of ordered) {
    const meta = cardOf(record);
    if (!meta) continue;
    for (const ref of meta.conflictsWith) {
      const pair = [record.knowledgeId, ref.knowledgeId].sort().join('|');
      const key = `${pair}|${ref.relation}`;
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      const target = visible.get(ref.knowledgeId);
      const exclusionReason = exclusionOf.get(ref.knowledgeId);
      conflicts.push({
        knowledgeId: record.knowledgeId,
        revision: record.revision,
        scenarioFamily: meta.scenarioFamily,
        with: ref.knowledgeId,
        relation: ref.relation,
        status: target ? 'PRESENT_IN_SNAPSHOT' : exclusionReason ? 'TARGET_NOT_VISIBLE' : 'TARGET_NOT_IN_SNAPSHOT',
        ...(target ? {} : exclusionReason ? { exclusionReason } : {}),
      });
    }
  }

  return { items: ordered, ranking, missingSlots, conflicts };
}

/** 零命中原因：可区分"快照空 / 条目全被排除 / 过滤条件无命中 / 活库作用域内无记录"，不回落。 */
export type ZeroMatchReason = 'SNAPSHOT_EMPTY' | 'ALL_EXCLUDED' | 'FILTERS_EXCLUDED_ALL' | 'NO_RECORD_IN_SCOPE';

export function zeroMatchReason(total: number, excluded: number): ZeroMatchReason {
  if (total === 0) return 'SNAPSHOT_EMPTY';
  if (excluded >= total) return 'ALL_EXCLUDED';
  return 'FILTERS_EXCLUDED_ALL';
}

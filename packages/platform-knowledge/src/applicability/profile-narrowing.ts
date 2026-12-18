/** 档案收窄与权威适用统一判定（CD-07/PRJ-03/PRJ-06/KNW-21）：search 与 searchPinned 共用的唯一
 *  「候选是否适用」入口。纯函数——不读库、不改状态、不碰服务入口；收窄上下文的解析仍在 profile-guard。 */
import type { EdcApplicabilityReason, EdcProjectContext } from './edc-narrowing.js';
import { narrowRecordByLegacyEdc } from './profile-guard.js';
import type { KnowledgeRecord } from '../schema.js';
import { declaredEdcVerdict, type EdcDeclaredRecord } from '../retrieval.js';
import type { AuthorityCategory, KnowledgeAuthority } from '../authority/authority-meta.js';
import { evaluateAuthority, type AuthorityContext, type AuthorityExclusionReason, type AuthorityVerdict } from '../authority/evaluate.js';

/** 逐条排除原因（PRJ-06）：与检索返回的 excludedReasons 条目同构。 */
export interface ProfileNarrowingExclusion {
  knowledgeId: string;
  revision: number;
  reason: EdcApplicabilityReason;
}

/** 收窄候选：检索路径上按档案收窄所需的最小记录切片（活库行与固定快照记录都满足）。 */
export interface ProfileNarrowingCandidate {
  knowledgeId: string;
  revision: number;
  edc: readonly string[];
}

/** 单条收窄判定：适用时无附加字段；不适用时 exclusion 带逐条排除原因。 */
export type ProfileNarrowingVerdict =
  | { applicable: true }
  | { applicable: false; exclusion: ProfileNarrowingExclusion };

/** 单条候选的档案收窄：narrowing 为 null（无档案且上下文无 EDC 的旧口径）原样放行；
 *  否则按旧式 edc 标签做适用判定，不适用→ applicable:false 且 exclusion 带逐条原因（不静默丢弃）。 */
export function narrowCandidateByProfile(
  candidate: ProfileNarrowingCandidate,
  narrowing: EdcProjectContext | null,
): ProfileNarrowingVerdict {
  if (!narrowing) return { applicable: true };
  const verdict = narrowRecordByLegacyEdc(candidate.edc, narrowing);
  if (verdict.applicable) return { applicable: true };
  return {
    applicable: false,
    exclusion: { knowledgeId: candidate.knowledgeId, revision: candidate.revision, reason: verdict.reason },
  };
}

/** 统一判定上下文（KNW-21）：EDC 收窄口径（可 null = 本次不收窄）+ 权威求值上下文；
 *  authority 缺省时只做档案收窄与声明适用性判定（FTS 扫描无权威上下文时同口径）。 */
export interface ApplicabilityContext {
  narrowing: EdcProjectContext | null;
  authority?: AuthorityContext;
}

/** 排除项附带的权威摘要（KNW-21，operator/validator/service 可见；agent 只见原因码）。 */
export interface AuthorityExclusionSummary {
  category: AuthorityCategory;
  authority: string;
  effectiveFrom?: string;
  expiresAt?: string;
}

/** 统一排除项（KNW-21）：reason 为 EDC 收窄原因或权威排除原因；权威排除可附权威摘要与待补证字段。 */
export interface ApplicabilityExclusion {
  knowledgeId: string;
  revision: number;
  reason: EdcApplicabilityReason | AuthorityExclusionReason;
  authoritySummary?: AuthorityExclusionSummary;
  pendingFields?: string[];
}

/** 适用但有待补证字段的条目（KNW-21）：如实列出字段名，不排除、不影响排序。 */
export interface ApplicabilityPending {
  knowledgeId: string;
  revision: number;
  fields: string[];
}

/** 统一判定候选：ProfileNarrowingCandidate 附加权威元数据与卡片声明切片（KnowledgeRecord 天然满足）。 */
export interface ApplicabilityCandidate extends ProfileNarrowingCandidate, EdcDeclaredRecord {
  authority?: KnowledgeAuthority;
}

/** 统一判定结论：适用（可带现行性未知标记与待补证字段）/ 不适用（exclusion 带原因与可选权威摘要）。 */
export type ApplicabilityVerdict =
  | { applicable: true; currencyUnknown?: true; pendingFields?: string[] }
  | { applicable: false; exclusion: ApplicabilityExclusion };

/** 排除项附带的权威摘要；无权威元数据时为空对象（EDC 收窄排除不产摘要）。 */
function authoritySummaryOf(authority: KnowledgeAuthority | undefined): { authoritySummary?: AuthorityExclusionSummary } {
  if (!authority) return {};
  return {
    authoritySummary: {
      category: authority.category,
      authority: authority.authority,
      ...(authority.effectiveFrom !== undefined ? { effectiveFrom: authority.effectiveFrom } : {}),
      ...(authority.expiresAt !== undefined ? { expiresAt: authority.expiresAt } : {}),
    },
  };
}

/** 统一适用判定（KNW-21/KNW-01）：先档案收窄，再权威求值（日期 → 法域 → 条件），最后按卡片
 *  appliesTo 声明收窄（声明优先，复用 retrieval.declaredEdcVerdict）——三步串成唯一决策，
 *  检索三路径（FTS 扫描/作用域子串/固定读）共用同一函数。声明异族在此排除并保留原原因，
 *  扫描处才不会把异族计入 items/refs/pending；narrowing 为 null（本次不收窄）时声明判定放行。
 *  权威待补证不排除（条目保留），待补证字段记入返回值。纯函数——不读库、不改状态。 */
export function narrowCandidate(candidate: ApplicabilityCandidate, context: ApplicabilityContext): ApplicabilityVerdict {
  const families = candidate.cardMeta?.appliesTo?.edcFamilies;
  if (families === undefined) {
    const profileVerdict = narrowCandidateByProfile(candidate, context.narrowing);
    if (!profileVerdict.applicable) return profileVerdict;
  }
  const authorityVerdict: AuthorityVerdict =
    context.authority !== undefined ? evaluateAuthority(candidate.authority, context.authority) : { applicable: true };
  const applicable: ApplicabilityVerdict = 'pending' in authorityVerdict
    ? { applicable: true, pendingFields: [...authorityVerdict.missingFields] }
    : authorityVerdict.applicable
      ? authorityVerdict.currencyUnknown
        ? { applicable: true, currencyUnknown: true }
        : { applicable: true }
      : {
          applicable: false,
          exclusion: {
            knowledgeId: candidate.knowledgeId,
            revision: candidate.revision,
            reason: authorityVerdict.reason,
            ...authoritySummaryOf(candidate.authority),
          },
        };
  if (!applicable.applicable) return applicable;
  // KNW-01：声明适用性最后串入（与既有子串/固定读路径的判定顺序一致：档案 → 权威 → 声明）。
  const declaredVerdict = declaredEdcVerdict(candidate, context.narrowing);
  if (!declaredVerdict.applicable)
    return {
      applicable: false,
      exclusion: { knowledgeId: candidate.knowledgeId, revision: candidate.revision, reason: declaredVerdict.reason },
    };
  // 旧标签只作冲突校验，不能抢先排除无标签的显式声明，也不能扩大声明范围。
  if (families && context.narrowing) {
    const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();
    const allowed = new Set(families.map(normalize));
    if (candidate.edc.some((value) => normalize(value) !== '' && !allowed.has(normalize(value)) &&
      !(allowed.has('any') && normalize(value) !== 'any'))) {
      return {
        applicable: false,
        exclusion: { knowledgeId: candidate.knowledgeId, revision: candidate.revision, reason: 'EDC_DECLARATION_CONFLICT' },
      };
    }
  }
  return applicable;
}

/** 全文检索候选页的引用行（与 store.ftsPage 的 refs 同构）：结果摘要按其 digest 计算。 */
export interface NarrowedPageRef {
  id: string;
  revision: number;
  digest: string;
  state: string;
}

/** 逐页取候选的取页函数出参：与 store.ftsPage 返回同构；refs 可缺省（无引用时不参与结果摘要）。 */
export interface NarrowingCandidatePage {
  items: readonly KnowledgeRecord[];
  total: number;
  refs?: readonly NarrowedPageRef[];
}

/** 收窄后的检索页：items 为逐条判定后保留的记录；refs 与 items 一一对应（无收窄时为首页全量 refs）；
 *  truncated=true 表示取满 maxPages 页仍未凑满且还有候选；pending 仅在传入权威上下文时存在。 */
export interface NarrowedPage {
  items: KnowledgeRecord[];
  exclusions: ApplicabilityExclusion[];
  refs: NarrowedPageRef[];
  /** 扫描停止位置（候选流偏移）：候选取尽时 ≥ total。 */
  nextOffset: number;
  total: number;
  /** 已逐条判定过的候选数（保留 + 排除）。 */
  scanned: number;
  truncated: boolean;
  /** 适用但有待补证字段的条目（KNW-21）：仅传入权威上下文时存在。 */
  pending?: ApplicabilityPending[];
  /** 适用但 regulation 类别现行性未知的条目（KNW-21）：仅传入权威上下文时存在；不影响保留与排序。 */
  currencyUnknown?: Array<{ knowledgeId: string; revision: number }>;
}

/** 从一页候选逐条判定（KNW-21 统一入口）：每条都走 narrowCandidate 唯一决策（档案 → 权威 → 声明），
 *  声明异族在计入 items/refs/pending 前排除并记录原原因。返回实际扫描到的候选流偏移——凑满即停时
 *  不把整页计成已扫描，页内未判定候选留给下一页，不跳条。 */
function scanNarrowingPage(
  page: NarrowingCandidatePage,
  narrowing: EdcProjectContext | null,
  authority: AuthorityContext | undefined,
  candidateOffset: number,
  limit: number,
  items: KnowledgeRecord[],
  exclusions: ApplicabilityExclusion[],
  refs: NarrowedPageRef[],
  pending: ApplicabilityPending[],
  currencyUnknown: Array<{ knowledgeId: string; revision: number }>,
): number {
  let judged = 0;
  for (let index = 0; index < page.items.length && items.length < limit; index += 1) {
    judged += 1;
    const record = page.items[index];
    const verdict: ApplicabilityVerdict = narrowCandidate(record, authority ? { narrowing, authority } : { narrowing });
    if (!verdict.applicable) {
      exclusions.push(verdict.exclusion);
      continue;
    }
    if ('pendingFields' in verdict && verdict.pendingFields?.length) {
      pending.push({ knowledgeId: record.knowledgeId, revision: record.revision, fields: [...verdict.pendingFields] });
    }
    if (verdict.currencyUnknown) currencyUnknown.push({ knowledgeId: record.knowledgeId, revision: record.revision });
    items.push(record);
    const ref = page.refs?.[candidateOffset + index];
    if (ref) refs.push(ref);
  }
  return candidateOffset + judged;
}

/** 逐页取候选并按统一适用判定直到凑满一页或到上限（PRJ-06/KNW-21 FTS 路径）：
 *  narrowing 与权威上下文都不传时只取第一页、不排除（保持原行为）；取满 maxPages 页仍未凑满
 *  且还有候选时 truncated=true。纯函数——不读库、不改状态，候选由 fetchPage 供给（需可重入）。 */
export function collectNarrowedPage(
  fetchPage: (offset: number, limit: number) => NarrowingCandidatePage,
  narrowing: EdcProjectContext | null,
  offset: number,
  limit: number,
  maxPages = 10,
  authority?: AuthorityContext,
): NarrowedPage {
  const first = fetchPage(offset, limit);
  if (!narrowing && !authority) {
    return {
      items: [...first.items],
      exclusions: [],
      refs: [...(first.refs ?? [])],
      nextOffset: offset + limit,
      total: first.total,
      scanned: first.items.length,
      truncated: false,
    };
  }
  const items: KnowledgeRecord[] = [];
  const exclusions: ApplicabilityExclusion[] = [];
  const refs: NarrowedPageRef[] = [];
  const pending: ApplicabilityPending[] = [];
  const currencyUnknown: Array<{ knowledgeId: string; revision: number }> = [];
  let page = first;
  let candidateOffset = offset;
  let pages = 0;
  while (items.length < limit && candidateOffset < first.total && pages < maxPages) {
    pages += 1;
    candidateOffset = scanNarrowingPage(
      page,
      narrowing,
      authority,
      candidateOffset,
      limit,
      items,
      exclusions,
      refs,
      pending,
      currencyUnknown,
    );
    if (items.length < limit && candidateOffset < first.total && pages < maxPages) page = fetchPage(candidateOffset, limit);
  }
  return {
    items,
    exclusions,
    refs,
    nextOffset: candidateOffset,
    total: first.total,
    scanned: items.length + exclusions.length,
    truncated: items.length < limit && candidateOffset < first.total,
    ...(authority ? { pending, currencyUnknown } : {}),
  };
}

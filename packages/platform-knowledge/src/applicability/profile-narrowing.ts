/** 档案收窄与权威适用统一判定（CD-07/PRJ-03/PRJ-06/KNW-21/ARCH-07）：search 与 searchPinned 共用的唯一
 *  「候选是否适用」入口。纯函数——不读库、不改状态、不碰服务入口；收窄上下文的解析仍在 profile-guard。
 *  ARCH-07 三态：已知命中保留、已知不适用排除、未知保留为候选并带 EDC_UNKNOWN 披露（含未知侧与收窄依据）。 */
import type { EdcApplicabilityReason, EdcProjectContext, EdcUnknownSide } from './edc-narrowing.js';
import { narrowRecordByLegacyEdc, type NarrowingProvenance } from './profile-guard.js';
import type { KnowledgeRecord } from '../schema.js';
import { declaredEdcVerdict, type EdcDeclaredRecord } from '../retrieval.js';
import type { AuthorityCategory, KnowledgeAuthority } from '../authority/authority-meta.js';
import { evaluateAuthority, type AuthorityContext, type AuthorityExclusionReason, type AuthorityVerdict } from '../authority/evaluate.js';
import { emptyRoleScan, roleVerdict, type RoleFilterExclusionReason, type RoleFilterScan } from './role-narrowing.js';

/** 逐条排除原因（PRJ-06）：与检索返回的 excludedReasons 条目同构。 */
export interface ProfileNarrowingExclusion {
  knowledgeId: string;
  revision: number;
  reason: EdcApplicabilityReason;
}

/** 适用性未知的披露条目（ARCH-07）：未知候选保留在结果内，逐条给出 EDC_UNKNOWN 与依据（可审计）。 */
export interface ApplicabilityUnknown {
  knowledgeId: string;
  revision: number;
  reason: 'EDC_UNKNOWN';
  /** 未知发生在项目侧还是记录侧（both 两侧皆未知）。 */
  unknownSide: EdcUnknownSide;
  /** 收窄依据：来源（profile/context/unknown）、档案置信度与库内档案 basis（stale/draft 如实带出）。 */
  narrowing?: NarrowingProvenance;
}

/** 收窄候选：检索路径上按档案收窄所需的最小记录切片（活库行与固定快照记录都满足）。 */
export interface ProfileNarrowingCandidate {
  knowledgeId: string;
  revision: number;
  edc: readonly string[];
}

/** 单条收窄判定（ARCH-07 三态）：已知适用 / 未知保留（带披露）/ 已知不适用（带 exclusion）。 */
export type ProfileNarrowingVerdict =
  | { applicable: true; status: 'KNOWN_APPLICABLE' }
  | { applicable: true; status: 'UNKNOWN'; unknown: ApplicabilityUnknown }
  | { applicable: false; status: 'KNOWN_INAPPLICABLE'; exclusion: ProfileNarrowingExclusion };

function unknownOf(
  candidate: ProfileNarrowingCandidate,
  unknownSide: EdcUnknownSide,
  provenance?: NarrowingProvenance,
): ApplicabilityUnknown {
  return {
    knowledgeId: candidate.knowledgeId,
    revision: candidate.revision,
    reason: 'EDC_UNKNOWN',
    unknownSide,
    ...(provenance ? { narrowing: provenance } : {}),
  };
}

/** 单条候选的档案收窄：narrowing 为 null（无档案且上下文无 EDC 的旧口径）原样放行；
 *  否则按旧式 edc 标签做三态判定：已知适用放行、未知保留并披露 EDC_UNKNOWN、已知不适用→ exclusion。 */
export function narrowCandidateByProfile(
  candidate: ProfileNarrowingCandidate,
  narrowing: EdcProjectContext | null,
  provenance?: NarrowingProvenance,
): ProfileNarrowingVerdict {
  if (!narrowing) return { applicable: true, status: 'KNOWN_APPLICABLE' };
  const verdict = narrowRecordByLegacyEdc(candidate.edc, narrowing);
  if (verdict.status === 'KNOWN_APPLICABLE') return { applicable: true, status: 'KNOWN_APPLICABLE' };
  if (verdict.status === 'UNKNOWN') {
    return { applicable: true, status: 'UNKNOWN', unknown: unknownOf(candidate, verdict.unknownSide ?? 'project', provenance) };
  }
  return {
    applicable: false,
    status: 'KNOWN_INAPPLICABLE',
    exclusion: { knowledgeId: candidate.knowledgeId, revision: candidate.revision, reason: verdict.reason },
  };
}

/** 统一判定上下文（KNW-21/ARCH-07）：EDC 收窄口径（可 null = 本次不收窄）+ 权威求值上下文
 *  + 收窄口径依据（来源/置信度/档案 basis，供未知披露）；authority 缺省时只做档案收窄与声明适用性判定。 */
export interface ApplicabilityContext {
  narrowing: EdcProjectContext | null;
  authority?: AuthorityContext;
  narrowingProvenance?: NarrowingProvenance;
}

/** 排除项附带的权威摘要（KNW-21，operator/validator/service 可见；agent 只见原因码）。 */
export interface AuthorityExclusionSummary {
  category: AuthorityCategory;
  authority: string;
  effectiveFrom?: string;
  expiresAt?: string;
}

/** 统一排除项（KNW-21）：reason 为 EDC 收窄原因、权威排除原因或岗位过滤原因；权威排除可附权威摘要与待补证字段。 */
export interface ApplicabilityExclusion {
  knowledgeId: string;
  revision: number;
  reason: EdcApplicabilityReason | AuthorityExclusionReason | RoleFilterExclusionReason;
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

/** 统一判定结论（ARCH-07 三态）：已知适用 / 未知保留（带 EDC_UNKNOWN 披露）/ 已知不适用（exclusion）。 */
export type ApplicabilityVerdict =
  | { applicable: true; status: 'KNOWN_APPLICABLE'; currencyUnknown?: true; pendingFields?: string[] }
  | { applicable: true; status: 'UNKNOWN'; unknown: ApplicabilityUnknown; currencyUnknown?: true; pendingFields?: string[] }
  | { applicable: false; status: 'KNOWN_INAPPLICABLE'; exclusion: ApplicabilityExclusion };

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

/** 统一适用判定（KNW-21/KNW-01/ARCH-07）：先档案收窄，再权威求值（日期 → 法域 → 条件），最后按卡片
 *  appliesTo 声明收窄（声明优先，复用 retrieval.declaredEdcVerdict）——三步串成唯一决策，
 *  检索三路径（FTS 扫描/作用域子串/固定读）共用同一函数。已知不适用（声明异族/权威排除）仍排除并保留原因；
 *  适用性未知（项目族或记录标签未定）保留为候选，返回 unknown 披露（EDC_UNKNOWN + 来源/置信度/basis）。
 *  narrowing 为 null（本次不收窄）时声明判定放行。权威待补证不排除（条目保留），待补证字段记入返回值。
 *  纯函数——不读库、不改状态。 */
export function narrowCandidate(candidate: ApplicabilityCandidate, context: ApplicabilityContext): ApplicabilityVerdict {
  const families = candidate.cardMeta?.appliesTo?.edcFamilies;
  const provenance = context.narrowingProvenance;
  let unknown: ApplicabilityUnknown | undefined;
  if (families === undefined) {
    const profileVerdict = narrowCandidateByProfile(candidate, context.narrowing, provenance);
    if (!profileVerdict.applicable) return profileVerdict;
    if (profileVerdict.status === 'UNKNOWN') unknown = profileVerdict.unknown;
  }
  const authorityVerdict: AuthorityVerdict =
    context.authority !== undefined ? evaluateAuthority(candidate.authority, context.authority) : { applicable: true };
  let authorityExtras: { pendingFields?: string[]; currencyUnknown?: true } = {};
  if ('applicable' in authorityVerdict) {
    if (!authorityVerdict.applicable) {
      return {
        applicable: false,
        status: 'KNOWN_INAPPLICABLE',
        exclusion: {
          knowledgeId: candidate.knowledgeId,
          revision: candidate.revision,
          reason: authorityVerdict.reason,
          ...authoritySummaryOf(candidate.authority),
        },
      };
    }
    if (authorityVerdict.currencyUnknown) authorityExtras = { currencyUnknown: true };
  } else {
    authorityExtras = { pendingFields: [...authorityVerdict.missingFields] };
  }
  // KNW-01：声明适用性最后串入（与既有子串/固定读路径的判定顺序一致：档案 → 权威 → 声明）。
  const declaredVerdict = declaredEdcVerdict(candidate, context.narrowing);
  if (!declaredVerdict.applicable) {
    return {
      applicable: false,
      status: 'KNOWN_INAPPLICABLE',
      exclusion: { knowledgeId: candidate.knowledgeId, revision: candidate.revision, reason: declaredVerdict.reason },
    };
  }
  if (declaredVerdict.status === 'UNKNOWN' && !unknown) {
    unknown = unknownOf(candidate, declaredVerdict.unknownSide ?? 'project', provenance);
  }
  // 旧标签只作冲突校验，不能抢先排除无标签的显式声明，也不能扩大声明范围。
  if (families && context.narrowing) {
    const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase();
    const allowed = new Set(families.map(normalize));
    if (candidate.edc.some((value) => normalize(value) !== '' && !allowed.has(normalize(value)) &&
      !(allowed.has('any') && normalize(value) !== 'any'))) {
      return {
        applicable: false,
        status: 'KNOWN_INAPPLICABLE',
        exclusion: { knowledgeId: candidate.knowledgeId, revision: candidate.revision, reason: 'EDC_DECLARATION_CONFLICT' },
      };
    }
  }
  return unknown
    ? { applicable: true, status: 'UNKNOWN', unknown, ...authorityExtras }
    : { applicable: true, status: 'KNOWN_APPLICABLE', ...authorityExtras };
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
 *  truncated=true 表示取满 maxPages 页仍未凑满且还有候选；pending 仅在传入权威上下文时存在；
 *  applicabilityUnknown 仅在有未知适用性候选时存在（ARCH-07 披露）。 */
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
  /** 适用性未知但按三态保留的候选（ARCH-07）：仅在存在未知候选时给出；不影响排序。 */
  applicabilityUnknown?: ApplicabilityUnknown[];
  /** role 维度过滤计数（Phase 0）：仅请求 roleId 过滤时给出；服务入口据此合成结果元数据。 */
  roleScan?: RoleFilterScan;
  /** EL12LIVE2B2：仅调用方传入 rankProbes 时给出——K 交集的收窄后绝对名次（0 基，与
   *  applicability/fusion-page 同基数），于既有收窄扫描内采集，不从未收窄 SQL 借分；
   *  不在收窄后序列内（含跨版旧修订）为 null。 */
  probeRanks?: Array<{ id: string; revision: number; rank: number | null }>;
}

/** 从一页候选逐条判定（KNW-21/ARCH-07 统一入口）：每条都走 narrowCandidate 唯一决策（档案 → 权威 → 声明），
 *  声明异族在计入 items/refs/pending 前排除并记录原原因；未知候选保留并记录披露。返回实际扫描到的
 *  候选流偏移——凑满即停时不把整页计成已扫描，页内未判定候选留给下一页，不跳条。 */
function scanNarrowingPage(
  page: NarrowingCandidatePage,
  narrowing: EdcProjectContext | null,
  authority: AuthorityContext | undefined,
  provenance: NarrowingProvenance | undefined,
  candidateOffset: number,
  limit: number,
  items: KnowledgeRecord[],
  exclusions: ApplicabilityExclusion[],
  refs: NarrowedPageRef[],
  pending: ApplicabilityPending[],
  currencyUnknown: Array<{ knowledgeId: string; revision: number }>,
  applicabilityUnknown: ApplicabilityUnknown[],
  roleFilter?: { roleId: string },
  roleScan: RoleFilterScan = emptyRoleScan(),
  onKept?: (record: KnowledgeRecord, rank: number) => void,
  itemCap: number = limit,
): number {
  let judged = 0;
  for (let index = 0; index < page.items.length && items.length < itemCap; index += 1) {
    judged += 1;
    const record = page.items[index];
    const verdict: ApplicabilityVerdict = narrowCandidate(record, {
      narrowing,
      ...(authority ? { authority } : {}),
      ...(provenance ? { narrowingProvenance: provenance } : {}),
    });
    if (!verdict.applicable) {
      exclusions.push(verdict.exclusion);
      continue;
    }
    if (verdict.status === 'UNKNOWN') applicabilityUnknown.push(verdict.unknown);
    if ('pendingFields' in verdict && verdict.pendingFields?.length) {
      pending.push({ knowledgeId: record.knowledgeId, revision: record.revision, fields: [...verdict.pendingFields] });
    }
    if (verdict.currencyUnknown) currencyUnknown.push({ knowledgeId: record.knowledgeId, revision: record.revision });
    // role 维度过滤（Phase 0）：声明 roles 的记录不匹配请求岗位时排除并记原因；未声明 = 全岗位适用保留。
    if (roleFilter !== undefined) {
      const role = roleVerdict(record, roleFilter.roleId);
      if (role.verdict === 'ROLE_MISMATCH') {
        roleScan.tagged += 1;
        roleScan.mismatch += 1;
        exclusions.push({ knowledgeId: record.knowledgeId, revision: record.revision, reason: 'ROLE_NOT_APPLICABLE' });
        continue;
      }
      if (role.verdict === 'APPLICABLE') roleScan.tagged += 1;
      else roleScan.untagged += 1;
    }
    if (onKept) onKept(record, items.length);
    items.push(record);
    const ref = page.refs?.[candidateOffset + index];
    if (ref) refs.push(ref);
  }
  return candidateOffset + judged;
}

/** 逐页取候选并按统一适用判定直到凑满一页或到上限（PRJ-06/KNW-21/ARCH-07 FTS 路径）：
 *  narrowing 与权威上下文都不传时只取第一页、不排除（保持原行为）；取满 maxPages 页仍未凑满
 *  且还有候选时 truncated=true。纯函数——不读库、不改状态，候选由 fetchPage 供给（需可重入）。
 *  EL12LIVE2B2：传入 rankProbes 时进入探针模式——K 交集的收窄后绝对名次必须在既有收窄全扫描内
 *  采集（不从未收窄 SQL 借分）：自 0 起全扫描至耗尽/maxPages 上限，items/refs 为全池
 *  收窄后序列（消费方按 [start,end) 切窗），probeRanks 给出精确 (id,revision) 命中名次，
 *  不在序列内（含跨版旧修订）为 null；探针重复 id 一律拒绝（KNOWLEDGE_PROBE_DUP_ID）。 */
export function collectNarrowedPage(
  fetchPage: (offset: number, limit: number) => NarrowingCandidatePage,
  narrowing: EdcProjectContext | null,
  offset: number,
  limit: number,
  maxPages = 10,
  authority?: AuthorityContext,
  narrowingProvenance?: NarrowingProvenance,
  roleFilter?: { roleId: string },
  rankProbes?: ReadonlyArray<{ id: string; revision: number }>,
): NarrowedPage {
  const probes = rankProbes !== undefined && rankProbes.length > 0 ? [...rankProbes] : [];
  const probeSlots = new Map<string, number>();
  if (probes.length > 0) {
    const seenProbeIds = new Set<string>();
    probes.forEach((probe, index) => {
      if (seenProbeIds.has(probe.id)) throw new Error('KNOWLEDGE_PROBE_DUP_ID');
      seenProbeIds.add(probe.id);
      probeSlots.set(`${probe.id}\u0000${probe.revision}`, index);
    });
  }
  const probeMode = probes.length > 0;
  const probeRanks: Array<{ id: string; revision: number; rank: number | null }> = probes.map((probe) => ({
    id: probe.id,
    revision: probe.revision,
    rank: null,
  }));
  const onKept = probeMode
    ? (record: KnowledgeRecord, rank: number) => {
        const slot = probeSlots.get(`${record.knowledgeId}\u0000${record.revision}`);
        if (slot !== undefined && probeRanks[slot].rank === null) probeRanks[slot].rank = rank;
      }
    : undefined;
  const scanOffset = probeMode ? 0 : offset;
  const first = fetchPage(scanOffset, limit);
  if (!narrowing && !authority && !roleFilter && !probeMode) {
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
  const applicabilityUnknown: ApplicabilityUnknown[] = [];
  const roleScan = emptyRoleScan();
  let page = first;
  let candidateOffset = scanOffset;
  let pages = 0;
  while ((probeMode || items.length < limit) && candidateOffset < first.total && pages < maxPages) {
    pages += 1;
    candidateOffset = scanNarrowingPage(
      page,
      narrowing,
      authority,
      narrowingProvenance,
      candidateOffset,
      limit,
      items,
      exclusions,
      refs,
      pending,
      currencyUnknown,
      applicabilityUnknown,
      roleFilter,
      roleScan,
      onKept,
      probeMode ? Number.MAX_SAFE_INTEGER : limit,
    );
    if ((probeMode || items.length < limit) && candidateOffset < first.total && pages < maxPages) {
      page = fetchPage(candidateOffset, limit);
    }
  }
  return {
    items,
    exclusions,
    refs,
    nextOffset: candidateOffset,
    total: first.total,
    scanned: items.length + exclusions.length,
    truncated: probeMode ? candidateOffset < first.total : items.length < limit && candidateOffset < first.total,
    ...(authority ? { pending, currencyUnknown } : {}),
    ...(applicabilityUnknown.length ? { applicabilityUnknown } : {}),
    ...(roleFilter ? { roleScan } : {}),
    ...(probeMode ? { probeRanks } : {}),
  };
}

/** 实践简报（Practice Brief，M5 / §4.4）：按租户、岗位、适用条件与统一发布版本，从
 *  VERIFIED / EXPERT_CONFIRMED 且适用的统一条目合成角色简报；带 knowledgeId@revision 引用、
 *  反例、失效条件与开放冲突。缓存键含发布版本与撤回台账水位，发布/撤回/撤权/到期后自动失效。
 *  岗位只改变侧重（businessRoles 匹配加权），权限仍由身份/项目授权决定。 */
import { digest } from '../schema.js';
import type { UnifiedKnowledgeRuntime } from './runtime.js';
import { businessRoleMatches, evaluateApplicability } from './retrieval.js';
import type { ApplicabilityDimensions, ConfirmationState, KnowledgeEntry, TenantScope } from './types.js';

export interface PracticeBriefEntry {
  knowledgeId: string;
  revision: number;
  /** 统一引用：knowledgeId@revision。 */
  ref: string;
  knowledgeType: KnowledgeEntry['knowledgeType'];
  scopeCategory: KnowledgeEntry['scopeCategory'];
  riskTier: NonNullable<KnowledgeEntry['riskTier']>;
  confirmationState: ConfirmationState;
  topics: string[];
  applicability: ApplicabilityDimensions;
  content: KnowledgeEntry['content'];
  invalidations: string[];
  sourcePointer: string;
}

export interface PracticeBrief {
  briefId: string;
  roleId: string;
  tenant: TenantScope;
  releaseVersion: number;
  revocationWatermark: number;
  generatedAt: string;
  entries: PracticeBriefEntry[];
  withheld: {
    conflict: string[];
    expired: string[];
    unconfirmed: string[];
    otherRole: string[];
    notApplicable: string[];
  };
}

export interface PracticeBriefCache {
  get(key: string): PracticeBrief | undefined;
  set(key: string, brief: PracticeBrief): void;
  clear(): void;
}

export function createPracticeBriefCache(): PracticeBriefCache {
  const map = new Map<string, PracticeBrief>();
  return {
    get: (key) => map.get(key),
    set: (key, brief) => {
      if (map.size >= 256) map.delete(map.keys().next().value as string);
      map.set(key, brief);
    },
    clear: () => map.clear(),
  };
}

const CONFIRMATION_WEIGHT: Record<ConfirmationState, number> = {
  VERIFIED: 30, EXPERT_CONFIRMED: 30, UNVERIFIED: 10, FAILED: 0,
};

function invalidationsOf(entry: KnowledgeEntry): string[] {
  const out: string[] = [];
  const validity = entry.validity;
  if (validity?.validUntil) out.push(`有效期至 ${validity.validUntil}`);
  if (validity?.validFrom) out.push(`自 ${validity.validFrom} 起适用`);
  const revalidate = validity?.revalidateWhen;
  if (revalidate?.standardVersions?.length) out.push(`标准版本变更（当前依据：${revalidate.standardVersions.join('|')}）时需再验证`);
  if (revalidate?.toolVersions?.length) out.push(`工具/校验器版本变更（当前依据：${revalidate.toolVersions.join('|')}）时需再验证`);
  if (revalidate?.negativeFeedbackThreshold) out.push(`连续负反馈达到 ${revalidate.negativeFeedbackThreshold} 次时进入再验证`);
  if (entry.content.applicability.length > 0) out.push(`适用前提不成立时不得套用：${entry.content.applicability.join('；')}`);
  return out;
}

export function buildPracticeBrief(
  runtime: UnifiedKnowledgeRuntime,
  input: {
    roleId: string;
    applicability?: ApplicabilityDimensions;
    now?: string;
    limit?: number;
    cache?: PracticeBriefCache;
  },
): PracticeBrief {
  const roleId = typeof input.roleId === 'string' ? input.roleId.trim() : '';
  if (!roleId) throw new Error('UNIFIED_PRACTICE_BRIEF_ROLE_REQUIRED');
  const now = input.now ?? new Date().toISOString();
  const tenant = runtime.tenantScope();
  const releaseVersion = runtime.currentReleaseVersion();
  const revocationWatermark = runtime.revocationWatermark();
  const cacheKey = digest({
    tenant, roleId, releaseVersion, revocationWatermark,
    applicability: input.applicability ?? null,
    day: now.slice(0, 10),
    limit: input.limit ?? null,
  });
  const cached = input.cache?.get(cacheKey);
  if (cached) return cached;
  const nowMs = Date.parse(now);
  const limit = Number.isSafeInteger(input.limit) && (input.limit ?? 0) > 0 ? Math.min(input.limit!, 100) : 20;
  const withheld: PracticeBrief['withheld'] = { conflict: [], expired: [], unconfirmed: [], otherRole: [], notApplicable: [] };
  const candidates: Array<{ entry: KnowledgeEntry; roleMatched: boolean }> = [];
  for (const entry of runtime.listActiveEntries()) {
    const ref = `${entry.knowledgeId}@${entry.revision}`;
    if (entry.conflictWith.length > 0) { withheld.conflict.push(ref); continue; }
    if (entry.confirmationState !== 'VERIFIED' && entry.confirmationState !== 'EXPERT_CONFIRMED') {
      withheld.unconfirmed.push(ref);
      continue;
    }
    const validUntil = entry.validity?.validUntil;
    if (validUntil !== undefined && Number.isFinite(Date.parse(validUntil)) && Number.isFinite(nowMs)
        && Date.parse(validUntil) <= nowMs) {
      withheld.expired.push(ref);
      continue;
    }
    const roleMatch = businessRoleMatches(entry, roleId);
    if (roleMatch === 'OTHER_ROLE') { withheld.otherRole.push(ref); continue; }
    if (input.applicability !== undefined) {
      const verdict = evaluateApplicability(entry, input.applicability);
      if (verdict.status !== 'APPLICABLE') { withheld.notApplicable.push(ref); continue; }
    }
    candidates.push({ entry, roleMatched: roleMatch === 'MATCHED' });
  }
  candidates.sort((a, b) => {
    if (a.roleMatched !== b.roleMatched) return a.roleMatched ? -1 : 1;
    const weight = CONFIRMATION_WEIGHT[b.entry.confirmationState] - CONFIRMATION_WEIGHT[a.entry.confirmationState];
    if (weight !== 0) return weight;
    return a.entry.knowledgeId.localeCompare(b.entry.knowledgeId) || a.entry.revision - b.entry.revision;
  });
  const entries: PracticeBriefEntry[] = candidates.slice(0, limit).map(({ entry }) => ({
    knowledgeId: entry.knowledgeId,
    revision: entry.revision,
    ref: `${entry.knowledgeId}@${entry.revision}`,
    knowledgeType: entry.knowledgeType,
    scopeCategory: entry.scopeCategory,
    riskTier: entry.riskTier ?? 'CLINICAL_JUDGMENT',
    confirmationState: entry.confirmationState,
    topics: [...entry.topics],
    applicability: JSON.parse(JSON.stringify(entry.applicability)) as ApplicabilityDimensions,
    content: JSON.parse(JSON.stringify(entry.content)) as KnowledgeEntry['content'],
    invalidations: invalidationsOf(entry),
    sourcePointer: entry.source.fileRef ? `file-ref:${entry.source.fileRef.keyVersion}` : entry.source.pointer || entry.source.type,
  }));
  const brief: PracticeBrief = {
    briefId: digest({ cacheKey, entries: entries.map((entry) => entry.ref) }).slice(0, 16),
    roleId,
    tenant,
    releaseVersion,
    revocationWatermark,
    generatedAt: now,
    entries,
    withheld,
  };
  input.cache?.set(cacheKey, brief);
  return brief;
}

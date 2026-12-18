/** 复盘工具只投影白名单。临床元数据从项目域读出，只有授权复盘者能比较同一位置；
 * 摘要用于等值比较，不等于匿名化或项目访问许可。此模块不创建候选，不改变发布状态。 */
import { clinicalAdvice, parseLearningCaseSourceEvent, type LearningCaseRecord } from '../learning.js';
import { digest, identifier } from '../schema.js';

function correction(record: LearningCaseRecord) {
  if (record.sourceEvent.semantics?.clinical === undefined) return undefined;
  identifier(record.projectId);
  return parseLearningCaseSourceEvent(record.sourceEvent, record.pluginId).semantics!.clinical!;
}

/** 输入来自已通过 KnowledgeScopeBoundary 的单项目检索。不同岗位对同一位置的不同
 * 处理也须并列，不能以投票、时间或岗位顺序代替裁决。仅计算当前结果页内的差异。 */
export function clinicalReviewWindow(records: readonly LearningCaseRecord[]) {
  const positions = new Map<string, Set<string>>();
  const conflicts = new Set<string>();
  const first = records[0];
  const cases = records.map((record) => {
    const { caseId, orgId, region, pluginId, projectId, sourceEvent, hypothesisKey, status, createdAt, updatedAt } = record;
    if (orgId !== first.orgId || region !== first.region || pluginId !== first.pluginId || projectId !== first.projectId)
      throw new Error('CLINICAL_REVIEW_SCOPE_MISMATCH');
    const { eventId, runId, kind } = sourceEvent;
    const c = correction(record);
    const locationDigest = c && digest([
      'clinical-location-v1', orgId, region, pluginId, projectId, c.scenario, c.edc, c.baseline, c.visit, c.form, c.field, c.condition,
    ]);
    if (c && locationDigest && status !== 'NO_REUSABLE') {
      const outcomes = positions.get(locationDigest) ?? new Set<string>();
      outcomes.add(c.after);
      positions.set(locationDigest, outcomes);
      if (outcomes.size > 1 || status === 'CONFLICT') conflicts.add(locationDigest);
    }
    return {
      caseId, pluginId, ...(projectId ? { projectId } : {}), hypothesisKey, status, createdAt, updatedAt,
      sourceEvent: { eventId, runId, kind },
      ...(c && locationDigest ? {
        clinical: {
          roleId: c.roleId, scenario: c.scenario, before: c.before, after: c.after, reasonCode: c.reasonCode,
          locationDigest, conflict: false, advice: clinicalAdvice(c),
          ...(status !== 'NO_REUSABLE' ? { roleCheck: clinicalAdvice(c, 'roleCheck') } : {}),
        },
      } : {}),
    };
  });
  for (const { clinical } of cases) {
    if (clinical && conflicts.has(clinical.locationDigest)) {
      clinical.conflict = true;
      delete clinical.roleCheck;
      clinical.advice = '本页同一位置存在冲突，核对各方依据并交独立裁决。';
    }
  }
  return { cases, conflictScope: 'RETURNED_CASES_ONLY' as const };
}

const conceptKeys = ['dictionaryId', 'dictionaryVersion', 'baselineClass', 'visit', 'form', 'field', 'condition'] as const;

/** 可信宿主在同一独立复核记录中读取的标准概念映射。bindingDigest 用于防止串用，
 *  不能替代宿主校验复核签名、受控术语版本和实时撤回状态。 */
export interface ClinicalMappingApproval {
  state: 'APPROVED' | 'REVOKED';
  notBeforeMs: number;
  expiresAtMs: number;
  concepts: Record<typeof conceptKeys[number], string>;
  bindingDigest: string;
}

/** 仅限受控后端。宿主从独立复核账、当前有效版本及血缘索引读出本次用途许可和凭据，
 * 不接受模型或请求体自报。PROPOSED 只表示存在提案，单独不能计为一次有效支持。 */
export type ClinicalPatternEvidence = { authorized: false } | {
  authorized: true;
  familyId: string;
  caseId: string;
  knowledgeId?: string;
  revision?: number;
  state: 'ACTIVE' | 'INACTIVE' | 'REVOKED';
  independent: boolean;
  mapping?: ClinicalMappingApproval;
  contentDigest?: string;
  reviewerId?: string;
  original: boolean;
  use: 'LEARNING' | 'HOLDOUT' | 'EXCLUDED';
};

type ActiveEvidence = Extract<ClinicalPatternEvidence, { authorized: true }>;

// 仅开发历史样本可以按动作复盘。映射不合法时绝不回落到粗分组。
function approvedConcepts(record: LearningCaseRecord, proof: ActiveEvidence, now: number) {
  const mapping = proof.mapping;
  if (mapping === undefined) return process.env.NODE_ENV === 'production' ? undefined : null;
  if (mapping?.state !== 'APPROVED') return undefined;
  const { notBeforeMs, expiresAtMs, concepts, bindingDigest } = mapping;
  if (!Number.isSafeInteger(notBeforeMs) || !Number.isSafeInteger(expiresAtMs) ||
      notBeforeMs < 0 || notBeforeMs > now || expiresAtMs <= now) return undefined;
  if (!concepts || typeof concepts !== 'object' || Array.isArray(concepts) ||
      Object.keys(concepts).length !== conceptKeys.length ||
      !proof.reviewerId || proof.reviewerId === record.proposal?.proposedBy ||
      typeof proof.contentDigest !== 'string' || !/^[a-f0-9]{64}$/.test(proof.contentDigest))
    throw new Error('CLINICAL_PATTERN_EVIDENCE_MISMATCH');
  const terms = Object.fromEntries(conceptKeys.map(key => {
    const field = Object.getOwnPropertyDescriptor(concepts, key);
    const value = field?.value;
    if (!field?.enumerable || typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(value) ||
        /^(?:NA|ANY|ALL|UNKNOWN|UNDEFINED|NULL|WILDCARD|UNMAPPED|UNSPECIFIED|OTHER|TBD)$/i.test(value))
      throw new Error('CLINICAL_PATTERN_EVIDENCE_MISMATCH');
    return [key, value];
  }));
  const { orgId, region, pluginId, projectId, caseId, sourceEvent } = record;
  if (bindingDigest !== digest(['clinical-mapping-v1', orgId, region, pluginId, projectId,
      caseId, proof.familyId, proof.knowledgeId, proof.revision, digest(sourceEvent), proof.contentDigest,
      proof.reviewerId, notBeforeMs, expiresAtMs, terms])) throw new Error('CLINICAL_PATTERN_EVIDENCE_MISMATCH');
  return digest(terms);
}

type Counts = { families: Set<string>; caseCount: number };
type Group = Counts & {
  basis: 'MAPPED_CONCEPTS' | 'ACTION_ONLY';
  pluginId: string; roleId: string; scenario: string; before: string;
  outcomes: Map<string, Counts>;
  contextActions: Set<string>;
};

function counts(): Counts {
  return { families: new Set(), caseCount: 0 };
}

/** 同源翻译、方案修订、同族多项目均只增加一次独立来源。不同项目的 OID 不做
 * 模糊对齐。聚合仅识别待复核的动作模式，实际适用性仍需目标项目证据。 */
export function summarizeClinicalPatterns(
  records: readonly LearningCaseRecord[],
  resolveEvidence: (record: LearningCaseRecord) => ClinicalPatternEvidence | undefined,
) {
  if (typeof resolveEvidence !== 'function') throw new Error('CLINICAL_PATTERN_FORBIDDEN');
  const now = Date.now();
  const lineage = new Map<string, string>();
  const holdouts = new Set<string>();
  const groups = new Map<string, Group>();
  const actionsByContext = new Map<string, Set<string>>();
  const seen = new Map<string, string>();
  const authorized = records.map((record) => {
    const proof = resolveEvidence(record);
    if (!proof || proof.authorized !== true) throw new Error('CLINICAL_PATTERN_FORBIDDEN');
    const { orgId, region, projectId, caseId } = record;
    if (proof.caseId !== caseId || orgId !== records[0].orgId || region !== records[0].region)
      throw new Error('CLINICAL_PATTERN_SCOPE_MISMATCH');
    for (const value of [orgId, region, projectId, caseId, proof.familyId]) identifier(value);
    if (/^(?:NA|ANY|UNKNOWN|ALL|UNDEFINED|NULL|WILDCARD)$/i.test(proof.familyId))
      throw new Error('CLINICAL_PATTERN_LINEAGE_INVALID');
    if (lineage.has(projectId!) && lineage.get(projectId!) !== proof.familyId)
      throw new Error('CLINICAL_PATTERN_LINEAGE_INVALID');
    lineage.set(projectId!, proof.familyId);
    // 留出集隔离覆盖同族的所有修订，包含在样本列表中排在它前面的记录。
    if (proof.use === 'HOLDOUT') holdouts.add(proof.familyId);
    return { record, proof };
  });
  for (const { record, proof } of authorized) {
    const { status, proposal, pluginId, orgId, region, projectId, caseId, sourceEvent } = record;
    const { familyId } = proof;
    if (proof.use !== 'LEARNING' || holdouts.has(familyId) || proof.independent !== true ||
        proof.original !== true || proof.state !== 'ACTIVE' || status !== 'PROPOSED' || !proposal) continue;
    if (proposal.sourceCaseId !== caseId || proposal.knowledgeId !== proof.knowledgeId ||
        proposal.revision !== proof.revision || !Number.isSafeInteger(proof.revision) || proof.revision < 1)
      throw new Error('CLINICAL_PATTERN_EVIDENCE_MISMATCH');
    identifier(proof.knowledgeId);
    const c = correction(record);
    if (!c || !sourceEvent.semantics?.evidence.artifactRef) continue;
    const { roleId, scenario, edc, before, after } = c;
    const mapped = approvedConcepts(record, proof, now);
    if (mapped === undefined) continue;
    const fingerprint = digest([pluginId, projectId, sourceEvent.runId, sourceEvent.eventId, c, mapped]);
    // 一条人工纠正可能有多个假设。每个假设不能成为独立观察。
    const ids = [digest(['case', caseId]), digest(['correction', sourceEvent.semantics!.evidence.correctionId])];
    if (ids.some((id) => seen.has(id) && seen.get(id) !== fingerprint))
      throw new Error('CLINICAL_PATTERN_DUPLICATE_MISMATCH');
    const replay = ids.some((id) => seen.has(id));
    for (const id of ids) seen.set(id, fingerprint);
    if (replay) continue;
    const dimensions = [orgId, region, pluginId, roleId, scenario, edc, before];
    const groupKey = mapped === null
      ? digest(['clinical-pattern-v1', ...dimensions])
      : digest(['clinical-pattern-v2', ...dimensions, mapped]);
    // 只在本次授权批次内、同一获批概念及前置动作下跨岗位检测分歧。
    // 每组共享动作集合以使后来的反例也能拦截先前组。票数、家族和输出仍按岗位独立。
    const contextKey = mapped === null ? groupKey
      : digest(['clinical-conflict-v1', orgId, region, pluginId, scenario, edc, before, mapped]);
    const contextActions = actionsByContext.get(contextKey) ?? new Set<string>();
    contextActions.add(after);
    actionsByContext.set(contextKey, contextActions);
    const group: Group = groups.get(groupKey) ?? {
      basis: mapped === null ? 'ACTION_ONLY' : 'MAPPED_CONCEPTS',
      pluginId, roleId, scenario, before, ...counts(), outcomes: new Map<string, Counts>(), contextActions,
    };
    const outcome = group.outcomes.get(after) ?? counts();
    for (const counter of [group, outcome]) {
      counter.caseCount++;
      counter.families.add(familyId);
    }
    group.outcomes.set(after, outcome);
    groups.set(groupKey, group);
  }
  return [...groups.keys()].sort().map((groupKey) => {
    const { basis, pluginId, roleId, scenario, before, caseCount, families, outcomes, contextActions } = groups.get(groupKey)!;
    return {
      groupKey, basis, pluginId, roleId, scenario, before, caseCount, familyCount: families.size,
      state: 'PENDING' as const,
      reason: contextActions.size > 1 ? 'CONFLICT' : families.size < 2 ? 'SINGLE_FAMILY' : 'REVIEW',
      outcomes: [...outcomes.keys()].sort().map((after) => {
        const count = outcomes.get(after)!;
        return { after, caseCount: count.caseCount, familyCount: count.families.size };
      }),
    };
  });
}


/** 可信宿主回调，不属于 HTTP 或模型入参。必须在同一授权快照中检查操作者、
 *  项目和用途，按完整血缘索引排除留出族。复核摘要绑定个案来源与获准的具体修订。
 *  ACTIVE 状态绝不从此回调获取。 */
export type ResolveClinicalGrant = (request: Readonly<{
  actorId: string; orgId: string; region: string; pluginId: string; projectId: string; caseId: string;
}>) => undefined | { authorized: false } | {
  authorized: true;
  familyId: string;
  use: 'LEARNING' | 'HOLDOUT' | 'EXCLUDED';
  original: boolean;
  review?: {
    caseId: string;
    knowledgeId: string;
    revision: number;
    sourceDigest: string;
    contentDigest: string;
    reviewerId: string;
    independent: boolean;
    mapping?: ClinicalMappingApproval;
  };
};

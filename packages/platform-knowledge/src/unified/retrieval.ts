/** 检索层（设计 4.6/5.6/6.3/6.4）：适用过滤、相关性排序、四要素命中契约。
 *  适用不是权限：知识经验对所有用户开放；检索只判断适用性与相关性。
 *  未声明适用维度的条目按“未声明”处理（不当作通用），只能作为待人工判断的参考信息呈现。 */
import { createHash } from 'node:crypto';
import {
  APPLICABILITY_DIMENSIONS,
  asStringArray,
  type ApplicabilityDimensions,
  type ApplicabilityTarget,
  type KnowledgeEntry,
  type KnowledgeHit,
  type KnowledgeRequest,
  type KnowledgeType,
} from './types.js';
import { scanUnifiedTextHygiene, type HygieneDictionary } from './hygiene-gate.js';
import { tokenHitCount, tokenizeKnowledgeQuery } from './tokenize.js';

export class RetrievalError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'RetrievalError';
  }
}

const DIMENSION_TO_REQUEST: Record<(typeof APPLICABILITY_DIMENSIONS)[number], keyof ApplicabilityDimensions> = {
  edcFamilies: 'edcFamilies',
  scenarioFamilies: 'scenarioFamilies',
  pageSets: 'pageSets',
  studyDesigns: 'studyDesigns',
  analysisApproaches: 'analysisApproaches',
  dataStandardVersions: 'dataStandardVersions',
  businessRoles: 'businessRoles',
};

/** 硬适用维度（不含岗位镜头）：岗位只影响排序与简报，不做硬过滤墙（M5 / §4.4）。 */
const HARD_DIMENSIONS = APPLICABILITY_DIMENSIONS.filter((dimension) => dimension !== 'businessRoles');

function normalizedSet(values: readonly string[] | undefined): Set<string> {
  return new Set((values ?? []).map((value) => value.normalize('NFKC').trim().toLowerCase()).filter(Boolean));
}

export type ApplicabilityVerdict =
  | { status: 'APPLICABLE'; matchedDimensions: string[] }
  | { status: 'UNDECLARED'; undeclaredDimensions: string[] }
  | { status: 'NOT_APPLICABLE'; mismatchedDimensions: string[] };

/** 适用判断：请求给出的每个维度都必须被条目显式声明（any=通配）；缺失维度按未声明处理。 */
export function evaluateApplicability(
  entry: Pick<KnowledgeEntry, 'applicability' | 'applicabilityDeclared'>,
  target: ApplicabilityTarget,
): ApplicabilityVerdict {
  if (!entry.applicabilityDeclared) {
    return { status: 'UNDECLARED', undeclaredDimensions: [...HARD_DIMENSIONS] };
  }
  const undeclared: string[] = [];
  const mismatched: string[] = [];
  const matched: string[] = [];
  for (const dimension of HARD_DIMENSIONS) {
    const key = DIMENSION_TO_REQUEST[dimension];
    const requested = normalizedSet(target[key]);
    if (requested.size === 0) continue;
    const declared = normalizedSet(entry.applicability[key]);
    if (declared.size === 0) {
      undeclared.push(dimension);
      continue;
    }
    if (declared.has('any') || requested.has('any')) {
      matched.push(dimension);
      continue;
    }
    let overlap = false;
    for (const value of requested) if (declared.has(value)) overlap = true;
    if (overlap) matched.push(dimension);
    else mismatched.push(dimension);
  }
  if (mismatched.length > 0) return { status: 'NOT_APPLICABLE', mismatchedDimensions: mismatched };
  if (undeclared.length > 0) return { status: 'UNDECLARED', undeclaredDimensions: undeclared };
  return { status: 'APPLICABLE', matchedDimensions: matched };
}

/** 查询意图必须已脱敏；含项目标识/结构标识/个体站点标识即拒（不回显原文）。 */
export function assertSanitizedQueryIntent(queryIntent: string, dictionary?: HygieneDictionary): string {
  if (typeof queryIntent !== 'string' || queryIntent.trim().length === 0) {
    throw new RetrievalError('KNOWLEDGE_QUERY_INTENT_INVALID', '查询意图不能为空（脱敏后的自然语言描述）');
  }
  if (queryIntent.length > 4000) {
    throw new RetrievalError('KNOWLEDGE_QUERY_INTENT_INVALID', '查询意图过长');
  }
  const hits = scanUnifiedTextHygiene(queryIntent, dictionary);
  const unsafe = ['PROJECT_IDENTIFIER', 'FILE_STRUCTURE_IDENTIFIER', 'INDIVIDUAL_SITE_IDENTIFIER', 'VERBATIM_SPAN', 'PROTOCOL_SPECIFIC']
    .some((category) => (hits[category as keyof typeof hits] ?? 0) > 0);
  if (unsafe) {
    throw new RetrievalError('KNOWLEDGE_QUERY_INTENT_UNSAFE', '查询意图含未脱敏的项目标识或原件内容');
  }
  return queryIntent.trim();
}

/** 摘要指纹：轻量索引只带标识、修订、主题、适用标签与摘要指纹，正文按需获取。 */
export function summaryFingerprint(entry: Pick<KnowledgeEntry, 'content'>): string {
  const body = JSON.stringify(entry.content);
  return createHash('sha256').update(body).digest('hex').slice(0, 16);
}

export interface IndexEntry {
  knowledgeId: string;
  revision: number;
  topics: string[];
  applicability: ApplicabilityDimensions;
  applicabilityDeclared: boolean;
  summaryFingerprint: string;
}

export function toIndexEntry(entry: KnowledgeEntry): IndexEntry {
  return {
    knowledgeId: entry.knowledgeId,
    revision: entry.revision,
    topics: [...entry.topics],
    applicability: JSON.parse(JSON.stringify(entry.applicability)) as ApplicabilityDimensions,
    applicabilityDeclared: entry.applicabilityDeclared,
    summaryFingerprint: summaryFingerprint(entry),
  };
}

function lexicalScore(entry: Pick<KnowledgeEntry, 'content' | 'topics'>, queryIntent: string): number {
  const queryTokens = tokenizeKnowledgeQuery(queryIntent);
  if (queryTokens.length === 0) return 0;
  const haystack = [
    entry.content.conclusion, entry.content.reason, entry.content.method,
    ...entry.content.applicability, ...entry.content.counterexample, ...entry.topics,
  ].join('\n');
  return tokenHitCount(haystack, queryTokens);
}

const CONFIRMATION_WEIGHT: Record<KnowledgeEntry['confirmationState'], number> = {
  VERIFIED: 30,
  EXPERT_CONFIRMED: 30,
  UNVERIFIED: 10,
  FAILED: 0,
};

/** 岗位镜头匹配（M5/RoleLens）：条目显式声明 businessRoles 且含 any 或当前岗位时加权；不匹配不排除。 */
export function businessRoleMatches(
  entry: Pick<KnowledgeEntry, 'applicability'>,
  businessRole: string | undefined,
): 'MATCHED' | 'NOT_DECLARED' | 'OTHER_ROLE' {
  const declared = normalizedSet(entry.applicability.businessRoles);
  if (declared.size === 0) return 'NOT_DECLARED';
  const role = (businessRole ?? '').normalize('NFKC').trim().toLowerCase();
  if (declared.has('any')) return 'MATCHED';
  if (role && declared.has(role)) return 'MATCHED';
  return 'OTHER_ROLE';
}

export type RankRequest = Pick<KnowledgeRequest, 'topics' | 'applicability' | 'queryIntent'> & {
  caller?: { businessRole?: string };
};

/** 排序：主题精确匹配优先，其次适用标签匹配，再按岗位镜头加权，最后词法相关性；冲突时优先验证通过/专家确认。 */
export function rankEntry(
  entry: Pick<KnowledgeEntry, 'knowledgeId' | 'topics' | 'applicability' | 'applicabilityDeclared' | 'content' | 'confirmationState' | 'trigger' | 'conflictWith'>,
  request: RankRequest,
): number {
  const requestedTopics = normalizedSet(request.topics);
  const entryTopics = normalizedSet(entry.topics);
  let topicMatches = 0;
  for (const topic of requestedTopics) if (entryTopics.has(topic)) topicMatches += 1;
  const verdict = evaluateApplicability({ applicability: entry.applicability, applicabilityDeclared: entry.applicabilityDeclared }, request.applicability);
  const applicabilityMatches = verdict.status === 'APPLICABLE' ? verdict.matchedDimensions.length : 0;
  const lexical = lexicalScore(entry, request.queryIntent);
  const confirmation = CONFIRMATION_WEIGHT[entry.confirmationState];
  const conflictPenalty = entry.conflictWith.length > 0 ? -5 : 0;
  const annotation = entry.trigger === 'ZERO_HIT' || entry.trigger === 'USER_CORRECTION' ? 1 : 0;
  const roleBonus = businessRoleMatches(entry, request.caller?.businessRole) === 'MATCHED' ? 5_000 : 0;
  return topicMatches * 1_000_000 + applicabilityMatches * 10_000 + roleBonus + lexical * 100 + confirmation + conflictPenalty + annotation;
}

function validationScopeText(entry: KnowledgeEntry): string {
  const scope = entry.confirmationDetail.validationScope;
  if (typeof scope === 'string') return scope;
  if (scope && typeof scope === 'object') {
    return `${scope.suiteId}@${scope.suiteVersion}:${scope.cases.join(',')}`;
  }
  return 'UNKNOWN';
}

function sourceText(entry: KnowledgeEntry): string {
  if (entry.source.fileRef) {
    return `${entry.source.type}:irreversible-ref:${entry.source.fileRef.keyVersion}`;
  }
  return entry.source.pointer ? `${entry.source.type}:${entry.source.pointer}` : 'UNKNOWN';
}

function applicabilityText(entry: KnowledgeEntry): string {
  const parts: string[] = [];
  for (const dimension of APPLICABILITY_DIMENSIONS) {
    const values = entry.applicability[dimension];
    if (values && values.length > 0) parts.push(`${dimension}=${values.join('|')}`);
  }
  return parts.length > 0 ? parts.join('; ') : 'UNKNOWN';
}

/** 命中契约（表 14/KNW-17）：四要素缺失时如实标注 UNKNOWN；验证未通过或适用条件缺失只作参考。 */
export function buildHit(entry: KnowledgeEntry, request: Pick<KnowledgeRequest, 'topics' | 'applicability' | 'queryIntent' | 'releaseVersion'> & { caller?: { businessRole?: string } }, verdict: ApplicabilityVerdict): KnowledgeHit {
  const annotations: string[] = [];
  let disposition: KnowledgeHit['disposition'] = 'INJECTABLE';
  if (entry.source.type === 'AUTO_INGEST' && entry.confirmationState === 'UNVERIFIED') {
    annotations.push('自动录入，未验证');
  }
  if (entry.confirmationState === 'VERIFIED') annotations.push('验证通过');
  if (entry.confirmationState === 'FAILED') annotations.push('验证未通过');
  if (entry.confirmationState === 'EXPERT_CONFIRMED') {
    const expert = entry.confirmationDetail.expert;
    annotations.push(expert ? `专家确认：${expert.id}（${expert.confirmedAt}）` : '专家确认');
  }
  if (entry.scopeCategory === 'STATISTICAL' || entry.scopeCategory === 'MEDICAL') {
    annotations.push('统计/医学口径：呈现来源、确认状态与反例，由使用者判断；正式判定转交专业专家复核');
  }
  if (entry.conflictWith.length > 0) {
    annotations.push('存在冲突，待确认');
    disposition = 'CONFLICT';
  }
  if (entry.confirmationState === 'FAILED') {
    annotations.push('待人工判断');
    disposition = 'PENDING_HUMAN';
  }
  if (isHighRiskUnconfirmed(entry)) {
    annotations.push('高风险结论尚无当前批准依据，待专业责任人确认');
    if (disposition !== 'CONFLICT') disposition = 'PENDING_HUMAN';
  }
  if (verdict.status === 'UNDECLARED') {
    annotations.push('适用条件缺失或未声明，待人工判断');
    disposition = 'PENDING_HUMAN';
  }
  if (entry.content.applicability.length === 0) {
    annotations.push('适用条件缺失，待人工判断');
    disposition = 'PENDING_HUMAN';
  }
  if (request.caller?.businessRole && businessRoleMatches(entry, request.caller.businessRole) === 'MATCHED') {
    annotations.push('岗位镜头匹配：' + request.caller.businessRole);
  }
  const counterexample = entry.content.counterexample.length > 0 ? entry.content.counterexample.join('；') : 'UNKNOWN';
  const hit: KnowledgeHit = {
    knowledgeId: entry.knowledgeId,
    revision: entry.revision,
    releaseVersion: request.releaseVersion,
    knowledgeType: entry.knowledgeType,
    scopeCategory: entry.scopeCategory,
    scope: entry.scope ?? 'shared',
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    riskTier: entry.riskTier ?? 'CLINICAL_JUDGMENT',
    ...(entry.validity ? { validity: { ...entry.validity } } : {}),
    topics: [...entry.topics],
    applicability: JSON.parse(JSON.stringify(entry.applicability)) as ApplicabilityDimensions,
    content: JSON.parse(JSON.stringify(entry.content)) as KnowledgeEntry['content'],
    source: JSON.parse(JSON.stringify(entry.source)) as KnowledgeEntry['source'],
    confirmationState: entry.confirmationState,
    confirmationDetail: JSON.parse(JSON.stringify(entry.confirmationDetail)) as KnowledgeEntry['confirmationDetail'],
    fourElements: {
      source: sourceText(entry),
      applicability: applicabilityText(entry),
      counterexample,
      validationScope: validationScopeText(entry),
    },
    conflictWith: entry.conflictWith.map((item) => ({ ...item })),
    disposition,
    annotations,
    score: rankEntry(entry, request),
  };
  return hit;
}

/** 高风险结论须有当前批准依据（M1 / §4.1）：未经验证或专家确认的高风险条目不得作为可注入结论。 */
function isHighRiskUnconfirmed(entry: Pick<KnowledgeEntry, 'riskTier' | 'confirmationState'>): boolean {
  return (entry.riskTier ?? 'CLINICAL_JUDGMENT') === 'HIGH'
    && entry.confirmationState !== 'VERIFIED' && entry.confirmationState !== 'EXPERT_CONFIRMED';
}

/** 检索结果分类：不适用排除（只计数量供覆盖缺口观察）；未声明/验证未通过/冲突争议/高风险未确认转参考；
 *  其余注入。主题只作召回提示与排序权重，不是硬边界（D-05）；有效期到期实时否决（AC-22）。 */
export function partitionHits(
  entries: readonly KnowledgeEntry[],
  request: Pick<KnowledgeRequest, 'topics' | 'applicability' | 'queryIntent' | 'releaseVersion'> & { caller?: { businessRole?: string } },
  now: string = new Date().toISOString(),
): {
  hits: KnowledgeHit[];
  referenceOnly: Array<KnowledgeHit & { referenceReason: string }>;
  notApplicable: number;
  edcUnadapted: boolean;
} {
  const hits: KnowledgeHit[] = [];
  const referenceOnly: Array<KnowledgeHit & { referenceReason: string }> = [];
  let notApplicable = 0;
  const nowMs = Date.parse(now);
  for (const entry of entries) {
    const validUntil = entry.validity?.validUntil;
    if (validUntil !== undefined && Number.isFinite(Date.parse(validUntil)) && Number.isFinite(nowMs) && Date.parse(validUntil) <= nowMs) {
      // 到期实时否决：不再注入也不作为参考。
      notApplicable += 1;
      continue;
    }
    const verdict = evaluateApplicability(entry, request.applicability);
    if (verdict.status === 'NOT_APPLICABLE') {
      notApplicable += 1;
      continue;
    }
    const hit = buildHit(entry, request, verdict);
    if (verdict.status === 'UNDECLARED') {
      referenceOnly.push({ ...hit, referenceReason: `APPLICABILITY_UNDECLARED:${verdict.undeclaredDimensions.join(',')}` });
      continue;
    }
    if (entry.confirmationState === 'FAILED') {
      referenceOnly.push({ ...hit, referenceReason: 'VALIDATION_FAILED' });
      continue;
    }
    // 同条件矛盾暂停争议结论（M1 / §4.1）：冲突条目只作待裁决参考，不得作为可注入结论。
    if (entry.conflictWith.length > 0) {
      referenceOnly.push({ ...hit, referenceReason: 'CONFLICT_PENDING_RESOLUTION' });
      continue;
    }
    // 高风险未确认结论只提示待核实，不直接作为正式依据（M1 / §4.1）。
    if (isHighRiskUnconfirmed(entry)) {
      referenceOnly.push({ ...hit, referenceReason: 'HIGH_RISK_UNCONFIRMED' });
      continue;
    }
    hits.push(hit);
  }
  hits.sort((a, b) => b.score - a.score || a.knowledgeId.localeCompare(b.knowledgeId) || a.revision - b.revision);
  referenceOnly.sort((a, b) => b.score - a.score || a.knowledgeId.localeCompare(b.knowledgeId));
  const targetEdc = [...normalizedSet(request.applicability.edcFamilies)][0] ?? 'unknown';
  // EDC 是变量：Rave 是当前已适配的族之一；其余族须在知识库里有明确 EDC 适配知识才算已适配，
  // 不得把 Rave 约定套用到其他 EDC。
  const builtInAdapted = new Set(['rave']);
  const knowledgeAdapted = entries.some((entry) =>
    entry.knowledgeType === 'EDC_ADAPTATION'
    && (normalizedSet(entry.applicability.edcFamilies).has('any') || normalizedSet(entry.applicability.edcFamilies).has(targetEdc)));
  const edcUnadapted = targetEdc !== 'unknown' && targetEdc !== 'any' && !builtInAdapted.has(targetEdc) && !knowledgeAdapted;
  return { hits, referenceOnly, notApplicable, edcUnadapted };
}

/** 解析条目主体在内存中构成；不写库。 */
export function sanitizeEntryType(value: unknown): KnowledgeType {
  if (value === 'METHOD' || value === 'BUSINESS_RULE' || value === 'FORMAL_TEMPLATE' || value === 'EDC_ADAPTATION') return value;
  throw new RetrievalError('KNOWLEDGE_TYPE_INVALID', '知识类型非法');
}

export function hasDeclaredApplicability(dimensions: ApplicabilityDimensions): boolean {
  for (const dimension of APPLICABILITY_DIMENSIONS) {
    if (asStringArray(dimensions[dimension]).length > 0) return true;
  }
  return false;
}

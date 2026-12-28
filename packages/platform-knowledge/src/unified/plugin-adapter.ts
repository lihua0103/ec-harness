/** 插件统一知识适配层（M3/D04）：dm-dvp / dm-listing 等插件的固定快照消费改读统一知识库。
 *  同一 Run 绑定（releaseVersion + 冻结索引）下，不同插件读取同一统一修订集合，输出与既有
 *  `searchPinnedForRun` 兼容的页面形状；不再读取旧 `knowledge_revisions` 或回退活库。
 *  授权与范围只取任务绑定冻结值（authorizedProjectIds）；项目条目未授权不可见。 */
import { createHash } from 'node:crypto';
import type { UnifiedKnowledgeRuntime } from './runtime.js';
import type { ApplicabilityDimensions, KnowledgeEntry } from './types.js';
import { evaluateApplicability, type IndexEntry } from './retrieval.js';
import { normalizeRequestTopics } from './topics.js';
import { tokenHitCount, tokenizeKnowledgeQuery } from './tokenize.js';

export class UnifiedPluginAdapterError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'UnifiedPluginAdapterError';
  }
}

export interface UnifiedPluginSearchOptions {
  topics?: readonly string[];
  scenarioFamilies?: readonly string[];
  query?: string;
  states?: readonly string[];
  offset?: number;
  limit?: number;
  /** 只能收窄任务绑定冻结的授权项目列表。 */
  authorizedProjectIds?: readonly string[];
}

export interface UnifiedPluginItem {
  knowledgeId: string;
  revision: number;
  contentDigest: string;
  state: 'ACTIVE';
  scope: 'shared' | 'project';
  projectId?: string;
  pluginId: string;
  kind: 'technical_method' | 'scenario_method' | 'edc_method';
  title: string;
  problemSignal: string;
  cause: string;
  method: string;
  scenarios: string[];
  edc: string[];
  topics: string[];
  preconditions: string[];
  notApplicable: string[];
  counterexamples: string[];
  sources: string[];
  confirmationState: string;
  riskTier: string;
  applicability: ApplicabilityDimensions;
  /** 统一库条目不携带旧卡元数据（不伪造）；判定卡元数据保持缺省。 */
  cardMeta?: undefined;
}

export interface UnifiedPluginPage {
  source: 'unified';
  adapter: 'unified';
  searchMode: 'UNIFIED_SNAPSHOT';
  runId: string;
  pluginId: string;
  scenario: string;
  releaseVersion: number;
  snapshotDigest: string;
  items: UnifiedPluginItem[];
  total: number;
  offset: number;
  nextOffset: number | null;
  missingSlots: [];
  conflicts: Array<{ knowledgeId: string; with: string }>;
  inputManifest?: null;
  annotations: string[];
}

function kindOf(entry: KnowledgeEntry): UnifiedPluginItem['kind'] {
  if (entry.knowledgeType === 'EDC_ADAPTATION') return 'edc_method';
  if (entry.knowledgeType === 'BUSINESS_RULE') return 'scenario_method';
  return 'technical_method';
}

function itemOf(entry: KnowledgeEntry): UnifiedPluginItem {
  const sources = [entry.source.fileRef ? `file-ref:${entry.source.fileRef.keyVersion}` : entry.source.pointer || entry.source.type];
  return {
    knowledgeId: entry.knowledgeId,
    revision: entry.revision,
    contentDigest: entry.contentDigest,
    state: 'ACTIVE',
    scope: entry.scope ?? 'shared',
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    pluginId: entry.originPluginId,
    kind: kindOf(entry),
    title: entry.content.conclusion.slice(0, 500),
    problemSignal: entry.content.reason.slice(0, 500),
    cause: entry.content.reason.slice(0, 500),
    method: entry.content.method.slice(0, 50_000),
    scenarios: [...(entry.applicability.scenarioFamilies ?? [])],
    edc: [...(entry.applicability.edcFamilies ?? [])],
    topics: [...entry.topics],
    preconditions: [...entry.content.applicability],
    notApplicable: [],
    counterexamples: [...entry.content.counterexample],
    sources,
    confirmationState: entry.confirmationState,
    riskTier: entry.riskTier ?? 'CLINICAL_JUDGMENT',
    applicability: JSON.parse(JSON.stringify(entry.applicability)) as ApplicabilityDimensions,
  };
}

/** 任务冻结索引快照摘要：同一发布版本与同一授权集合下，不同插件/不同 Run 得到同一摘要
 *  （DVP 与 Listing 共用同一修订集合、同一快照引用；不按插件或 Run 生成不同摘要）。 */
export function unifiedPluginSnapshotDigest(_runId: string, _pluginId: string, releaseVersion: number, index: readonly IndexEntry[]): string {
  const records = [...index]
    .map((entry) => `${entry.knowledgeId}@${entry.revision}:${entry.summaryFingerprint}`)
    .sort();
  return createHash('sha256')
    .update(JSON.stringify({ releaseVersion, records }))
    .digest('hex');
}

const normalize = (values: readonly string[] | undefined): Set<string> =>
  new Set((values ?? []).map((value) => value.normalize('NFKC').trim().toLowerCase()).filter(Boolean));

/**
 * 统一检索（插件适配）：绑定缺失/插件不匹配/只请求候选 → 抛 KNOWLEDGE_* 语义错误；
 * 旧库不可达、故障也不回落旧库或活库（无旧调用）。
 */
export function searchUnifiedForPlugin(
  runtime: UnifiedKnowledgeRuntime,
  input: {
    runId: string;
    pluginId: string;
    options?: UnifiedPluginSearchOptions;
    now?: string;
  },
): UnifiedPluginPage {
  const options = input.options ?? {};
  const binding = runtime.taskBinding(input.runId);
  if (!binding) {
    throw new UnifiedPluginAdapterError('KNOWLEDGE_RUN_BINDING_UNAVAILABLE', 'Run 尚未在统一知识库绑定发布快照');
  }
  if (binding.pluginId !== input.pluginId) {
    throw new UnifiedPluginAdapterError('KNOWLEDGE_BIND_PLUGIN_MISMATCH', '插件身份与任务绑定不一致');
  }
  if (Array.isArray(options.states) && options.states.length > 0
      && options.states.some((state) => state !== 'ACTIVE')) {
    // 候选不得进入 Run 检索（D2/ADR-0005 D5）：显式请求候选恒为空，不静默放大集合。
    throw new UnifiedPluginAdapterError('KNOWLEDGE_STATE_UNSUPPORTED', 'Run 快照只包含 ACTIVE 修订');
  }
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 20;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new UnifiedPluginAdapterError('KNOWLEDGE_PAGE_INVALID', '分页参数非法');
  }
  const authorizedProjects = options.authorizedProjectIds === undefined
    ? binding.authorizedProjectIds
    : binding.authorizedProjectIds.filter((id) => options.authorizedProjectIds!.includes(id));
  // 请求主题按插件别名归一为统一主题（与运行时检索同口径；主题只作召回提示）。
  const requestedTopics = normalize(options.topics === undefined ? [] : normalizeRequestTopics(input.pluginId, [...options.topics]));
  const families = normalize(options.scenarioFamilies);
  const queryTerms = options.query ? tokenizeKnowledgeQuery(options.query) : [];
  const nowMs = Date.parse(input.now ?? new Date().toISOString());
  const scored: Array<{ entry: KnowledgeEntry; score: number; topicsMatched: number }> = [];
  const annotations: string[] = [];
  for (const ref of binding.index) {
    const entry = runtime.readEntry({
      knowledgeId: ref.knowledgeId,
      revision: ref.revision,
      authorizedProjectIds: authorizedProjects,
    });
    if (!entry || entry.status !== 'ACTIVE') continue;
    const validUntil = entry.validity?.validUntil;
    if (validUntil !== undefined && Number.isFinite(Date.parse(validUntil)) && Number.isFinite(nowMs)
        && Date.parse(validUntil) <= nowMs) continue;
    if (requestedTopics.size > 0) {
      const entryTopics = normalize(entry.topics);
      let matched = 0;
      for (const topic of requestedTopics) if (entryTopics.has(topic)) matched += 1;
      if (matched === 0) continue;
      if (families.size > 0) {
        const verdict = evaluateApplicability(entry, { scenarioFamilies: [...families] });
        if (verdict.status === 'NOT_APPLICABLE') continue;
      }
      const lexical = queryTerms.length > 0 ? lexicalHits(entry, options.query ?? '') : 0;
      if (queryTerms.length > 0 && lexical === 0) continue;
      scored.push({ entry, score: matched * 1_000_000 + lexical * 100, topicsMatched: matched });
      continue;
    }
    if (families.size > 0) {
      const verdict = evaluateApplicability(entry, { scenarioFamilies: [...families] });
      if (verdict.status === 'NOT_APPLICABLE') continue;
    }
    if (queryTerms.length > 0 && lexicalHits(entry, options.query ?? '') === 0) continue;
    const lexical = queryTerms.length > 0 ? lexicalHits(entry, options.query ?? '') : 0;
    scored.push({ entry, score: lexical * 100 + (entry.confirmationState === 'VERIFIED' || entry.confirmationState === 'EXPERT_CONFIRMED' ? 30 : 10), topicsMatched: 0 });
  }
  scored.sort((a, b) => b.score - a.score
    || a.entry.knowledgeId.localeCompare(b.entry.knowledgeId)
    || a.entry.revision - b.entry.revision);
  const conflicts: Array<{ knowledgeId: string; with: string }> = [];
  for (const { entry } of scored) {
    for (const conflict of entry.conflictWith) conflicts.push({ knowledgeId: entry.knowledgeId, with: conflict.knowledgeId });
  }
  if (families.size > 0) annotations.push('按场景族收窄（统一库适配）');
  const page = scored.slice(offset, offset + limit).map(({ entry }) => itemOf(entry));
  const total = scored.length;
  const nextOffset = offset + limit < total ? offset + limit : null;
  return {
    source: 'unified',
    adapter: 'unified',
    searchMode: 'UNIFIED_SNAPSHOT',
    runId: input.runId,
    pluginId: input.pluginId,
    scenario: binding.scenario,
    releaseVersion: binding.releaseVersion,
    snapshotDigest: unifiedPluginSnapshotDigest(input.runId, binding.pluginId, binding.releaseVersion, binding.index),
    items: page,
    total,
    offset,
    nextOffset,
    missingSlots: [],
    conflicts,
    annotations,
  };
}

function lexicalHits(entry: KnowledgeEntry, query: string): number {
  const tokens = tokenizeKnowledgeQuery(query);
  if (tokens.length === 0) return 0;
  const haystack = [
    entry.content.conclusion, entry.content.reason, entry.content.method,
    ...entry.content.applicability, ...entry.content.counterexample, ...entry.topics, entry.knowledgeId,
  ].join('\n');
  return tokenHitCount(haystack, tokens);
}

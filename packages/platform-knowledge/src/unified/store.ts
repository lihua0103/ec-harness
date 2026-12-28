/** 统一知识库 PostgreSQL 存储（UK-01 表）。全部方法接收 PgKnowledgeConn（同步桥合同）。
 *  只存去项目化知识，不存原件；entry 正文不可变，更正通过新修订。 */
import { randomUUID } from 'node:crypto';
import type { PgKnowledgeConn, PgRow } from '../pg/store/connection.js';
import type {
  AdoptionDeclaration,
  ApplicabilityDimensions,
  ClosureVerdict,
  ConfirmationState,
  DecisionPointDeclaration,
  DecisionRecord,
  DecisionStatus,
  EntryStatus,
  FeedbackReason,
  UnifiedFeedbackRecord,
  FiveElements,
  IngestTrigger,
  KnowledgeEntry,
  KnowledgeHit,
  KnowledgeRequest,
  KnowledgeSourceType,
  KnowledgeType,
  ScopeCategory,
  SkipDeclaration,
  SkipReasonCategory,
  SourceRecord,
  TenantScope,
  UsageRecord,
} from './types.js';
import { UNIFIED_TOPICS } from './topics.js';
import { DEFAULT_RISK_TIER, isRiskTier, type RiskTier } from './risk.js';

/** 作用域过滤（AC-19 / D-04）：未授权任何项目时只可见 shared；项目条目须在授权项目列表内。 */
export interface ScopeFilter {
  readonly authorizedProjectIds?: readonly string[];
}

export interface RefLookupResult {
  readonly refs: Array<{ knowledgeId: string; revision: number }>;
  readonly truncated: boolean;
}

const REF_LIMIT = 500;

function scopePredicate(scope: ScopeFilter | undefined): { sql: string; args: unknown[] } {
  const ids = (scope?.authorizedProjectIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (ids.length === 0) return { sql: "(scope = 'shared')", args: [] };
  return {
    sql: `(scope = 'shared' OR (scope = 'project' AND project_id IN (${ids.map(() => '?').join(',')})))`,
    args: [...ids],
  };
}

type Json = Record<string, unknown> | unknown[] | string | number | boolean | null;

function json(value: unknown): string {
  return JSON.stringify(value);
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value as T;
  try { return JSON.parse(String(value)) as T; } catch { return fallback; }
}

function num(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export interface UnifiedEdgeRow {
  orgId: string;
  region: string;
  runId: string;
  decisionPointId: string;
  releaseVersion: number;
  attempt: number;
  knowledgeId: string;
  revision: number;
  pluginId: string;
  scenarioId?: string;
  artifact: { artifactId?: string; version?: string; contentHash?: string };
  decision: Record<string, unknown>;
  sourceTaskId?: string;
  createdAt: string;
}

export interface UnifiedTemplateRecord {
  orgId: string;
  region: string;
  pluginId: string;
  templateId: string;
  version: number;
  sha256: string;
  signedBy: string;
  authorizedAt: string;
  origin: string;
  hygiene: Record<string, unknown>;
  scenarioFamilies: string[];
  edcFamilies: string[];
  pageSets: string[];
  status: 'ACTIVE' | 'REVOKED' | 'SUPERSEDED';
  createdAt: string;
}

export interface UnifiedValidationRecord {
  orgId: string;
  region: string;
  knowledgeId: string;
  revision: number;
  suiteId: string;
  suiteVersion: string;
  outcome: 'PASSED' | 'FAILED';
  validationScope: Record<string, unknown>;
  cases: Array<{ id: string; group: string; passed: boolean }>;
  exitCode: number;
  exitEvidence: string;
  actorId: string;
  createdAt: string;
}

export interface UnifiedGapRecord {
  gapId: string;
  runId?: string;
  decisionPointId?: string;
  /** 学习信号幂等键（M2/D03）：同一事件重复投递只登记一次。 */
  eventId?: string;
  trigger: string;
  attempts: number;
  categories: string[];
  payloadDigest?: string;
  createdAt: string;
  /** M5 补盲队列：未解决/已关闭；业务后果权重（CRITICAL/HIGH/NORMAL/LOW）；责任人；处置结果。 */
  status?: 'OPEN' | 'RESOLVED' | 'DISMISSED';
  consequence?: 'CRITICAL' | 'HIGH' | 'NORMAL' | 'LOW';
  owner?: string;
  resolvedAt?: string;
  resolution?: string;
}

const ENTRY_COLUMNS = `org_id, region, knowledge_id, revision, origin_plugin_id, knowledge_type, scope_category,
  topics, applicability, applicability_declared, content, source, trigger, confirmation_state, confirmation_detail,
  status, conflict_with, content_digest, supersedes_id, supersedes_revision, created_at, updated_at,
  scope, project_id, risk_tier, valid_from, valid_until, revalidate_when, lineage, entry_kind`;

function decodeEntry(row: PgRow): KnowledgeEntry {
  const scope = row.scope === 'project' ? 'project' : 'shared';
  const riskTier = isRiskTier(row.risk_tier) ? row.risk_tier : DEFAULT_RISK_TIER;
  const validFrom = row.valid_from ? String(row.valid_from) : undefined;
  const validUntil = row.valid_until ? String(row.valid_until) : undefined;
  return {
    orgId: String(row.org_id),
    region: String(row.region),
    knowledgeId: String(row.knowledge_id),
    revision: num(row.revision),
    originPluginId: String(row.origin_plugin_id),
    knowledgeType: String(row.knowledge_type) as KnowledgeType,
    scopeCategory: String(row.scope_category) as ScopeCategory,
    scope,
    ...(scope === 'project' && row.project_id ? { projectId: String(row.project_id) } : {}),
    riskTier,
    ...(validFrom || validUntil || Object.keys(parseJson<Record<string, unknown>>(row.revalidate_when, {})).length
      ? { validity: {
          ...(validFrom ? { validFrom } : {}),
          ...(validUntil ? { validUntil } : {}),
          ...(Object.keys(parseJson<Record<string, unknown>>(row.revalidate_when, {})).length
            ? { revalidateWhen: parseJson(row.revalidate_when, {}) } : {}),
        } }
      : {}),
    ...(row.entry_kind ? { entryKind: String(row.entry_kind) as KnowledgeEntry['entryKind'] } : {}),
    ...(Object.keys(parseJson<Record<string, unknown>>(row.lineage, {})).length
      ? { lineage: parseJson(row.lineage, {}) } : {}),
    topics: parseJson<string[]>(row.topics, []),
    applicability: parseJson<ApplicabilityDimensions>(row.applicability, {}),
    applicabilityDeclared: row.applicability_declared === true || row.applicability_declared === 1,
    content: parseJson<FiveElements>(row.content, { conclusion: '', reason: '', method: '', applicability: [], counterexample: [] }),
    source: parseJson<SourceRecord>(row.source, { type: 'AUTO_INGEST', pointer: '', registeredBy: '', registeredAt: '' }),
    trigger: String(row.trigger) as IngestTrigger,
    confirmationState: String(row.confirmation_state) as ConfirmationState,
    confirmationDetail: parseJson(row.confirmation_detail, {}),
    status: String(row.status) as EntryStatus,
    conflictWith: parseJson(row.conflict_with, []),
    contentDigest: String(row.content_digest),
    ...(row.supersedes_id ? { supersedes: { knowledgeId: String(row.supersedes_id), revision: num(row.supersedes_revision) } } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function decodeDecision(row: PgRow): DecisionRecord {
  return {
    orgId: String(row.org_id),
    region: String(row.region),
    runId: String(row.run_id),
    decisionPointId: String(row.decision_point_id),
    releaseVersion: num(row.release_version),
    attempt: num(row.attempt, 1),
    pluginId: String(row.plugin_id),
    scenario: String(row.plugin_scenario_id ?? row.scenario_id ?? ''),
    declaration: parseJson<DecisionPointDeclaration>(row.declaration, {
      id: String(row.decision_point_id), scenario: '', stage: '', retrievalRequirement: 'CONDITIONAL', topics: [],
    }),
    status: String(row.status) as DecisionStatus,
    ...(row.failure_reason ? { failureReason: String(row.failure_reason) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function decodeSkip(row: PgRow): SkipDeclaration {
  return {
    runId: String(row.run_id),
    decisionPointId: String(row.decision_point_id),
    releaseVersion: num(row.release_version),
    attempt: num(row.attempt, 1),
    reasonCategory: String(row.reason_category) as SkipReasonCategory,
    basis: String(row.basis),
    effectiveScope: String(row.effective_scope),
    expiryCondition: String(row.expiry_condition),
    active: row.active === true || row.active === 1,
    ...(row.invalidated_reason ? { invalidatedReason: String(row.invalidated_reason) } : {}),
    ...(row.actor_id ? { actorId: String(row.actor_id) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function decodeUsage(row: PgRow): UsageRecord {
  const request = parseJson<KnowledgeRequest>(row.request, {} as KnowledgeRequest);
  return {
    runId: String(row.run_id),
    decisionPointId: String(row.decision_point_id),
    releaseVersion: num(row.release_version),
    attempt: num(row.attempt, 1),
    request,
    hits: parseJson<KnowledgeHit[]>(row.hits, []),
    referenceOnly: parseJson(row.reference_only, []),
    adoptions: parseJson<AdoptionDeclaration[]>(row.adoptions, []),
    zeroHit: row.zero_hit === true || row.zero_hit === 1,
    noApplicable: row.no_applicable === true || row.no_applicable === 1,
    degraded: row.degraded === true || row.degraded === 1,
    artifact: parseJson<UsageRecord['artifact']>(row.artifact, null),
    model: parseJson<UsageRecord['model']>(row.model, {}),
    humanReview: parseJson<UsageRecord['humanReview']>(row.human_review, {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function decodeEdge(row: PgRow): UnifiedEdgeRow {
  return {
    orgId: String(row.org_id),
    region: String(row.region),
    runId: String(row.run_id),
    decisionPointId: String(row.decision_point_id),
    releaseVersion: num(row.release_version),
    attempt: num(row.attempt, 1),
    knowledgeId: String(row.knowledge_id),
    revision: num(row.revision),
    pluginId: String(row.plugin_id),
    ...(row.scenario_id ? { scenarioId: String(row.scenario_id) } : {}),
    artifact: parseJson(row.artifact, {}),
    decision: parseJson(row.decision, {}),
    ...(row.source_task_id ? { sourceTaskId: String(row.source_task_id) } : {}),
    createdAt: String(row.created_at),
  };
}

function decodeTemplate(row: PgRow): UnifiedTemplateRecord {
  return {
    orgId: String(row.org_id),
    region: String(row.region),
    pluginId: String(row.plugin_id),
    templateId: String(row.template_id),
    version: num(row.version),
    sha256: String(row.sha256),
    signedBy: String(row.signed_by),
    authorizedAt: String(row.authorized_at),
    origin: String(row.origin),
    hygiene: parseJson(row.hygiene, {}),
    scenarioFamilies: parseJson(row.scenario_families, []),
    edcFamilies: parseJson(row.edc_families, []),
    pageSets: parseJson(row.page_sets, []),
    status: String(row.status) as UnifiedTemplateRecord['status'],
    createdAt: String(row.created_at),
  };
}

export class UnifiedKnowledgeStore {
  constructor(private readonly conn: PgKnowledgeConn, private readonly tenant: TenantScope = { orgId: 'default', region: 'default' }) {}

  /** 可重入事务（D08：登记提交时再核对撤回台账水位，核对不通过即拒绝登记）。 */
  transaction<T>(action: () => T): T {
    return this.conn.transaction(action);
  }

  /** 列出当前租户全部 ACTIVE 条目（发布冻结用）。 */
  listActiveEntries(tenant: TenantScope = this.tenant): KnowledgeEntry[] {
    return this.conn.query(
      "SELECT * FROM knowledge_unified_entries WHERE org_id=? AND region=? AND status='ACTIVE' ORDER BY knowledge_id, revision",
      [tenant.orgId, tenant.region],
    ).map(decodeEntry);
  }

  countActiveEntries(tenant: TenantScope = this.tenant): number {
    const row = this.conn.query(
      "SELECT COUNT(*) AS total FROM knowledge_unified_entries WHERE org_id=? AND region=? AND status='ACTIVE'",
      [tenant.orgId, tenant.region],
    )[0];
    return num(row?.total);
  }

  /** 按来源任务 Run 列出自动录入条目（供稿回执反查）：source.taskRef.runId 精确匹配，含正文仅服务端内部使用。 */
  entriesBySourceRun(runId: string, tenant: TenantScope = this.tenant): KnowledgeEntry[] {
    return this.conn.query(
      "SELECT * FROM knowledge_unified_entries WHERE org_id=? AND region=? AND source->'taskRef'->>'runId'=? ORDER BY knowledge_id, revision",
      [tenant.orgId, tenant.region, runId],
    ).map(decodeEntry);
  }

  updateEdgesArtifact(tenant: TenantScope, runId: string, decisionPointId: string, releaseVersion: number, attempt: number, artifact: UnifiedEdgeRow['artifact']): void {
    this.conn.execute(
      `UPDATE knowledge_unified_edges SET artifact=?::jsonb
       WHERE org_id=? AND region=? AND run_id=? AND decision_point_id=? AND release_version=? AND attempt=?`,
      [json(artifact), tenant.orgId, tenant.region, runId, decisionPointId, releaseVersion, attempt],
    );
  }

  /** 同步平台统一主题表（受治理配置，非插件私有）。幂等。 */
  seedTopics(now = new Date().toISOString()): void {
    for (const topic of UNIFIED_TOPICS) {
      this.conn.execute(
        `INSERT INTO knowledge_unified_topics(topic_id,business_name,domain,definition,status,aliases,updated_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(topic_id) DO UPDATE SET business_name=excluded.business_name, domain=excluded.domain,
           definition=excluded.definition, status=excluded.status, aliases=excluded.aliases, updated_at=excluded.updated_at`,
        [topic.id, topic.businessName, topic.domain, topic.definition, topic.status, json(topic.aliases), now],
      );
    }
  }

  listTopics(): Array<Record<string, unknown>> {
    return this.conn.query('SELECT * FROM knowledge_unified_topics ORDER BY topic_id').map((row) => ({
      topicId: String(row.topic_id),
      businessName: String(row.business_name),
      domain: String(row.domain),
      definition: String(row.definition),
      status: String(row.status),
      aliases: parseJson(row.aliases, []),
      updatedAt: String(row.updated_at),
    }));
  }

  // ---------- 条目与修订 ----------
  insertEntry(entry: KnowledgeEntry): KnowledgeEntry {
    const scope = entry.scope === 'project' ? 'project' : 'shared';
    const projectId = scope === 'project' ? (entry.projectId ?? null) : null;
    if (scope === 'project' && (typeof projectId !== 'string' || projectId.length === 0)) {
      throw new Error('UNIFIED_SCOPE_PROJECT_REQUIRED');
    }
    const riskTier = isRiskTier(entry.riskTier) ? entry.riskTier : DEFAULT_RISK_TIER;
    const changes = this.conn.execute(
      `INSERT INTO knowledge_unified_entries(${ENTRY_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(org_id,region,knowledge_id,revision) DO NOTHING`,
      [
        entry.orgId, entry.region, entry.knowledgeId, entry.revision, entry.originPluginId, entry.knowledgeType,
        entry.scopeCategory, json(entry.topics), json(entry.applicability), entry.applicabilityDeclared,
        json(entry.content), json(entry.source), entry.trigger, entry.confirmationState,
        json(entry.confirmationDetail), entry.status, json(entry.conflictWith), entry.contentDigest,
        entry.supersedes?.knowledgeId ?? null, entry.supersedes?.revision ?? null, entry.createdAt, entry.updatedAt,
        scope, projectId, riskTier, entry.validity?.validFrom ?? null, entry.validity?.validUntil ?? null,
        json(entry.validity?.revalidateWhen ?? {}), json(entry.lineage ?? {}), entry.entryKind ?? null,
      ],
    );
    const stored = this.getEntry(entry.knowledgeId, entry.revision);
    if (!stored) throw new Error('UNIFIED_ENTRY_INSERT_FAILED');
    if (changes === 0 && stored.contentDigest !== entry.contentDigest) {
      throw new Error('UNIFIED_REVISION_IMMUTABLE');
    }
    // D04：统一库是唯一在线权威，不再向旧库镜像（迁移映射仅离线保留）。
    return stored;
  }

  /** 事务级 advisory lock：同租户发布/追加序号串行化，避免并发分配同一版本号。 */
  private lockRelease(tenant: TenantScope): void {
    this.conn.query('SELECT pg_advisory_xact_lock(hashtext(?))', [`uk-release:${tenant.orgId}:${tenant.region}`]);
  }

  getEntry(knowledgeId: string, revision?: number, tenant: TenantScope = this.tenant): KnowledgeEntry | undefined {
    const rows = revision === undefined
      ? this.conn.query(
        'SELECT * FROM knowledge_unified_entries WHERE org_id=? AND region=? AND knowledge_id=? ORDER BY revision DESC LIMIT 1',
        [tenant.orgId, tenant.region, knowledgeId])
      : this.conn.query(
        'SELECT * FROM knowledge_unified_entries WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
        [tenant.orgId, tenant.region, knowledgeId, revision]);
    return rows[0] ? decodeEntry(rows[0]) : undefined;
  }

  latestRevisionNumber(knowledgeId: string, tenant: TenantScope = this.tenant): number {
    const row = this.conn.query(
      'SELECT COALESCE(MAX(revision),0) AS head FROM knowledge_unified_entries WHERE org_id=? AND region=? AND knowledge_id=?',
      [tenant.orgId, tenant.region, knowledgeId],
    )[0];
    return num(row?.head);
  }

  batchGetEntries(refs: ReadonlyArray<{ knowledgeId: string; revision: number }>, tenant: TenantScope = this.tenant, scope: ScopeFilter = {}): KnowledgeEntry[] {
    if (refs.length === 0) return [];
    const clauses: string[] = [];
    const scopeSql = scopePredicate(scope);
    const args: unknown[] = [tenant.orgId, tenant.region, ...scopeSql.args];
    for (const ref of refs) {
      clauses.push('(knowledge_id=? AND revision=?)');
      args.push(ref.knowledgeId, ref.revision);
    }
    return this.conn.query(
      `SELECT * FROM knowledge_unified_entries WHERE org_id=? AND region=? AND ${scopeSql.sql} AND (${clauses.join(' OR ')})`,
      args,
    ).map(decodeEntry);
  }

  /** 主题路由查询（第 1 次查询）：同租户 ACTIVE、作用域可见且主题命中任一请求主题。
   *  主题只作召回提示与排序权重，不是硬边界（D-05）；超过 500 条时截断并置 truncated。 */
  routeRefs(topics: readonly string[], tenant: TenantScope = this.tenant, scope: ScopeFilter = {}): RefLookupResult {
    if (topics.length === 0) return { refs: [], truncated: false };
    const scopeSql = scopePredicate(scope);
    const clauses = topics.map(() => 'topics @> ?::jsonb').join(' OR ');
    const rows = this.conn.query(
      `SELECT knowledge_id, revision FROM knowledge_unified_entries
       WHERE org_id=? AND region=? AND status='ACTIVE' AND ${scopeSql.sql} AND (${clauses})
       ORDER BY knowledge_id, revision DESC LIMIT ${REF_LIMIT + 1}`,
      [tenant.orgId, tenant.region, ...scopeSql.args, ...topics.map((topic) => json([topic]))],
    );
    return {
      refs: rows.slice(0, REF_LIMIT).map((row) => ({ knowledgeId: String(row.knowledge_id), revision: num(row.revision) })),
      truncated: rows.length > REF_LIMIT,
    };
  }

  /** 词法检索查询（第 2 次查询）：同租户 ACTIVE、作用域可见且正文包含任一查询词元。
   *  不以主题作硬过滤（D-05）；词元由应用层分词（中文 2-gram，AC-28）给出。 */
  lexicalRefs(terms: readonly string[], tenant: TenantScope = this.tenant, scope: ScopeFilter = {}): RefLookupResult {
    const clean = terms.map((term) => term.trim().toLowerCase()).filter((term) => term.length >= 2).slice(0, 12);
    if (clean.length === 0) return { refs: [], truncated: false };
    const scopeSql = scopePredicate(scope);
    const termClauses = clean.map(() => "LOWER(content::text) LIKE ? ESCAPE '\\'").join(' OR ');
    const args: unknown[] = [tenant.orgId, tenant.region, ...scopeSql.args,
      ...clean.map((term) => `%${term.replace(/[\\%_]/g, '\\$&')}%`)];
    const rows = this.conn.query(
      `SELECT knowledge_id, revision FROM knowledge_unified_entries
       WHERE org_id=? AND region=? AND status='ACTIVE' AND ${scopeSql.sql} AND (${termClauses})
       ORDER BY knowledge_id, revision DESC LIMIT ${REF_LIMIT + 1}`,
      args,
    );
    return {
      refs: rows.slice(0, REF_LIMIT).map((row) => ({ knowledgeId: String(row.knowledge_id), revision: num(row.revision) })),
      truncated: rows.length > REF_LIMIT,
    };
  }

  /** 当前发布版本（无发布时按 live ACTIVE 口径返回 version=0）。 */
  currentReleaseVersion(tenant: TenantScope = this.tenant): number {
    const row = this.conn.query(
      'SELECT version FROM knowledge_unified_release_pointers WHERE org_id=? AND region=?',
      [tenant.orgId, tenant.region],
    )[0];
    if (row) return num(row.version);
    const head = this.conn.query(
      'SELECT COALESCE(MAX(version),0) AS head FROM knowledge_unified_releases WHERE org_id=? AND region=?',
      [tenant.orgId, tenant.region],
    )[0];
    return num(head?.head);
  }

  getRelease(version: number, tenant: TenantScope = this.tenant): { version: number; entries: Array<{ knowledgeId: string; revision: number }>; templates: unknown[]; watermark: number } | undefined {
    const row = this.conn.query(
      'SELECT * FROM knowledge_unified_releases WHERE org_id=? AND region=? AND version=?',
      [tenant.orgId, tenant.region, version],
    )[0];
    if (!row) return undefined;
    return {
      version: num(row.version),
      entries: parseJson(row.entries, []),
      templates: parseJson(row.templates, []),
      watermark: num(row.watermark),
    };
  }

  /** 录入即刻加入当前发布版本：无发布时创建 version=1 并设指针；有则追加（新任务可见，在途冻结不变）。 */
  appendEntryToCurrentRelease(entry: KnowledgeEntry, now: string, tenant: TenantScope = this.tenant): number {
    return this.conn.transaction(() => {
      this.lockRelease(tenant);
      let version = this.currentReleaseVersion(tenant);
      if (version === 0) {
        const watermark = this.revocationWatermark(tenant);
        this.conn.execute(
          `INSERT INTO knowledge_unified_releases(org_id,region,version,entries,templates,watermark,created_at)
           VALUES(?,?,?,?,?,?,?) ON CONFLICT(org_id,region,version) DO NOTHING`,
          [tenant.orgId, tenant.region, 1, json([{ knowledgeId: entry.knowledgeId, revision: entry.revision }]), json([]), watermark, now],
        );
        this.conn.execute(
          `INSERT INTO knowledge_unified_release_pointers(org_id,region,version,updated_at) VALUES(?,?,?,?)
           ON CONFLICT(org_id,region) DO NOTHING`,
          [tenant.orgId, tenant.region, 1, now],
        );
        version = this.currentReleaseVersion(tenant);
      }
      const release = this.getRelease(version, tenant);
      if (!release) throw new Error('UNIFIED_RELEASE_MISSING');
      const exists = release.entries.some((item) => item.knowledgeId === entry.knowledgeId && item.revision === entry.revision);
      if (!exists) {
        const entries = [...release.entries, { knowledgeId: entry.knowledgeId, revision: entry.revision }];
        this.conn.execute(
          'UPDATE knowledge_unified_releases SET entries=?::jsonb WHERE org_id=? AND region=? AND version=?',
          [json(entries), tenant.orgId, tenant.region, version],
        );
      }
      return version;
    });
  }

  /** 显式发布新版本（冻结确定条目与模板版本，并记录当时撤回台账水位）。 */
  publishRelease(input: {
    entries: Array<{ knowledgeId: string; revision: number }>;
    templates: unknown[];
    createdAt: string;
  }, tenant: TenantScope = this.tenant): { version: number; watermark: number } {
    return this.conn.transaction(() => {
      this.lockRelease(tenant);
      const watermark = this.revocationWatermark(tenant);
      const previous = this.currentReleaseVersion(tenant);
      const version = previous + 1;
      this.conn.execute(
        `INSERT INTO knowledge_unified_releases(org_id,region,version,entries,templates,watermark,created_at)
         VALUES(?,?,?,?,?,?,?)`,
        [tenant.orgId, tenant.region, version, json(input.entries), json(input.templates), watermark, input.createdAt],
      );
      this.conn.execute(
        `INSERT INTO knowledge_unified_release_pointers(org_id,region,version,updated_at) VALUES(?,?,?,?)
         ON CONFLICT(org_id,region) DO UPDATE SET version=excluded.version, updated_at=excluded.updated_at`,
        [tenant.orgId, tenant.region, version, input.createdAt],
      );
      return { version, watermark };
    });
  }

  updateReleaseTemplates(version: number, templates: unknown[], tenant: TenantScope = this.tenant): void {
    this.conn.execute(
      'UPDATE knowledge_unified_releases SET templates=?::jsonb WHERE org_id=? AND region=? AND version=?',
      [json(templates), tenant.orgId, tenant.region, version],
    );
  }

  /** 冻结任务轻量索引：只含当前 ACTIVE 且未被撤回账本的条目；新任务不包含已撤回/被取代条目。 */
  releaseIndex(version: number, tenant: TenantScope = this.tenant): Array<{ knowledgeId: string; revision: number }> {
    const release = this.getRelease(version, tenant);
    if (!release) {
      const rows = this.conn.query(
        "SELECT knowledge_id, revision FROM knowledge_unified_entries WHERE org_id=? AND region=? AND status='ACTIVE'",
        [tenant.orgId, tenant.region]);
      return rows.map((row) => ({ knowledgeId: String(row.knowledge_id), revision: num(row.revision) }));
    }
    return release.entries;
  }

  // ---------- 撤回 / 取代 / 冲突 ----------
  revocationWatermark(tenant: TenantScope = this.tenant): number {
    const row = this.conn.query(
      'SELECT COALESCE(MAX(watermark),0) AS watermark FROM knowledge_unified_revocations WHERE org_id=? AND region=?',
      [tenant.orgId, tenant.region],
    )[0];
    return num(row?.watermark);
  }

  getRevocation(knowledgeId: string, revision: number, tenant: TenantScope = this.tenant): { action: string; reason: string; code?: string; at: string; watermark: number } | undefined {
    const row = this.conn.query(
      'SELECT * FROM knowledge_unified_revocations WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
      [tenant.orgId, tenant.region, knowledgeId, revision],
    )[0];
    if (!row) return undefined;
    return {
      action: String(row.action),
      reason: String(row.reason),
      ...(row.code ? { code: String(row.code) } : {}),
      at: String(row.at),
      watermark: num(row.watermark),
    };
  }

  revocationLedger(sinceWatermark = 0, tenant: TenantScope = this.tenant): Array<{ watermark: number; knowledgeId: string; revision: number; action: string; reason: string; at: string }> {
    return this.conn.query(
      `SELECT * FROM knowledge_unified_revocations WHERE org_id=? AND region=? AND watermark>? ORDER BY watermark`,
      [tenant.orgId, tenant.region, sinceWatermark],
    ).map((row) => ({
      watermark: num(row.watermark),
      knowledgeId: String(row.knowledge_id),
      revision: num(row.revision),
      action: String(row.action),
      reason: String(row.reason),
      at: String(row.at),
    }));
  }

  /** 终态不可复活：撤回/取代写入永久台账并更新状态；同一修订已终态时返回现有记录。 */
  terminalizeEntry(entry: KnowledgeEntry, action: 'REVOKED' | 'SUPERSEDED', reason: string, at: string, code?: string): { changed: boolean; watermark: number } {
    return this.conn.transaction(() => {
      this.conn.query('SELECT pg_advisory_xact_lock(hashtext(?))', [`uk-entry:${entry.orgId}:${entry.region}:${entry.knowledgeId}:${entry.revision}`]);
      const existing = this.getRevocation(entry.knowledgeId, entry.revision, { orgId: entry.orgId, region: entry.region });
      if (existing) return { changed: false, watermark: existing.watermark };
      this.conn.execute(
        `INSERT INTO knowledge_unified_revocations(org_id,region,knowledge_id,revision,action,reason,code,at)
         VALUES(?,?,?,?,?,?,?,?)`,
        [entry.orgId, entry.region, entry.knowledgeId, entry.revision, action, reason, code ?? null, at],
      );
      this.conn.execute(
        'UPDATE knowledge_unified_entries SET status=?, updated_at=? WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
        [action === 'REVOKED' ? 'REVOKED' : 'SUPERSEDED', at, entry.orgId, entry.region, entry.knowledgeId, entry.revision],
      );
      const row = this.conn.query(
        'SELECT watermark FROM knowledge_unified_revocations WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
        [entry.orgId, entry.region, entry.knowledgeId, entry.revision],
      )[0];
      return { changed: true, watermark: num(row?.watermark) };
    });
  }

  updateConfirmation(entry: KnowledgeEntry, state: ConfirmationState, detail: KnowledgeEntry['confirmationDetail'], at: string): void {
    this.conn.execute(
      'UPDATE knowledge_unified_entries SET confirmation_state=?, confirmation_detail=?::jsonb, updated_at=? WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
      [state, json(detail), at, entry.orgId, entry.region, entry.knowledgeId, entry.revision],
    );
  }

  /** 归并来源指针（M2 迁移）：把内容相同的另一条旧修订来源追加到目标条目 source.mergedSources。 */
  appendMergedSource(entry: { orgId: string; region: string; knowledgeId: string; revision: number; source: KnowledgeEntry['source'] }, pointer: string, at: string): void {
    const current = entry.source.mergedSources ?? [];
    if (current.includes(pointer)) return;
    const next = { ...entry.source, mergedSources: [...current, pointer] };
    this.conn.execute(
      'UPDATE knowledge_unified_entries SET source=?::jsonb, updated_at=? WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
      [json(next), at, entry.orgId, entry.region, entry.knowledgeId, entry.revision],
    );
  }

  /** 候选修订切换为 ACTIVE（M1/D01）：仅在验证通过或专家确认后由运行时在事务内调用。 */
  activateCandidate(entry: { orgId: string; region: string; knowledgeId: string; revision: number }, at: string): void {
    this.conn.execute(
      'UPDATE knowledge_unified_entries SET status=\'ACTIVE\', updated_at=? WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
      [at, entry.orgId, entry.region, entry.knowledgeId, entry.revision],
    );
  }

  updateConflictWith(entry: KnowledgeEntry, conflictWith: Array<{ knowledgeId: string; revision: number }>, at: string): void {
    this.conn.execute(
      'UPDATE knowledge_unified_entries SET conflict_with=?::jsonb, updated_at=? WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
      [json(conflictWith), at, entry.orgId, entry.region, entry.knowledgeId, entry.revision],
    );
  }

  /** 风险分层调整（AC-21 / D-06）：只更新风险档，不改正文；调用方负责只升不降/具名通道判定。 */
  updateRiskTier(entry: { orgId: string; region: string; knowledgeId: string; revision: number }, riskTier: RiskTier, at: string): void {
    this.conn.execute(
      'UPDATE knowledge_unified_entries SET risk_tier=?, updated_at=? WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
      [riskTier, at, entry.orgId, entry.region, entry.knowledgeId, entry.revision],
    );
  }

  // ---------- 按原因反馈（AC-21 / AC-24）：不按次数全局撤回 ----------
  insertFeedback(record: UnifiedFeedbackRecord): void {
    this.conn.execute(
      `INSERT INTO knowledge_unified_feedback(org_id,region,knowledge_id,revision,reason,run_id,decision_point_id,detail,actor_id,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      [record.orgId, record.region, record.knowledgeId, record.revision, record.reason,
        record.runId ?? null, record.decisionPointId ?? null, record.detail ?? null, record.actorId ?? null, record.createdAt],
    );
  }

  listFeedback(knowledgeId: string, revision: number, tenant: TenantScope = this.tenant): UnifiedFeedbackRecord[] {
    return this.conn.query(
      'SELECT * FROM knowledge_unified_feedback WHERE org_id=? AND region=? AND knowledge_id=? AND revision=? ORDER BY feedback_id',
      [tenant.orgId, tenant.region, knowledgeId, revision],
    ).map((row) => ({
      orgId: String(row.org_id),
      region: String(row.region),
      feedbackId: num(row.feedback_id),
      knowledgeId: String(row.knowledge_id),
      revision: num(row.revision),
      reason: String(row.reason) as FeedbackReason,
      ...(row.run_id ? { runId: String(row.run_id) } : {}),
      ...(row.decision_point_id ? { decisionPointId: String(row.decision_point_id) } : {}),
      ...(row.detail ? { detail: String(row.detail) } : {}),
      ...(row.actor_id ? { actorId: String(row.actor_id) } : {}),
      createdAt: String(row.created_at),
    }));
  }

  countFeedback(knowledgeId: string, revision: number, reason: FeedbackReason, tenant: TenantScope = this.tenant): number {
    const row = this.conn.query(
      'SELECT COUNT(*) AS total FROM knowledge_unified_feedback WHERE org_id=? AND region=? AND knowledge_id=? AND revision=? AND reason=?',
      [tenant.orgId, tenant.region, knowledgeId, revision, reason],
    )[0];
    return num(row?.total);
  }

  recordConflict(a: { knowledgeId: string; revision: number }, b: { knowledgeId: string; revision: number }, at: string, tenant: TenantScope = this.tenant): void {
    const pairs = [
      [a.knowledgeId, a.revision, b.knowledgeId, b.revision],
      [b.knowledgeId, b.revision, a.knowledgeId, a.revision],
    ];
    for (const [id, revision, otherId, otherRevision] of pairs) {
      this.conn.execute(
        `INSERT INTO knowledge_unified_conflicts(org_id,region,knowledge_id,revision,other_id,other_revision,status,created_at)
         VALUES(?,?,?,?,?,?,'OPEN',?) ON CONFLICT(org_id,region,knowledge_id,revision,other_id,other_revision) DO NOTHING`,
        [tenant.orgId, tenant.region, id, revision, otherId, otherRevision, at],
      );
    }
  }

  resolveConflict(a: { knowledgeId: string; revision: number }, b: { knowledgeId: string; revision: number }, resolution: string, at: string, tenant: TenantScope = this.tenant): void {
    this.conn.execute(
      `UPDATE knowledge_unified_conflicts SET status='RESOLVED', resolved_at=?, resolution=?
       WHERE org_id=? AND region=? AND ((knowledge_id=? AND revision=? AND other_id=? AND other_revision=?)
         OR (knowledge_id=? AND revision=? AND other_id=? AND other_revision=?))`,
      [at, resolution, tenant.orgId, tenant.region, a.knowledgeId, a.revision, b.knowledgeId, b.revision,
        b.knowledgeId, b.revision, a.knowledgeId, a.revision],
    );
  }

  listConflicts(tenant: TenantScope = this.tenant): Array<Record<string, unknown>> {
    return this.conn.query(
      "SELECT * FROM knowledge_unified_conflicts WHERE org_id=? AND region=? AND status='OPEN' ORDER BY created_at",
      [tenant.orgId, tenant.region],
    ).map((row) => ({
      knowledgeId: String(row.knowledge_id), revision: num(row.revision),
      otherId: String(row.other_id), otherRevision: num(row.other_revision), createdAt: String(row.created_at),
    }));
  }

  // ---------- 决策点 / 免查 / 使用记录 / 依赖边 ----------
  upsertDecision(record: DecisionRecord): void {
    this.conn.execute(
      `INSERT INTO knowledge_unified_decisions(org_id,region,run_id,decision_point_id,release_version,attempt,plugin_id,
         scenario_id,plugin_scenario_id,declaration,status,failure_reason,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(org_id,region,run_id,decision_point_id,release_version,attempt) DO UPDATE SET
         declaration=excluded.declaration, status=excluded.status, failure_reason=excluded.failure_reason, updated_at=excluded.updated_at`,
      [record.orgId, record.region, record.runId, record.decisionPointId, record.releaseVersion, record.attempt,
        record.pluginId, record.scenario, record.scenario, json(record.declaration), record.status,
        record.failureReason ?? null, record.createdAt, record.updatedAt],
    );
  }

  getDecision(tenant: TenantScope, runId: string, decisionPointId: string, releaseVersion: number, attempt: number): DecisionRecord | undefined {
    const row = this.conn.query(
      `SELECT * FROM knowledge_unified_decisions WHERE org_id=? AND region=? AND run_id=? AND decision_point_id=? AND release_version=? AND attempt=?`,
      [tenant.orgId, tenant.region, runId, decisionPointId, releaseVersion, attempt],
    )[0];
    return row ? decodeDecision(row) : undefined;
  }

  latestDecision(tenant: TenantScope, runId: string, decisionPointId: string): DecisionRecord | undefined {
    const row = this.conn.query(
      `SELECT * FROM knowledge_unified_decisions WHERE org_id=? AND region=? AND run_id=? AND decision_point_id=?
       ORDER BY release_version DESC, attempt DESC LIMIT 1`,
      [tenant.orgId, tenant.region, runId, decisionPointId],
    )[0];
    return row ? decodeDecision(row) : undefined;
  }

  listDecisions(runId: string, tenant: TenantScope = this.tenant): DecisionRecord[] {
    return this.conn.query(
      'SELECT * FROM knowledge_unified_decisions WHERE org_id=? AND region=? AND run_id=? ORDER BY decision_point_id, release_version, attempt',
      [tenant.orgId, tenant.region, runId],
    ).map(decodeDecision);
  }

  setDecisionStatus(tenant: TenantScope, runId: string, decisionPointId: string, releaseVersion: number, attempt: number, status: DecisionStatus, failureReason: string | null, at: string): void {
    this.conn.execute(
      `UPDATE knowledge_unified_decisions SET status=?, failure_reason=?, updated_at=?
       WHERE org_id=? AND region=? AND run_id=? AND decision_point_id=? AND release_version=? AND attempt=?`,
      [status, failureReason, at, tenant.orgId, tenant.region, runId, decisionPointId, releaseVersion, attempt],
    );
  }

  upsertSkip(skip: SkipDeclaration, tenant: TenantScope = this.tenant): void {
    this.conn.execute(
      `INSERT INTO knowledge_unified_skips(org_id,region,run_id,decision_point_id,release_version,attempt,
         reason_category,basis,effective_scope,expiry_condition,active,invalidated_reason,actor_id,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(org_id,region,run_id,decision_point_id,release_version,attempt) DO UPDATE SET
         reason_category=excluded.reason_category, basis=excluded.basis, effective_scope=excluded.effective_scope,
         expiry_condition=excluded.expiry_condition, active=excluded.active, invalidated_reason=excluded.invalidated_reason,
         actor_id=excluded.actor_id, updated_at=excluded.updated_at`,
      [tenant.orgId, tenant.region, skip.runId, skip.decisionPointId, skip.releaseVersion, skip.attempt,
        skip.reasonCategory, skip.basis, skip.effectiveScope, skip.expiryCondition, skip.active,
        skip.invalidatedReason ?? null, skip.actorId ?? null, skip.createdAt, skip.updatedAt],
    );
  }

  getSkip(tenant: TenantScope, runId: string, decisionPointId: string, releaseVersion: number, attempt: number): SkipDeclaration | undefined {
    const row = this.conn.query(
      `SELECT * FROM knowledge_unified_skips WHERE org_id=? AND region=? AND run_id=? AND decision_point_id=? AND release_version=? AND attempt=?`,
      [tenant.orgId, tenant.region, runId, decisionPointId, releaseVersion, attempt],
    )[0];
    return row ? decodeSkip(row) : undefined;
  }

  listSkips(runId?: string, tenant: TenantScope = this.tenant): SkipDeclaration[] {
    const rows = runId === undefined
      ? this.conn.query('SELECT * FROM knowledge_unified_skips WHERE org_id=? AND region=? ORDER BY created_at', [tenant.orgId, tenant.region])
      : this.conn.query('SELECT * FROM knowledge_unified_skips WHERE org_id=? AND region=? AND run_id=? ORDER BY decision_point_id', [tenant.orgId, tenant.region, runId]);
    return rows.map(decodeSkip);
  }

  invalidateSkip(tenant: TenantScope, runId: string, decisionPointId: string, releaseVersion: number, attempt: number, reason: string, at: string): void {
    this.conn.execute(
      `UPDATE knowledge_unified_skips SET active=false, invalidated_reason=?, updated_at=?
       WHERE org_id=? AND region=? AND run_id=? AND decision_point_id=? AND release_version=? AND attempt=?`,
      [reason, at, tenant.orgId, tenant.region, runId, decisionPointId, releaseVersion, attempt],
    );
  }

  getUsage(tenant: TenantScope, runId: string, decisionPointId: string, releaseVersion: number, attempt: number): UsageRecord | undefined {
    const row = this.conn.query(
      `SELECT * FROM knowledge_unified_usage WHERE org_id=? AND region=? AND run_id=? AND decision_point_id=? AND release_version=? AND attempt=?`,
      [tenant.orgId, tenant.region, runId, decisionPointId, releaseVersion, attempt],
    )[0];
    return row ? decodeUsage(row) : undefined;
  }

  /** 使用记录幂等：唯一键（任务、决策点、发布版本、尝试次数）冲突不覆盖。 */
  insertUsage(usage: UsageRecord, tenant: TenantScope = this.tenant): { created: boolean; record: UsageRecord } {
    const changes = this.conn.execute(
      `INSERT INTO knowledge_unified_usage(org_id,region,run_id,decision_point_id,release_version,attempt,request,hits,
         reference_only,adoptions,zero_hit,no_applicable,degraded,artifact,model,human_review,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(org_id,region,run_id,decision_point_id,release_version,attempt) DO NOTHING`,
      [tenant.orgId, tenant.region, usage.runId, usage.decisionPointId, usage.releaseVersion, usage.attempt,
        json(usage.request), json(usage.hits), json(usage.referenceOnly), json(usage.adoptions),
        usage.zeroHit, usage.noApplicable, usage.degraded, json(usage.artifact), json(usage.model),
        json(usage.humanReview), usage.createdAt, usage.updatedAt],
    );
    if (changes > 0) return { created: true, record: usage };
    return { created: false, record: this.getUsage(tenant, usage.runId, usage.decisionPointId, usage.releaseVersion, usage.attempt) ?? usage };
  }

  updateUsageAdoptions(tenant: TenantScope, usage: UsageRecord, adoptions: AdoptionDeclaration[], at: string): void {
    this.conn.execute(
      `UPDATE knowledge_unified_usage SET adoptions=?::jsonb, updated_at=?
       WHERE org_id=? AND region=? AND run_id=? AND decision_point_id=? AND release_version=? AND attempt=?`,
      [json(adoptions), at, tenant.orgId, tenant.region, usage.runId, usage.decisionPointId, usage.releaseVersion, usage.attempt],
    );
  }

  /** 条目失效后重新检索：同一幂等键更新命中与采用声明（仍保持唯一键 1 条记录）。 */
  updateUsageEvaluation(tenant: TenantScope, usage: UsageRecord, input: {
    request: KnowledgeRequest;
    hits: KnowledgeHit[];
    referenceOnly: UsageRecord['referenceOnly'];
    adoptions: AdoptionDeclaration[];
    zeroHit: boolean;
    noApplicable: boolean;
    model: UsageRecord['model'];
    at: string;
  }): void {
    this.conn.execute(
      `UPDATE knowledge_unified_usage SET request=?::jsonb, hits=?::jsonb, reference_only=?::jsonb, adoptions=?::jsonb,
         zero_hit=?, no_applicable=?, degraded=false, model=?::jsonb, updated_at=?
       WHERE org_id=? AND region=? AND run_id=? AND decision_point_id=? AND release_version=? AND attempt=?`,
      [json(input.request), json(input.hits), json(input.referenceOnly), json(input.adoptions), input.zeroHit,
        input.noApplicable, json(input.model), input.at, tenant.orgId, tenant.region, usage.runId, usage.decisionPointId,
        usage.releaseVersion, usage.attempt],
    );
  }

  updateUsageArtifact(tenant: TenantScope, usage: UsageRecord, artifact: UsageRecord['artifact'], humanReview: UsageRecord['humanReview'], at: string): void {
    this.conn.execute(
      `UPDATE knowledge_unified_usage SET artifact=?::jsonb, human_review=?::jsonb, updated_at=?
       WHERE org_id=? AND region=? AND run_id=? AND decision_point_id=? AND release_version=? AND attempt=?`,
      [json(artifact ?? {}), json(humanReview), at, tenant.orgId, tenant.region, usage.runId, usage.decisionPointId, usage.releaseVersion, usage.attempt],
    );
  }

  listUsageByRun(runId: string, tenant: TenantScope = this.tenant): UsageRecord[] {
    return this.conn.query(
      'SELECT * FROM knowledge_unified_usage WHERE org_id=? AND region=? AND run_id=? ORDER BY decision_point_id, release_version, attempt',
      [tenant.orgId, tenant.region, runId],
    ).map(decodeUsage);
  }

  insertEdge(edge: UnifiedEdgeRow): boolean {
    const changes = this.conn.execute(
      `INSERT INTO knowledge_unified_edges(org_id,region,run_id,decision_point_id,release_version,attempt,knowledge_id,revision,
         plugin_id,scenario_id,artifact,decision,source_task_id,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(org_id,region,run_id,decision_point_id,release_version,attempt,knowledge_id,revision) DO NOTHING`,
      [edge.orgId, edge.region, edge.runId, edge.decisionPointId, edge.releaseVersion, edge.attempt, edge.knowledgeId,
        edge.revision, edge.pluginId, edge.scenarioId ?? null, json(edge.artifact), json(edge.decision),
        edge.sourceTaskId ?? null, edge.createdAt],
    );
    return changes > 0;
  }

  edgesForRun(runId: string, tenant: TenantScope = this.tenant): UnifiedEdgeRow[] {
    return this.conn.query(
      'SELECT * FROM knowledge_unified_edges WHERE org_id=? AND region=? AND run_id=? ORDER BY decision_point_id, knowledge_id',
      [tenant.orgId, tenant.region, runId],
    ).map(decodeEdge);
  }

  edgesForDecision(tenant: TenantScope, runId: string, decisionPointId: string, releaseVersion: number, attempt: number): UnifiedEdgeRow[] {
    return this.conn.query(
      `SELECT * FROM knowledge_unified_edges WHERE org_id=? AND region=? AND run_id=? AND decision_point_id=? AND release_version=? AND attempt=?`,
      [tenant.orgId, tenant.region, runId, decisionPointId, releaseVersion, attempt],
    ).map(decodeEdge);
  }

  /** 受影响项反查（依赖边账本索引）：某条知识修订被哪些任务/决策点/产物使用。 */
  affectedBy(knowledgeId: string, revision: number, tenant: TenantScope = this.tenant): UnifiedEdgeRow[] {
    return this.conn.query(
      'SELECT * FROM knowledge_unified_edges WHERE org_id=? AND region=? AND knowledge_id=? AND revision=? ORDER BY created_at, run_id, decision_point_id',
      [tenant.orgId, tenant.region, knowledgeId, revision],
    ).map(decodeEdge);
  }

  countEdges(tenant: TenantScope = this.tenant): number {
    const row = this.conn.query(
      'SELECT COUNT(*) AS total FROM knowledge_unified_edges WHERE org_id=? AND region=?',
      [tenant.orgId, tenant.region],
    )[0];
    return num(row?.total);
  }

  // ---------- 验证标注 / 模板 / 缺口 / 纠正 ----------
  recordValidation(record: UnifiedValidationRecord): void {
    this.conn.execute(
      `INSERT INTO knowledge_unified_validations(org_id,region,knowledge_id,revision,suite_id,suite_version,outcome,
         validation_scope,cases,exit_code,exit_evidence,actor_id,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [record.orgId, record.region, record.knowledgeId, record.revision, record.suiteId, record.suiteVersion,
        record.outcome, json(record.validationScope), json(record.cases), record.exitCode, record.exitEvidence,
        record.actorId, record.createdAt],
    );
  }

  listValidations(knowledgeId: string, revision: number, tenant: TenantScope = this.tenant): UnifiedValidationRecord[] {
    return this.conn.query(
      'SELECT * FROM knowledge_unified_validations WHERE org_id=? AND region=? AND knowledge_id=? AND revision=? ORDER BY created_at DESC',
      [tenant.orgId, tenant.region, knowledgeId, revision],
    ).map((row) => ({
      orgId: String(row.org_id), region: String(row.region), knowledgeId: String(row.knowledge_id),
      revision: num(row.revision), suiteId: String(row.suite_id), suiteVersion: String(row.suite_version),
      outcome: String(row.outcome) as 'PASSED' | 'FAILED', validationScope: parseJson(row.validation_scope, {}),
      cases: parseJson(row.cases, []), exitCode: num(row.exit_code), exitEvidence: String(row.exit_evidence),
      actorId: String(row.actor_id), createdAt: String(row.created_at),
    }));
  }

  getTemplate(pluginId: string, templateId: string, version: number, tenant: TenantScope = this.tenant): UnifiedTemplateRecord | undefined {
    const row = this.conn.query(
      'SELECT * FROM knowledge_unified_templates WHERE org_id=? AND region=? AND plugin_id=? AND template_id=? AND version=?',
      [tenant.orgId, tenant.region, pluginId, templateId, version],
    )[0];
    return row ? decodeTemplate(row) : undefined;
  }

  insertTemplate(record: UnifiedTemplateRecord): UnifiedTemplateRecord {
    this.conn.execute(
      `INSERT INTO knowledge_unified_templates(org_id,region,plugin_id,template_id,version,sha256,signed_by,authorized_at,
         origin,hygiene,scenario_families,edc_families,page_sets,status,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [record.orgId, record.region, record.pluginId, record.templateId, record.version, record.sha256,
        record.signedBy, record.authorizedAt, record.origin, json(record.hygiene), json(record.scenarioFamilies),
        json(record.edcFamilies), json(record.pageSets), record.status, record.createdAt],
    );
    return this.getTemplate(record.pluginId, record.templateId, record.version, { orgId: record.orgId, region: record.region }) ?? record;
  }

  listTemplates(tenant: TenantScope = this.tenant, pluginId?: string): UnifiedTemplateRecord[] {
    const rows = pluginId === undefined
      ? this.conn.query('SELECT * FROM knowledge_unified_templates WHERE org_id=? AND region=? ORDER BY plugin_id, template_id, version', [tenant.orgId, tenant.region])
      : this.conn.query('SELECT * FROM knowledge_unified_templates WHERE org_id=? AND region=? AND plugin_id=? ORDER BY template_id, version', [tenant.orgId, tenant.region, pluginId]);
    return rows.map(decodeTemplate);
  }

  /** 新版本授权后旧版本不再作为新发布默认绑定；旧版本行保留（已发布版本仍冻结引用）。 */
  supersedeOtherTemplates(pluginId: string, templateId: string, keepVersion: number, tenant: TenantScope = this.tenant): void {
    this.conn.execute(
      `UPDATE knowledge_unified_templates SET status='SUPERSEDED'
       WHERE org_id=? AND region=? AND plugin_id=? AND template_id=? AND version<>? AND status='ACTIVE'`,
      [tenant.orgId, tenant.region, pluginId, templateId, keepVersion],
    );
  }

  revokeTemplate(tenant: TenantScope, pluginId: string, templateId: string, version: number): void {
    this.conn.execute(
      `UPDATE knowledge_unified_templates SET status='REVOKED' WHERE org_id=? AND region=? AND plugin_id=? AND template_id=? AND version=?`,
      [tenant.orgId, tenant.region, pluginId, templateId, version],
    );
  }

  recordRejection(tenant: TenantScope, input: { runId?: string; decisionPointId?: string; trigger: string; attempt: number; categories: string[]; createdAt: string }): void {
    this.conn.execute(
      `INSERT INTO knowledge_unified_rejections(org_id,region,run_id,decision_point_id,trigger,attempt,categories,created_at)
       VALUES(?,?,?,?,?,?,?,?)`,
      [tenant.orgId, tenant.region, input.runId ?? null, input.decisionPointId ?? null, input.trigger, input.attempt,
        json(input.categories), input.createdAt],
    );
  }

  listRejections(runId?: string, tenant: TenantScope = this.tenant): Array<Record<string, unknown>> {
    const rows = runId === undefined
      ? this.conn.query('SELECT * FROM knowledge_unified_rejections WHERE org_id=? AND region=? ORDER BY rejection_id', [tenant.orgId, tenant.region])
      : this.conn.query('SELECT * FROM knowledge_unified_rejections WHERE org_id=? AND region=? AND run_id=? ORDER BY rejection_id', [tenant.orgId, tenant.region, runId]);
    return rows.map((row) => ({
      rejectionId: num(row.rejection_id), runId: row.run_id ?? undefined, decisionPointId: row.decision_point_id ?? undefined,
      trigger: String(row.trigger), attempt: num(row.attempt), categories: parseJson(row.categories, []), createdAt: String(row.created_at),
    }));
  }

  recordGap(tenant: TenantScope, gap: UnifiedGapRecord): void {
    this.conn.execute(
      `INSERT INTO knowledge_unified_gaps(org_id,region,gap_id,run_id,decision_point_id,event_id,trigger,attempts,categories,payload_digest,created_at,status,consequence,owner,resolved_at,resolution)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(org_id,region,gap_id) DO UPDATE SET attempts=excluded.attempts,
         categories=excluded.categories`,
      [tenant.orgId, tenant.region, gap.gapId, gap.runId ?? null, gap.decisionPointId ?? null, gap.eventId ?? null, gap.trigger,
        gap.attempts, json(gap.categories), gap.payloadDigest ?? null, gap.createdAt,
        gap.status ?? 'OPEN', gap.consequence ?? null, gap.owner ?? null, gap.resolvedAt ?? null, gap.resolution ?? null],
    );
  }

  updateGap(tenant: TenantScope, gapId: string, patch: { status?: 'OPEN' | 'RESOLVED' | 'DISMISSED'; consequence?: 'CRITICAL' | 'HIGH' | 'NORMAL' | 'LOW'; owner?: string; resolution?: string; resolvedAt?: string }): void {
    const sets: string[] = [];
    const args: unknown[] = [];
    if (patch.status !== undefined) { sets.push('status=?'); args.push(patch.status); }
    if (patch.consequence !== undefined) { sets.push('consequence=?'); args.push(patch.consequence); }
    if (patch.owner !== undefined) { sets.push('owner=?'); args.push(patch.owner); }
    if (patch.resolution !== undefined) { sets.push('resolution=?'); args.push(patch.resolution); }
    if (patch.resolvedAt !== undefined) { sets.push('resolved_at=?'); args.push(patch.resolvedAt); }
    if (!sets.length) return;
    this.conn.execute(`UPDATE knowledge_unified_gaps SET ${sets.join(', ')} WHERE org_id=? AND region=? AND gap_id=?`,
      [...args, tenant.orgId, tenant.region, gapId]);
  }

  listGaps(tenant: TenantScope = this.tenant): UnifiedGapRecord[] {
    return this.conn.query(
      'SELECT * FROM knowledge_unified_gaps WHERE org_id=? AND region=? ORDER BY created_at', [tenant.orgId, tenant.region],
    ).map((row) => ({
      gapId: String(row.gap_id), ...(row.run_id ? { runId: String(row.run_id) } : {}),
      ...(row.decision_point_id ? { decisionPointId: String(row.decision_point_id) } : {}),
      ...(row.event_id ? { eventId: String(row.event_id) } : {}),
      trigger: String(row.trigger), attempts: num(row.attempts), categories: parseJson(row.categories, []),
      ...(row.payload_digest ? { payloadDigest: String(row.payload_digest) } : {}), createdAt: String(row.created_at),
      status: row.status === 'RESOLVED' || row.status === 'DISMISSED' ? row.status : 'OPEN',
      ...(row.consequence ? { consequence: String(row.consequence) as UnifiedGapRecord['consequence'] } : {}),
      ...(row.owner ? { owner: String(row.owner) } : {}),
      ...(row.resolved_at ? { resolvedAt: String(row.resolved_at) } : {}),
      ...(row.resolution ? { resolution: String(row.resolution) } : {}),
    }));
  }

  /** 续期/更新有效期（M5 再验证通过后调用；只改有效期窗口，不改条目内容）。 */
  updateValidity(entry: { orgId: string; region: string; knowledgeId: string; revision: number }, validity: NonNullable<KnowledgeEntry['validity']>, at: string): void {
    this.conn.execute(
      'UPDATE knowledge_unified_entries SET valid_from=?, valid_until=?, revalidate_when=?::jsonb, updated_at=? WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
      [validity.validFrom ?? null, validity.validUntil ?? null, json(validity.revalidateWhen ?? {}), at,
        entry.orgId, entry.region, entry.knowledgeId, entry.revision],
    );
  }

  /** 某修订的负反馈计数（M5 再验证触发：连续负反馈/证伪/同条件矛盾）。 */
  countNegativeFeedback(knowledgeId: string, revision: number, tenant: TenantScope = this.tenant): number {
    const row = this.conn.query(
      "SELECT COUNT(*) AS total FROM knowledge_unified_feedback WHERE org_id=? AND region=? AND knowledge_id=? AND revision=? AND reason IN ('DISPROVEN','CONTRADICTION_SAME_CONDITION')",
      [tenant.orgId, tenant.region, knowledgeId, revision],
    )[0];
    return num(row?.total);
  }

  recordModelEvaluation(tenant: TenantScope, input: { modelId?: string; runId: string; decisionPointId: string; kind: 'SKIP_DECLARATION_UNFOUNDED'; detail?: string; createdAt: string }): number {
    this.conn.execute(
      `INSERT INTO knowledge_unified_model_evaluations(org_id,region,model_id,run_id,decision_point_id,kind,detail,created_at)
       VALUES(?,?,?,?,?,?,?,?)`,
      [tenant.orgId, tenant.region, input.modelId ?? null, input.runId, input.decisionPointId, input.kind, input.detail ?? null, input.createdAt],
    );
    const row = this.conn.query(
      'SELECT COUNT(*) AS total FROM knowledge_unified_model_evaluations WHERE org_id=? AND region=? AND run_id=?',
      [tenant.orgId, tenant.region, input.runId],
    )[0];
    return num(row?.total);
  }

  recordCorrection(tenant: TenantScope, input: { knowledgeId: string; revision: number; kind: 'USER_CORRECTION' | 'NOT_ADOPTED' | 'VALIDATION_FAILED'; runId?: string; detail?: string; createdAt: string }): number {
    this.conn.execute(
      `INSERT INTO knowledge_unified_corrections(org_id,region,knowledge_id,revision,kind,run_id,detail,created_at)
       VALUES(?,?,?,?,?,?,?,?)`,
      [tenant.orgId, tenant.region, input.knowledgeId, input.revision, input.kind, input.runId ?? null, input.detail ?? null, input.createdAt],
    );
    const row = this.conn.query(
      'SELECT COUNT(*) AS total FROM knowledge_unified_corrections WHERE org_id=? AND region=? AND knowledge_id=? AND revision=?',
      [tenant.orgId, tenant.region, input.knowledgeId, input.revision],
    )[0];
    return num(row?.total);
  }
}

export function newId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

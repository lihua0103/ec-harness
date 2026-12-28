/** 旧知识库 → 统一知识库一次性幂等迁移器（AC-18 / §4.2-E / D-02）。
 *  读取旧 `knowledge_revisions` 中每个 (租户, id) 的最新 ACTIVE 修订，按 `LEGACY_MIGRATION`
 *  转入统一库：保留来源指针与旧修订映射，不建立反向镜像（D-02），迁移条目不做自动冲突检测。
 *  幂等：统一库已存在同 id 条目时跳过；重复运行只输出对账摘要，不重复写入。 */
import type { PgKnowledgeConn } from '../pg/store/connection.js';
import type { UnifiedKnowledgeRuntime } from './runtime.js';
import { UnifiedRuntimeError, unifiedContentDigest } from './runtime.js';
import { resolveUnifiedTopic } from './topics.js';
import { asStringArray, type KnowledgeEntry, type KnowledgeType, type TenantScope } from './types.js';

export interface LegacyMigrationReport {
  tenant: TenantScope;
  scanned: number;
  migrated: Array<{ knowledgeId: string; legacyRevision: number; unifiedRevision: number }>;
  /** 内容与已迁移条目相同的旧修订：归并到既有统一条目并保留来源指针（M2）。 */
  merged: Array<{ knowledgeId: string; legacyRevision: number; intoKnowledgeId: string; intoRevision: number; sourcePointer: string }>;
  skipped: Array<{ knowledgeId: string; legacyRevision: number; reason: string }>;
  rejected: Array<{ knowledgeId: string; legacyRevision: number; categories: string[] }>;
  failed: Array<{ knowledgeId: string; legacyRevision: number; code: string }>;
  /** 旧 ACTIVE id 在统一库全部可查到（含本次迁移与已存在）时为 true。 */
  reconciled: boolean;
  unifiedActive: number;
  /** 已映射（本次迁入统一库）数。 */
  mapped: number;
  /** 已归并且保留来源数。 */
  mergedCount: number;
  /** 幂等重跑已存在数。 */
  alreadyPresent: number;
  /** 来源总数（扫描到的旧 ACTIVE 修订数）。 */
  sourceCount: number;
  /** 未解释差异数（失败项）。 */
  unexplained: number;
  /** 隔离待核实数（因范围/要素/主题未迁移的跳过项 + 卫生拒绝；幂等 ALREADY_PRESENT 不计）。 */
  quarantined: number;
  /** 分类闭合：来源数 = 已映射 + 已归并 + 隔离待核实 + 已存在 + 未解释差异，且未解释差异为 0（M2）。 */
  classificationComplete: boolean;
  /** 切换就绪：对账通过且无隔离待核实项、无失败项（M2；关键依据有未决隔离项则阻断切换）。 */
  switchReady: boolean;
}

interface LegacyRow {
  knowledgeId: string;
  legacyRevision: number;
  body: Record<string, unknown>;
  scope: string;
  projectId: string | null;
}

function legacyKnowledgeType(kind: unknown): KnowledgeType {
  if (kind === 'edc_method') return 'EDC_ADAPTATION';
  if (kind === 'project_decision') return 'BUSINESS_RULE';
  return 'METHOD';
}

function asStrings(value: unknown): string[] {
  return asStringArray(value);
}

function nonEmptyText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readLegacyRows(conn: PgKnowledgeConn, tenant: TenantScope, limit: number, includeTenantless: boolean): LegacyRow[] {
  const rows = includeTenantless
    ? conn.query(
      `SELECT DISTINCT ON (id) id, revision, body, scope, project_id FROM knowledge_revisions
       WHERE state='ACTIVE' AND ((COALESCE(org_id,'')=? AND COALESCE(region,'')=?)
         OR (COALESCE(org_id,'')='' AND COALESCE(region,'')=''))
       ORDER BY id, revision DESC LIMIT ?`,
      [tenant.orgId, tenant.region, limit],
    )
    : conn.query(
      `SELECT DISTINCT ON (id) id, revision, body, scope, project_id FROM knowledge_revisions
       WHERE state='ACTIVE' AND COALESCE(org_id,'')=? AND COALESCE(region,'')=?
       ORDER BY id, revision DESC LIMIT ?`,
      [tenant.orgId, tenant.region, limit],
    );
  const out: LegacyRow[] = [];
  for (const row of rows) {
    let body: Record<string, unknown> = {};
    try {
      const parsed = typeof row.body === 'string' ? JSON.parse(row.body) : row.body;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      body = {};
    }
    out.push({
      knowledgeId: String(row.id),
      legacyRevision: Number(row.revision),
      body,
      scope: String(row.scope ?? '').trim().toLowerCase(),
      projectId: row.project_id === null || row.project_id === undefined || String(row.project_id).trim() === ''
        ? null : String(row.project_id).trim(),
    });
  }
  return out;
}

export interface LegacyScopeApproval {
  knowledgeId: string;
  legacyRevision: number;
  /** 操作者核定的统一作用域：显式批准后旧条目不自动共享也不丢弃。 */
  scope: 'shared' | 'project';
  projectId?: string;
  approvedBy: string;
}

export function migrateLegacyKnowledge(input: {
  conn: PgKnowledgeConn;
  runtime: UnifiedKnowledgeRuntime;
  tenant: TenantScope;
  limit?: number;
  now?: () => string;
  /** 默认租户下同时纳入租户为空的受控种子（旧 importSeeds 受控种子记录）。 */
  includeTenantless?: boolean;
  /** 操作者显式批准隔离项的归属作用域；未批准的 plugin/project/未知作用域仍隔离待核实。 */
  approvals?: readonly LegacyScopeApproval[];
}): LegacyMigrationReport {
  const { conn, runtime, tenant } = input;
  const now = input.now ?? (() => new Date().toISOString());
  const limit = Number.isSafeInteger(input.limit) && (input.limit ?? 0) > 0 ? input.limit! : 5000;
  const approvalMap = new Map<string, LegacyScopeApproval>();
  for (const approval of input.approvals ?? []) {
    if (!approval || typeof approval.knowledgeId !== 'string' || !approval.knowledgeId.trim()) continue;
    if (!Number.isSafeInteger(approval.legacyRevision) || approval.legacyRevision < 1) continue;
    if (approval.scope !== 'shared' && approval.scope !== 'project') continue;
    if (approval.scope === 'project' && (typeof approval.projectId !== 'string' || !approval.projectId.trim())) continue;
    if (typeof approval.approvedBy !== 'string' || !approval.approvedBy.trim()) continue;
    approvalMap.set(`${approval.knowledgeId}@${approval.legacyRevision}`, approval);
  }
  const report: LegacyMigrationReport = {
    tenant: { ...tenant }, scanned: 0, migrated: [], merged: [], skipped: [], rejected: [], failed: [], reconciled: false, unifiedActive: 0,
    mapped: 0, mergedCount: 0, alreadyPresent: 0, sourceCount: 0, unexplained: 0,
    quarantined: 0, classificationComplete: false, switchReady: false,
  };
  const legacyRows = readLegacyRows(conn, tenant, limit, input.includeTenantless === true);
  report.scanned = legacyRows.length;
  report.sourceCount = legacyRows.length;
  // 归并基线：已迁移到统一库的旧条目按内容摘要索引；已保留的归并来源指针用于幂等重跑。
  const migratedByDigest = new Map<string, KnowledgeEntry>();
  const mergedPointers = new Set<string>();
  const mergedIds = new Set<string>();
  for (const entry of runtime.store.listActiveEntries(tenant)) {
    if (entry.trigger !== 'LEGACY_MIGRATION') continue;
    if (!migratedByDigest.has(entry.contentDigest)) migratedByDigest.set(entry.contentDigest, entry);
    for (const pointer of entry.source.mergedSources ?? []) mergedPointers.add(pointer);
  }

  for (const row of legacyRows) {
    const { knowledgeId, legacyRevision, body, scope: legacyScope, projectId: legacyProjectId } = row;
    // 幂等：统一库已存在同 id 条目（无论来自迁移还是镜像）则跳过。
    const existing = runtime.inspectEntry(knowledgeId);
    if (existing) {
      report.skipped.push({ knowledgeId, legacyRevision, reason: 'ALREADY_PRESENT' });
      continue;
    }
    const sourcePointer = `legacy:knowledge_revisions:${knowledgeId}@${legacyRevision}`;
    if (mergedPointers.has(sourcePointer)) {
      report.skipped.push({ knowledgeId, legacyRevision, reason: 'ALREADY_PRESENT' });
      continue;
    }
    // 范围守卫（M2）：范围不明不共享。旧库 project/plugin/未知作用域不得自动迁为 shared，隔离待核实；
    // 仅当操作者对具体知识标识+修订显式批准归属作用域时按批准迁移（审计来源带批准人）。
    const approval = approvalMap.get(`${knowledgeId}@${legacyRevision}`);
    let targetScope: 'shared' | 'project' = legacyScope === 'shared' || legacyScope === 'org' ? 'shared' : 'project';
    let targetProjectId: string | undefined;
    if (legacyScope === 'shared' || legacyScope === 'org') {
      if (legacyProjectId !== null) {
        if (!(approval && approval.scope === 'project' && approval.projectId === legacyProjectId)) {
          report.skipped.push({ knowledgeId, legacyRevision, reason: 'SCOPE_PROJECT_REQUIRES_REVIEW' });
          continue;
        }
        targetScope = 'project';
        targetProjectId = legacyProjectId;
      }
    } else if (legacyScope === 'project' || legacyScope === 'plugin' || approval) {
      if (!approval) {
        report.skipped.push({
          knowledgeId, legacyRevision,
          reason: legacyScope === 'project' ? 'SCOPE_PROJECT_REQUIRES_REVIEW'
            : legacyScope === 'plugin' ? 'SCOPE_PLUGIN_REQUIRES_REVIEW' : 'SCOPE_UNKNOWN',
        });
        continue;
      }
      if (approval.scope === 'shared') {
        if (legacyProjectId !== null) {
          report.skipped.push({ knowledgeId, legacyRevision, reason: 'SCOPE_PROJECT_REQUIRES_REVIEW' });
          continue;
        }
        targetScope = 'shared';
      } else {
        targetScope = 'project';
        targetProjectId = approval.projectId;
      }
    } else {
      report.skipped.push({ knowledgeId, legacyRevision, reason: 'SCOPE_UNKNOWN' });
      continue;
    }
    const pluginId = nonEmptyText(body.pluginId) || 'legacy';
    const rawTopics = asStrings(body.topics);
    const topics: string[] = [];
    for (const topic of rawTopics) {
      try {
        const resolved = resolveUnifiedTopic(topic, pluginId);
        if (!topics.includes(resolved)) topics.push(resolved);
      } catch {
        // 旧主题不在统一主题表：记录跳过原因，不臆造映射。
      }
    }
    if (topics.length === 0) {
      report.skipped.push({ knowledgeId, legacyRevision, reason: 'TOPIC_UNRESOLVED' });
      continue;
    }
    const conclusion = nonEmptyText(body.title);
    const reason = nonEmptyText(body.problemSignal) || nonEmptyText(body.cause);
    const method = nonEmptyText(body.method);
    const applicability = asStrings(body.preconditions);
    const counterexample = asStrings(body.counterexamples);
    if (!conclusion || !reason || !method || applicability.length === 0 || counterexample.length === 0) {
      report.skipped.push({ knowledgeId, legacyRevision, reason: 'INCOMPLETE_FIVE_ELEMENTS' });
      continue;
    }
    const scenarios = asStrings(body.scenarios);
    const edc = asStrings(body.edc);
    const applicabilityDimensions = {
      ...(scenarios.length > 0 ? { scenarioFamilies: scenarios } : {}),
      ...(edc.length > 0 ? { edcFamilies: edc } : {}),
    };
    const knowledgeType = legacyKnowledgeType(body.kind);
    const fiveElements = { conclusion, reason, method, applicability, counterexample };
    const digest = unifiedContentDigest({ topics, applicability: applicabilityDimensions, fiveElements, knowledgeType, scopeCategory: 'GENERAL' });
    const mergeTarget = migratedByDigest.get(digest);
    if (mergeTarget) {
      // 已归并且保留来源（M2）：内容相同的旧修订不新建条目，来源指针并入既有统一条目。
      try {
        runtime.store.appendMergedSource(mergeTarget, sourcePointer, now());
        mergedPointers.add(sourcePointer);
        mergedIds.add(knowledgeId);
        mergeTarget.source.mergedSources = [...(mergeTarget.source.mergedSources ?? []), sourcePointer];
        report.merged.push({
          knowledgeId, legacyRevision, intoKnowledgeId: mergeTarget.knowledgeId,
          intoRevision: mergeTarget.revision, sourcePointer,
        });
      } catch (error) {
        const code = error instanceof UnifiedRuntimeError ? error.code : (error instanceof Error ? error.message : 'UNKNOWN');
        report.failed.push({ knowledgeId, legacyRevision, code });
      }
      continue;
    }
    try {
      const outcome = runtime.ingestExperience({
        trigger: 'LEGACY_MIGRATION',
        originPluginId: pluginId,
        knowledgeType,
        scopeCategory: 'GENERAL',
        knowledgeId,
        topics,
        applicability: applicabilityDimensions,
        fiveElements,
        source: {
          type: 'LEGACY_MIGRATION',
          pointer: sourcePointer,
          registeredBy: approval ? `legacy-migration:approved-by:${approval.approvedBy}` : 'legacy-migration',
          registeredAt: now(),
        },
        ...(targetScope === 'project' && targetProjectId !== undefined
          ? { scope: 'project' as const, projectId: targetProjectId } : { scope: 'shared' as const }),
        detectConflicts: false,
      });
      if (outcome.status === 'INGESTED' && outcome.entry) {
        report.migrated.push({ knowledgeId, legacyRevision, unifiedRevision: outcome.entry.revision });
        if (!migratedByDigest.has(outcome.entry.contentDigest)) migratedByDigest.set(outcome.entry.contentDigest, outcome.entry);
      } else if (outcome.status === 'REJECTED') {
        report.rejected.push({ knowledgeId, legacyRevision, categories: outcome.categories ?? [] });
      }
    } catch (error) {
      const code = error instanceof UnifiedRuntimeError ? error.code : (error instanceof Error ? error.message : 'UNKNOWN');
      report.failed.push({ knowledgeId, legacyRevision, code });
    }
  }

  // 对账：每条旧 ACTIVE 记录都已在统一库可查到（含归并到既有条目），且无失败/卫生拒绝，视为对账通过。
  let missing = 0;
  for (const row of legacyRows) {
    const pointer = `legacy:knowledge_revisions:${row.knowledgeId}@${row.legacyRevision}`;
    if (mergedIds.has(row.knowledgeId) || mergedPointers.has(pointer)) continue;
    if (!runtime.inspectEntry(row.knowledgeId)) missing += 1;
  }
  report.unifiedActive = runtime.activeEntryCount();
  report.mapped = report.migrated.length;
  report.mergedCount = report.merged.length;
  report.alreadyPresent = report.skipped.filter((item) => item.reason === 'ALREADY_PRESENT').length;
  report.unexplained = report.failed.length;
  report.reconciled = missing === 0 && report.failed.length === 0 && report.rejected.length === 0;
  // 隔离待核实 = 因范围/要素/主题未迁移的跳过项 + 卫生拒绝；幂等重跑的 ALREADY_PRESENT 不算隔离。
  report.quarantined = report.skipped.filter((item) => item.reason !== 'ALREADY_PRESENT').length + report.rejected.length;
  // 来源数核对：来源总数 = 已映射 + 已归并 + 隔离待核实 + 已存在 + 未解释差异，且未解释差异为零。
  report.classificationComplete = report.mapped + report.mergedCount + report.quarantined + report.alreadyPresent + report.unexplained === report.scanned
    && report.unexplained === 0;
  // 切换就绪：分类闭合、无缺失、无隔离待核实项（M2；关键依据有未决隔离项则阻断切换）。
  report.switchReady = report.classificationComplete && missing === 0 && report.quarantined === 0;
  return report;
}

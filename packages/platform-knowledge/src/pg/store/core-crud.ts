/** 知识修订主读写：get / insert / setState / feedbackInsert / saveSnapshot。
 *
 *  从 pg-knowledge-store.ts 逐字搬移，逻辑与 SQL 未改。PG 无 FTS5 虚拟表（knowledge_fts 未转译），
 *  全文检索在此降级；标签照常写。
 */
import type { KnowledgeDraft, KnowledgeRecord, State } from '../../schema.js';
import { canonical, digest, normalizeDraft } from '../../schema.js';
import { sameApplicabilityBoundary } from '../../applicability/boundary.js';
import type { FeedbackRecord } from '../../feedback.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';
import { event } from './audit-chain.js';

const TAG_FACETS = ['scenarios', 'edc', 'topics'] as const;

function decode(row: PgRow): KnowledgeRecord {
  const body = normalizeDraft(JSON.parse(String(row.body)) as KnowledgeDraft);
  if (
    digest(body) !== row.digest ||
    body.knowledgeId !== row.id ||
    body.scope !== row.scope ||
    (body.pluginId ?? null) !== row.plugin_id ||
    (body.projectId ?? null) !== row.project_id ||
    (body.orgId ?? null) !== (row.org_id ?? null) ||
    (body.region ?? null) !== (row.region ?? null) ||
    (body.evidenceAttributes?.edcFamily ?? null) !== (row.edc_family ?? null) ||
    (body.evidenceAttributes?.phase ?? null) !== (row.phase ?? null) ||
    (body.evidenceAttributes?.studyType ?? null) !== (row.study_type ?? null)
  )
    throw new Error('KNOWLEDGE_RECORD_CHANGED');
  return {
    ...body,
    revision: Number(row.revision),
    contentDigest: String(row.digest),
    state: String(row.state) as State,
    createdAt: String(row.created_at),
  };
}

function decodeFeedback(row: PgRow): FeedbackRecord {
  return {
    feedbackId: String(row.feedback_id),
    orgId: String(row.org_id),
    region: String(row.region),
    pluginId: String(row.plugin_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    kind: String(row.kind) as FeedbackRecord['kind'],
    ...(row.run_id !== null ? { runId: String(row.run_id) } : {}),
    ...(row.correction_code !== null ? { correctionCode: String(row.correction_code) as FeedbackRecord['correctionCode'] } : {}),
    recordedBy: String(row.recorded_by),
    recordedAt: String(row.recorded_at),
  };
}

export function get(
  conn: PgKnowledgeConn,
  id: string,
  revision?: number,
  namespace?: { orgId: string; region: string },
): KnowledgeRecord | undefined {
  // v21（STG-08）：命名空间过滤下推进 SQL——同名同修订跨租户各自成行后，LIMIT 1 不得跨命名空间截流
  //   （否则另一租户的行会被先取走、过滤后误判不存在）。逐字段下推（与 listByStates 同口径）：
  //   第三参整体缺省或某字段未提供（service.get 恒传对象，无租户上下文时字段为 undefined）时
  //   该字段不加过滤，保持旧读口径（跨租户取最新）。
  const orgClause = namespace?.orgId !== undefined ? " AND COALESCE(org_id,'')=?" : '';
  const regionClause = namespace?.region !== undefined ? " AND COALESCE(region,'')=?" : '';
  const namespaceArgs = [
    ...(namespace?.orgId !== undefined ? [namespace.orgId] : []),
    ...(namespace?.region !== undefined ? [namespace.region] : []),
  ];
  const rows = revision === undefined
    ? conn.query(
        `SELECT * FROM knowledge_revisions WHERE id=?${orgClause}${regionClause} ORDER BY revision DESC LIMIT 1`,
        [id, ...namespaceArgs],
      )
    : conn.query(
        `SELECT * FROM knowledge_revisions WHERE id=? AND revision=?${orgClause}${regionClause}`,
        [id, revision, ...namespaceArgs],
      );
  // 命名空间口径与 supersedeActive 一致（NULL 租户按 '' 比较）；未提供的字段不参与过滤。
  const row = rows.filter((candidate) =>
    (namespace?.orgId === undefined || String(candidate.org_id ?? '') === namespace.orgId)
    && (namespace?.region === undefined || String(candidate.region ?? '') === namespace.region),
  )[0];
  return row ? decode(row) : undefined;
}

export interface ReviewPage {
  pluginId?: string;
  projectId?: string;
  after?: Pick<KnowledgeRecord, 'knowledgeId' | 'revision'>;
}

/** 审核分页使用严格租户、ID 升序和修订降序。无分页参数时保留旧清单的租户口径。 */
export function listByStates(
  conn: PgKnowledgeConn,
  states: readonly State[],
  tenant?: { orgId?: string; region?: string },
  limit = 500,
  page?: ReviewPage,
): KnowledgeRecord[] {
  const stateList = [...new Set(states)];
  if (stateList.length === 0) return [];
  const clauses: string[] = [];
  const args: unknown[] = [...stateList];
  if (page) {
    const orgId = tenant?.orgId ?? '';
    const region = tenant?.region ?? '';
    clauses.push("AND COALESCE(r.org_id,'')=? AND COALESCE(r.region,'')=?");
    args.push(orgId, region);
    if (page.pluginId !== undefined) {
      clauses.push('AND r.plugin_id=?');
      args.push(page.pluginId);
    }
    if (page.projectId !== undefined) {
      // 去项目化的临床正文按来源个案入选。业务层仍须核对来源绑定和独立复核权。
      clauses.push(`AND (r.project_id=? OR r.id IN (
        SELECT c.proposal::jsonb ->> 'knowledgeId' FROM learning_cases c
        WHERE c.org_id=? AND c.region=? AND c.project_id=? AND c.proposal IS NOT NULL))`);
      args.push(page.projectId, orgId, region, page.projectId);
    }
    if (page.after) {
      clauses.push('AND (r.id COLLATE "C" > ? OR (r.id=? AND r.revision<?))');
      args.push(page.after.knowledgeId, page.after.knowledgeId, page.after.revision);
    }
  } else {
    if (tenant?.orgId !== undefined) {
      clauses.push("AND (r.org_id=? OR r.org_id IS NULL OR r.org_id='')");
      args.push(tenant.orgId);
    }
    if (tenant?.region !== undefined) {
      clauses.push("AND (r.region=? OR r.region IS NULL OR r.region='')");
      args.push(tenant.region);
    }
  }
  args.push(limit);
  return conn
    .query(
      `SELECT r.* FROM knowledge_revisions r WHERE r.state IN (${stateList.map(() => '?').join(',')})
      ${clauses.join(' ')} ORDER BY r.id${page ? ' COLLATE "C"' : ''},r.revision DESC LIMIT ?`,
      args,
    )
    .map(decode);
}

/** 反馈清单（store.ts feedbackList 同契约）：按 recorded_at DESC,feedback_id DESC 分页，带总数。 */
export function feedbackList(
  conn: PgKnowledgeConn,
  knowledgeId: string,
  options: { revision?: number; offset?: number; limit?: number } = {},
): { items: FeedbackRecord[]; total: number } {
  const { revision, offset = 0, limit = 50 } = options;
  const total = Number(
    (revision === undefined
      ? conn.query('SELECT COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=?', [knowledgeId])[0]?.total ?? 0
      : conn.query('SELECT COUNT(*) AS total FROM knowledge_feedback WHERE knowledge_id=? AND revision=?', [knowledgeId, revision])[0]?.total ?? 0),
  );
  const rows = revision === undefined
    ? conn.query('SELECT * FROM knowledge_feedback WHERE knowledge_id=? ORDER BY recorded_at DESC, feedback_id DESC LIMIT ? OFFSET ?', [knowledgeId, limit, offset])
    : conn.query('SELECT * FROM knowledge_feedback WHERE knowledge_id=? AND revision=? ORDER BY recorded_at DESC, feedback_id DESC LIMIT ? OFFSET ?', [knowledgeId, revision, limit, offset]);
  return { items: rows.map((row) => decodeFeedback(row)), total };
}

export function insert(conn: PgKnowledgeConn, value: KnowledgeDraft, expectedRevision: number): KnowledgeRecord {
  const body = normalizeDraft(value);
  // v21/STG-08 读口径（PG 迁移前旧 SQLite 口）：「既有修订」按租户命名空间取，跨租户同名 ID
  // 各自成行、互不命中；归属不明（NULL/''）的旧行不猜测归属，只在同命名空间口径下参与比较。
  const namespace = { orgId: body.orgId ?? '', region: body.region ?? '' };
  const previous = get(conn, body.knowledgeId, undefined, namespace);
  if (previous?.orgId !== undefined && body.orgId !== undefined && previous.orgId !== body.orgId)
    throw new Error('KNOWLEDGE_TENANT_CONFLICT');
  if ((previous?.revision ?? 0) !== expectedRevision) throw new Error('KNOWLEDGE_REVISION_STALE');
  if (
    previous &&
    (previous.scope !== body.scope || previous.pluginId !== body.pluginId || previous.projectId !== body.projectId ||
      previous.orgId !== body.orgId || previous.region !== body.region)
  )
    throw new Error('KNOWLEDGE_PROMOTION_REQUIRES_NEW_ID');
  // KNW-27（与 PG 迁移前旧 SQLite 口同款）：同一方法同 ID 更新只能建新修订；适用边界（appliesTo）
  // 不同必须另建变体/新 ID，不得用同一 ID 的新修订覆盖原适用面（比较口径见 applicability/boundary.ts）。
  if (previous && !sameApplicabilityBoundary(previous, body)) throw new Error('KNOWLEDGE_VARIANT_REQUIRES_NEW_ID');
  const hash = digest(body);
  if (previous?.contentDigest === hash) return previous;
  const revision = expectedRevision + 1;
  const createdAt = new Date().toISOString();
  conn.execute(
    "INSERT INTO knowledge_revisions(id,revision,digest,state,scope,plugin_id,project_id,body,created_at,org_id,region,edc_family,phase,study_type) VALUES(?,?,?,'CANDIDATE',?,?,?,?,?,?,?,?,?,?)",
    [
      body.knowledgeId, revision, hash, body.scope, body.pluginId ?? null, body.projectId ?? null,
      canonical(body), createdAt, body.orgId ?? null, body.region ?? null,
      body.evidenceAttributes?.edcFamily ?? null, body.evidenceAttributes?.phase ?? null,
      body.evidenceAttributes?.studyType ?? null,
    ],
  );
  // PG 无 FTS5 虚拟表（knowledge_fts 未转译），全文检索在此降级；标签照常写。
  // v19（STG-08）：标签行带租户键，主键前置 org_id。
  for (const facet of TAG_FACETS)
    for (const value of body[facet])
      conn.execute('INSERT INTO knowledge_tags(org_id,region,id,revision,facet,value) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING', [
        body.orgId ?? 'default', body.region ?? 'default', body.knowledgeId, revision, facet, value,
      ]);
  event(conn, conn.anchorState, body.knowledgeId, revision, 'CANDIDATE_CAPTURED', { contentDigest: hash }, namespace);
  return { ...body, revision, contentDigest: hash, state: 'CANDIDATE', createdAt };
}

type Namespace = { orgId: string; region: string };

/** Legacy unscoped writers must never choose an arbitrary tenant for a shared id. */
function writeNamespace(conn: PgKnowledgeConn, id: string, revision: number, namespace?: Namespace): Namespace {
  if (namespace) return namespace;
  const rows = conn.query('SELECT org_id,region FROM knowledge_revisions WHERE id=? AND revision=? LIMIT 2', [id, revision]);
  if (rows.length !== 1) throw new Error('KNOWLEDGE_NOT_FOUND');
  return { orgId: String(rows[0].org_id ?? ''), region: String(rows[0].region ?? '') };
}

export function setState(conn: PgKnowledgeConn, id: string, revision: number, state: State, details: unknown, namespace?: Namespace): void {
  const tenant = writeNamespace(conn, id, revision, namespace);
  const record = get(conn, id, revision, tenant);
  if (!record) throw new Error('KNOWLEDGE_NOT_FOUND');
  const updated = conn.execute(
    "UPDATE knowledge_revisions SET state=? WHERE id=? AND revision=? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? AND state=?",
    [state, id, revision, tenant.orgId, tenant.region, record.state],
  );
  if (updated !== 1) throw new Error('KNOWLEDGE_REVISION_STALE');
  event(conn, conn.anchorState, id, revision, state, details, tenant);
}

/** 只替代同一租户的旧 ACTIVE，且仅关闭同一租户的旧修订再验证。 */
export function supersedeActive(conn: PgKnowledgeConn, id: string, exceptRevision: number, namespace?: Namespace): void {
  const { orgId, region } = writeNamespace(conn, id, exceptRevision, namespace);
  const activeRevisions = conn
    .query(
      "SELECT revision FROM knowledge_revisions WHERE id=? AND state='ACTIVE' AND revision<>? AND COALESCE(org_id,'')=? AND COALESCE(region,'')=? ORDER BY revision",
      [id, exceptRevision, orgId, region],
    )
    .map((row) => Number(row.revision));
  for (const revision of activeRevisions) setState(conn, id, revision, 'SUPERSEDED', { replacement: exceptRevision }, { orgId, region });
  conn.execute(
    "UPDATE knowledge_revalidation_requests SET state='DONE', closed_at=? WHERE knowledge_id=? AND state='OPEN' AND revision<? AND org_id=? AND region=?",
    [new Date().toISOString(), id, exceptRevision, orgId, region],
  );
}

/** 反馈账本幂等写入；重复 (tenant,plugin,目标,kind,run,记录者) 返回原行。 */
export function feedbackInsert(conn: PgKnowledgeConn, value: FeedbackRecord): { record: FeedbackRecord; duplicate: boolean } {
  const changes = conn.execute(
    'INSERT INTO knowledge_feedback(feedback_id,org_id,region,plugin_id,knowledge_id,revision,kind,run_id,correction_code,recorded_by,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
    [
      value.feedbackId, value.orgId, value.region, value.pluginId, value.knowledgeId, value.revision, value.kind,
      value.runId ?? null, value.correctionCode ?? null, value.recordedBy, value.recordedAt,
    ],
  );
  if (changes === 1) return { record: value, duplicate: false };
  const row = conn.query(
    "SELECT * FROM knowledge_feedback WHERE org_id=? AND region=? AND plugin_id=? AND knowledge_id=? AND revision=? AND kind=? AND COALESCE(run_id,'')=? AND recorded_by=?",
    [value.orgId, value.region, value.pluginId, value.knowledgeId, value.revision, value.kind, value.runId ?? '', value.recordedBy],
  )[0];
  if (!row) throw new Error('KNOWLEDGE_FEEDBACK_CONFLICT');
  return { record: decodeFeedback(row), duplicate: true };
}

export function saveSnapshot(conn: PgKnowledgeConn, id: string, body: unknown): void {
  const json = canonical(body);
  // 并发写者同键（remediation-binding 的 fork 夹具）会撞 knowledge_snapshots_pkey：插入统一走
  // ON CONFLICT DO NOTHING，撞键后重读定夺——同键同体幂等返回，同键异体才判不可变。
  const inserted = conn.execute('INSERT INTO knowledge_snapshots(id,body) VALUES(?,?) ON CONFLICT(id) DO NOTHING', [id, json]);
  if (inserted > 0) return;
  const row = conn.query('SELECT body FROM knowledge_snapshots WHERE id=?', [id])[0];
  if (!row) throw new Error('KNOWLEDGE_SNAPSHOT_UNWRITABLE');
  if (String(row.body) !== json) throw new Error('KNOWLEDGE_SNAPSHOT_IMMUTABLE');
}

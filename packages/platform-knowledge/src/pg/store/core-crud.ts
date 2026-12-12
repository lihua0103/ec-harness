/** 知识修订主读写：get / insert / setState / feedbackInsert / saveSnapshot。
 *
 *  从 pg-knowledge-store.ts 逐字搬移，逻辑与 SQL 未改。PG 无 FTS5 虚拟表（knowledge_fts 未转译），
 *  全文检索在此降级；标签照常写。
 */
import type { KnowledgeDraft, KnowledgeRecord, State } from '../../schema.js';
import { canonical, digest, normalizeDraft } from '../../schema.js';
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

export function get(conn: PgKnowledgeConn, id: string, revision?: number): KnowledgeRecord | undefined {
  const row = revision === undefined
    ? conn.query('SELECT * FROM knowledge_revisions WHERE id=? ORDER BY revision DESC LIMIT 1', [id])[0]
    : conn.query('SELECT * FROM knowledge_revisions WHERE id=? AND revision=?', [id, revision])[0];
  return row ? decode(row) : undefined;
}

export function insert(conn: PgKnowledgeConn, value: KnowledgeDraft, expectedRevision: number): KnowledgeRecord {
  const body = normalizeDraft(value);
  const previous = get(conn, body.knowledgeId);
  if (previous?.orgId !== undefined && body.orgId !== undefined && previous.orgId !== body.orgId)
    throw new Error('KNOWLEDGE_TENANT_CONFLICT');
  if ((previous?.revision ?? 0) !== expectedRevision) throw new Error('KNOWLEDGE_REVISION_STALE');
  if (
    previous &&
    (previous.scope !== body.scope || previous.pluginId !== body.pluginId || previous.projectId !== body.projectId ||
      previous.orgId !== body.orgId || previous.region !== body.region)
  )
    throw new Error('KNOWLEDGE_PROMOTION_REQUIRES_NEW_ID');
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
  event(conn, body.knowledgeId, revision, 'CANDIDATE_CAPTURED', { contentDigest: hash });
  return { ...body, revision, contentDigest: hash, state: 'CANDIDATE', createdAt };
}

export function setState(conn: PgKnowledgeConn, id: string, revision: number, state: State, details: unknown): void {
  const record = get(conn, id, revision);
  if (!record) throw new Error('KNOWLEDGE_NOT_FOUND');
  conn.execute('UPDATE knowledge_revisions SET state=? WHERE id=? AND revision=?', [state, id, revision]);
  event(conn, id, revision, state, details);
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
  const previous = conn.query('SELECT body FROM knowledge_snapshots WHERE id=?', [id])[0];
  if (previous && String(previous.body) !== json) throw new Error('KNOWLEDGE_SNAPSHOT_IMMUTABLE');
  if (!previous) conn.execute('INSERT INTO knowledge_snapshots(id,body) VALUES(?,?)', [id, json]);
}

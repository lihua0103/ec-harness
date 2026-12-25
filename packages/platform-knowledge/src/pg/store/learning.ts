/** 学习个案域：learningCaseGet / learningCaseUpdateStatus / learningCaseProjectStats / learningProposalGet / learningProposalInsert。
 *
 *  从 store.ts 的同名方法搬移（store.ts:2657-2753），SQL 未改语义；PG 侧差异只有
 *  COUNT/SUM 返回字符串（Number 归一）、`project_id IS ?` 改为显式 NULL 比较。
 *  source_event/proposal 列保持 TEXT 原字节，读时 JSON.parse（ADR-0007 D7）。
 */
import type { LearningCaseProposal, LearningCaseRecord, LearningCaseStatus } from '../../learning.js';
import { canonical, digest } from '../../schema.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

function decodeCase(row: PgRow): LearningCaseRecord {
  return {
    caseId: String(row.case_id),
    orgId: String(row.org_id),
    region: String(row.region),
    pluginId: String(row.plugin_id),
    ...(row.project_id === null || row.project_id === undefined ? {} : { projectId: String(row.project_id) }),
    sourceEvent: JSON.parse(String(row.source_event)) as LearningCaseRecord['sourceEvent'],
    hypothesisKey: String(row.hypothesis_key),
    ...(row.category === null || row.category === undefined ? {} : { category: String(row.category) }),
    status: String(row.status) as LearningCaseStatus,
    ...(row.proposal === null ? {} : { proposal: JSON.parse(String(row.proposal)) as LearningCaseProposal }),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function learningCaseGet(conn: PgKnowledgeConn, caseId: string): LearningCaseRecord | undefined {
  const row = conn.query('SELECT * FROM learning_cases WHERE case_id=?', [caseId])[0];
  return row ? decodeCase(row) : undefined;
}

/** 开案写入（store.ts learningCaseInsert 同契约）：(org,region,plugin,event,hypothesisKey) 唯一索引
 *  兜底并发打开，冲突由调用方（learning-cases.learningCaseOpen）捕获后复读已有个案。 */
export function learningCaseInsert(conn: PgKnowledgeConn, record: LearningCaseRecord): void {
  // v22 岗位维度：从来源事件临床段冗余可查列（可空；非临床个案保持 NULL，旧行为不变）。
  const clinical = record.sourceEvent.semantics?.clinical;
  conn.execute(
    'INSERT INTO learning_cases(case_id,org_id,region,plugin_id,project_id,event_id,source_event,hypothesis_key,category,status,proposal,created_at,updated_at,role_id,scenario,role_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      record.caseId, record.orgId, record.region, record.pluginId, record.projectId ?? null,
      record.sourceEvent.eventId, canonical(record.sourceEvent), record.hypothesisKey, record.category ?? null,
      record.status, record.proposal ? canonical(record.proposal) : null, record.createdAt, record.updatedAt,
      clinical?.roleId ?? null, clinical?.scenario ?? null, clinical?.roleVersion ?? null,
    ],
  );
}

/** 按来源事件键查个案（store.ts learningCaseByEventKey 同契约）：开案幂等与并发竞争的读回入口。 */
export function learningCaseByEventKey(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  pluginId: string,
  eventId: string,
  hypothesisKey: string,
): LearningCaseRecord | undefined {
  const row = conn.query(
    'SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND event_id=? AND hypothesis_key=?',
    [tenant.orgId ?? '', tenant.region ?? '', pluginId, eventId, hypothesisKey],
  )[0];
  return row ? decodeCase(row) : undefined;
}

/** 审核按租户和完整 JSON 字段反查，避免同名知识串案。重复来源不能任选一条作裁决。 */
export function learningCaseByKnowledgeId(
  conn: PgKnowledgeConn, knowledgeId: string, tenant?: { orgId: string; region: string },
): LearningCaseRecord | undefined {
  const rows = conn.query(
    "SELECT * FROM learning_cases WHERE proposal IS NOT NULL AND (proposal::jsonb ->> 'knowledgeId')=?" +
      (tenant ? ' AND org_id=? AND region=?' : '') + ' LIMIT 2',
    tenant ? [knowledgeId, tenant.orgId, tenant.region] : [knowledgeId],
  );
  if (rows.length > 1) throw new Error('KNOWLEDGE_REVIEW_NOT_ALLOWED');
  return rows[0] ? decodeCase(rows[0]) : undefined;
}

/** EL13S3C2A 纠错事件精确唯一读端：受信上下文 org/region/plugin 全等 + 规范事件号
 *  `revision:<runId>:correction:<correctionId>` 精确匹配（与 parseLearningCaseSourceEvent 的
 *  临床事件号约束同构，禁前缀猜测），不带 hypothesisKey。同事件多假设（不同 hypothesis_key）
 *  LIMIT 2 显式歧义拒绝（仿 learningCaseByKnowledgeId）；解码后复核真实锚点（sourceEvent.eventId
 *  与事件号同键），坏行/错域不退化为普通个案，错误原样上抛。 */
export function learningCaseByCorrectionEvent(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  pluginId: string,
  runId: string,
  correctionId: string,
): LearningCaseRecord | undefined {
  if (typeof runId !== 'string' || !runId.trim() || runId.length > 160) throw new Error('LEARNING_RUN_ID_INVALID');
  if (typeof correctionId !== 'string' || !correctionId.trim() || correctionId.length > 200 || /[\s\\/]/.test(correctionId))
    throw new Error('LEARNING_CORRECTION_ID_INVALID');
  // 去掉固定前缀的拼合串只容许一处分隔符；内部/交界重叠造成多处切分时，查询前即显式拒绝。
  const body = `${runId}:correction:${correctionId}`;
  const separator = ':correction:';
  if (body.indexOf(separator) !== body.lastIndexOf(separator))
    throw new Error('LEARNING_CASE_EVENT_AMBIGUOUS');
  const eventId = `revision:${body}`;
  const rows = conn.query(
    'SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND event_id=? LIMIT 2',
    [tenant.orgId ?? '', tenant.region ?? '', pluginId, eventId],
  );
  if (rows.length > 1) throw new Error('LEARNING_CASE_EVENT_AMBIGUOUS');
  const row = rows[0];
  if (!row) return undefined;
  const record = decodeCase(row);
  if (record.sourceEvent.eventId !== eventId) throw new Error('LEARNING_CASE_EVENT_ROW_INVALID');
  return record;
}

/** 推进个案状态（自带事务，可被外层事务嵌套为 SAVEPOINT）；未给 proposal 时保留原提案。 */
export function learningCaseUpdateStatus(
  conn: PgKnowledgeConn,
  caseId: string,
  status: LearningCaseStatus,
  proposal?: LearningCaseProposal,
  decision?: import('../../learning.js').LearningDisposition,
): LearningCaseRecord {
  return conn.transaction(() => {
    const existing = learningCaseGet(conn, caseId);
    if (!existing) throw new Error('LEARNING_CASE_NOT_FOUND');
    // 防止处置操作回写已经提案的个案，或两条提案同时覆盖同一个案。
    if (existing.status === 'PROPOSED') throw new Error('LEARNING_CASE_ALREADY_PROPOSED');
    if (status === 'PROPOSED' && (existing.status !== 'PENDING' || !proposal))
      throw new Error('LEARNING_CASE_NOT_OPEN');
    if (decision && decision.expectedUpdatedAt !== existing.updatedAt) throw new Error('LEARNING_CASE_STALE');
    // 同一毫秒的先后处置也必须有不同的版本，避免状态往返后旧请求再次满足 CAS。
    const previous = Date.parse(existing.updatedAt);
    const now = new Date(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0)).toISOString();
    const affected = conn.execute('UPDATE learning_cases SET status=?, proposal=?, updated_at=? WHERE case_id=? AND status=? AND updated_at=?', [
      status,
      proposal ? canonical(proposal) : existing.proposal ? canonical(existing.proposal) : null,
      now,
      caseId,
      existing.status,
      existing.updatedAt,
    ]);
    if (affected !== 1) throw new Error('LEARNING_CASE_STALE');
    if (status !== 'PROPOSED') {
      if (!decision || !decision.actorId.trim() ||
          ((status === 'CONFLICT' || existing.status === 'CONFLICT' || status === 'PENDING') && !decision.reason?.trim()))
        throw new Error('LEARNING_DISPOSITION_INVALID');
      const code = status === 'CONFLICT' ? 'CONFLICT_REPORTED' :
        existing.status === 'CONFLICT' ? 'CONFLICT_RESOLVED' : status === 'PENDING' ? 'REOPENED' : 'NOT_REUSABLE';
      const count = conn.execute(
        'INSERT INTO learning_case_decisions(decision_id,org_id,region,plugin_id,project_id,case_id,previous_status,next_status,' +
        'expected_updated_at,decided_at,actor_id,actor_kind,source_digest,reason_code,decision_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [digest([caseId, existing.updatedAt]), existing.orgId, existing.region, existing.pluginId, existing.projectId ?? null,
         caseId, existing.status, status, existing.updatedAt, now, decision.actorId, decision.actorKind,
         digest(existing.sourceEvent), code, decision.reason ?? null],
      );
      if (count !== 1) throw new Error('LEARNING_DECISION_NOT_RECORDED');
    }
    return learningCaseGet(conn, caseId)!;
  });
}

/** 按项目聚合个案数（只回标识与计数，不回个案正文）；projectId 存在时只聚合该项目。 */
export function learningCaseProjectStats(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  pluginId: string,
  status?: LearningCaseStatus,
  projectId?: string,
): Array<{ projectId: string; total: number; pending: number }> {
  const projectClause = projectId !== undefined ? ' AND project_id=?' : '';
  const projectArgs = projectId !== undefined ? [projectId] : [];
  const rows = status
    ? conn.query(
        `SELECT project_id, COUNT(*) AS total,
                SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END) AS pending
         FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND status=? AND project_id IS NOT NULL${projectClause}
         GROUP BY project_id ORDER BY project_id`,
        [tenant.orgId ?? '', tenant.region ?? '', pluginId, status, ...projectArgs],
      )
    : conn.query(
        `SELECT project_id, COUNT(*) AS total,
                SUM(CASE WHEN status='PENDING' THEN 1 ELSE 0 END) AS pending
         FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND project_id IS NOT NULL${projectClause}
         GROUP BY project_id ORDER BY project_id`,
        [tenant.orgId ?? '', tenant.region ?? '', pluginId, ...projectArgs],
      );
  return rows.map((row) => ({
    projectId: String(row.project_id),
    total: Number(row.total),
    pending: Number(row.pending),
  }));
}

/** 个案清单（store.ts learningCasesList 同契约）：org/region/plugin 精确 + project_id IS NOT DISTINCT FROM ?
 *  （缺席=只匹配无项目个案，绝不是全项目通配）；可选 status；scope 过滤先于 LIMIT，
 *  排序 created_at DESC、同秒按 case_id；limit 同一钳制公式（缺省 50，[1,200]）。 */
export function learningCasesList(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string; projectId?: string },
  pluginId: string,
  options: { status?: LearningCaseStatus; limit?: number } = {},
): LearningCaseRecord[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const rows = options.status
    ? conn.query(
        'SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND project_id IS NOT DISTINCT FROM ? AND status=? ORDER BY created_at DESC, case_id LIMIT ?',
        [tenant.orgId ?? '', tenant.region ?? '', pluginId, tenant.projectId ?? null, options.status, limit],
      )
    : conn.query(
        'SELECT * FROM learning_cases WHERE org_id=? AND region=? AND plugin_id=? AND project_id IS NOT DISTINCT FROM ? ORDER BY created_at DESC, case_id LIMIT ?',
        [tenant.orgId ?? '', tenant.region ?? '', pluginId, tenant.projectId ?? null, limit],
      );
  return rows.map(decodeCase);
}

/** 按开案运行读回学习个案（事件前缀 learning-fresh:<runId>:）；status/projectId 未给时不限制。
 *  排序与 200 行上限沿用 learningCasesList；行映射复用 decodeCase。 */
export function learningCasesByRun(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  pluginId: string,
  runId: string,
  options: { status?: LearningCaseStatus; projectId?: string } = {},
): LearningCaseRecord[] {
  if (typeof runId !== 'string' || !runId.trim()) throw new Error('LEARNING_RUN_ID_INVALID');
  const clauses = ['org_id=?', 'region=?', 'plugin_id=?', 'starts_with(event_id, ?)'];
  const args: Array<string | number> = [tenant.orgId ?? '', tenant.region ?? '', pluginId, `learning-fresh:${runId}:`];
  if (options.projectId !== undefined) {
    clauses.push('project_id=?');
    args.push(options.projectId);
  }
  if (options.status !== undefined) {
    clauses.push('status=?');
    args.push(options.status);
  }
  const rows = conn.query(
    `SELECT * FROM learning_cases WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, case_id LIMIT 200`,
    args,
  );
  return rows.map(decodeCase);
}

// ---------- L3 提案幂等台账：同幂等键同内容返回原回执，不同内容冲突 ----------
/** 读回提案回执（store.ts learningProposalGet 同契约）：缺行返回 undefined；
 *  revision 列 PG 为 BIGINT（驱动回读字符串），Number 归一与其他域一致。 */
export function learningProposalGet(
  conn: PgKnowledgeConn,
  tenant: { orgId?: string; region?: string },
  idempotencyKey: string,
): { caseId: string; knowledgeId: string; revision: number; contentDigest: string; draftDigest: string } | undefined {
  const row = conn.query(
    'SELECT * FROM learning_proposals WHERE org_id=? AND region=? AND idempotency_key=?',
    [tenant.orgId ?? '', tenant.region ?? '', idempotencyKey],
  )[0];
  if (!row) return undefined;
  return {
    caseId: String(row.case_id),
    knowledgeId: String(row.knowledge_id),
    revision: Number(row.revision),
    contentDigest: String(row.content_digest),
    draftDigest: String(row.draft_digest),
  };
}

/** 提案回执落账（store.ts learningProposalInsert 同契约）：主键 (org,region,idempotency_key)
 *  兜底并发，同键重复写按唯一约束抛错（与 SQLite 口一致，不用最后写入覆盖）。 */
export function learningProposalInsert(
  conn: PgKnowledgeConn,
  input: {
    orgId?: string; region?: string; idempotencyKey: string; caseId: string; knowledgeId: string;
    revision: number; contentDigest: string; draftDigest: string;
    roleId?: string; scenario?: string; roleVersion?: string;
  },
): void {
  conn.execute(
    'INSERT INTO learning_proposals(org_id,region,idempotency_key,case_id,knowledge_id,revision,content_digest,draft_digest,created_at,role_id,scenario,role_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      input.orgId ?? '', input.region ?? '', input.idempotencyKey, input.caseId,
      input.knowledgeId, input.revision, input.contentDigest, input.draftDigest, new Date().toISOString(),
      input.roleId ?? null, input.scenario ?? null, input.roleVersion ?? null,
    ],
  );
}

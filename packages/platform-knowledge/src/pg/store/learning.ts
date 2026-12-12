/** 学习个案域：learningCaseGet / learningCaseUpdateStatus / learningCaseProjectStats。
 *
 *  从 store.ts 的同名方法搬移（store.ts:2657-2753），SQL 未改语义；PG 侧差异只有
 *  COUNT/SUM 返回字符串（Number 归一）、`project_id IS ?` 改为显式 NULL 比较。
 *  source_event/proposal 列保持 TEXT 原字节，读时 JSON.parse（ADR-0007 D7）。
 */
import type { LearningCaseProposal, LearningCaseRecord, LearningCaseStatus } from '../../learning.js';
import { canonical } from '../../schema.js';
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

/** 推进个案状态（自带事务，可被外层事务嵌套为 SAVEPOINT）；未给 proposal 时保留原提案。 */
export function learningCaseUpdateStatus(
  conn: PgKnowledgeConn,
  caseId: string,
  status: LearningCaseStatus,
  proposal?: LearningCaseProposal,
): LearningCaseRecord {
  return conn.transaction(() => {
    const existing = learningCaseGet(conn, caseId);
    if (!existing) throw new Error('LEARNING_CASE_NOT_FOUND');
    conn.execute('UPDATE learning_cases SET status=?, proposal=?, updated_at=? WHERE case_id=?', [
      status,
      proposal ? canonical(proposal) : existing.proposal ? canonical(existing.proposal) : null,
      new Date().toISOString(),
      caseId,
    ]);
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

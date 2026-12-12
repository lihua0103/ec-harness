/** 运行用量账：runUsageUpsert / runUsageFor / runRuleUsageUpsert / runRuleUsageFor。
 *
 *  从 store.ts 的同名方法搬移（store.ts:2108-2171），SQL 未改语义：两条账都按主键
 *  `ON CONFLICT ... DO UPDATE` 幂等覆盖；聚合按 outcome 分组，COUNT 返回字符串用 Number 归一，
 *  failureRate = failed/runs（无运行时为 null）。
 */
import type { PgKnowledgeConn } from './connection.js';
import type { RunRuleUsageRow, RunUsageRow, RunUsageSummary } from '../../store.js';

/** 运行→知识版本的聚合使用账写入（幂等：同 run×目标 重复写只更新结局与时刻）。 */
export function runUsageUpsert(conn: PgKnowledgeConn, rows: ReadonlyArray<RunUsageRow>): void {
  for (const row of rows) {
    conn.execute(
      'INSERT INTO knowledge_run_usage(run_id,knowledge_id,revision,outcome,recorded_at) VALUES(?,?,?,?,?) ' +
        'ON CONFLICT(run_id,knowledge_id,revision) DO UPDATE SET outcome=excluded.outcome, recorded_at=excluded.recorded_at',
      [row.runId, row.knowledgeId, row.revision, row.outcome, row.recordedAt],
    );
  }
}

export function runUsageFor(conn: PgKnowledgeConn, knowledgeId: string, revision: number): RunUsageSummary {
  const counts: RunUsageSummary = { runs: 0, succeeded: 0, failed: 0, cancelled: 0, unknown: 0, failureRate: null };
  for (const item of conn.query('SELECT outcome, COUNT(*) AS total FROM knowledge_run_usage WHERE knowledge_id=? AND revision=? GROUP BY outcome', [
    knowledgeId, revision,
  ])) {
    const total = Number(item.total);
    counts.runs += total;
    if (item.outcome === 'SUCCEEDED') counts.succeeded = total;
    else if (item.outcome === 'FAILED') counts.failed = total;
    else if (item.outcome === 'CANCELLED') counts.cancelled = total;
    else if (item.outcome === 'UNKNOWN') counts.unknown = total;
  }
  counts.failureRate = counts.runs > 0 ? counts.failed / counts.runs : null;
  return counts;
}

/** KT-3：规则级采用账写入（幂等：同一 run×rule×目标 重复写只更新矩阵/产物 locator 与时刻）。 */
export function runRuleUsageUpsert(conn: PgKnowledgeConn, rows: ReadonlyArray<RunRuleUsageRow>): void {
  for (const row of rows) {
    conn.execute(
      'INSERT INTO knowledge_run_rule_usage(run_id,rule_id,matrix_digest,artifact_sha256,page,row_key,knowledge_id,revision,content_digest,recorded_at) ' +
        'VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,rule_id,knowledge_id,revision) DO UPDATE SET ' +
        'matrix_digest=excluded.matrix_digest, artifact_sha256=excluded.artifact_sha256, page=excluded.page, ' +
        'row_key=excluded.row_key, content_digest=excluded.content_digest, recorded_at=excluded.recorded_at',
      [
        row.runId, row.ruleId, row.matrixDigest, row.artifactSha256, row.page, row.rowKey,
        row.knowledgeId, row.revision, row.contentDigest, row.recordedAt,
      ],
    );
  }
}

/** KT-3：某 Run 的规则级采用账（按 rule_id,knowledge_id,revision 升序）。 */
export function runRuleUsageFor(conn: PgKnowledgeConn, runId: string): RunRuleUsageRow[] {
  return conn
    .query(
      'SELECT run_id,rule_id,matrix_digest,artifact_sha256,page,row_key,knowledge_id,revision,content_digest,recorded_at ' +
        'FROM knowledge_run_rule_usage WHERE run_id=? ORDER BY rule_id,knowledge_id,revision',
      [runId],
    )
    .map((row) => ({
      runId: String(row.run_id),
      ruleId: String(row.rule_id),
      matrixDigest: String(row.matrix_digest),
      artifactSha256: row.artifact_sha256 === null ? null : String(row.artifact_sha256),
      page: row.page === null ? null : String(row.page),
      rowKey: row.row_key === null ? null : String(row.row_key),
      knowledgeId: String(row.knowledge_id),
      revision: Number(row.revision),
      contentDigest: String(row.content_digest),
      recordedAt: String(row.recorded_at),
    }));
}

/** KNW-30：分诊决定持久化（UPSERT 登记/按个案读回）的 PG 版。
 *
 *  与 SQLite 口 store.ts:3682 triageDecisionUpsert / :3715 triageDecisionGet 同语义：
 *  - 同一 caseId 重复登记覆盖为最新决定，created_at 保留首次落库时刻；
 *  - 布尔四项以 BIGINT 0/1 落库（PG schema 同列型），读回按 ===1 解码；
 *  - reasons 以 canonical JSON 字节落 reasons_json（ADR-0007 D7 口径）。
 *  表 knowledge_triage_decisions 由 pg/knowledge-schema.sql / pg/schema-ladder.sql v20 段建出。
 */
import { canonical } from '../../schema.js';
import type { TriageDecisionRow } from '../../store.js';
import type { TriageCategory } from '../../triage/learning-triage.js';
import type { PgKnowledgeConn, PgRow } from './connection.js';

function decodeTriageDecision(row: PgRow): TriageDecisionRow {
  return {
    caseId: String(row.case_id),
    category: String(row.category) as TriageCategory,
    decidedBy: { subject: String(row.decided_by_subject), independent: Number(row.decided_by_independent) === 1 },
    planId: String(row.plan_id),
    reasons: JSON.parse(String(row.reasons_json)) as string[],
    deprojected: Number(row.deprojected) === 1,
    deduplicated: Number(row.deduplicated) === 1,
    independentlyVerified: Number(row.independently_verified) === 1,
    audiencePublished: Number(row.audience_published) === 1,
    at: String(row.decided_at),
    createdAt: String(row.created_at),
  };
}

/** 分诊决定登记（UPSERT）：同一 caseId 重复登记覆盖为最新决定；created_at 保留首次落库时刻。 */
export function triageDecisionUpsert(conn: PgKnowledgeConn, record: TriageDecisionRow): void {
  conn.execute(
    `INSERT INTO knowledge_triage_decisions(case_id,category,decided_by_subject,decided_by_independent,plan_id,reasons_json,deprojected,deduplicated,independently_verified,audience_published,decided_at,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(case_id) DO UPDATE SET
       category=excluded.category,
       decided_by_subject=excluded.decided_by_subject,
       decided_by_independent=excluded.decided_by_independent,
       plan_id=excluded.plan_id,
       reasons_json=excluded.reasons_json,
       deprojected=excluded.deprojected,
       deduplicated=excluded.deduplicated,
       independently_verified=excluded.independently_verified,
       audience_published=excluded.audience_published,
       decided_at=excluded.decided_at`,
    [
      record.caseId,
      record.category,
      record.decidedBy.subject,
      record.decidedBy.independent ? 1 : 0,
      record.planId,
      canonical(record.reasons),
      record.deprojected ? 1 : 0,
      record.deduplicated ? 1 : 0,
      record.independentlyVerified ? 1 : 0,
      record.audiencePublished ? 1 : 0,
      record.at,
      record.createdAt,
    ],
  );
}

/** 按个案读分诊决定；无记录时返回 undefined（调用方保持既有行为，不猜）。 */
export function triageDecisionGet(conn: PgKnowledgeConn, caseId: string): TriageDecisionRow | undefined {
  const row = conn.query('SELECT * FROM knowledge_triage_decisions WHERE case_id=?', [caseId])[0];
  return row ? decodeTriageDecision(row) : undefined;
}

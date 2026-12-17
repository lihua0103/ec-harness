/** 复核留痕（ORC-05）：死锁仲裁一次一行、修订差异校验一次一行。判定都在纯内核，
 *  这里只落库；两张表 CREATE TABLE IF NOT EXISTS，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

/** 一次死锁仲裁的留痕。 */
export interface DeadlockArbitrationRecord {
  arbitrationId: string;
  runId: string;
  ruledKey: string;
  verdict: 'producer' | 'reviewer';
  evidenceRefs: string[];
  remaining: string[];
  ruledBy: string;
  ruledAt: string;
}

/** 一次候选修订差异校验的留痕。 */
export interface RevisionVerificationRecord {
  verificationId: string;
  workId: string;
  runId: string;
  findingKeys: string[];
  originalRef: string;
  originalDigest: string;
  revisedRef: string;
  revisedDigest: string;
  changeNote: string;
  changedLines: number;
  verifiedBy: string;
  verifiedAt: string;
}

/** 建表。 */
export function applyReviewRecordsSchema(db: PgConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS deadlock_arbitrations(
    arbitration_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    ruled_key TEXT NOT NULL,
    verdict TEXT NOT NULL,
    evidence_refs TEXT NOT NULL,
    remaining TEXT NOT NULL,
    ruled_by TEXT NOT NULL,
    ruled_at TEXT NOT NULL,
    CHECK(verdict IN ('producer','reviewer'))
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS revision_verifications(
    verification_id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    finding_keys TEXT NOT NULL,
    original_ref TEXT NOT NULL,
    original_digest TEXT NOT NULL,
    revised_ref TEXT NOT NULL,
    revised_digest TEXT NOT NULL,
    change_note TEXT NOT NULL,
    changed_lines INTEGER NOT NULL,
    verified_by TEXT NOT NULL,
    verified_at TEXT NOT NULL
  )`);
}

const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new PlatformError('REVIEW_RECORD_INVALID', field);
  return value.trim();
};

/** 落一条仲裁留痕；形状非法抛 REVIEW_RECORD_INVALID（零写入）。不自带事务。 */
export function deadlockArbitrationInsert(db: PgConnection, record: DeadlockArbitrationRecord): void {
  db.prepare(
    `INSERT INTO deadlock_arbitrations(arbitration_id,run_id,ruled_key,verdict,evidence_refs,remaining,
       ruled_by,ruled_at) VALUES(?,?,?,?,?,?,?,?)`,
  ).run(
    requireText(record.arbitrationId, 'arbitrationId'),
    requireText(record.runId, 'runId'),
    requireText(record.ruledKey, 'ruledKey'),
    record.verdict,
    JSON.stringify(record.evidenceRefs),
    JSON.stringify(record.remaining),
    requireText(record.ruledBy, 'ruledBy'),
    requireText(record.ruledAt, 'ruledAt'),
  );
}

/** 落一条修订校验留痕；形状非法抛 REVIEW_RECORD_INVALID（零写入）。不自带事务。 */
export function revisionVerificationInsert(db: PgConnection, record: RevisionVerificationRecord): void {
  db.prepare(
    `INSERT INTO revision_verifications(verification_id,work_id,run_id,finding_keys,original_ref,
       original_digest,revised_ref,revised_digest,change_note,changed_lines,verified_by,verified_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    requireText(record.verificationId, 'verificationId'),
    requireText(record.workId, 'workId'),
    requireText(record.runId, 'runId'),
    JSON.stringify(record.findingKeys),
    requireText(record.originalRef, 'originalRef'),
    requireText(record.originalDigest, 'originalDigest'),
    requireText(record.revisedRef, 'revisedRef'),
    requireText(record.revisedDigest, 'revisedDigest'),
    requireText(record.changeNote, 'changeNote'),
    record.changedLines,
    requireText(record.verifiedBy, 'verifiedBy'),
    requireText(record.verifiedAt, 'verifiedAt'),
  );
}

/** 读某 Run 的仲裁留痕（按时间升序）。只读。 */
export function deadlockArbitrationsOf(db: PgConnection, runId: string): DeadlockArbitrationRecord[] {
  // rowid 在 PG 无对应物：改用 arbitration_id 列定序（主键，与插入序等价的确定序列）。
  const rows = db.prepare('SELECT * FROM deadlock_arbitrations WHERE run_id=? ORDER BY ruled_at ASC, arbitration_id ASC').all(runId);
  return rows.map((row) => ({
    arbitrationId: String(row.arbitration_id),
    runId: String(row.run_id),
    ruledKey: String(row.ruled_key),
    verdict: String(row.verdict) as 'producer' | 'reviewer',
    evidenceRefs: JSON.parse(String(row.evidence_refs)) as string[],
    remaining: JSON.parse(String(row.remaining)) as string[],
    ruledBy: String(row.ruled_by),
    ruledAt: String(row.ruled_at),
  }));
}

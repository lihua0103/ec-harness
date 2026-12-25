/** 缺陷模式的持久化装配（ORC-07）：候选/验证/预检都复用 review/defect-pattern.ts 的纯内核，
 *  这里只负责落库、累加同类发生次数与按岗位读预检清单。状态迁移仍只经内核函数，
 *  不在这里另写一套判定。一张表 CREATE TABLE IF NOT EXISTS，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import {
  precheckListFor,
  proposeDefectPattern,
  verifyCandidate,
  type DefectPatternCandidate,
  type PrecheckItem,
  type VerifiedDefectPattern,
} from './defect-pattern.js';

/** 允许验证前的最小发生次数：同类只出现一次是偶发，反复出现才构成模式（ORC-07）。 */
export const DEFECT_PATTERN_VERIFY_THRESHOLD = 2;

/** 一条缺陷模式的落库形态：内核字段 + 发生次数 + 提出人。 */
export interface DefectPatternRow {
  patternId: string;
  findingKey: string;
  kind: string;
  summary: string;
  ownerRoleId: string;
  sourceRunId: string;
  occurrences: number;
  state: 'CANDIDATE' | 'VERIFIED' | 'REJECTED';
  proposedBy: string;
  proposedAt: string;
  verifiedBy?: string;
  verifiedAt?: string;
  note?: string;
}

/** 建表：同一责任岗位 + 同发现键只留一行（发生次数累加）。附带 C-44 部分唯一索引：
 *  同 (owner_role_id, finding_key) 只允许一行 CANDIDATE，并发提出由 ON CONFLICT 吸收。 */
export function applyDefectPatternSchema(db: PgConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS defect_patterns(
    pattern_id TEXT PRIMARY KEY,
    finding_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    owner_role_id TEXT NOT NULL,
    source_run_id TEXT NOT NULL,
    occurrences INTEGER NOT NULL,
    state TEXT NOT NULL,
    proposed_by TEXT NOT NULL,
    proposed_at TEXT NOT NULL,
    verified_by TEXT,
    verified_at TEXT,
    note TEXT,
    CHECK(state IN ('CANDIDATE','VERIFIED','REJECTED'))
  )`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS defect_patterns_candidate_natural_key
    ON defect_patterns(owner_role_id, finding_key) WHERE state='CANDIDATE'`);
}

const decode = (row: Record<string, unknown>): DefectPatternRow => ({
  patternId: String(row.pattern_id),
  findingKey: String(row.finding_key),
  kind: String(row.kind),
  summary: String(row.summary),
  ownerRoleId: String(row.owner_role_id),
  sourceRunId: String(row.source_run_id),
  occurrences: Number(row.occurrences),
  state: String(row.state) as DefectPatternRow['state'],
  proposedBy: String(row.proposed_by),
  proposedAt: String(row.proposed_at),
  ...(row.verified_by === null || row.verified_by === undefined ? {} : { verifiedBy: String(row.verified_by) }),
  ...(row.verified_at === null || row.verified_at === undefined ? {} : { verifiedAt: String(row.verified_at) }),
  ...(row.note === null || row.note === undefined ? {} : { note: String(row.note) }),
});

/** 候选转内核对象：拿掉落库列后按内核口径重建（ID 用首次提出时的稳定 ID）。 */
const candidateOf = (row: DefectPatternRow): DefectPatternCandidate => ({
  id: row.patternId,
  status: 'CANDIDATE',
  findingKey: row.findingKey,
  kind: row.kind,
  summary: row.summary,
  ownerRoleId: row.ownerRoleId,
  sourceRunId: row.sourceRunId,
  proposedAt: row.proposedAt,
});

/** 提出候选：同一责任岗位 + 同发现键的候选累加发生次数并返回既有行；否则落一行新候选。
 *  形状校验由内核 proposeDefectPattern 完成（DEFECT_PATTERN_INPUT_INVALID）。不自带事务。 */
export function defectPatternPropose(
  db: PgConnection,
  input: {
    findingKey: string;
    kind: string;
    summary: string;
    ownerRoleId: string;
    sourceRunId: string;
    proposedBy: string;
  },
): DefectPatternRow {
  const candidate = proposeDefectPattern(input);
  if (typeof input.proposedBy !== 'string' || !input.proposedBy.trim()) {
    throw new PlatformError('DEFECT_PATTERN_INVALID', 'proposedBy');
  }
  // C-44：INSERT ... ON CONFLICT 走 (owner_role_id, finding_key) 部分唯一索引（仅 CANDIDATE），
  // 并发提出不再各自 INSERT 产生重复候选行：冲突即累加既有候选的 occurrences 并沿用其稳定 ID。
  const upserted = db.prepare(
    `INSERT INTO defect_patterns(pattern_id,finding_key,kind,summary,owner_role_id,source_run_id,occurrences,
       state,proposed_by,proposed_at) VALUES(?,?,?,?,?,?,1,'CANDIDATE',?,?)
     ON CONFLICT (owner_role_id, finding_key) WHERE state='CANDIDATE'
     DO UPDATE SET occurrences=defect_patterns.occurrences+1, source_run_id=excluded.source_run_id
     RETURNING pattern_id`,
  ).get(
    candidate.id, candidate.findingKey, candidate.kind, candidate.summary, candidate.ownerRoleId,
    candidate.sourceRunId, input.proposedBy.trim(), candidate.proposedAt,
  ) as { pattern_id: string | number } | undefined;
  const created = db.prepare('SELECT * FROM defect_patterns WHERE pattern_id=?').get(String(upserted?.pattern_id));
  return decode(created as Record<string, unknown>);
}

/** 按编号读一行；没有返回 undefined。只读。 */
export function defectPatternOf(db: PgConnection, patternId: string): DefectPatternRow | undefined {
  const row = db.prepare('SELECT * FROM defect_patterns WHERE pattern_id=?').get(patternId);
  return row === undefined ? undefined : decode(row as Record<string, unknown>);
}

/** 验证/驳回：只允许 CANDIDATE 可决；接受时发生次数必须达到阈值（同类反复出现方得验证），
 *  自证与空备注由内核 verifyCandidate 拒绝。返回更新后的行。C-43：读写入同一事务、候选行
 *  FOR UPDATE 行锁串行化并发可决，UPDATE 另带 `AND state='CANDIDATE'` 护栏——并发已可决时
 *  零命中显式报 ALREADY_DECIDED，不覆盖先到的决定。 */
export function defectPatternDecide(
  db: PgConnection,
  input: { patternId: string; verifierRoleId: string; accepted: boolean; note: string; at: string },
): DefectPatternRow {
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM defect_patterns WHERE pattern_id=? FOR UPDATE').get(input.patternId) as
      | Record<string, unknown>
      | undefined;
    if (row === undefined) throw new PlatformError('DEFECT_PATTERN_NOT_FOUND', input.patternId);
    const current = decode(row);
    if (current.state !== 'CANDIDATE') throw new PlatformError('DEFECT_PATTERN_ALREADY_DECIDED', input.patternId);
    if (input.accepted && current.occurrences < DEFECT_PATTERN_VERIFY_THRESHOLD) {
      throw new PlatformError(
        'DEFECT_PATTERN_NOT_RECURRING',
        `${current.occurrences}/${DEFECT_PATTERN_VERIFY_THRESHOLD}`,
      );
    }
    const decided = verifyCandidate(candidateOf(current), {
      verifierRoleId: input.verifierRoleId,
      accepted: input.accepted,
      note: input.note,
      at: input.at,
    });
    const result = db.prepare(
      "UPDATE defect_patterns SET state=?, verified_by=?, verified_at=?, note=? WHERE pattern_id=? AND state='CANDIDATE'",
    ).run(decided.status, decided.verifiedBy, decided.verifiedAt, decided.note, input.patternId);
    if (Number(result.changes) !== 1) {
      throw new PlatformError('DEFECT_PATTERN_ALREADY_DECIDED', input.patternId);
    }
    return defectPatternOf(db, input.patternId) as DefectPatternRow;
  });
}

/** 某责任岗位的预检清单：只收已验证模式，走内核 precheckListFor（按接受时间升序）。只读。 */
export function defectPrecheckForRole(db: PgConnection, roleId: string): PrecheckItem[] {
  const rows = db.prepare(
    "SELECT * FROM defect_patterns WHERE owner_role_id=? AND state='VERIFIED'",
  ).all(roleId).map((row) => decode(row as Record<string, unknown>));
  const verified: VerifiedDefectPattern[] = rows.map((row) => ({
    id: row.patternId,
    status: 'VERIFIED',
    findingKey: row.findingKey,
    kind: row.kind,
    summary: row.summary,
    ownerRoleId: row.ownerRoleId,
    sourceRunId: row.sourceRunId,
    proposedAt: row.proposedAt,
    verifiedBy: row.verifiedBy as string,
    verifiedAt: row.verifiedAt as string,
    note: row.note as string,
  }));
  return precheckListFor(verified, roleId);
}

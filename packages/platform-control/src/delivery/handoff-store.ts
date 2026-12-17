/** 外部系统交接台账的持久化（handoff-store）：external_handoffs 一张表的读写。
 *  record 列是整条 HandoffRecord 的规范 JSON，按原样存取；stage 列是冗余的当前阶段；
 *  revision 列做读—改—写的版本保护，每次成功写入加一。
 *  全部函数收 db 参数，供服务层一行委托；不自带事务。 */
import type { PgConnection } from '../pg/pg-connection.js';
import type { HandoffStage } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';

/** external_handoffs 一行的内存形态；record 保持入库时的规范 JSON 文本。 */
export interface HandoffRow {
  handoffId: string;
  workId: string;
  counterpart: string;
  artifactDigest: string;
  /** 冗余的当前阶段，与 record 里 stages 的最高阶段一致。 */
  stage: HandoffStage;
  /** 整条 HandoffRecord 的规范 JSON。 */
  record: string;
  /** 读—改—写版本号：写入时要求与库内当前值相等，成功后加一。 */
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** external_handoffs 一行的解码；列名下划线转驼峰，文本原样。 */
const decodeRow = (row: Record<string, unknown>): HandoffRow => ({
  handoffId: String(row.handoff_id),
  workId: String(row.work_id),
  counterpart: String(row.counterpart),
  artifactDigest: String(row.artifact_digest),
  stage: String(row.stage) as HandoffStage,
  record: String(row.record),
  revision: Number(row.revision),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

/** 写入被版本保护拒绝：detail 说明期望的版本号。 */
const stale = (handoffId: string, expected: number | null): PlatformError =>
  new PlatformError('HANDOFF_REVISION_STALE', `${handoffId}: 期望版本 ${String(expected)}`);

/** 更新漏传版本号：已存在的行不接受无版本号的整行覆盖。 */
const revisionRequired = (handoffId: string): PlatformError =>
  new PlatformError('HANDOFF_REVISION_REQUIRED', handoffId);

/** 按 handoff_id 写入一条台账行，返回写入后的版本号（新建为 0，更新为原版本加一）。
 *  expectedRevision 为 null 表示新建、行已存在即冲突；为数字表示更新、库内版本与之不等即冲突，
 *  两种情况都不写入并抛 HANDOFF_REVISION_STALE。缺省只用于新建，行已存在时抛
 *  HANDOFF_REVISION_REQUIRED，不做无版本校验的覆盖。
 *  不自带事务。副作用：插入或覆盖一行。 */
export function handoffUpsert(db: PgConnection, row: HandoffRow, expectedRevision?: number | null): number {
  if (expectedRevision === undefined) {
    if (handoffGet(db, row.handoffId) !== undefined) throw revisionRequired(row.handoffId);
    db.prepare(
      `INSERT INTO external_handoffs(handoff_id,work_id,counterpart,artifact_digest,stage,record,revision,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(
      row.handoffId, row.workId, row.counterpart, row.artifactDigest, row.stage, row.record, row.revision,
      row.createdAt, row.updatedAt,
    );
    return row.revision;
  }

  if (expectedRevision === null) {
    const inserted = db.prepare(
      `INSERT INTO external_handoffs(handoff_id,work_id,counterpart,artifact_digest,stage,record,revision,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(handoff_id) DO NOTHING`,
    ).run(
      row.handoffId, row.workId, row.counterpart, row.artifactDigest, row.stage, row.record, 0,
      row.createdAt, row.updatedAt,
    );
    if (Number(inserted.changes) === 0) throw stale(row.handoffId, expectedRevision);
    return 0;
  }

  const nextRevision = expectedRevision + 1;
  const updated = db.prepare(
    `UPDATE external_handoffs
        SET work_id=?, counterpart=?, artifact_digest=?, stage=?, record=?, revision=?, updated_at=?
      WHERE handoff_id=? AND revision=?`,
  ).run(
    row.workId, row.counterpart, row.artifactDigest, row.stage, row.record, nextRevision, row.updatedAt,
    row.handoffId, expectedRevision,
  );
  if (Number(updated.changes) === 0) throw stale(row.handoffId, expectedRevision);
  return nextRevision;
}

/** 按 handoff_id 读取一条台账行；不存在返回 undefined。只读。 */
export function handoffGet(db: PgConnection, handoffId: string): HandoffRow | undefined {
  const row = db.prepare('SELECT * FROM external_handoffs WHERE handoff_id=?').get(handoffId);
  return row ? decodeRow(row) : undefined;
}

/** 某 Work 的全部台账行，按 created_at、handoff_id 升序；没有返回空数组。只读。 */
export function handoffsForWork(db: PgConnection, workId: string): HandoffRow[] {
  const rows = db.prepare('SELECT * FROM external_handoffs WHERE work_id=? ORDER BY created_at, handoff_id')
    .all(workId);
  return rows.map((row) => decodeRow(row));
}

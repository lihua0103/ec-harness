/** 候选工件来源登记的持久化（DLV-04）：artifact_provenance 一张表的读写。
 *  每个候选工件一行，body 存整份来源记录 JSON；同键重复登记在一个事务内把 revision 加一并覆盖 body。
 *  store 在构造时建表；读函数只读，未登记返回 null（缺项如实缺，不补空记录）。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import { applyCandidateProvenanceSchema } from './candidate-provenance-schema.js';
import type { ProvenanceRecord } from './candidate-provenance-model.js';

/** 一行登记的内存形态：来源记录本体加登记修订号、登记人与时刻。 */
export interface CandidateProvenanceRow {
  record: ProvenanceRecord;
  revision: number;
  registeredBy: string;
  registeredAt: string;
}

/** 候选工件来源登记 store：构造时建表，之后只做本表的读写。 */
export interface CandidateProvenanceStore {
  /** 同键登记：已有则 revision 加一并覆盖 body，没有则从 1 起；返回登记后的整行。 */
  register(
    runId: string,
    artifactName: string,
    record: ProvenanceRecord,
    registeredBy: string,
    registeredAt: string,
  ): CandidateProvenanceRow;
  /** 按 runId + 工件名读取；未登记返回 null。 */
  get(runId: string, artifactName: string): CandidateProvenanceRow | null;
  /** 按 runId 取全部已登记工件：工件名 → 修订号（字符串化）；无登记返回空对象（冻结）。 */
  revisionsForRun(runId: string): Readonly<Record<string, string>>;
}

/** body 列的解码：必须能解成对象，解不出即库侧数据坏了，不补默认值。 */
function recordOf(value: unknown): ProvenanceRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(value));
  } catch {
    throw new PlatformError('CANDIDATE_PROVENANCE_ROW_INVALID', 'body');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PlatformError('CANDIDATE_PROVENANCE_ROW_INVALID', 'body');
  }
  return parsed as ProvenanceRecord;
}

/** 一行的解码。 */
const decodeRow = (row: Record<string, unknown>): CandidateProvenanceRow => ({
  record: recordOf(row.body),
  revision: Number(row.revision),
  registeredBy: String(row.registered_by),
  registeredAt: String(row.registered_at),
});

/** 迁移库直接读写 artifact_provenance，独立夹具保留建表入口。 */
export function openCandidateProvenanceStore(db: PgConnection): CandidateProvenanceStore {
  if (!db.migratedControlSchema) applyCandidateProvenanceSchema(db);
  return {
    register(runId, artifactName, record, registeredBy, registeredAt) {
      // 绑定契约与 SQLite 驱动一致：undefined 绑定抛原始 TypeError；PG 驱动会把 undefined 绑成 NULL，
      // 落到 NOT NULL 列就成了 23502，故在绑定前先抛驱动层的原始错误，不碰库。
      if (
        runId === undefined || artifactName === undefined ||
        registeredBy === undefined || registeredAt === undefined
      ) {
        throw new TypeError('Invalid value');
      }
      const body = JSON.stringify(record);
      // 调用方已开事务时沿用其事务，不自己开也不自己提交；否则本函数自己开一个并在出错时回滚。
      const own = !db.isTransaction;
      try {
        if (own) db.exec('BEGIN IMMEDIATE');
        const next = db.prepare(
          'SELECT COALESCE(MAX(revision),0)+1 AS next FROM artifact_provenance WHERE run_id=? AND artifact_name=?',
        ).get(runId, artifactName);
        const revision = Number(next?.next ?? 1);
        db.prepare(
          `INSERT INTO artifact_provenance(run_id,artifact_name,revision,body,registered_by,registered_at)
           VALUES(?,?,?,?,?,?)
           ON CONFLICT(run_id,artifact_name) DO UPDATE SET revision=excluded.revision, body=excluded.body,
             registered_by=excluded.registered_by, registered_at=excluded.registered_at`,
        ).run(runId, artifactName, revision, body, registeredBy, registeredAt);
        if (own) db.exec('COMMIT');
        return { record, revision, registeredBy, registeredAt };
      } catch (error) {
        // 只回滚仍活跃的事务；回滚本身失败不覆盖原始错误。
        if (own && db.isTransaction) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // 事务已不可回滚时保持原始错误。
          }
        }
        throw error;
      }
    },

    get(runId, artifactName) {
      const row = db.prepare(
        'SELECT * FROM artifact_provenance WHERE run_id=? AND artifact_name=?',
      ).get(runId, artifactName);
      return row === undefined ? null : decodeRow(row);
    },

    revisionsForRun(runId) {
      const rows = db.prepare(
        'SELECT artifact_name, revision FROM artifact_provenance WHERE run_id = ? ORDER BY artifact_name',
      ).all(runId);
      const revisions: Record<string, string> = {};
      for (const row of rows) revisions[String(row.artifact_name)] = String(row.revision);
      return Object.freeze(revisions);
    },
  };
}

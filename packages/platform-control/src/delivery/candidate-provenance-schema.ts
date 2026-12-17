/** 候选工件来源登记的持久化 schema（DLV-04）：一张表（STRICT 已去掉：SQLite 专有，PG 不支持；
 *  SQLite 退役后统一去掉）。
 *  artifact_provenance 每个候选工件一行，主键 (run_id, artifact_name)；body 存整份来源记录 JSON，
 *  revision 从 1 起，同键重复登记覆盖 body 并把 revision 加一；registered_by / registered_at 记最后一次登记。
 *  DDL 风格与 delivery/delivery-facts-schema 一致，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** 本模块 schema 的标识，供迁移与自检对账。 */
export const CANDIDATE_PROVENANCE_SCHEMA_ID = 'dsh.candidate-provenance/1';

/** 一张表的 DDL 原文，由 applyCandidateProvenanceSchema 执行。 */
export const CANDIDATE_PROVENANCE_SCHEMA_DDL = `
    -- 每个候选工件一行：来源链整份存 body，重复登记只覆盖本行并把 revision 加一。
    CREATE TABLE IF NOT EXISTS artifact_provenance(
      run_id TEXT NOT NULL,
      artifact_name TEXT NOT NULL,
      revision INTEGER NOT NULL,
      body TEXT NOT NULL,
      registered_by TEXT NOT NULL,
      registered_at TEXT NOT NULL,
      PRIMARY KEY (run_id, artifact_name)
    );
`;

/** 执行 artifact_provenance 的 CREATE TABLE IF NOT EXISTS。副作用：可能建表；
 *  重复执行无副作用。 */
export function applyCandidateProvenanceSchema(db: PgConnection): void {
  db.exec(CANDIDATE_PROVENANCE_SCHEMA_DDL);
}

/** 完整性分母与就绪条件的持久化 schema（DLV-07）：两张表（STRICT 已去掉：SQLite 专有，PG 不支持）。
 *  ready_conditions 存应用登记的带版本就绪条件，主键 (app_id, version)，登记即新版本、旧版本原样保留；
 *  required_json 是必需条目名数组，exceptions_json 是获准例外（item / reason / approvedBy / approvedAt）。
 *  readiness_observations 存工作按条目的观察，主键 (work_id, item, sequence)，只追加；
 *  state 封闭在 RECEIVED / CHECKED / UNCOVERED 三个取值；UNCOVERED 的 reason 必填且非空白，由 CHECK 兜住。
 *  DDL 风格与 delivery/delivery-facts-schema 一致，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** 本模块 schema 的标识，供迁移与自检对账。 */
export const READINESS_SCHEMA_ID = 'dsh.readiness/1';

/** 观察状态的封闭取值，与 readiness_observations.state 的 CHECK 同口径。 */
export const READINESS_OBSERVATION_STATES = ['RECEIVED', 'CHECKED', 'UNCOVERED'] as const;

/** 一条观察的状态。 */
export type ReadinessObservationState = (typeof READINESS_OBSERVATION_STATES)[number];

/** 两张表的 DDL 原文，由 applyReadinessSchema 执行；观察索引供按 Work 与条目取最新一条。 */
export const READINESS_SCHEMA_DDL = `
    -- 应用登记的带版本就绪条件：一个应用的一个版本至多一行，登记后不可改。
    CREATE TABLE IF NOT EXISTS ready_conditions(
      app_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      required_json TEXT NOT NULL,
      exceptions_json TEXT NOT NULL,
      registered_by TEXT NOT NULL,
      registered_at TEXT NOT NULL,
      PRIMARY KEY (app_id, version)
    );

    -- 工作按条目的观察：同一 Work 同一条目逐次追加，sequence 从 1 递增。
    CREATE TABLE IF NOT EXISTS readiness_observations(
      work_id TEXT NOT NULL,
      item TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('RECEIVED','CHECKED','UNCOVERED')),
      reason TEXT CHECK (state <> 'UNCOVERED' OR (reason IS NOT NULL AND TRIM(reason) <> '')),
      actor TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (work_id, item, sequence)
    );

    CREATE INDEX IF NOT EXISTS readiness_observations_work ON readiness_observations(work_id, item, sequence);
`;

/** 执行两张表的 CREATE TABLE IF NOT EXISTS 与观察索引。副作用：可能建表、建索引；
 *  重复执行无副作用。 */
export function applyReadinessSchema(db: PgConnection): void {
  db.exec(READINESS_SCHEMA_DDL);
}

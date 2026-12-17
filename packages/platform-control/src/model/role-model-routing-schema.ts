/** 角色级模型路由（MDL-02）的 schema：role_model_routing 一张表（STRICT 已去掉：SQLite 专有，PG 不支持），
 *  role_id 主键，
 *  一行存一个角色的模型选择与其模型族。family 用于复核异族校验：复核角色默认异族，
 *  未指定时由路由层显式标「同族审阅」并记录在案。DDL 风格与 training/role-evaluation-schema
 *  一致，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** 本模块 schema 的标识，供迁移与自检对账。 */
export const ROLE_MODEL_ROUTING_SCHEMA_ID = 'dsh.role-model-routing/1';

/** role_model_routing 的 DDL 原文，由 applyRoleModelRoutingSchema 执行。 */
export const ROLE_MODEL_ROUTING_SCHEMA_DDL = `
    -- 一个角色一行：model_id 是该角色当前选用的模型，family 是模型族（复核异族校验用）。
    CREATE TABLE IF NOT EXISTS role_model_routing(
      role_id TEXT PRIMARY KEY,
      model_id TEXT NOT NULL,
      family TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
`;

/** 执行 role_model_routing 的 CREATE TABLE IF NOT EXISTS。副作用：可能建表；重复执行无副作用。 */
export function applyRoleModelRoutingSchema(db: PgConnection): void {
  db.exec(ROLE_MODEL_ROUTING_SCHEMA_DDL);
}

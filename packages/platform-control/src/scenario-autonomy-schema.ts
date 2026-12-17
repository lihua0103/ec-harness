/** 场景目录与决策策略的聚合建表入口：把两个独立 schema 模块串起来，供后续挂载步骤统一接线。
 *  只建表，不注册 schema 阶梯版本；各 apply 自身幂等（CREATE TABLE IF NOT EXISTS），可重复调用。
 *  读取与校验口分别在 scenario-catalog.ts 与 autonomy/decision-policy.ts。 */
import type { PgConnection } from './pg/pg-connection.js';
import { applyScenarioCatalogSchema } from './scenario-catalog-schema.js';
import { applyDecisionPolicySchema } from './autonomy/decision-policy-schema.js';

/** 在事务内执行场景目录与决策策略两套表的 CREATE TABLE IF NOT EXISTS 与索引。
 *  副作用：可能建表建索引；重复执行无副作用。 */
export function applyScenarioAutonomySchema(db: PgConnection): void {
  applyScenarioCatalogSchema(db);
  applyDecisionPolicySchema(db);
}

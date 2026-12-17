/** 控制面 schema 第 6 级（run-admission）：把第 1 级的「每 Work 一个活动 Run」唯一索引
 *  替换成两条部分唯一索引——不带队形身份的 Run 仍每 Work 一个活动；带队形身份的按
 *  （Work、队形实例、步骤）一个活动，重试是新 Run（前一个进入终态后才能再建）。
 *  队形身份从记录体的可信上下文读取；body 不是合法 JSON 时按「不带队形身份」处理。
 *  代码级约束（activeRunForWork / RunRepository.create 的快速失败）不变，本文件只动库侧硬约束。 */
import type { PgConnection } from './pg/pg-connection.js';

/** 活动 Run 的部分索引公共条件：非空 Work 且仍在 QUEUED/STARTING/RUNNING。 */
const ACTIVE_RUN_PREDICATE = "work_id IS NOT NULL AND state IN ('QUEUED','STARTING','RUNNING')";

/** 记录体里的队形实例身份表达式（三个索引定义同源复用）。body 是 TEXT 列：
 *  pg_input_is_valid 判定后才强转 jsonb 再取 ->>'formationId'；body 不是对象（含非法 JSON）
 *  时整体为 NULL，与原 json_extract 语义一致——按「不带队形身份」处理。 */
const FORMATION_ID_EXPR = "(CASE WHEN pg_input_is_valid(body,'jsonb') AND jsonb_typeof(body::jsonb)='object'"
  + " THEN body::jsonb->'context'->'formation'->>'formationId' END)";
/** 记录体里的队形步骤身份表达式（与 FORMATION_ID_EXPR 一字不差同源，只换路径尾段）。 */
const STEP_ID_EXPR = "(CASE WHEN pg_input_is_valid(body,'jsonb') AND jsonb_typeof(body::jsonb)='object'"
  + " THEN body::jsonb->'context'->'formation'->>'stepId' END)";

/** 两条准入索引的 DDL 原文，由 applyLevel6Schema 执行。两条条件的并集覆盖全部活动 Run：
 *  身份不完整（缺 stepId）的行按「不带队形身份」计入普通索引。 */
export const RUN_ADMISSION_SCHEMA_DDL = `
    -- 不带队形身份的 Run：每 Work 至多一个活动（沿用原 runs_one_active_per_work 的口径）。
    CREATE UNIQUE INDEX IF NOT EXISTS runs_one_plain_active_per_work ON runs(work_id)
      WHERE ${ACTIVE_RUN_PREDICATE} AND (${FORMATION_ID_EXPR} IS NULL OR ${STEP_ID_EXPR} IS NULL);
    -- 带队形身份的 Run：同一 Work、同队形实例、同步骤至多一个活动；不同步骤可并行。
    CREATE UNIQUE INDEX IF NOT EXISTS runs_one_active_per_formation_step ON runs(work_id, ${FORMATION_ID_EXPR}, ${STEP_ID_EXPR})
      WHERE ${ACTIVE_RUN_PREDICATE} AND ${FORMATION_ID_EXPR} IS NOT NULL AND ${STEP_ID_EXPR} IS NOT NULL;
`;

/** 第 6 级的整体入口：删旧索引、建两条部分唯一索引；已处于第 6 级形态的库重复执行无副作用。
 *  副作用：可能执行 DROP INDEX、CREATE INDEX。 */
export function applyLevel6Schema(db: PgConnection): void {
  db.exec('DROP INDEX IF EXISTS runs_one_active_per_work');
  db.exec(RUN_ADMISSION_SCHEMA_DDL);
}

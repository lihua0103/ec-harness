/** v22（岗位维度）学习个案/提案补列与索引的幂等装配：启动期对现存库、模板库与旧模板克隆补齐。
 *
 *  语句逐字取自 pg/schema-ladder.sql 的 v22 块（与新库建表 pg/knowledge-schema.sql 的列定义一致）：
 *  旧库/旧模板克隆可能缺 role_id/scenario/role_version 三列与 lc_role/lp_role 索引；
 *  按 information_schema.columns 与 pg_indexes 判定，只对「表存在且缺列/缺索引」的对象执行，
 *  目标表不存在（半成品/裁剪库）直接跳过、不建表。整体幂等；单语句失败抛
 *  KNOWLEDGE_PG_ENSURE_FAILED（带表名）。
 */
import type { PgWorkerBridge } from './pg-knowledge-store.js';
import type { PgRow } from './store/connection.js';

/** 需补齐的可空列（与 schema-ladder.sql:1092-1097、knowledge-schema.sql:241-243/286-288 一致）。 */
const ROLE_COLUMNS: ReadonlyArray<{
  table: string;
  columns: ReadonlyArray<{ name: string; ddl: string }>;
}> = [
  {
    table: 'learning_cases',
    columns: [
      { name: 'role_id', ddl: 'ALTER TABLE learning_cases ADD COLUMN IF NOT EXISTS role_id TEXT;' },
      { name: 'scenario', ddl: 'ALTER TABLE learning_cases ADD COLUMN IF NOT EXISTS scenario TEXT;' },
      { name: 'role_version', ddl: 'ALTER TABLE learning_cases ADD COLUMN IF NOT EXISTS role_version TEXT;' },
    ],
  },
  {
    table: 'learning_proposals',
    columns: [
      { name: 'role_id', ddl: 'ALTER TABLE learning_proposals ADD COLUMN IF NOT EXISTS role_id TEXT;' },
      { name: 'scenario', ddl: 'ALTER TABLE learning_proposals ADD COLUMN IF NOT EXISTS scenario TEXT;' },
      { name: 'role_version', ddl: 'ALTER TABLE learning_proposals ADD COLUMN IF NOT EXISTS role_version TEXT;' },
    ],
  },
];

/** 需补齐的 role_id 索引（与 schema-ladder.sql:1098-1099、knowledge-schema.sql:274/293 一致）。 */
const ROLE_INDEXES: ReadonlyArray<{ table: string; index: string; ddl: string }> = [
  { table: 'learning_cases', index: 'lc_role', ddl: 'CREATE INDEX IF NOT EXISTS lc_role ON learning_cases(org_id,region,role_id);' },
  { table: 'learning_proposals', index: 'lp_role', ddl: 'CREATE INDEX IF NOT EXISTS lp_role ON learning_proposals(org_id,region,role_id);' },
];

/** v22 增列语句（按 schema-ladder v22 块顺序）。 */
export const LEARNING_ROLE_COLUMN_STATEMENTS: readonly string[] = ROLE_COLUMNS.flatMap(({ columns }) => columns.map((c) => c.ddl));
/** v22 建索引语句（按 schema-ladder v22 块顺序）。 */
export const LEARNING_ROLE_INDEX_STATEMENTS: readonly string[] = ROLE_INDEXES.map((item) => item.ddl);

function queryRows(bridge: PgWorkerBridge, sql: string, params: unknown[] = []): PgRow[] {
  return (bridge.call('query', { sql, params }) as { rows: PgRow[] }).rows;
}

function fail(table: string, target: string, error: unknown): never {
  const detail = error instanceof Error ? error.message : String(error);
  const wrapped = new Error(`KNOWLEDGE_PG_ENSURE_FAILED:${table}:${target}: ${detail}`) as Error & {
    code?: string;
    cause?: unknown;
  };
  wrapped.code = 'KNOWLEDGE_PG_ENSURE_FAILED';
  wrapped.cause = error;
  throw wrapped;
}

/** 幂等补齐 v22 角色列与索引：目标表存在才执行；已存在的列/索引跳过；失败带表名抛出。 */
export function ensureLearningRoleColumns(bridge: PgWorkerBridge): void {
  for (const { table, columns } of ROLE_COLUMNS) {
    let existing: string[];
    try {
      existing = queryRows(
        bridge,
        'SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1',
        [table],
      ).map((row) => String(row.column_name));
    } catch (error) {
      fail(table, 'inspect-columns', error);
    }
    if (existing.length === 0) continue; // 目标表不存在：不建表
    for (const column of columns) {
      if (existing.includes(column.name)) continue;
      try {
        bridge.call('sql', { sql: column.ddl });
      } catch (error) {
        fail(table, column.name, error);
      }
    }
  }
  for (const { table, index, ddl } of ROLE_INDEXES) {
    try {
      const tables = queryRows(
        bridge,
        'SELECT 1 AS present FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1',
        [table],
      );
      if (tables.length === 0) continue; // 目标表不存在：不建索引也不建表
      const found = queryRows(
        bridge,
        'SELECT 1 AS present FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1',
        [index],
      );
      if (found.length > 0) continue;
      bridge.call('sql', { sql: ddl });
    } catch (error) {
      fail(table, index, error);
    }
  }
}

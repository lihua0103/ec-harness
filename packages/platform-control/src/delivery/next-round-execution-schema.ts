/** EL-09/DEC2B2A 独立执行事实原件账 schema 真实就绪校验（只读目录，不改数据/权限/DDL）。
 *  判据按 el-09-next-round-execution.sql 真实键定义：表 relkind、列 NOT NULL/确切类型
 *  （format_type 含 typmod）、PK/UNIQUE/FK 类型/列序/引用（FK 须同 schema 引 explicit_decisions
 *  同列，反向依赖 authority 即缺陷）、CHECK convalidated 且表达式受限语法比对（::text 与
 *  IN→ANY 已知转写及冗余括号等价，未知构造拒绝）、索引非唯一/有效/键序/无谓词；守卫触发器
 *  BEFORE ROW UPDATE+DELETE 实体与函数按 tgfoid 实指核对（守卫体与迁移 $fn$ 原件规范化全等）。
 *  只核本表；目录重复登记行、同名弱 CHECK/错列/错域/未验证/缺件/多余列索引触发器、守卫缺失
 *  禁用换绑错事件/同名弱函数均判不完整，残缺即拒绝就绪，不修复不改迁移。
 *  单次调用只发一条目录查询，仅控制库就绪路径调用；业务读写路径不调用。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { explicitDecisionPredicateMatches } from './explicit-decision-predicates.js';

export interface NextRoundExecutionSchemaRelation {
  schema: string;
  table: string;
  kind: string;
}

export interface NextRoundExecutionSchemaColumn {
  schema: string;
  table: string;
  name: string;
  notNull: boolean;
  type: string;
}

export interface NextRoundExecutionSchemaConstraint {
  schema: string;
  table: string;
  name: string;
  type: string;
  validated: boolean;
  keyColumns: string[];
  referencedSchema: string | null;
  referencedTable: string | null;
  referencedColumns: string[] | null;
  expression: string | null;
}

export interface NextRoundExecutionSchemaIndex {
  schema: string;
  table: string;
  name: string;
  unique: boolean;
  valid: boolean;
  keyColumns: string[];
  predicate: string | null;
  backingConstraintName: string | null;
  backingConstraintType: string | null;
  expressionKeyCount: number;
  includeColumnCount: number;
}

export interface NextRoundExecutionSchemaTrigger {
  schema: string;
  table: string;
  name: string;
  enabled: string;
  internal: boolean;
  eventType: number;
  hasWhen: boolean;
  columnFilter: number | null;
  argCount: number;
  transitionOldTable: string | null;
  transitionNewTable: string | null;
  functionSchema: string;
  functionName: string;
  functionArgNames: string[];
  functionArgCount: number;
  functionReturnType: string;
  functionLanguage: string;
  functionBody: string | null;
}

export interface NextRoundExecutionSchemaSnapshot {
  schema: string;
  relations: NextRoundExecutionSchemaRelation[];
  columns: NextRoundExecutionSchemaColumn[];
  constraints: NextRoundExecutionSchemaConstraint[];
  indexes: NextRoundExecutionSchemaIndex[];
  triggers: NextRoundExecutionSchemaTrigger[];
}

export const NEXT_ROUND_EXECUTION_TABLE = 'explicit_decision_next_round_execution';
const TABLE = NEXT_ROUND_EXECUTION_TABLE;
const SCOPE = ['tenant_id', 'project_id', 'org_id', 'region_id'] as const;

interface ExpectedColumn {
  name: string;
  type: 'text' | 'integer';
}

const columnsOf = (text: string): readonly ExpectedColumn[] =>
  text.trim().split(/\s+/).map((name) => ({ name, type: 'text' as const }));

const EXPECTED_COLUMNS = columnsOf(`
  execution_key receipt_id evidence_id project_id org_id region_id
  run_id source planned_round_id criterion_id outcome observed_at
  basis_ref basis_content_digest tenant_id recorded_at recorded_by
`);

interface ExpectedConstraint {
  name: string;
  type: 'p' | 'u' | 'f' | 'c';
  keyColumns: readonly string[];
  referencedColumns?: readonly string[];
  expression?: string;
}

const EXPECTED_CONSTRAINTS: readonly ExpectedConstraint[] = [
  { name: `${TABLE}_pkey`, type: 'p', keyColumns: [...SCOPE, 'execution_key'] },
  { name: `${TABLE}_execution_key_uq`, type: 'u', keyColumns: ['execution_key'] },
  { name: `${TABLE}_receipt_uq`, type: 'u', keyColumns: ['receipt_id'] },
  { name: `${TABLE}_source_uq`, type: 'u', keyColumns: [...SCOPE, 'source'] },
  { name: `${TABLE}_evidence_fk`, type: 'f', keyColumns: [...SCOPE, 'evidence_id'], referencedColumns: [...SCOPE, 'evidence_id'] },
  { name: `${TABLE}_scope_ck`, type: 'c', keyColumns: [], expression: `(btrim(execution_key) <> '' AND btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> '' AND btrim(evidence_id) <> '' AND btrim(receipt_id) <> '')` },
  { name: `${TABLE}_facts_ck`, type: 'c', keyColumns: [], expression: `(btrim(run_id) <> '' AND btrim(source) <> '' AND btrim(planned_round_id) <> '' AND btrim(criterion_id) <> '' AND btrim(observed_at) <> '' AND btrim(recorded_at) <> '' AND btrim(recorded_by) <> '')` },
  { name: `${TABLE}_outcome_ck`, type: 'c', keyColumns: [], expression: `(outcome IN ('IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'))` },
  { name: `${TABLE}_basis_ck`, type: 'c', keyColumns: [], expression: `(btrim(basis_ref) <> '' AND basis_content_digest ~ '^[0-9a-f]{64}$')` },
];

const EXPECTED_EVIDENCE_INDEX = `${TABLE}_evidence_idx`;

const EXPECTED_GUARD_TRIGGER = {
  table: TABLE,
  name: `${TABLE}_guard_trg`,
  eventType: 27,
  functionName: `${TABLE}_guard`,
} as const;

/** 守卫体原件：逐字照 el-09-next-round-execution.sql（$fn$ 定界符之间文本；PG 两侧存首尾
 *  换行，比对前仅按 normalizeGuardBody 规范化 CRLF 与首尾空白，不做其他任何转写）。 */
const EXPECTED_GUARD_BODY = [
  'BEGIN',
  "  RAISE EXCEPTION 'explicit_decision_next_round_execution append-only: UPDATE/DELETE rejected';",
  '  RETURN NULL;',
  'END;',
].join('\n');

const normalizeGuardBody = (body: string): string => body.replace(/\r\n/g, '\n').trim();

const sameColumns = (actual: readonly string[], expected: readonly string[]): boolean =>
  actual.length === expected.length && actual.every((column, index) => column === expected[index]);

/** CHECK 表达式比对：复用显式决策的受限语法谓词比较器（PG 反解析已知转写等价、未知构造拒绝）。
 *  只按真实目录读出的表达式（actual）对照迁移原件（expected）单方向比对；禁止双向 OR 对冲，
 *  避免反向调用把弱化表达式误判等价。 */
const checkExpressionMatches = (actual: string, expected: string): boolean =>
  explicitDecisionPredicateMatches(actual, expected);

export const NEXT_ROUND_EXECUTION_SCHEMA_SNAPSHOT_SQL = `
SELECT json_build_object(
  'schema', current_schema(),
  'relations', COALESCE((
    SELECT json_agg(json_build_object(
      'schema', n.nspname,
      'table', t.relname,
      'kind', t.relkind
    ) ORDER BY t.relname)
    FROM pg_class t
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = current_schema()
      AND t.relname = 'explicit_decision_next_round_execution'
  ), '[]'::json),
  'columns', COALESCE((
    SELECT json_agg(json_build_object(
      'schema', n.nspname,
      'table', t.relname,
      'name', a.attname,
      'notNull', a.attnotnull,
      'type', format_type(a.atttypid, a.atttypmod)
    ) ORDER BY a.attnum)
    FROM pg_attribute a
    JOIN pg_class t ON t.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = current_schema()
      AND t.relname = 'explicit_decision_next_round_execution'
      AND a.attnum > 0 AND NOT a.attisdropped
  ), '[]'::json),
  'constraints', COALESCE((
    SELECT json_agg(json_build_object(
      'schema', n.nspname,
      'table', t.relname,
      'name', con.conname,
      'type', con.contype,
      'validated', con.convalidated,
      'keyColumns', COALESCE((
        SELECT json_agg(a.attname ORDER BY k.ord)
        FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
      ), '[]'::json),
      'referencedSchema', rn.nspname,
      'referencedTable', rt.relname,
      'referencedColumns', (
        SELECT json_agg(a.attname ORDER BY k.ord)
        FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
      ),
      'expression', pg_get_expr(con.conbin, con.conrelid, false)
    ) ORDER BY con.conname)
    FROM pg_constraint con
    JOIN pg_class t ON t.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    LEFT JOIN pg_class rt ON rt.oid = con.confrelid
    LEFT JOIN pg_namespace rn ON rn.oid = rt.relnamespace
    WHERE n.nspname = current_schema()
      AND t.relname = 'explicit_decision_next_round_execution'
      AND con.contype IN ('p', 'u', 'f', 'c')
  ), '[]'::json),
  'indexes', COALESCE((
    SELECT json_agg(json_build_object(
      'schema', n.nspname,
      'table', t.relname,
      'name', i.relname,
      'unique', ix.indisunique,
      'valid', ix.indisvalid AND ix.indisready,
      'keyColumns', COALESCE((
        SELECT json_agg(a.attname ORDER BY k.ord)
        FROM unnest(string_to_array(ix.indkey::text, ' ')::smallint[]) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum AND k.ord <= ix.indnkeyatts
      ), '[]'::json),
      'predicate', pg_get_expr(ix.indpred, ix.indrelid, false),
      'backingConstraintName', (
        SELECT xc.conname FROM pg_constraint xc
        WHERE xc.conindid = ix.indexrelid AND xc.conrelid = ix.indrelid AND xc.contype IN ('p', 'u')
        LIMIT 1
      ),
      'backingConstraintType', (
        SELECT xc.contype FROM pg_constraint xc
        WHERE xc.conindid = ix.indexrelid AND xc.conrelid = ix.indrelid AND xc.contype IN ('p', 'u')
        LIMIT 1
      ),
      'expressionKeyCount', (
        SELECT count(*)::int
        FROM unnest(string_to_array(ix.indkey::text, ' ')::smallint[]) AS k(attnum)
        WHERE k.attnum = 0
      ),
      'includeColumnCount', ix.indnatts - ix.indnkeyatts
    ) ORDER BY i.relname)
    FROM pg_index ix
    JOIN pg_class i ON i.oid = ix.indexrelid
    JOIN pg_class t ON t.oid = ix.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = current_schema()
      AND t.relname = 'explicit_decision_next_round_execution'
  ), '[]'::json),
  'triggers', COALESCE((
    SELECT json_agg(json_build_object(
      'schema', tn.nspname,
      'table', tc.relname,
      'name', t.tgname,
      'enabled', t.tgenabled,
      'internal', t.tgisinternal,
      'eventType', t.tgtype,
      'hasWhen', t.tgqual IS NOT NULL,
      'columnFilter', array_length(t.tgattr, 1),
      'argCount', t.tgnargs,
      'transitionOldTable', NULLIF(t.tgoldtable, ''),
      'transitionNewTable', NULLIF(t.tgnewtable, ''),
      'functionSchema', fn_ns.nspname,
      'functionName', fn_p.proname,
      'functionArgNames', COALESCE(fn_p.proargnames, ARRAY[]::text[]),
      'functionArgCount', fn_p.pronargs,
      'functionReturnType', format_type(fn_p.prorettype, NULL),
      'functionLanguage', fl.lanname,
      'functionBody', fn_p.prosrc
    ) ORDER BY t.tgname)
    FROM pg_trigger t
    JOIN pg_class tc ON tc.oid = t.tgrelid
    JOIN pg_namespace tn ON tn.oid = tc.relnamespace
    JOIN pg_proc fn_p ON fn_p.oid = t.tgfoid
    JOIN pg_namespace fn_ns ON fn_ns.oid = fn_p.pronamespace
    LEFT JOIN pg_language fl ON fl.oid = fn_p.prolang
    WHERE tn.nspname = current_schema()
      AND tc.relname = 'explicit_decision_next_round_execution'
  ), '[]'::json)
) AS snapshot
`.trim();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const fieldString = (row: Record<string, unknown>, key: string): string => {
  const value = row[key];
  if (typeof value !== 'string') throw new Error(`快照字段 ${key} 缺失或非字符串`);
  return value;
};
const fieldNullableString = (row: Record<string, unknown>, key: string): string | null => {
  const value = row[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error(`快照字段 ${key} 非字符串`);
  return value;
};
const fieldBoolean = (row: Record<string, unknown>, key: string): boolean => {
  const value = row[key];
  if (typeof value !== 'boolean') throw new Error(`快照字段 ${key} 缺失或非布尔`);
  return value;
};
const fieldNumber = (row: Record<string, unknown>, key: string): number => {
  const value = row[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`快照字段 ${key} 缺失或非数值`);
  return value;
};
const fieldNullableNumber = (row: Record<string, unknown>, key: string): number | null =>
  row[key] === null || row[key] === undefined ? null : fieldNumber(row, key);
const fieldStringArray = (row: Record<string, unknown>, key: string): string[] => {
  const value = row[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`快照字段 ${key} 缺失或非字符串数组`);
  }
  return value as string[];
};
const fieldNullableStringArray = (row: Record<string, unknown>, key: string): string[] | null => {
  const value = row[key];
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`快照字段 ${key} 非字符串数组`);
  }
  return value as string[];
};
const fieldRecordArray = (raw: unknown, key: string): Record<string, unknown>[] => {
  if (!Array.isArray(raw) || raw.some((item) => !isRecord(item))) {
    throw new Error(`快照字段 ${key} 缺失或非对象数组`);
  }
  return raw as Record<string, unknown>[];
};

/** 读取目录快照；查询失败/快照缺失/结构不全一律上抛，不吞错、不默认就绪。 */
export const parseNextRoundExecutionSnapshot = (raw: unknown): NextRoundExecutionSchemaSnapshot => {
  if (!isRecord(raw)) throw new Error('目录快照缺失或非对象');
  return {
    schema: fieldString(raw, 'schema'),
    relations: fieldRecordArray(raw['relations'], 'relations').map((row) => ({
      schema: fieldString(row, 'schema'),
      table: fieldString(row, 'table'),
      kind: fieldString(row, 'kind'),
    })),
    columns: fieldRecordArray(raw['columns'], 'columns').map((row) => ({
      schema: fieldString(row, 'schema'),
      table: fieldString(row, 'table'),
      name: fieldString(row, 'name'),
      notNull: fieldBoolean(row, 'notNull'),
      type: fieldString(row, 'type'),
    })),
    constraints: fieldRecordArray(raw['constraints'], 'constraints').map((row) => ({
      schema: fieldString(row, 'schema'), table: fieldString(row, 'table'), name: fieldString(row, 'name'),
      type: fieldString(row, 'type'), validated: fieldBoolean(row, 'validated'),
      keyColumns: fieldStringArray(row, 'keyColumns'),
      referencedSchema: fieldNullableString(row, 'referencedSchema'),
      referencedTable: fieldNullableString(row, 'referencedTable'),
      referencedColumns: fieldNullableStringArray(row, 'referencedColumns'),
      expression: fieldNullableString(row, 'expression'),
    })),
    indexes: fieldRecordArray(raw['indexes'], 'indexes').map((row) => ({
      schema: fieldString(row, 'schema'), table: fieldString(row, 'table'), name: fieldString(row, 'name'),
      unique: fieldBoolean(row, 'unique'), valid: fieldBoolean(row, 'valid'),
      keyColumns: fieldStringArray(row, 'keyColumns'), predicate: fieldNullableString(row, 'predicate'),
      backingConstraintName: fieldNullableString(row, 'backingConstraintName'),
      backingConstraintType: fieldNullableString(row, 'backingConstraintType'),
      expressionKeyCount: fieldNumber(row, 'expressionKeyCount'),
      includeColumnCount: fieldNumber(row, 'includeColumnCount'),
    })),
    triggers: fieldRecordArray(raw['triggers'], 'triggers').map((row) => ({
      schema: fieldString(row, 'schema'), table: fieldString(row, 'table'), name: fieldString(row, 'name'),
      enabled: fieldString(row, 'enabled'), internal: fieldBoolean(row, 'internal'), eventType: fieldNumber(row, 'eventType'),
      hasWhen: fieldBoolean(row, 'hasWhen'), columnFilter: fieldNullableNumber(row, 'columnFilter'), argCount: fieldNumber(row, 'argCount'),
      transitionOldTable: fieldNullableString(row, 'transitionOldTable'), transitionNewTable: fieldNullableString(row, 'transitionNewTable'),
      functionSchema: fieldString(row, 'functionSchema'), functionName: fieldString(row, 'functionName'),
      functionArgNames: fieldStringArray(row, 'functionArgNames'), functionArgCount: fieldNumber(row, 'functionArgCount'),
      functionReturnType: fieldString(row, 'functionReturnType'), functionLanguage: fieldString(row, 'functionLanguage'),
      functionBody: fieldNullableString(row, 'functionBody'),
    })),
  };
};

export const nextRoundExecutionSchemaSnapshot = (conn: PgConnection): NextRoundExecutionSchemaSnapshot => {
  const row = conn.prepare(NEXT_ROUND_EXECUTION_SCHEMA_SNAPSHOT_SQL).get() as { snapshot?: unknown } | undefined;
  return parseNextRoundExecutionSnapshot(row?.snapshot);
};

export const nextRoundExecutionSchemaDefects = (snapshot: NextRoundExecutionSchemaSnapshot): string[] => {
  const defects: string[] = [];
  const schema = snapshot.schema;
  if (typeof schema !== 'string' || schema === '') return ['快照 schema 缺失'];
  const rows = snapshot.relations.filter((item) => item.table === TABLE);
  const tableRows = rows.filter((item) => item.kind === 'r');
  if (tableRows.length === 0) {
    defects.push(`${TABLE}: missing table (relkind 'r') in schema ${schema}`);
    return defects;
  }
  if (tableRows.length > 1) defects.push(`${TABLE}: duplicate relation rows (${tableRows.length}) for relkind 'r'`);
  for (const row of tableRows) {
    if (row.schema !== schema) defects.push(`${TABLE}: table lives in schema ${row.schema}, expected ${schema}`);
  }
  for (const row of rows) {
    if (row.kind !== 'r') defects.push(`${TABLE}: unexpected relation kind '${row.kind}'`);
  }

  const columns = snapshot.columns.filter((item) => item.table === TABLE);
  for (const expected of EXPECTED_COLUMNS) {
    const column = columns.find((item) => item.name === expected.name);
    if (column === undefined) {
      defects.push(`${TABLE}: missing column ${expected.name}`);
      continue;
    }
    if (column.schema !== schema) defects.push(`${TABLE}.${column.name}: column lives in schema ${column.schema}, expected ${schema}`);
    if (!column.notNull) defects.push(`${TABLE}.${column.name}: nullable, expected NOT NULL`);
    if (column.type !== expected.type) defects.push(`${TABLE}.${column.name}: type ${column.type}, expected ${expected.type}`);
  }
  const expectedColumnNames = new Set(EXPECTED_COLUMNS.map((item) => item.name));
  for (const column of columns) {
    if (!expectedColumnNames.has(column.name)) defects.push(`${TABLE}: unexpected column ${column.name}`);
  }

  const constraints = snapshot.constraints.filter((item) => item.table === TABLE);
  for (const expected of EXPECTED_CONSTRAINTS) {
    const constraint = constraints.find((item) => item.name === expected.name);
    if (constraint === undefined) {
      defects.push(`${TABLE}: missing constraint ${expected.name}`);
      continue;
    }
    if (constraint.type !== expected.type) defects.push(`${expected.name}: constraint type ${constraint.type}, expected ${expected.type}`);
    if (expected.type === 'c') {
      // 真实 PG 的 CHECK 约束 conkey 记录表达式引用列（非空数组）；只核非空，不按预期空数组拒真。
      if (constraint.keyColumns.length === 0) defects.push(`${expected.name}: CHECK conkey empty, expected referenced columns`);
    } else if (!sameColumns(constraint.keyColumns, expected.keyColumns)) {
      defects.push(`${expected.name}: key columns [${constraint.keyColumns.join(',')}] != [${expected.keyColumns.join(',')}]`);
    }
    if (expected.type === 'f') {
      if (!constraint.validated) defects.push(`${expected.name}: FOREIGN KEY not validated`);
      if (constraint.referencedSchema !== schema) defects.push(`${expected.name}: references schema ${String(constraint.referencedSchema)}, expected ${schema}`);
      if (constraint.referencedTable !== 'explicit_decisions') defects.push(`${expected.name}: references table ${String(constraint.referencedTable)}, expected explicit_decisions`);
      if (constraint.referencedColumns === null
        || !sameColumns(constraint.referencedColumns, expected.referencedColumns ?? [])) {
        defects.push(`${expected.name}: referenced columns [${(constraint.referencedColumns ?? []).join(',')}] != [${(expected.referencedColumns ?? []).join(',')}]`);
      }
    }
    if (expected.type === 'c') {
      if (!constraint.validated) defects.push(`${expected.name}: CHECK not validated`);
      if (typeof constraint.expression !== 'string' || constraint.expression === '') {
        defects.push(`${expected.name}: CHECK expression missing`);
      } else if (!checkExpressionMatches(constraint.expression, expected.expression ?? '')) {
        defects.push(`${expected.name}: CHECK expression`);
      }
    }
  }
  const expectedConstraintNames = new Set(EXPECTED_CONSTRAINTS.map((item) => item.name));
  for (const constraint of constraints) {
    if (!expectedConstraintNames.has(constraint.name)) defects.push(`${TABLE}: unexpected constraint ${constraint.name}`);
  }

  const indexes = snapshot.indexes.filter((item) => item.table === TABLE);
  const evidenceIndex = indexes.find((item) => item.name === EXPECTED_EVIDENCE_INDEX);
  if (evidenceIndex === undefined) {
    defects.push(`${TABLE}: missing index ${EXPECTED_EVIDENCE_INDEX}`);
  } else {
    if (evidenceIndex.schema !== schema) defects.push(`${EXPECTED_EVIDENCE_INDEX}: index lives in schema ${evidenceIndex.schema}, expected ${schema}`);
    if (evidenceIndex.unique) defects.push(`${EXPECTED_EVIDENCE_INDEX}: expected non-unique index`);
    if (!evidenceIndex.valid) defects.push(`${EXPECTED_EVIDENCE_INDEX}: index not valid/ready`);
    if (!sameColumns(evidenceIndex.keyColumns, [...SCOPE, 'evidence_id'])) {
      defects.push(`${EXPECTED_EVIDENCE_INDEX}: index columns [${evidenceIndex.keyColumns.join(',')}] != [${[...SCOPE, 'evidence_id'].join(',')}]`);
    }
    if (evidenceIndex.predicate !== null) defects.push(`${EXPECTED_EVIDENCE_INDEX}: unexpected partial predicate ${evidenceIndex.predicate}`);
    if (evidenceIndex.backingConstraintName !== null || evidenceIndex.backingConstraintType !== null) {
      defects.push(`${EXPECTED_EVIDENCE_INDEX}: backs constraint ${String(evidenceIndex.backingConstraintName)}, expected none`);
    }
    if (evidenceIndex.expressionKeyCount !== 0) defects.push(`${EXPECTED_EVIDENCE_INDEX}: expression key column(s) ${evidenceIndex.expressionKeyCount}, expected none`);
    if (evidenceIndex.includeColumnCount !== 0) defects.push(`${EXPECTED_EVIDENCE_INDEX}: INCLUDE column(s) ${evidenceIndex.includeColumnCount}, expected none`);
  }
  // p/u 约束背衬索引（PG 自动建索引经 pg_constraint.conindid 绑定）：四预期约束与背衬索引一一对应；
  // 绑定按同表 OID+conindid（仅 p/u），不按名字放宽；键列/唯一/有效/非 partial/非表达式/无 INCLUDE 逐项严核。
  const expectedBacking = EXPECTED_CONSTRAINTS.filter((item) => item.type === 'p' || item.type === 'u');
  const presentBackingConstraints = new Set(
    constraints.filter((item) => item.type === 'p' || item.type === 'u').map((item) => item.name),
  );
  const backingByConstraint = new Map<string, NextRoundExecutionSchemaIndex[]>();
  for (const index of indexes) {
    if (index.name === EXPECTED_EVIDENCE_INDEX) continue;
    if (index.backingConstraintName === null && index.backingConstraintType === null) continue;
    if (index.schema !== schema) defects.push(`${index.name}: index lives in schema ${index.schema}, expected ${schema}`);
    const bound = expectedBacking.find((item) => item.name === index.backingConstraintName);
    if (bound === undefined || index.backingConstraintType !== bound.type) {
      defects.push(`${TABLE}: index ${index.name} backs unexpected constraint ${String(index.backingConstraintName)} (${String(index.backingConstraintType)}), expected p/u constraint of this table`);
      continue;
    }
    if (index.name !== bound.name) defects.push(`${index.name}: index name != backed constraint ${bound.name}`);
    if (!presentBackingConstraints.has(bound.name)) {
      defects.push(`${index.name}: backs constraint ${bound.name} missing from snapshot constraints`);
    }
    const claimed = backingByConstraint.get(bound.name) ?? [];
    claimed.push(index);
    backingByConstraint.set(bound.name, claimed);
    if (!index.unique) defects.push(`${index.name}: expected unique backing index`);
    if (!index.valid) defects.push(`${index.name}: index not valid/ready`);
    if (!sameColumns(index.keyColumns, bound.keyColumns)) {
      defects.push(`${index.name}: index columns [${index.keyColumns.join(',')}] != [${bound.keyColumns.join(',')}]`);
    }
    if (index.predicate !== null) defects.push(`${index.name}: unexpected partial predicate ${index.predicate}`);
    if (index.expressionKeyCount !== 0) defects.push(`${index.name}: expression key column(s) ${index.expressionKeyCount}, expected none`);
    if (index.includeColumnCount !== 0) defects.push(`${index.name}: INCLUDE column(s) ${index.includeColumnCount}, expected none`);
  }
  for (const bound of expectedBacking) {
    const claimed = backingByConstraint.get(bound.name) ?? [];
    if (claimed.length === 0) defects.push(`${TABLE}: missing backing index for constraint ${bound.name}`);
    if (claimed.length > 1) defects.push(`${TABLE}: multiple indexes back constraint ${bound.name} (${claimed.map((item) => item.name).join(',')})`);
  }
  for (const index of indexes) {
    if (index.name === EXPECTED_EVIDENCE_INDEX) continue;
    if (index.backingConstraintName === null && index.backingConstraintType === null) {
      defects.push(`${TABLE}: unexpected index ${index.name}`);
    }
  }

  const tableTriggers = snapshot.triggers.filter((item) => item.table === TABLE);
  const guard = tableTriggers.find((item) => item.name === EXPECTED_GUARD_TRIGGER.name);
  if (guard === undefined) {
    defects.push(`${TABLE}: missing trigger ${EXPECTED_GUARD_TRIGGER.name}`);
  } else {
    if (guard.schema !== schema) defects.push(`${TABLE}.${guard.name}: trigger lives in schema ${guard.schema}, expected ${schema}`);
    if (guard.internal) defects.push(`${TABLE}.${guard.name}: trigger is internal, expected non-internal`);
    if (guard.enabled !== 'O') defects.push(`${TABLE}.${guard.name}: trigger enabled='${guard.enabled}', expected 'O'`);
    if (guard.eventType !== EXPECTED_GUARD_TRIGGER.eventType) {
      defects.push(`${TABLE}.${guard.name}: trigger event mask ${guard.eventType}, expected ${EXPECTED_GUARD_TRIGGER.eventType} (BEFORE ROW UPDATE+DELETE)`);
    }
    if (guard.hasWhen) defects.push(`${TABLE}.${guard.name}: trigger has WHEN clause, expected none`);
    if (guard.columnFilter !== null && guard.columnFilter !== 0) {
      defects.push(`${TABLE}.${guard.name}: trigger column filter over ${guard.columnFilter} column(s), expected none`);
    }
    if (guard.argCount !== 0) defects.push(`${TABLE}.${guard.name}: trigger carries ${guard.argCount} argument(s), expected none`);
    if (guard.transitionOldTable !== null) defects.push(`${TABLE}.${guard.name}: trigger has transition OLD TABLE ${guard.transitionOldTable}, expected none`);
    if (guard.transitionNewTable !== null) defects.push(`${TABLE}.${guard.name}: trigger has transition NEW TABLE ${guard.transitionNewTable}, expected none`);
    if (guard.functionSchema !== schema) defects.push(`${TABLE}.${guard.name}: trigger function lives in schema ${guard.functionSchema}, expected ${schema}`);
    if (guard.functionName !== EXPECTED_GUARD_TRIGGER.functionName) {
      defects.push(`${TABLE}.${guard.name}: trigger function ${guard.functionName}, expected ${EXPECTED_GUARD_TRIGGER.functionName}`);
    }
    if (guard.functionArgCount !== 0) defects.push(`${TABLE}.${guard.name}: trigger function has ${guard.functionArgCount} argument(s), expected 0`);
    if (guard.functionArgNames.length !== 0) {
      defects.push(`${TABLE}.${guard.name}: trigger function arg names [${guard.functionArgNames.join(',')}], expected none`);
    }
    if (guard.functionReturnType !== 'trigger') defects.push(`${TABLE}.${guard.name}: trigger function returns ${guard.functionReturnType}, expected trigger`);
    if (guard.functionLanguage !== 'plpgsql') defects.push(`${TABLE}.${guard.name}: trigger function language ${guard.functionLanguage}, expected plpgsql`);
    if (typeof guard.functionBody !== 'string' || guard.functionBody === '') {
      defects.push(`${TABLE}.${guard.name}: trigger function body missing`);
    } else if (normalizeGuardBody(guard.functionBody) !== normalizeGuardBody(EXPECTED_GUARD_BODY)) {
      defects.push(`${TABLE}.${guard.name}: trigger function body != migration original (only CRLF and leading/trailing whitespace may differ)`);
    }
  }
  for (const extra of tableTriggers) {
    if (extra.name !== EXPECTED_GUARD_TRIGGER.name && !extra.internal) {
      defects.push(`${TABLE}: unexpected trigger ${extra.name}`);
    }
  }
  return defects;
};

/** 真实就绪：缺陷清单为空。 */
export const nextRoundExecutionSchemaReady = (conn: PgConnection): boolean =>
  nextRoundExecutionSchemaDefects(nextRoundExecutionSchemaSnapshot(conn)).length === 0;

/** 断言真实就绪；仍残缺则抛错（调用方必须在登记属主/写缓存之前调用）。 */
export const assertNextRoundExecutionSchema = (conn: PgConnection, context: string): void => {
  const defects = nextRoundExecutionSchemaDefects(nextRoundExecutionSchemaSnapshot(conn));
  if (defects.length > 0) {
    throw new Error(`${context}：独立执行原件 schema 未真实就绪（${defects.join('; ')}）`);
  }
};

/** 就绪门：已就绪直接通过；否则重放迁移文本后复验真实键定义，仍残缺即抛错（不登记、不写缓存）。 */
export const ensureNextRoundExecutionSchemaCurrent = (
  conn: PgConnection,
  context: string,
  isUpToDate: () => boolean,
  applyAll: () => void,
): void => {
  if (isUpToDate()) return;
  applyAll();
  assertNextRoundExecutionSchema(conn, `${context}：重放迁移后仍不完整`);
};

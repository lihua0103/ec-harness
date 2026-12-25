/** EL-09/DEC1C3RB1A：Run 授权独立原件与撤回追加账 schema 真实就绪校验（只读目录，不改数据/权限/DDL）。
 *
 *  判据按 el-09-run-authorization.sql 的真实键定义：目标 schema（current_schema()）内表 relkind、
 *  列存在/NOT NULL/确切类型（format_type 含 typmod）、PK/UNIQUE/FK 的约束类型/列序/引用
 *  （FK 必须引用同 schema 同表同列）、CHECK 已校验（convalidated）且表达式按受限语法逐字面量/布尔结构
 *  比对（PG 反解析的 ::text 与 IN→ANY 已知转写及冗余括号等价，未知构造拒绝）、命名索引的唯一性/
 *  有效就绪/键列序/局部谓词（本账两索引均无局部谓词）。
 *  守卫触发器与函数实体同批校验——挂表/非内部/启用 'O'/事件位精确 BEFORE ROW
 *  UPDATE+DELETE/无 WHEN/无列过滤/无参数/无转义表；函数按 tgfoid 实际指向核同 schema/名/零参/
 *  返回 trigger/plpgsql，守卫体与迁移 $fn$ 原件全等（仅规范化 CRLF 与首尾空白后比对，预期为
 *  模块内常量，不基于被查库导出）。
 *  口径（DEC1C3RB1A）：一 run 唯一不可变（run_id 全局唯一 + 守卫拒 UPDATE/DELETE，撤回走独立
 *  追加账且一 run 至多一条、同样 append-only）、role_version 非空、历史不补（迁移不回填）。
 *  只查名字不足：同名弱 CHECK、换列、类型漂移、同名非唯一、错列、错引用、未验证、缺件、守卫触发器
 *  缺失/禁用/换绑/错事件/同名弱函数均判不完整；任何残缺拒绝就绪，不尝试修复或改迁移。
 *
 *  缓存边界：本模块单次调用只发一条目录查询（pg_class/pg_attribute/pg_constraint/pg_index），
 *  仅在控制库/模板就绪路径（PlatformStore 构造与模板供给）的进程内缓存未命中时调用一次；
 *  业务读写路径不调用。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { explicitDecisionPredicateMatches } from '../delivery/explicit-decision-predicates.js';

export interface RunAuthorizationSchemaRelation {
  schema: string;
  name: string;
  kind: string;
}

export interface RunAuthorizationSchemaColumn {
  schema: string;
  table: string;
  name: string;
  notNull: boolean;
  type: string;
}

export interface RunAuthorizationSchemaConstraint {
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

export interface RunAuthorizationSchemaIndex {
  schema: string;
  table: string;
  name: string;
  unique: boolean;
  valid: boolean;
  keyColumns: string[];
  predicate: string | null;
}

export interface RunAuthorizationSchemaTrigger {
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

export interface RunAuthorizationSchemaSnapshot {
  schema: string;
  relations: RunAuthorizationSchemaRelation[];
  columns: RunAuthorizationSchemaColumn[];
  constraints: RunAuthorizationSchemaConstraint[];
  indexes: RunAuthorizationSchemaIndex[];
  triggers: RunAuthorizationSchemaTrigger[];
}

const SCOPE = ['tenant_id', 'project_id', 'org_id', 'region_id'] as const;

interface ExpectedColumn {
  name: string;
  type: 'text' | 'integer';
}

const columnsOf = (text: string, integers: readonly string[] = []): readonly ExpectedColumn[] =>
  text.trim().split(/\s+/).map((name) => ({ name, type: integers.includes(name) ? 'integer' : 'text' }));

interface ExpectedConstraint {
  name: string;
  type: 'p' | 'u' | 'f' | 'c';
  columns?: readonly string[];
  referencedTable?: string;
  referencedColumns?: readonly string[];
  expression?: string;
}

interface ExpectedIndex {
  name: string;
  unique: boolean;
  columns: readonly string[];
  predicate: string | null;
}

interface ExpectedTable {
  name: string;
  nullable: readonly string[];
  columns: readonly ExpectedColumn[];
  constraints: readonly ExpectedConstraint[];
  indexes: readonly ExpectedIndex[];
}

const check = (name: string, expression: string): ExpectedConstraint => ({ name, type: 'c', expression });

/** 两张表/约束/索引定义逐项照 el-09-run-authorization.sql（DEC1C3RB1A，不靠名字推断）。 */
const EXPECTED_TABLES: readonly ExpectedTable[] = [
  {
    name: 'run_authorizations',
    nullable: [],
    columns: columnsOf(`
      run_id actor_id project_id org_id region_id kind role role_version evidence_ref
      issued_at source valid_until tenant_id recorded_at recorded_by`),
    constraints: [
      { name: 'run_authorizations_pkey', type: 'p', columns: [...SCOPE, 'run_id'] },
      { name: 'run_authorizations_run_uq', type: 'u', columns: ['run_id'] },
      check('run_authorizations_kind_ck', "kind = 'operator'"),
      check('run_authorizations_role_version_ck', "btrim(role_version) <> ''"),
      check(
        'run_authorizations_scope_ck',
        "btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> ''",
      ),
      check(
        'run_authorizations_meta_ck',
        "btrim(run_id) <> '' AND btrim(actor_id) <> '' AND btrim(role) <> '' AND btrim(evidence_ref) <> '' AND btrim(issued_at) <> '' AND btrim(source) <> '' AND btrim(valid_until) <> '' AND btrim(recorded_at) <> '' AND btrim(recorded_by) <> ''",
      ),
    ],
    indexes: [
      { name: 'run_authorizations_actor_idx', unique: false, columns: [...SCOPE, 'actor_id'], predicate: null },
    ],
  },
  {
    name: 'run_authorization_revocations',
    nullable: ['reason'],
    columns: columnsOf(`
      revocation_id run_id tenant_id project_id org_id region_id reason revoked_by revoked_at`),
    constraints: [
      { name: 'run_authorization_revocations_pkey', type: 'p', columns: [...SCOPE, 'revocation_id'] },
      { name: 'run_authorization_revocations_revocation_uq', type: 'u', columns: ['revocation_id'] },
      { name: 'run_authorization_revocations_run_uq', type: 'u', columns: [...SCOPE, 'run_id'] },
      {
        name: 'run_authorization_revocations_origin_fk',
        type: 'f',
        columns: [...SCOPE, 'run_id'],
        referencedTable: 'run_authorizations',
        referencedColumns: [...SCOPE, 'run_id'],
      },
      check(
        'run_authorization_revocations_scope_ck',
        "btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> '' AND btrim(run_id) <> '' AND btrim(revocation_id) <> ''",
      ),
      check('run_authorization_revocations_meta_ck', "btrim(revoked_by) <> '' AND btrim(revoked_at) <> ''"),
    ],
    indexes: [],
  },
];

/** 守卫触发器预期（逐项照 el-09-run-authorization.sql，不靠名字推断）。
 *  tgtype 精确 27 = BEFORE(2)+ROW(1)+UPDATE(16)+DELETE(8)；无 WHEN/列过滤/参数/转义表；启用 'O'；
 *  非内部；函数实体按 tgfoid 实际指向核同 schema/名/零参/返回 trigger/plpgsql。 */
const EXPECTED_GUARD_TRIGGERS = [
  {
    table: 'run_authorizations',
    name: 'run_authorizations_guard_trg',
    functionName: 'run_authorizations_guard',
    eventType: 27,
  },
  {
    table: 'run_authorization_revocations',
    name: 'run_authorization_revocations_guard_trg',
    functionName: 'run_authorization_revocations_guard',
    eventType: 27,
  },
] as const;

/** 守卫体原件：逐字照 el-09-run-authorization.sql（$fn$ 定界符之间文本；PG 两侧存首尾
 *  换行，比对前仅按 normalizeGuardBody 规范化 CRLF 与首尾空白，不做其他任何转写）。 */
const EXPECTED_GUARD_BODIES: Record<string, string> = {
  run_authorizations: [
    'BEGIN',
    "  IF TG_OP = 'DELETE' THEN",
    "    RAISE EXCEPTION 'run_authorizations append-only: DELETE rejected';",
    '  END IF;',
    "  RAISE EXCEPTION 'run_authorizations immutable: UPDATE rejected';",
    '  RETURN NULL;',
    'END;',
  ].join('\n'),
  run_authorization_revocations: [
    'BEGIN',
    "  IF TG_OP = 'DELETE' THEN",
    "    RAISE EXCEPTION 'run_authorization_revocations append-only: DELETE rejected';",
    '  END IF;',
    "  RAISE EXCEPTION 'run_authorization_revocations immutable: UPDATE rejected';",
    '  RETURN NULL;',
    'END;',
  ].join('\n'),
};

/** 守卫体比对规范化：仅 CRLF→LF 与去首尾空白。 */
const normalizeGuardBody = (body: string): string => body.replace(/\r\n/g, '\n').trim();

const sameColumns = (actual: readonly string[], expected: readonly string[]): boolean =>
  actual.length === expected.length && actual.every((column, index) => column === expected[index]);

const checkConstraint = (
  table: ExpectedTable,
  constraints: readonly RunAuthorizationSchemaConstraint[],
  schema: string,
  expected: ExpectedConstraint,
  defects: string[],
): void => {
  const found = constraints.find((item) => item.table === table.name && item.name === expected.name);
  if (found === undefined) {
    defects.push(`${table.name}: missing constraint ${expected.name}`);
    return;
  }
  if (found.schema !== schema) {
    defects.push(`${table.name}.${expected.name}: constraint lives in schema ${found.schema}, expected ${schema}`);
    return;
  }
  if (found.type !== expected.type) {
    defects.push(`${table.name}.${expected.name}: constraint type ${found.type}, expected ${expected.type}`);
    return;
  }
  if (found.validated !== true) defects.push(`${table.name}.${expected.name}: constraint is not validated`);
  if (expected.columns !== undefined && !sameColumns(found.keyColumns, expected.columns)) {
    defects.push(
      `${table.name}.${expected.name}: key columns [${found.keyColumns.join(',')}] != [${expected.columns.join(',')}]`,
    );
  }
  if (expected.type === 'c') {
    const expectedExpression = expected.expression ?? '';
    if (typeof found.expression !== 'string' || found.expression === '') {
      defects.push(`${table.name}.${expected.name}: CHECK expression missing`);
    } else if (!explicitDecisionPredicateMatches(expectedExpression, found.expression)) {
      defects.push(
        `${table.name}.${expected.name}: CHECK expression ${found.expression} != expected ${expectedExpression}`,
      );
    }
  }
  if (expected.type === 'f') {
    if (found.referencedSchema !== schema) {
      defects.push(`${table.name}.${expected.name}: references schema ${String(found.referencedSchema)}, expected ${schema}`);
    }
    if (found.referencedTable !== expected.referencedTable) {
      defects.push(
        `${table.name}.${expected.name}: references table ${String(found.referencedTable)}, expected ${String(expected.referencedTable)}`,
      );
    }
    const referenced = found.referencedColumns ?? [];
    if (!sameColumns(referenced, expected.referencedColumns ?? [])) {
      defects.push(
        `${table.name}.${expected.name}: referenced columns [${referenced.join(',')}] != [${(expected.referencedColumns ?? []).join(',')}]`,
      );
    }
  }
};

/** 纯判据：对目录快照给出残缺清单（空数组=真实就绪）。 */
export const runAuthorizationSchemaDefects = (snapshot: RunAuthorizationSchemaSnapshot): string[] => {
  const defects: string[] = [];
  if (typeof snapshot.schema !== 'string' || snapshot.schema === '') return ['snapshot has no current_schema()'];
  const schema = snapshot.schema;
  for (const table of EXPECTED_TABLES) {
    const relation = snapshot.relations.find((item) => item.schema === schema && item.name === table.name);
    if (relation === undefined || relation.kind !== 'r') {
      defects.push(`${table.name}: missing table (relkind 'r') in schema ${schema}`);
      continue;
    }
    const tableColumns = new Map(
      snapshot.columns.filter((item) => item.schema === schema && item.table === table.name).map((item) => [item.name, item]),
    );
    for (const column of table.columns) {
      const found = tableColumns.get(column.name);
      const expectedNotNull = !table.nullable.includes(column.name);
      if (found === undefined) defects.push(`${table.name}: missing column ${column.name}`);
      else {
        if (found.notNull !== expectedNotNull) {
          defects.push(`${table.name}.${column.name}: NOT NULL is ${found.notNull}, expected ${expectedNotNull}`);
        }
        if (found.type !== column.type) {
          defects.push(`${table.name}.${column.name}: type ${String(found.type)}, expected ${column.type}`);
        }
      }
    }
    const tableConstraints = snapshot.constraints.filter((item) => item.table === table.name);
    for (const expected of table.constraints) checkConstraint(table, tableConstraints, schema, expected, defects);
    const tableIndexes = snapshot.indexes.filter((item) => item.table === table.name);
    for (const expected of table.indexes) {
      const found = tableIndexes.find((item) => item.name === expected.name);
      if (found === undefined) {
        defects.push(`${table.name}: missing index ${expected.name}`);
        continue;
      }
      if (found.schema !== schema) {
        defects.push(`${table.name}.${expected.name}: index lives in schema ${found.schema}, expected ${schema}`);
        continue;
      }
      if (found.unique !== expected.unique) {
        defects.push(`${table.name}.${expected.name}: unique=${found.unique}, expected ${expected.unique}`);
      }
      if (found.valid !== true) defects.push(`${table.name}.${expected.name}: index is not valid/ready`);
      if (!sameColumns(found.keyColumns, expected.columns)) {
        defects.push(
          `${table.name}.${expected.name}: index columns [${found.keyColumns.join(',')}] != [${expected.columns.join(',')}]`,
        );
      }
      if (expected.predicate === null) {
        if (found.predicate !== null) {
          defects.push(`${table.name}.${expected.name}: predicate ${String(found.predicate)} != expected none`);
        }
      } else if (found.predicate === null || !explicitDecisionPredicateMatches(expected.predicate, found.predicate)) {
        defects.push(
          `${table.name}.${expected.name}: predicate ${found.predicate === null ? 'none' : found.predicate} != expected ${expected.predicate}`,
        );
      }
    }
  }
  // DEC1C3RB1A：守卫触发器目录级核对——按挂表+名取行（换绑到别表、被删均不通过）；内部触发器
  //（FK 系统触发器）不参与判定；两张账表上多余的非内部触发器一律拒绝。函数实体按 tgfoid
  // 实际指向的 pg_proc 行核对，不是按名另找。
  for (const expected of EXPECTED_GUARD_TRIGGERS) {
    const tableTriggers = snapshot.triggers.filter((item) => item.table === expected.table);
    const guard = tableTriggers.find((item) => item.name === expected.name);
    const label = expected.table;
    if (guard === undefined) {
      defects.push(`${label}: missing trigger ${expected.name}`);
    } else {
      if (guard.schema !== schema) {
        defects.push(`${label}.${guard.name}: trigger lives in schema ${guard.schema}, expected ${schema}`);
      }
      if (guard.internal) {
        defects.push(`${label}.${guard.name}: trigger is internal, expected non-internal`);
      }
      if (guard.enabled !== 'O') {
        defects.push(`${label}.${guard.name}: trigger enabled='${guard.enabled}', expected 'O'`);
      }
      if (guard.eventType !== expected.eventType) {
        defects.push(`${label}.${guard.name}: trigger event mask ${guard.eventType}, expected ${expected.eventType} (BEFORE ROW UPDATE+DELETE)`);
      }
      if (guard.hasWhen) {
        defects.push(`${label}.${guard.name}: trigger has WHEN clause, expected none`);
      }
      if (guard.columnFilter !== null && guard.columnFilter !== 0) {
        defects.push(`${label}.${guard.name}: trigger column filter over ${guard.columnFilter} column(s), expected none`);
      }
      if (guard.argCount !== 0) {
        defects.push(`${label}.${guard.name}: trigger carries ${guard.argCount} argument(s), expected none`);
      }
      if (guard.transitionOldTable !== null) {
        defects.push(`${label}.${guard.name}: trigger has transition OLD TABLE ${guard.transitionOldTable}, expected none`);
      }
      if (guard.transitionNewTable !== null) {
        defects.push(`${label}.${guard.name}: trigger has transition NEW TABLE ${guard.transitionNewTable}, expected none`);
      }
      if (guard.functionSchema !== schema) {
        defects.push(`${label}.${guard.name}: trigger function lives in schema ${guard.functionSchema}, expected ${schema}`);
      }
      if (guard.functionName !== expected.functionName) {
        defects.push(`${label}.${guard.name}: trigger function ${guard.functionName}, expected ${expected.functionName}`);
      }
      if (guard.functionArgCount !== 0) {
        defects.push(`${label}.${guard.name}: trigger function has ${guard.functionArgCount} argument(s), expected 0`);
      }
      if (guard.functionArgNames.length !== 0) {
        defects.push(`${label}.${guard.name}: trigger function arg names [${guard.functionArgNames.join(',')}], expected none`);
      }
      if (guard.functionReturnType !== 'trigger') {
        defects.push(`${label}.${guard.name}: trigger function returns ${guard.functionReturnType}, expected trigger`);
      }
      if (guard.functionLanguage !== 'plpgsql') {
        defects.push(`${label}.${guard.name}: trigger function language ${guard.functionLanguage}, expected plpgsql`);
      }
      const expectedBody = EXPECTED_GUARD_BODIES[expected.table];
      if (typeof guard.functionBody !== 'string' || guard.functionBody === '') {
        defects.push(`${label}.${guard.name}: trigger function body missing`);
      } else if (normalizeGuardBody(guard.functionBody) !== normalizeGuardBody(expectedBody)) {
        defects.push(`${label}.${guard.name}: trigger function body != migration original (only CRLF and leading/trailing whitespace may differ)`);
      }
    }
    for (const extra of tableTriggers) {
      if (extra.name !== expected.name && !extra.internal) {
        defects.push(`${label}: unexpected trigger ${extra.name}`);
      }
    }
  }
  return defects;
};

const parseSnapshot = (raw: unknown): RunAuthorizationSchemaSnapshot => {
  if (typeof raw === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`run 授权 schema 目录快照 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`);
    }
    return parseSnapshot(parsed);
  }
  if (raw === null || raw === undefined || typeof raw !== 'object') {
    throw new Error('run 授权 schema 目录快照缺失或非对象：拒绝判定就绪。');
  }
  const candidate = raw as Partial<RunAuthorizationSchemaSnapshot>;
  if (
    typeof candidate.schema !== 'string'
    || candidate.schema === ''
    || !Array.isArray(candidate.relations)
    || !Array.isArray(candidate.columns)
    || !Array.isArray(candidate.constraints)
    || !Array.isArray(candidate.indexes)
    || !Array.isArray(candidate.triggers)
  ) {
    throw new Error('run 授权 schema 目录快照结构不完整：拒绝判定就绪。');
  }
  return candidate as RunAuthorizationSchemaSnapshot;
};

/** 单条只读目录查询：PK/UNIQUE/FK/CHECK、索引键列与局部谓词、列与 NOT NULL、守卫触发器与函数
 *  实体（pg_trigger×pg_proc：启用/事件位/WHEN/列过滤/参数/转义表/返回/语言/函数体），限定 current_schema()。 */
export const RUN_AUTHORIZATION_SCHEMA_SNAPSHOT_SQL = `
SELECT json_build_object(
  'schema', current_schema(),
  'relations', COALESCE((
    SELECT json_agg(json_build_object('schema', n.nspname, 'name', c.relname, 'kind', c.relkind::text) ORDER BY c.relname)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema()
      AND c.relname IN ('run_authorizations', 'run_authorization_revocations')
      AND c.relkind = 'r'
  ), '[]'::json),
  'columns', COALESCE((
    SELECT json_agg(json_build_object('schema', n.nspname, 'table', c.relname, 'name', a.attname, 'notNull', a.attnotnull, 'type', format_type(a.atttypid, a.atttypmod)) ORDER BY c.relname, a.attnum)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE n.nspname = current_schema()
      AND c.relname IN ('run_authorizations', 'run_authorization_revocations')
      AND c.relkind = 'r'
  ), '[]'::json),
  'constraints', COALESCE((
    SELECT json_agg(json_build_object(
      'schema', n.nspname,
      'table', c.relname,
      'name', con.conname,
      'type', con.contype::text,
      'validated', con.convalidated,
      'expression', CASE WHEN con.contype = 'c' THEN pg_get_expr(con.conbin, con.conrelid, false) ELSE NULL END,
      'keyColumns', COALESCE((
        SELECT json_agg(a.attname ORDER BY k.ord)
        FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
      ), '[]'::json),
      'referencedSchema', rn.nspname,
      'referencedTable', rc.relname,
      'referencedColumns', CASE WHEN con.contype = 'f' THEN COALESCE((
        SELECT json_agg(a.attname ORDER BY k.ord)
        FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
      ), '[]'::json) ELSE NULL END
    ) ORDER BY c.relname, con.conname)
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_class rc ON rc.oid = con.confrelid
    LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
    WHERE n.nspname = current_schema()
      AND c.relname IN ('run_authorizations', 'run_authorization_revocations')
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
      'predicate', pg_get_expr(ix.indpred, ix.indrelid, false)
    ) ORDER BY t.relname, i.relname)
    FROM pg_index ix
    JOIN pg_class i ON i.oid = ix.indexrelid
    JOIN pg_class t ON t.oid = ix.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = current_schema()
      AND t.relname IN ('run_authorizations', 'run_authorization_revocations')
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
    ) ORDER BY tc.relname, t.tgname)
    FROM pg_trigger t
    JOIN pg_class tc ON tc.oid = t.tgrelid
    JOIN pg_namespace tn ON tn.oid = tc.relnamespace
    JOIN pg_proc fn_p ON fn_p.oid = t.tgfoid
    JOIN pg_namespace fn_ns ON fn_ns.oid = fn_p.pronamespace
    LEFT JOIN pg_language fl ON fl.oid = fn_p.prolang
    WHERE tn.nspname = current_schema()
      AND tc.relname IN ('run_authorizations', 'run_authorization_revocations')
  ), '[]'::json)
) AS snapshot
`.trim();

/** 读取目录快照；查询失败/快照缺失/结构不全一律上抛，不吞错、不默认就绪。 */
export const runAuthorizationSchemaSnapshot = (conn: PgConnection): RunAuthorizationSchemaSnapshot => {
  const row = conn.prepare(RUN_AUTHORIZATION_SCHEMA_SNAPSHOT_SQL).get() as { snapshot?: unknown } | undefined;
  return parseSnapshot(row?.snapshot);
};

/** 真实就绪：缺陷清单为空。 */
export const runAuthorizationSchemaReady = (conn: PgConnection): boolean =>
  runAuthorizationSchemaDefects(runAuthorizationSchemaSnapshot(conn)).length === 0;

/** 断言真实就绪；仍残缺则抛错（调用方必须在登记属主/写缓存之前调用）。 */
export const assertRunAuthorizationSchema = (conn: PgConnection, context: string): void => {
  const defects = runAuthorizationSchemaDefects(runAuthorizationSchemaSnapshot(conn));
  if (defects.length > 0) {
    throw new Error(`${context}：run 授权 schema 未真实就绪（${defects.join('; ')}）`);
  }
};

/** 就绪门：已就绪直接通过；否则重放迁移文本后复验真实键定义，仍残缺即抛错（不登记、不写缓存）。
 *  分工（DEC1C3RB1AR/CR02）：本入口供测试与独立就绪门直用；生产路径经
 *  ensureExplicitDecisionSchemaCurrent(isUpToDate=controlMigrationsUpToDate，已含本模块 defects)
 *  触发重放，再由 store.ts 首灌/既有 schema/控制库三处 assertRunAuthorizationSchema 复验，
 *  覆盖等价不弱化。 */
export const ensureRunAuthorizationSchemaCurrent = (
  conn: PgConnection,
  context: string,
  isUpToDate: () => boolean,
  applyAll: () => void,
): void => {
  if (isUpToDate()) return;
  applyAll();
  assertRunAuthorizationSchema(conn, `${context}：重放迁移后仍不完整`);
};

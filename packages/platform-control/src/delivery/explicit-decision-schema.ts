/** EL-09/DEC1A 普通决策显式账 schema 真实就绪校验（只读目录，不改数据/权限/DDL）。
 *
 *  判据按 el-09-explicit-decisions.sql 与 el-09-next-round-authority.sql（DEC2A1 后轮权威账）的真实键定义：目标 schema（current_schema()）内表 relkind、
 *  列存在/NOT NULL/确切类型（format_type 含 typmod）、PK/UNIQUE/FK 的约束类型/列序/引用
 *  （FK 必须引用同 schema 同表同列）、CHECK 已校验（convalidated）且表达式按受限语法逐字面量/布尔结构
 *  比对（PG 反解析的 ::text 与 IN→ANY 已知转写及冗余括号等价，未知构造拒绝）、命名索引的唯一性/
 *  有效就绪/键列序/局部谓词（explicit_decisions_retracts_uq 仅覆盖 retracts_evidence_id IS NOT NULL）。
 *  DEC2A2：后轮权威账守卫触发器与函数实体同批校验——挂表/非内部/启用 'O'/事件位精确 BEFORE ROW
 *  UPDATE+DELETE/无 WHEN/无列过滤/无参数/无转义表；函数按 tgfoid 实际指向核同 schema/名/零参/
 *  返回 trigger/plpgsql，守卫体与迁移 $fn$ 原件全等（仅规范化 CRLF 与首尾空白后比对，预期为
 *  模块内常量，不基于被查库导出）。
 *  只查名字不足：同名弱 CHECK、换列、类型漂移、同名非唯一、错列、错域、未验证、缺件、守卫触发器
 *  缺失/禁用/换绑/错事件/同名弱函数均判不完整；
 *  任何残缺拒绝就绪，不尝试修复或改迁移。
 *
 *  缓存边界：本模块单次调用只发一条目录查询（pg_class/pg_attribute/pg_constraint/pg_index），
 *  仅在控制库/模板就绪路径（PlatformStore 构造与模板供给）的进程内缓存未命中时调用一次；
 *  业务读写路径不调用。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { explicitDecisionPredicateMatches } from './explicit-decision-predicates.js';

export interface ExplicitDecisionSchemaRelation {
  schema: string;
  name: string;
  kind: string;
}

export interface ExplicitDecisionSchemaColumn {
  schema: string;
  table: string;
  name: string;
  notNull: boolean;
  type: string;
}

export interface ExplicitDecisionSchemaConstraint {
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

export interface ExplicitDecisionSchemaIndex {
  schema: string;
  table: string;
  name: string;
  unique: boolean;
  valid: boolean;
  keyColumns: string[];
  predicate: string | null;
}

export interface ExplicitDecisionSchemaTrigger {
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

export interface ExplicitDecisionSchemaSnapshot {
  schema: string;
  relations: ExplicitDecisionSchemaRelation[];
  columns: ExplicitDecisionSchemaColumn[];
  constraints: ExplicitDecisionSchemaConstraint[];
  indexes: ExplicitDecisionSchemaIndex[];
  triggers: ExplicitDecisionSchemaTrigger[];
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

/** 四条表/约束/索引定义逐项照 el-09-explicit-decisions.sql 与 el-09-next-round-authority.sql（DEC2A1 后轮权威账，不靠名字推断）。 */
const EXPECTED_TABLES: readonly ExpectedTable[] = [
  {
    name: 'explicit_decisions',
    nullable: ['target_visit_id', 'target_form_id', 'target_field_name', 'correction_id', 'retracts_evidence_id'],
    columns: columnsOf(`
      evidence_id idempotency_key tenant_id project_id org_id region_id actor_id role_id run_id scenario_id
      schema_version target_object_type target_business_object_id target_version target_revision target_sha256
      target_visit_id target_form_id target_field_name knowledge_entry_id knowledge_revision knowledge_content_digest
      knowledge_scope decision reason_code rationale next_round_planned_round_id next_round_criterion_id
      next_round_status usage_events correction_id retracts_evidence_id observed_at source_event_id state`,
    ['target_revision', 'knowledge_revision']),
    constraints: [
      { name: 'explicit_decisions_pkey', type: 'p', columns: [...SCOPE, 'evidence_id'] },
      { name: 'explicit_decisions_evidence_uq', type: 'u', columns: ['evidence_id'] },
      { name: 'explicit_decisions_idempotency_uq', type: 'u', columns: [...SCOPE, 'idempotency_key'] },
      {
        name: 'explicit_decisions_retracts_fk',
        type: 'f',
        columns: [...SCOPE, 'retracts_evidence_id'],
        referencedTable: 'explicit_decisions',
        referencedColumns: [...SCOPE, 'evidence_id'],
      },
      check(
        'explicit_decisions_scope_ck',
        "btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> ''",
      ),
      check(
        'explicit_decisions_meta_ck',
        "btrim(evidence_id) <> '' AND btrim(idempotency_key) <> '' AND btrim(actor_id) <> '' AND btrim(role_id) <> '' AND btrim(run_id) <> '' AND btrim(scenario_id) <> '' AND btrim(source_event_id) <> '' AND btrim(observed_at) <> ''",
      ),
      check('explicit_decisions_schema_ck', "schema_version = 'decision-evidence/v1'"),
      check(
        'explicit_decisions_decision_ck',
        "decision IN ('ADOPTED', 'REJECTED', 'DEFERRED', 'NOT_USED')",
      ),
      check(
        'explicit_decisions_reason_ck',
        "reason_code IN ('APPLICABLE', 'CONDITION_MISMATCH', 'PROJECT_SPECIFIC', 'OUT_OF_SCOPE', 'WRONG_VERSION', 'CONFLICT', 'INSUFFICIENT_EVIDENCE', 'OTHER')",
      ),
      check(
        'explicit_decisions_state_ck',
        "(state = 'ACTIVE' AND retracts_evidence_id IS NULL) OR (state = 'RETRACTED' AND retracts_evidence_id IS NOT NULL AND retracts_evidence_id <> evidence_id)",
      ),
      check(
        'explicit_decisions_target_ck',
        "btrim(target_object_type) <> '' AND btrim(target_business_object_id) <> '' AND btrim(target_version) <> '' AND target_revision >= 1 AND target_sha256 ~ '^[0-9a-f]{64}$'",
      ),
      check(
        'explicit_decisions_knowledge_ck',
        "btrim(knowledge_entry_id) <> '' AND knowledge_revision >= 1 AND knowledge_content_digest ~ '^[0-9a-f]{64}$' AND knowledge_scope IN ('shared', 'plugin', 'project')",
      ),
      check(
        'explicit_decisions_next_round_ck',
        "btrim(next_round_planned_round_id) <> '' AND btrim(next_round_criterion_id) <> '' AND next_round_status IN ('PENDING', 'PASSED', 'FAILED', 'NOT_RUN')",
      ),
      check(
        'explicit_decisions_active_initial_ck',
        "state <> 'ACTIVE' OR next_round_status = 'PENDING'",
      ),
    ],
    indexes: [
      {
        name: 'explicit_decisions_retracts_uq',
        unique: true,
        columns: [...SCOPE, 'retracts_evidence_id'],
        predicate: 'retracts_evidence_id IS NOT NULL',
      },
      { name: 'explicit_decisions_scope_idx', unique: false, columns: [...SCOPE, 'observed_at'], predicate: null },
    ],
  },
  {
    name: 'explicit_decision_outbox',
    nullable: ['delivered_at'],
    columns: columnsOf(`
      outbox_event_id tenant_id project_id org_id region_id evidence_id event_type idempotency_key payload state
      created_at delivered_at`),
    constraints: [
      { name: 'explicit_decision_outbox_pkey', type: 'p', columns: [...SCOPE, 'outbox_event_id'] },
      {
        name: 'explicit_decision_outbox_evidence_uq',
        type: 'u',
        columns: [...SCOPE, 'evidence_id', 'event_type'],
      },
      {
        name: 'explicit_decision_outbox_idempotency_uq',
        type: 'u',
        columns: [...SCOPE, 'idempotency_key', 'event_type'],
      },
      {
        name: 'explicit_decision_outbox_evidence_fk',
        type: 'f',
        columns: [...SCOPE, 'evidence_id'],
        referencedTable: 'explicit_decisions',
        referencedColumns: [...SCOPE, 'evidence_id'],
      },
      check(
        'explicit_decision_outbox_scope_ck',
        "btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> '' AND btrim(evidence_id) <> ''",
      ),
      check(
        'explicit_decision_outbox_event_ck',
        "event_type IN ('explicit-decision.recorded.v1', 'explicit-decision.retracted.v1')",
      ),
      check(
        'explicit_decision_outbox_state_ck',
        "(state = 'PENDING' AND delivered_at IS NULL) OR (state = 'DELIVERED' AND delivered_at IS NOT NULL AND btrim(delivered_at) <> '')",
      ),
      check(
        'explicit_decision_outbox_payload_ck',
        "btrim(payload) <> '' AND btrim(idempotency_key) <> '' AND btrim(created_at) <> ''",
      ),
    ],
    indexes: [
      {
        name: 'explicit_decision_outbox_pending_idx',
        unique: false,
        columns: [...SCOPE, 'state', 'created_at'],
        predicate: null,
      },
    ],
  },
  {
    name: 'explicit_decision_receipt_links',
    nullable: [],
    columns: columnsOf(`
      evidence_id receipt_id tenant_id project_id org_id region_id run_id artifact_id artifact_version
      artifact_revision artifact_sha256 bound_by bound_at`, ['artifact_revision']),
    constraints: [
      { name: 'explicit_decision_receipt_links_pkey', type: 'p', columns: [...SCOPE, 'evidence_id'] },
      { name: 'explicit_decision_receipt_links_receipt_uq', type: 'u', columns: ['receipt_id'] },
      {
        name: 'explicit_decision_receipt_links_evidence_fk',
        type: 'f',
        columns: [...SCOPE, 'evidence_id'],
        referencedTable: 'explicit_decisions',
        referencedColumns: [...SCOPE, 'evidence_id'],
      },
      check(
        'explicit_decision_receipt_links_scope_ck',
        "btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> ''",
      ),
      check(
        'explicit_decision_receipt_links_meta_ck',
        "btrim(receipt_id) <> '' AND btrim(run_id) <> '' AND btrim(artifact_id) <> '' AND btrim(artifact_version) <> '' AND btrim(bound_by) <> '' AND btrim(bound_at) <> ''",
      ),
      check(
        'explicit_decision_receipt_links_target_ck',
        "artifact_revision >= 1 AND artifact_sha256 ~ '^[0-9a-f]{64}$'",
      ),
    ],
    indexes: [
      {
        name: 'explicit_decision_receipt_links_scope_idx',
        unique: false,
        columns: [...SCOPE, 'receipt_id'],
        predicate: null,
      },
    ],
  },
  {
    name: 'explicit_decision_next_round_authority',
    nullable: ['target_visit_id', 'target_form_id', 'target_field_name'],
    columns: columnsOf(`
      receipt_id evidence_id project_id org_id region_id
      target_object_type target_business_object_id target_version target_revision target_sha256
      target_visit_id target_form_id target_field_name knowledge_entry_id knowledge_revision knowledge_content_digest
      knowledge_scope run_id planned_round_id criterion_id outcome observed_at source status
      tenant_id recorded_at recorded_by`,
    ['target_revision', 'knowledge_revision']),
    constraints: [
      { name: 'explicit_decision_next_round_authority_pkey', type: 'p', columns: [...SCOPE, 'receipt_id'] },
      { name: 'explicit_decision_next_round_authority_receipt_uq', type: 'u', columns: ['receipt_id'] },
      { name: 'explicit_decision_next_round_authority_source_uq', type: 'u', columns: [...SCOPE, 'source'] },
      {
        name: 'explicit_decision_next_round_authority_evidence_fk',
        type: 'f',
        columns: [...SCOPE, 'evidence_id'],
        referencedTable: 'explicit_decisions',
        referencedColumns: [...SCOPE, 'evidence_id'],
      },
      check(
        'explicit_decision_next_round_authority_scope_ck',
        "btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> '' AND btrim(evidence_id) <> '' AND btrim(receipt_id) <> ''",
      ),
      check(
        'explicit_decision_next_round_authority_target_ck',
        "btrim(target_object_type) <> '' AND btrim(target_business_object_id) <> '' AND btrim(target_version) <> '' AND target_revision >= 1 AND target_sha256 ~ '^[0-9a-f]{64}$'",
      ),
      check(
        'explicit_decision_next_round_authority_knowledge_ck',
        "btrim(knowledge_entry_id) <> '' AND knowledge_revision >= 1 AND knowledge_content_digest ~ '^[0-9a-f]{64}$' AND knowledge_scope IN ('shared', 'plugin', 'project')",
      ),
      check(
        'explicit_decision_next_round_authority_outcome_ck',
        "outcome IN ('IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE')",
      ),
      check(
        'explicit_decision_next_round_authority_status_ck',
        "status IN ('VALID', 'REVOKED')",
      ),
      check(
        'explicit_decision_next_round_authority_meta_ck',
        "btrim(run_id) <> '' AND btrim(planned_round_id) <> '' AND btrim(criterion_id) <> '' AND btrim(observed_at) <> '' AND btrim(source) <> '' AND btrim(recorded_at) <> '' AND btrim(recorded_by) <> ''",
      ),
    ],
    indexes: [
      {
        name: 'explicit_decision_next_round_authority_evidence_idx',
        unique: false,
        columns: [...SCOPE, 'evidence_id'],
        predicate: null,
      },
    ],
  },
];

/** DEC2A2：后轮权威账守卫触发器预期（逐项照 el-09-next-round-authority.sql:58-87，不靠名字推断）。
 *  tgtype 精确 27 = BEFORE(2)+ROW(1)+UPDATE(16)+DELETE(8)；无 WHEN/列过滤/参数/转义表；启用 'O'；
 *  非内部；函数实体按 tgfoid 实际指向核同 schema/名/零参/返回 trigger/plpgsql。 */
const EXPECTED_GUARD_TRIGGER = {
  table: 'explicit_decision_next_round_authority',
  name: 'explicit_decision_next_round_authority_guard_trg',
  functionName: 'explicit_decision_next_round_authority_guard',
  eventType: 27,
} as const;

/** 守卫体原件：逐字照 el-09-next-round-authority.sql:61-73（$fn$ 定界符之间文本；PG 两侧存首尾
 *  换行，比对前仅按 normalizeGuardBody 规范化 CRLF 与首尾空白，不做其他任何转写）。 */
const EXPECTED_GUARD_BODY = [
  'BEGIN',
  "  IF TG_OP = 'DELETE' THEN",
  "    RAISE EXCEPTION 'explicit_decision_next_round_authority append-only: DELETE rejected';",
  '  END IF;',
  "  IF OLD.status = 'REVOKED' THEN",
  "    RAISE EXCEPTION 'explicit_decision_next_round_authority REVOKED row is frozen: no revival';",
  '  END IF;',
  "  IF NEW.status <> 'REVOKED'",
  "     OR (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN",
  "    RAISE EXCEPTION 'explicit_decision_next_round_authority: only status VALID->REVOKED may change, all other columns immutable';",
  '  END IF;',
  '  RETURN NEW;',
  'END;',
].join('\n');

/** 守卫体比对规范化：仅 CRLF→LF 与去首尾空白。 */
const normalizeGuardBody = (body: string): string => body.replace(/\r\n/g, '\n').trim();

const sameColumns = (actual: readonly string[], expected: readonly string[]): boolean =>
  actual.length === expected.length && actual.every((column, index) => column === expected[index]);

const checkConstraint = (
  table: ExpectedTable,
  constraints: readonly ExplicitDecisionSchemaConstraint[],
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
export const explicitDecisionSchemaDefects = (snapshot: ExplicitDecisionSchemaSnapshot): string[] => {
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
  // DEC2A2：守卫触发器目录级核对——按挂表+名取行（换绑到别表、被删均不通过）；内部触发器
  //（FK 系统触发器）不参与判定；权威账表上多余的非内部触发器一律拒绝。函数实体按 tgfoid
  // 实际指向的 pg_proc 行核对，不是按名另找。
  const authorityTriggers = snapshot.triggers.filter((item) => item.table === EXPECTED_GUARD_TRIGGER.table);
  const guard = authorityTriggers.find((item) => item.name === EXPECTED_GUARD_TRIGGER.name);
  if (guard === undefined) {
    defects.push(`${EXPECTED_GUARD_TRIGGER.table}: missing trigger ${EXPECTED_GUARD_TRIGGER.name}`);
  } else {
    if (guard.schema !== schema) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger lives in schema ${guard.schema}, expected ${schema}`);
    }
    if (guard.internal) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger is internal, expected non-internal`);
    }
    if (guard.enabled !== 'O') {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger enabled='${guard.enabled}', expected 'O'`);
    }
    if (guard.eventType !== EXPECTED_GUARD_TRIGGER.eventType) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger event mask ${guard.eventType}, expected ${EXPECTED_GUARD_TRIGGER.eventType} (BEFORE ROW UPDATE+DELETE)`);
    }
    if (guard.hasWhen) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger has WHEN clause, expected none`);
    }
    if (guard.columnFilter !== null && guard.columnFilter !== 0) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger column filter over ${guard.columnFilter} column(s), expected none`);
    }
    if (guard.argCount !== 0) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger carries ${guard.argCount} argument(s), expected none`);
    }
    if (guard.transitionOldTable !== null) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger has transition OLD TABLE ${guard.transitionOldTable}, expected none`);
    }
    if (guard.transitionNewTable !== null) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger has transition NEW TABLE ${guard.transitionNewTable}, expected none`);
    }
    if (guard.functionSchema !== schema) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger function lives in schema ${guard.functionSchema}, expected ${schema}`);
    }
    if (guard.functionName !== EXPECTED_GUARD_TRIGGER.functionName) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger function ${guard.functionName}, expected ${EXPECTED_GUARD_TRIGGER.functionName}`);
    }
    if (guard.functionArgCount !== 0) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger function has ${guard.functionArgCount} argument(s), expected 0`);
    }
    if (guard.functionArgNames.length !== 0) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger function arg names [${guard.functionArgNames.join(',')}], expected none`);
    }
    if (guard.functionReturnType !== 'trigger') {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger function returns ${guard.functionReturnType}, expected trigger`);
    }
    if (guard.functionLanguage !== 'plpgsql') {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger function language ${guard.functionLanguage}, expected plpgsql`);
    }
    if (typeof guard.functionBody !== 'string' || guard.functionBody === '') {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger function body missing`);
    } else if (normalizeGuardBody(guard.functionBody) !== normalizeGuardBody(EXPECTED_GUARD_BODY)) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}.${guard.name}: trigger function body != migration original (only CRLF and leading/trailing whitespace may differ)`);
    }
  }
  for (const extra of authorityTriggers) {
    if (extra.name !== EXPECTED_GUARD_TRIGGER.name && !extra.internal) {
      defects.push(`${EXPECTED_GUARD_TRIGGER.table}: unexpected trigger ${extra.name}`);
    }
  }
  return defects;
};

const parseSnapshot = (raw: unknown): ExplicitDecisionSchemaSnapshot => {
  if (typeof raw === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`显式决策 schema 目录快照 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`);
    }
    return parseSnapshot(parsed);
  }
  if (raw === null || raw === undefined || typeof raw !== 'object') {
    throw new Error('显式决策 schema 目录快照缺失或非对象：拒绝判定就绪。');
  }
  const candidate = raw as Partial<ExplicitDecisionSchemaSnapshot>;
  if (
    typeof candidate.schema !== 'string'
    || candidate.schema === ''
    || !Array.isArray(candidate.relations)
    || !Array.isArray(candidate.columns)
    || !Array.isArray(candidate.constraints)
    || !Array.isArray(candidate.indexes)
    || !Array.isArray(candidate.triggers)
  ) {
    throw new Error('显式决策 schema 目录快照结构不完整：拒绝判定就绪。');
  }
  return candidate as ExplicitDecisionSchemaSnapshot;
};

/** 单条只读目录查询：PK/UNIQUE/FK/CHECK、索引键列与局部谓词、列与 NOT NULL、守卫触发器与函数
 *  实体（pg_trigger×pg_proc：启用/事件位/WHEN/列过滤/参数/转义表/返回/语言/函数体），限定 current_schema()。 */
export const EXPLICIT_DECISION_SCHEMA_SNAPSHOT_SQL = `
SELECT json_build_object(
  'schema', current_schema(),
  'relations', COALESCE((
    SELECT json_agg(json_build_object('schema', n.nspname, 'name', c.relname, 'kind', c.relkind::text) ORDER BY c.relname)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema()
      AND c.relname IN ('explicit_decisions', 'explicit_decision_outbox', 'explicit_decision_receipt_links', 'explicit_decision_next_round_authority')
      AND c.relkind = 'r'
  ), '[]'::json),
  'columns', COALESCE((
    SELECT json_agg(json_build_object('schema', n.nspname, 'table', c.relname, 'name', a.attname, 'notNull', a.attnotnull, 'type', format_type(a.atttypid, a.atttypmod)) ORDER BY c.relname, a.attnum)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE n.nspname = current_schema()
      AND c.relname IN ('explicit_decisions', 'explicit_decision_outbox', 'explicit_decision_receipt_links', 'explicit_decision_next_round_authority')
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
      AND c.relname IN ('explicit_decisions', 'explicit_decision_outbox', 'explicit_decision_receipt_links', 'explicit_decision_next_round_authority')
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
      AND t.relname IN ('explicit_decisions', 'explicit_decision_outbox', 'explicit_decision_receipt_links', 'explicit_decision_next_round_authority')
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
      AND tc.relname IN ('explicit_decisions', 'explicit_decision_outbox', 'explicit_decision_receipt_links', 'explicit_decision_next_round_authority')
  ), '[]'::json)
) AS snapshot
`.trim();

/** 读取目录快照；查询失败/快照缺失/结构不全一律上抛，不吞错、不默认就绪。 */
export const explicitDecisionSchemaSnapshot = (conn: PgConnection): ExplicitDecisionSchemaSnapshot => {
  const row = conn.prepare(EXPLICIT_DECISION_SCHEMA_SNAPSHOT_SQL).get() as { snapshot?: unknown } | undefined;
  return parseSnapshot(row?.snapshot);
};

/** 真实就绪：缺陷清单为空。 */
export const explicitDecisionSchemaReady = (conn: PgConnection): boolean =>
  explicitDecisionSchemaDefects(explicitDecisionSchemaSnapshot(conn)).length === 0;

/** 断言真实就绪；仍残缺则抛错（调用方必须在登记属主/写缓存之前调用）。 */
export const assertExplicitDecisionSchema = (conn: PgConnection, context: string): void => {
  const defects = explicitDecisionSchemaDefects(explicitDecisionSchemaSnapshot(conn));
  if (defects.length > 0) {
    throw new Error(`${context}：显式决策 schema 未真实就绪（${defects.join('; ')}）`);
  }
};

/** 就绪门：已就绪直接通过；否则重放迁移文本后复验真实键定义，仍残缺即抛错（不登记、不写缓存）。 */
export const ensureExplicitDecisionSchemaCurrent = (
  conn: PgConnection,
  context: string,
  isUpToDate: () => boolean,
  applyAll: () => void,
): void => {
  if (isUpToDate()) return;
  applyAll();
  assertExplicitDecisionSchema(conn, `${context}：重放迁移后仍不完整`);
};

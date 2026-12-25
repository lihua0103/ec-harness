/** EL-09/DEC1A 显式决策 schema 真实就绪校验：无库测试（假连接只回目录快照，不连 PG、不执行 SQL）。
 *  覆盖：完整真实定义通过、同名表缺内联唯一键（架构 QA 反例）、同名非唯一索引、局部谓词、
 *  错列/错引用、错域、未验证约束、缺列/NOT NULL、重放门（坏→重放→仍坏抛错不成功）、错误传播。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  EXPLICIT_DECISION_SCHEMA_SNAPSHOT_SQL,
  assertExplicitDecisionSchema,
  ensureExplicitDecisionSchemaCurrent,
  explicitDecisionSchemaDefects,
  explicitDecisionSchemaReady,
  explicitDecisionSchemaSnapshot,
  type ExplicitDecisionSchemaColumn,
  type ExplicitDecisionSchemaConstraint,
  type ExplicitDecisionSchemaIndex,
  type ExplicitDecisionSchemaSnapshot,
  type ExplicitDecisionSchemaTrigger,
} from '../src/delivery/explicit-decision-schema.js';

const SCOPE = ['tenant_id', 'project_id', 'org_id', 'region_id'] as const;
const SCHEMA = 'public';

const relation = (name: string) => ({ schema: SCHEMA, name, kind: 'r' });
const column = (
  table: string,
  name: string,
  notNull: boolean,
  type = 'text',
): ExplicitDecisionSchemaColumn => ({
  schema: SCHEMA, table, name, notNull, type,
});
const cols = (
  table: string,
  text: string,
  nullable: readonly string[],
  integers: readonly string[] = [],
): ExplicitDecisionSchemaColumn[] =>
  text.trim().split(/\s+/).map((name) => column(table, name, !nullable.includes(name), integers.includes(name) ? 'integer' : 'text'));
const constraint = (
  table: string,
  name: string,
  type: string,
  keyColumns: readonly string[],
  extra: Partial<ExplicitDecisionSchemaConstraint> = {},
): ExplicitDecisionSchemaConstraint => ({
  schema: SCHEMA,
  table,
  name,
  type,
  validated: true,
  keyColumns: [...keyColumns],
  referencedSchema: null,
  referencedTable: null,
  referencedColumns: null,
  expression: null,
  ...extra,
});
const fk = (
  table: string,
  name: string,
  keyColumns: readonly string[],
  referencedTable: string,
  referencedColumns: readonly string[],
): ExplicitDecisionSchemaConstraint => constraint(table, name, 'f', keyColumns, {
  referencedSchema: SCHEMA,
  referencedTable,
  referencedColumns: [...referencedColumns],
});
const check = (table: string, name: string, expression: string): ExplicitDecisionSchemaConstraint =>
  constraint(table, name, 'c', [], { expression });
const index = (
  table: string,
  name: string,
  unique: boolean,
  keyColumns: readonly string[],
  predicate: string | null = null,
): ExplicitDecisionSchemaIndex => ({
  schema: SCHEMA, table, name, unique, valid: true, keyColumns: [...keyColumns], predicate,
});

/** 独立于实现逐项抄自 pg/migrations/el-09-explicit-decisions.sql 与 el-09-next-round-authority.sql（DEC2A1）的真实定义夹具。 */
const validSnapshot = (): ExplicitDecisionSchemaSnapshot => ({
  schema: SCHEMA,
  relations: [
    relation('explicit_decisions'),
    relation('explicit_decision_outbox'),
    relation('explicit_decision_receipt_links'),
    relation('explicit_decision_next_round_authority'),
  ],
  columns: [
    ...cols('explicit_decisions', `
      evidence_id idempotency_key tenant_id project_id org_id region_id actor_id role_id run_id scenario_id
      schema_version target_object_type target_business_object_id target_version target_revision target_sha256
      target_visit_id target_form_id target_field_name knowledge_entry_id knowledge_revision knowledge_content_digest
      knowledge_scope decision reason_code rationale next_round_planned_round_id next_round_criterion_id
      next_round_status usage_events correction_id retracts_evidence_id observed_at source_event_id state`,
    ['target_visit_id', 'target_form_id', 'target_field_name', 'correction_id', 'retracts_evidence_id'],
    ['target_revision', 'knowledge_revision']),
    ...cols('explicit_decision_outbox', `
      outbox_event_id tenant_id project_id org_id region_id evidence_id event_type idempotency_key payload state
      created_at delivered_at`, ['delivered_at']),
    ...cols('explicit_decision_receipt_links', `
      evidence_id receipt_id tenant_id project_id org_id region_id run_id artifact_id artifact_version
      artifact_revision artifact_sha256 bound_by bound_at`, [], ['artifact_revision']),
    ...cols('explicit_decision_next_round_authority', `
      receipt_id evidence_id project_id org_id region_id
      target_object_type target_business_object_id target_version target_revision target_sha256
      target_visit_id target_form_id target_field_name knowledge_entry_id knowledge_revision knowledge_content_digest
      knowledge_scope run_id planned_round_id criterion_id outcome observed_at source status
      tenant_id recorded_at recorded_by`,
    ['target_visit_id', 'target_form_id', 'target_field_name'],
    ['target_revision', 'knowledge_revision']),
  ],
  constraints: [
    constraint('explicit_decisions', 'explicit_decisions_pkey', 'p', [...SCOPE, 'evidence_id']),
    constraint('explicit_decisions', 'explicit_decisions_evidence_uq', 'u', ['evidence_id']),
    constraint('explicit_decisions', 'explicit_decisions_idempotency_uq', 'u', [...SCOPE, 'idempotency_key']),
    fk('explicit_decisions', 'explicit_decisions_retracts_fk',
      [...SCOPE, 'retracts_evidence_id'], 'explicit_decisions', [...SCOPE, 'evidence_id']),
    check('explicit_decisions', 'explicit_decisions_scope_ck',
      "((((btrim(tenant_id) <> ''::text) AND (btrim(project_id) <> ''::text)) AND (btrim(org_id) <> ''::text)) AND (btrim(region_id) <> ''::text))"),
    check('explicit_decisions', 'explicit_decisions_meta_ck',
      "((((((((btrim(evidence_id) <> ''::text) AND (btrim(idempotency_key) <> ''::text)) AND (btrim(actor_id) <> ''::text)) AND (btrim(role_id) <> ''::text)) AND (btrim(run_id) <> ''::text)) AND (btrim(scenario_id) <> ''::text)) AND (btrim(source_event_id) <> ''::text)) AND (btrim(observed_at) <> ''::text))"),
    check('explicit_decisions', 'explicit_decisions_schema_ck',
      "(schema_version = 'decision-evidence/v1'::text)"),
    check('explicit_decisions', 'explicit_decisions_decision_ck',
      "(decision = ANY (ARRAY['ADOPTED'::text, 'REJECTED'::text, 'DEFERRED'::text, 'NOT_USED'::text]))"),
    check('explicit_decisions', 'explicit_decisions_reason_ck',
      "(reason_code = ANY (ARRAY['APPLICABLE'::text, 'CONDITION_MISMATCH'::text, 'PROJECT_SPECIFIC'::text, 'OUT_OF_SCOPE'::text, 'WRONG_VERSION'::text, 'CONFLICT'::text, 'INSUFFICIENT_EVIDENCE'::text, 'OTHER'::text]))"),
    check('explicit_decisions', 'explicit_decisions_state_ck',
      "(((state = 'ACTIVE'::text) AND (retracts_evidence_id IS NULL)) OR ((state = 'RETRACTED'::text) AND (retracts_evidence_id IS NOT NULL) AND (retracts_evidence_id <> evidence_id)))"),
    check('explicit_decisions', 'explicit_decisions_target_ck',
      "(((((btrim(target_object_type) <> ''::text) AND (btrim(target_business_object_id) <> ''::text)) AND (btrim(target_version) <> ''::text)) AND (target_revision >= 1)) AND (target_sha256 ~ '^[0-9a-f]{64}$'::text))"),
    check('explicit_decisions', 'explicit_decisions_knowledge_ck',
      "((((btrim(knowledge_entry_id) <> ''::text) AND (knowledge_revision >= 1)) AND (knowledge_content_digest ~ '^[0-9a-f]{64}$'::text)) AND (knowledge_scope = ANY (ARRAY['shared'::text, 'plugin'::text, 'project'::text])))"),
    check('explicit_decisions', 'explicit_decisions_next_round_ck',
      "(((btrim(next_round_planned_round_id) <> ''::text) AND (btrim(next_round_criterion_id) <> ''::text)) AND (next_round_status = ANY (ARRAY['PENDING'::text, 'PASSED'::text, 'FAILED'::text, 'NOT_RUN'::text])))"),
    check('explicit_decisions', 'explicit_decisions_active_initial_ck',
      "((state <> 'ACTIVE'::text) OR (next_round_status = 'PENDING'::text))"),
    constraint('explicit_decision_outbox', 'explicit_decision_outbox_pkey', 'p', [...SCOPE, 'outbox_event_id']),
    constraint('explicit_decision_outbox', 'explicit_decision_outbox_evidence_uq', 'u',
      [...SCOPE, 'evidence_id', 'event_type']),
    constraint('explicit_decision_outbox', 'explicit_decision_outbox_idempotency_uq', 'u',
      [...SCOPE, 'idempotency_key', 'event_type']),
    fk('explicit_decision_outbox', 'explicit_decision_outbox_evidence_fk',
      [...SCOPE, 'evidence_id'], 'explicit_decisions', [...SCOPE, 'evidence_id']),
    check('explicit_decision_outbox', 'explicit_decision_outbox_scope_ck',
      "(((((btrim(tenant_id) <> ''::text) AND (btrim(project_id) <> ''::text)) AND (btrim(org_id) <> ''::text)) AND (btrim(region_id) <> ''::text)) AND (btrim(evidence_id) <> ''::text))"),
    check('explicit_decision_outbox', 'explicit_decision_outbox_event_ck',
      "(event_type = ANY (ARRAY['explicit-decision.recorded.v1'::text, 'explicit-decision.retracted.v1'::text]))"),
    check('explicit_decision_outbox', 'explicit_decision_outbox_state_ck',
      "(((state = 'PENDING'::text) AND (delivered_at IS NULL)) OR (((state = 'DELIVERED'::text) AND (delivered_at IS NOT NULL)) AND (btrim(delivered_at) <> ''::text)))"),
    check('explicit_decision_outbox', 'explicit_decision_outbox_payload_ck',
      "(((btrim(payload) <> ''::text) AND (btrim(idempotency_key) <> ''::text)) AND (btrim(created_at) <> ''::text))"),
    constraint('explicit_decision_receipt_links', 'explicit_decision_receipt_links_pkey', 'p',
      [...SCOPE, 'evidence_id']),
    constraint('explicit_decision_receipt_links', 'explicit_decision_receipt_links_receipt_uq', 'u',
      ['receipt_id']),
    fk('explicit_decision_receipt_links', 'explicit_decision_receipt_links_evidence_fk',
      [...SCOPE, 'evidence_id'], 'explicit_decisions', [...SCOPE, 'evidence_id']),
    check('explicit_decision_receipt_links', 'explicit_decision_receipt_links_scope_ck',
      "((((btrim(tenant_id) <> ''::text) AND (btrim(project_id) <> ''::text)) AND (btrim(org_id) <> ''::text)) AND (btrim(region_id) <> ''::text))"),
    check('explicit_decision_receipt_links', 'explicit_decision_receipt_links_meta_ck',
      "(((((btrim(receipt_id) <> ''::text) AND (btrim(run_id) <> ''::text)) AND (btrim(artifact_id) <> ''::text)) AND (btrim(artifact_version) <> ''::text)) AND (btrim(bound_by) <> ''::text)) AND (btrim(bound_at) <> ''::text)"),
    check('explicit_decision_receipt_links', 'explicit_decision_receipt_links_target_ck',
      "((artifact_revision >= 1) AND (artifact_sha256 ~ '^[0-9a-f]{64}$'::text))"),
    constraint('explicit_decision_next_round_authority', 'explicit_decision_next_round_authority_pkey', 'p',
      [...SCOPE, 'receipt_id']),
    constraint('explicit_decision_next_round_authority', 'explicit_decision_next_round_authority_receipt_uq', 'u',
      ['receipt_id']),
    constraint('explicit_decision_next_round_authority', 'explicit_decision_next_round_authority_source_uq', 'u',
      [...SCOPE, 'source']),
    fk('explicit_decision_next_round_authority', 'explicit_decision_next_round_authority_evidence_fk',
      [...SCOPE, 'evidence_id'], 'explicit_decisions', [...SCOPE, 'evidence_id']),
    check('explicit_decision_next_round_authority', 'explicit_decision_next_round_authority_scope_ck',
      "((((((btrim(tenant_id) <> ''::text) AND (btrim(project_id) <> ''::text)) AND (btrim(org_id) <> ''::text)) AND (btrim(region_id) <> ''::text)) AND (btrim(evidence_id) <> ''::text)) AND (btrim(receipt_id) <> ''::text))"),
    check('explicit_decision_next_round_authority', 'explicit_decision_next_round_authority_target_ck',
      "(((((btrim(target_object_type) <> ''::text) AND (btrim(target_business_object_id) <> ''::text)) AND (btrim(target_version) <> ''::text)) AND (target_revision >= 1)) AND (target_sha256 ~ '^[0-9a-f]{64}$'::text))"),
    check('explicit_decision_next_round_authority', 'explicit_decision_next_round_authority_knowledge_ck',
      "((((btrim(knowledge_entry_id) <> ''::text) AND (knowledge_revision >= 1)) AND (knowledge_content_digest ~ '^[0-9a-f]{64}$'::text)) AND (knowledge_scope = ANY (ARRAY['shared'::text, 'plugin'::text, 'project'::text])))"),
    check('explicit_decision_next_round_authority', 'explicit_decision_next_round_authority_outcome_ck',
      "(outcome = ANY (ARRAY['IMPROVED'::text, 'NOT_IMPROVED'::text, 'INCONCLUSIVE'::text]))"),
    check('explicit_decision_next_round_authority', 'explicit_decision_next_round_authority_status_ck',
      "(status = ANY (ARRAY['VALID'::text, 'REVOKED'::text]))"),
    check('explicit_decision_next_round_authority', 'explicit_decision_next_round_authority_meta_ck',
      "(((((((btrim(run_id) <> ''::text) AND (btrim(planned_round_id) <> ''::text)) AND (btrim(criterion_id) <> ''::text)) AND (btrim(observed_at) <> ''::text)) AND (btrim(source) <> ''::text)) AND (btrim(recorded_at) <> ''::text)) AND (btrim(recorded_by) <> ''::text))"),
  ],
  indexes: [
    index('explicit_decisions', 'explicit_decisions_retracts_uq', true,
      [...SCOPE, 'retracts_evidence_id'], 'retracts_evidence_id IS NOT NULL'),
    index('explicit_decisions', 'explicit_decisions_scope_idx', false, [...SCOPE, 'observed_at']),
    index('explicit_decision_outbox', 'explicit_decision_outbox_pending_idx', false,
      [...SCOPE, 'state', 'created_at']),
    index('explicit_decision_receipt_links', 'explicit_decision_receipt_links_scope_idx', false,
      [...SCOPE, 'receipt_id']),
    index('explicit_decision_next_round_authority', 'explicit_decision_next_round_authority_evidence_idx', false,
      [...SCOPE, 'evidence_id']),
  ],
  triggers: [guardTrigger()],
});

interface FakeCatalog {
  calls: string[];
  conn: PgConnection;
}

const fakeConn = (read: () => unknown): FakeCatalog => {
  const calls: string[] = [];
  const conn = {
    prepare(sql: string) {
      calls.push(sql);
      return { get: () => read() };
    },
  } as unknown as PgConnection;
  return { calls, conn };
};

const withSnapshot = (snapshot: unknown): FakeCatalog => fakeConn(() => ({ snapshot }));

const constraintOf = (
  snapshot: ExplicitDecisionSchemaSnapshot,
  name: string,
): ExplicitDecisionSchemaConstraint => {
  const found = snapshot.constraints.find((item) => item.name === name);
  if (found === undefined) throw new Error(`fixture missing constraint ${name}`);
  return found;
};

const indexOf = (snapshot: ExplicitDecisionSchemaSnapshot, name: string): ExplicitDecisionSchemaIndex => {
  const found = snapshot.indexes.find((item) => item.name === name);
  if (found === undefined) throw new Error(`fixture missing index ${name}`);
  return found;
};

/** 守卫体原件：独立于实现逐字抄自 pg/migrations/el-09-next-round-authority.sql:61-73（$fn$ 之间文本）。 */
const MIGRATION_GUARD_BODY = [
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

/** DEC2A2 守卫触发器夹具：独立照 pg/migrations/el-09-next-round-authority.sql:75-87 真实定义。 */
const guardTrigger = (overrides: Partial<ExplicitDecisionSchemaTrigger> = {}): ExplicitDecisionSchemaTrigger => ({
  schema: SCHEMA,
  table: 'explicit_decision_next_round_authority',
  name: 'explicit_decision_next_round_authority_guard_trg',
  enabled: 'O',
  internal: false,
  eventType: 27,
  hasWhen: false,
  columnFilter: null,
  argCount: 0,
  transitionOldTable: null,
  transitionNewTable: null,
  functionSchema: SCHEMA,
  functionName: 'explicit_decision_next_round_authority_guard',
  functionArgNames: [],
  functionArgCount: 0,
  functionReturnType: 'trigger',
  functionLanguage: 'plpgsql',
  functionBody: MIGRATION_GUARD_BODY,
  ...overrides,
});

const guardTriggerOf = (snapshot: ExplicitDecisionSchemaSnapshot): ExplicitDecisionSchemaTrigger => {
  const found = snapshot.triggers.find((item) => item.name === 'explicit_decision_next_round_authority_guard_trg');
  if (found === undefined) throw new Error('fixture missing trigger explicit_decision_next_round_authority_guard_trg');
  return found;
};

/** 架构 QA 原反例：同名表与三条独立索引都在，但内联 UNIQUE 约束缺席。 */
const missingInlineUniqueSnapshot = (): ExplicitDecisionSchemaSnapshot => {
  const snapshot = validSnapshot();
  snapshot.constraints = snapshot.constraints.filter(
    (item) => item.name !== 'explicit_decisions_evidence_uq'
      && item.name !== 'explicit_decisions_idempotency_uq'
      && item.name !== 'explicit_decision_outbox_evidence_uq',
  );
  return snapshot;
};

/** DEC2A1 旧形态反例：后轮权威账整表缺席（旧库快路径判不就绪→重放补齐）。 */
const stripAuthorityTable = (): ExplicitDecisionSchemaSnapshot => {
  const snapshot = validSnapshot();
  snapshot.relations = snapshot.relations.filter((item) => item.name !== 'explicit_decision_next_round_authority');
  snapshot.columns = snapshot.columns.filter((item) => item.table !== 'explicit_decision_next_round_authority');
  snapshot.constraints = snapshot.constraints.filter((item) => item.table !== 'explicit_decision_next_round_authority');
  snapshot.indexes = snapshot.indexes.filter((item) => item.table !== 'explicit_decision_next_round_authority');
  return snapshot;
};

test('完整真实定义：判据全过，仅一条只读目录查询，不触碰别 schema/不写 DDL', () => {
  const snapshot = validSnapshot();
  assert.deepEqual(explicitDecisionSchemaDefects(snapshot), []);
  const fake = withSnapshot(JSON.stringify(snapshot));
  assert.equal(explicitDecisionSchemaReady(fake.conn), true);
  assert.doesNotThrow(() => assertExplicitDecisionSchema(fake.conn, '测试库'));
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[0], EXPLICIT_DECISION_SCHEMA_SNAPSHOT_SQL);
  assert.match(fake.calls[0], /current_schema\(\)/);
  assert.match(fake.calls[0], /pg_constraint/);
  assert.match(fake.calls[0], /pg_index/);
  assert.match(fake.calls[0], /convalidated/);
  assert.match(fake.calls[0], /pg_get_expr\(ix\.indpred/);
  assert.doesNotMatch(fake.calls[0], /to_regclass|\b(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\b/i);
});

test('架构 QA 反例：同名表+三索引在场但缺内联唯一键→判不就绪并拒绝', () => {
  const snapshot = missingInlineUniqueSnapshot();
  // 表与命名索引仍照旧在场（旧 to_regclass 判据会误判就绪）。
  assert.ok(snapshot.relations.some((item) => item.name === 'explicit_decisions' && item.kind === 'r'));
  assert.ok(snapshot.indexes.some((item) => item.name === 'explicit_decisions_retracts_uq'));
  assert.ok(snapshot.indexes.some((item) => item.name === 'explicit_decision_outbox_pending_idx'));
  const defects = explicitDecisionSchemaDefects(snapshot);
  assert.ok(defects.some((item) => item.includes('missing constraint explicit_decisions_evidence_uq')));
  assert.ok(defects.some((item) => item.includes('missing constraint explicit_decisions_idempotency_uq')));
  assert.ok(defects.some((item) => item.includes('missing constraint explicit_decision_outbox_evidence_uq')));
  const fake = withSnapshot(snapshot);
  assert.equal(explicitDecisionSchemaReady(fake.conn), false);
  assert.throws(
    () => assertExplicitDecisionSchema(fake.conn, '旧库控制库'),
    /旧库控制库：显式决策 schema 未真实就绪.*missing constraint explicit_decisions_evidence_uq/,
  );
});

test('同名索引不唯一/无效/键列错/局部谓词错或被删→逐项拒绝', () => {
  const nonUnique = validSnapshot();
  indexOf(nonUnique, 'explicit_decisions_retracts_uq').unique = false;
  assert.ok(explicitDecisionSchemaDefects(nonUnique)
    .some((item) => item.includes('explicit_decisions_retracts_uq: unique=false, expected true')));

  const invalid = validSnapshot();
  indexOf(invalid, 'explicit_decision_outbox_pending_idx').valid = false;
  assert.ok(explicitDecisionSchemaDefects(invalid)
    .some((item) => item.includes('explicit_decision_outbox_pending_idx: index is not valid/ready')));

  const wrongColumns = validSnapshot();
  indexOf(wrongColumns, 'explicit_decisions_scope_idx').keyColumns = [...SCOPE, 'source_event_id'];
  assert.ok(explicitDecisionSchemaDefects(wrongColumns)
    .some((item) => item.includes('explicit_decisions_scope_idx: index columns')));

  for (const predicate of ['retracts_evidence_id IS NULL', null]) {
    const wrongPredicate = validSnapshot();
    indexOf(wrongPredicate, 'explicit_decisions_retracts_uq').predicate = predicate;
    assert.ok(explicitDecisionSchemaDefects(wrongPredicate)
      .some((item) => item.includes('explicit_decisions_retracts_uq: predicate')));
  }

  const equivalent = validSnapshot();
  indexOf(equivalent, 'explicit_decisions_retracts_uq').predicate = '( retracts_evidence_id   IS NOT NULL )';
  assert.deepEqual(explicitDecisionSchemaDefects(equivalent), []);

  const missingIndex = validSnapshot();
  missingIndex.indexes = missingIndex.indexes.filter((item) => item.name !== 'explicit_decision_receipt_links_scope_idx');
  assert.ok(explicitDecisionSchemaDefects(missingIndex)
    .some((item) => item.includes('missing index explicit_decision_receipt_links_scope_idx')));
});

test('错列/错引用：唯一键列序、外键引用表列与索引列都按真实定义核对', () => {
  const wrongUnique = validSnapshot();
  constraintOf(wrongUnique, 'explicit_decisions_idempotency_uq').keyColumns =
    ['tenant_id', 'project_id', 'org_id', 'region_id', 'evidence_id'];
  assert.ok(explicitDecisionSchemaDefects(wrongUnique)
    .some((item) => item.includes('explicit_decisions_idempotency_uq: key columns')));

  const wrongReferencedTable = validSnapshot();
  constraintOf(wrongReferencedTable, 'explicit_decision_outbox_evidence_fk').referencedTable = 'explicit_decisions_archive';
  assert.ok(explicitDecisionSchemaDefects(wrongReferencedTable)
    .some((item) => item.includes('explicit_decision_outbox_evidence_fk: references table')));

  const wrongReferencedColumns = validSnapshot();
  constraintOf(wrongReferencedColumns, 'explicit_decisions_retracts_fk').referencedColumns =
    [...SCOPE, 'outbox_event_id'];
  assert.ok(explicitDecisionSchemaDefects(wrongReferencedColumns)
    .some((item) => item.includes('explicit_decisions_retracts_fk: referenced columns')));

  const wrongFkColumns = validSnapshot();
  constraintOf(wrongFkColumns, 'explicit_decision_receipt_links_evidence_fk').keyColumns =
    ['tenant_id', 'project_id', 'org_id', 'region_id', 'receipt_id'];
  assert.ok(explicitDecisionSchemaDefects(wrongFkColumns)
    .some((item) => item.includes('explicit_decision_receipt_links_evidence_fk: key columns')));
});

test('错域/错类型：他 schema 同名表/约束/索引、FK 跨 schema、relkind 非表均拒绝', () => {
  const otherSchemaRelation = validSnapshot();
  const relationRow = otherSchemaRelation.relations.find((item) => item.name === 'explicit_decisions');
  assert.ok(relationRow !== undefined);
  relationRow.schema = 'other';
  assert.ok(explicitDecisionSchemaDefects(otherSchemaRelation)
    .some((item) => item.includes('missing table') && item.includes('explicit_decisions')));

  const viewInsteadOfTable = validSnapshot();
  (viewInsteadOfTable.relations.find((item) => item.name === 'explicit_decision_outbox') as { kind: string }).kind = 'v';
  assert.ok(explicitDecisionSchemaDefects(viewInsteadOfTable)
    .some((item) => item.includes('explicit_decision_outbox: missing table')));

  const wrongConstraintSchema = validSnapshot();
  constraintOf(wrongConstraintSchema, 'explicit_decisions_pkey').schema = 'other';
  assert.ok(explicitDecisionSchemaDefects(wrongConstraintSchema)
    .some((item) => item.includes('explicit_decisions_pkey: constraint lives in schema other')));

  const wrongIndexSchema = validSnapshot();
  indexOf(wrongIndexSchema, 'explicit_decisions_scope_idx').schema = 'other';
  assert.ok(explicitDecisionSchemaDefects(wrongIndexSchema)
    .some((item) => item.includes('explicit_decisions_scope_idx: index lives in schema other')));

  const crossSchemaFk = validSnapshot();
  constraintOf(crossSchemaFk, 'explicit_decision_outbox_evidence_fk').referencedSchema = 'other';
  assert.ok(explicitDecisionSchemaDefects(crossSchemaFk)
    .some((item) => item.includes('references schema other, expected public')));
});

test('未验证约束、缺列与 NOT NULL 偏差均拒绝', () => {
  const unvalidatedCheck = validSnapshot();
  constraintOf(unvalidatedCheck, 'explicit_decisions_state_ck').validated = false;
  assert.ok(explicitDecisionSchemaDefects(unvalidatedCheck)
    .some((item) => item.includes('explicit_decisions_state_ck: constraint is not validated')));

  const unvalidatedFk = validSnapshot();
  constraintOf(unvalidatedFk, 'explicit_decision_outbox_evidence_fk').validated = false;
  assert.ok(explicitDecisionSchemaDefects(unvalidatedFk)
    .some((item) => item.includes('explicit_decision_outbox_evidence_fk: constraint is not validated')));

  const wrongConstraintType = validSnapshot();
  constraintOf(wrongConstraintType, 'explicit_decisions_evidence_uq').type = 'c';
  assert.ok(explicitDecisionSchemaDefects(wrongConstraintType)
    .some((item) => item.includes('explicit_decisions_evidence_uq: constraint type c, expected u')));

  const missingColumn = validSnapshot();
  missingColumn.columns = missingColumn.columns.filter(
    (item) => !(item.table === 'explicit_decisions' && item.name === 'rationale'),
  );
  assert.ok(explicitDecisionSchemaDefects(missingColumn)
    .some((item) => item.includes('explicit_decisions: missing column rationale')));

  const wrongNullability = validSnapshot();
  const nullableColumn = wrongNullability.columns.find(
    (item) => item.table === 'explicit_decisions' && item.name === 'target_visit_id',
  );
  assert.ok(nullableColumn !== undefined);
  nullableColumn.notNull = true;
  assert.ok(explicitDecisionSchemaDefects(wrongNullability)
    .some((item) => item.includes('explicit_decisions.target_visit_id: NOT NULL is true, expected false')));
});

test('重放门：重放后仍坏必抛错（不返回成功），重放补齐则通过，已就绪不重放', () => {
  const broken = missingInlineUniqueSnapshot();

  const alreadyReady = withSnapshot(validSnapshot());
  let replayCount = 0;
  ensureExplicitDecisionSchemaCurrent(
    alreadyReady.conn,
    '控制库 db_ready',
    () => explicitDecisionSchemaReady(alreadyReady.conn),
    () => { replayCount += 1; },
  );
  assert.equal(replayCount, 0);

  const stillBroken = withSnapshot(broken);
  replayCount = 0;
  assert.throws(
    () => ensureExplicitDecisionSchemaCurrent(
      stillBroken.conn,
      '控制库 db_broken',
      () => explicitDecisionSchemaReady(stillBroken.conn),
      () => { replayCount += 1; },
    ),
    /控制库 db_broken：重放迁移后仍不完整：显式决策 schema 未真实就绪（explicit_decisions: missing constraint explicit_decisions_evidence_uq/,
  );
  assert.equal(replayCount, 1);

  let current = broken;
  const replayed = fakeConn(() => ({ snapshot: current }));
  replayCount = 0;
  ensureExplicitDecisionSchemaCurrent(
    replayed.conn,
    '控制库 db_repair',
    () => explicitDecisionSchemaReady(replayed.conn),
    () => { replayCount += 1; current = validSnapshot(); },
  );
  assert.equal(replayCount, 1);
});

test('错误传播：目录查询失败、快照缺失/畸形/结构不全、重放失败都不吞错', () => {
  const queryFailure = {
    prepare() { throw new Error('catalog unavailable'); },
  } as unknown as PgConnection;
  assert.throws(() => explicitDecisionSchemaSnapshot(queryFailure), /catalog unavailable/);
  assert.throws(() => explicitDecisionSchemaReady(queryFailure), /catalog unavailable/);
  assert.throws(() => assertExplicitDecisionSchema(queryFailure, 'x'), /catalog unavailable/);

  assert.throws(() => explicitDecisionSchemaSnapshot(withSnapshot(undefined).conn), /缺失或非对象/);
  assert.throws(() => explicitDecisionSchemaSnapshot(withSnapshot(null).conn), /缺失或非对象/);
  assert.throws(
    () => explicitDecisionSchemaSnapshot(withSnapshot('{not json').conn),
    /JSON 解析失败/,
  );
  assert.throws(
    () => explicitDecisionSchemaSnapshot(withSnapshot({
      schema: 'public', relations: [], columns: [], constraints: [],
    }).conn),
    /结构不完整/,
  );
  assert.deepEqual(explicitDecisionSchemaDefects({ ...validSnapshot(), schema: '' }), ['snapshot has no current_schema()']);

  const noSchemaSnapshot = withSnapshot({ ...validSnapshot(), schema: '' });
  assert.throws(() => explicitDecisionSchemaReady(noSchemaSnapshot.conn), /结构不完整/);

  const broken = withSnapshot(missingInlineUniqueSnapshot());
  assert.throws(
    () => ensureExplicitDecisionSchemaCurrent(
      broken.conn,
      '控制库 db_apply_fail',
      () => explicitDecisionSchemaReady(broken.conn),
      () => { throw new Error('replay failed'); },
    ),
    /replay failed/,
  );
});

test('列类型严核：错基础类型、带 typmod 的长类型漂移、缺类型字段均拒绝', () => {
  const wrongRevision = validSnapshot();
  const revision = wrongRevision.columns.find(
    (item) => item.table === 'explicit_decisions' && item.name === 'target_revision',
  );
  assert.ok(revision !== undefined);
  revision.type = 'bigint';
  assert.ok(explicitDecisionSchemaDefects(wrongRevision)
    .some((item) => item.includes('explicit_decisions.target_revision: type bigint, expected integer')));

  const wrongText = validSnapshot();
  const stateColumn = wrongText.columns.find(
    (item) => item.table === 'explicit_decisions' && item.name === 'state',
  );
  assert.ok(stateColumn !== undefined);
  stateColumn.type = 'character varying(16)';
  assert.ok(explicitDecisionSchemaDefects(wrongText)
    .some((item) => item.includes('explicit_decisions.state: type character varying(16), expected text')));

  const wrongInteger = validSnapshot();
  const artifactRevision = wrongInteger.columns.find(
    (item) => item.table === 'explicit_decision_receipt_links' && item.name === 'artifact_revision',
  );
  assert.ok(artifactRevision !== undefined);
  artifactRevision.type = 'text';
  assert.ok(explicitDecisionSchemaDefects(wrongInteger)
    .some((item) => item.includes('explicit_decision_receipt_links.artifact_revision: type text, expected integer')));

  const missingType = validSnapshot();
  const dropType = missingType.columns.find(
    (item) => item.table === 'explicit_decision_outbox' && item.name === 'payload',
  ) as unknown as { type?: string };
  delete dropType.type;
  assert.ok(explicitDecisionSchemaDefects(missingType)
    .some((item) => item.includes('explicit_decision_outbox.payload: type undefined, expected text')));
});

test('CHECK 表达式严核：全部 CHECK 同名弱表达式/换列/改布尔分组/常量大小写/错 cast/未知语法/缺表达式均拒绝', () => {
  const checks = validSnapshot().constraints.filter((item) => item.type === 'c');
  assert.equal(checks.length, 23);
  for (const item of checks) {
    const weak = validSnapshot();
    constraintOf(weak, item.name).expression = 'true';
    assert.ok(explicitDecisionSchemaDefects(weak)
      .some((defect) => defect.includes(`${item.name}: CHECK expression`)), `弱 CHECK 漏放：${item.name}`);
  }

  const swapped = validSnapshot();
  constraintOf(swapped, 'explicit_decisions_state_ck').expression =
    "(((evidence_id = 'ACTIVE'::text) AND (retracts_evidence_id IS NULL)) OR ((evidence_id = 'RETRACTED'::text) AND (retracts_evidence_id IS NOT NULL) AND (retracts_evidence_id <> evidence_id)))";
  assert.ok(explicitDecisionSchemaDefects(swapped)
    .some((item) => item.includes('explicit_decisions_state_ck: CHECK expression')));

  const regrouped = validSnapshot();
  constraintOf(regrouped, 'explicit_decisions_state_ck').expression =
    "((state = 'ACTIVE'::text) AND ((retracts_evidence_id IS NULL) OR ((state = 'RETRACTED'::text) AND (retracts_evidence_id IS NOT NULL) AND (retracts_evidence_id <> evidence_id))))";
  assert.ok(explicitDecisionSchemaDefects(regrouped)
    .some((item) => item.includes('explicit_decisions_state_ck: CHECK expression')));

  const lowerCaseLiteral = validSnapshot();
  constraintOf(lowerCaseLiteral, 'explicit_decisions_decision_ck').expression =
    "(decision = ANY (ARRAY['adopted'::text, 'REJECTED'::text, 'DEFERRED'::text, 'NOT_USED'::text]))";
  assert.ok(explicitDecisionSchemaDefects(lowerCaseLiteral)
    .some((item) => item.includes('explicit_decisions_decision_ck: CHECK expression')));

  const wrongCast = validSnapshot();
  constraintOf(wrongCast, 'explicit_decisions_schema_ck').expression =
    "(schema_version = 'decision-evidence/v1'::character varying)";
  assert.ok(explicitDecisionSchemaDefects(wrongCast)
    .some((item) => item.includes('explicit_decisions_schema_ck: CHECK expression')));

  const unknownSyntax = validSnapshot();
  constraintOf(unknownSyntax, 'explicit_decisions_active_initial_ck').expression =
    "((state <> 'ACTIVE'::text) OR true)";
  assert.ok(explicitDecisionSchemaDefects(unknownSyntax)
    .some((item) => item.includes('explicit_decisions_active_initial_ck: CHECK expression')));

  const nullExpression = validSnapshot();
  constraintOf(nullExpression, 'explicit_decisions_scope_ck').expression = null;
  assert.ok(explicitDecisionSchemaDefects(nullExpression)
    .some((item) => item.includes('explicit_decisions_scope_ck: CHECK expression missing')));

  const missingExpression = validSnapshot();
  const dropExpression = constraintOf(missingExpression, 'explicit_decision_outbox_payload_ck') as unknown as {
    expression?: string | null;
  };
  delete dropExpression.expression;
  assert.ok(explicitDecisionSchemaDefects(missingExpression)
    .some((item) => item.includes('explicit_decision_outbox_payload_ck: CHECK expression missing')));
});

test('合法转写：IN 源式、ANY 数组文本 cast、关键字大小写与冗余括号等价，未知/改结构谓词拒', () => {
  const inForm = validSnapshot();
  constraintOf(inForm, 'explicit_decisions_decision_ck').expression =
    "decision IN ('ADOPTED', 'REJECTED', 'DEFERRED', 'NOT_USED')";
  assert.deepEqual(explicitDecisionSchemaDefects(inForm), []);

  const anyCast = validSnapshot();
  constraintOf(anyCast, 'explicit_decisions_reason_ck').expression =
    "(reason_code = ANY (ARRAY['APPLICABLE'::text, 'CONDITION_MISMATCH'::text, 'PROJECT_SPECIFIC'::text, 'OUT_OF_SCOPE'::text, 'WRONG_VERSION'::text, 'CONFLICT'::text, 'INSUFFICIENT_EVIDENCE'::text, 'OTHER'::text]::text[]))";
  assert.deepEqual(explicitDecisionSchemaDefects(anyCast), []);

  const spacedPredicate = validSnapshot();
  indexOf(spacedPredicate, 'explicit_decisions_retracts_uq').predicate = '(  retracts_evidence_id   is   not  null )';
  assert.deepEqual(explicitDecisionSchemaDefects(spacedPredicate), []);

  const spacedExpression = validSnapshot();
  constraintOf(spacedExpression, 'explicit_decisions_schema_ck').expression =
    "( schema_version = 'decision-evidence/v1'::text )";
  assert.deepEqual(explicitDecisionSchemaDefects(spacedExpression), []);

  const unknownPredicate = validSnapshot();
  indexOf(unknownPredicate, 'explicit_decisions_retracts_uq').predicate = 'retracts_evidence_id IS NOT NULL AND true';
  assert.ok(explicitDecisionSchemaDefects(unknownPredicate)
    .some((item) => item.includes('explicit_decisions_retracts_uq: predicate')));

  const restructuredPredicate = validSnapshot();
  indexOf(restructuredPredicate, 'explicit_decisions_retracts_uq').predicate =
    'retracts_evidence_id IS NULL OR retracts_evidence_id IS NOT NULL';
  assert.ok(explicitDecisionSchemaDefects(restructuredPredicate)
    .some((item) => item.includes('explicit_decisions_retracts_uq: predicate')));
});

test('目录查询：列类型取 format_type 含 typmod，CHECK 表达式与局部谓词取 pg_get_expr(...,false) 规范形态', () => {
  const sql = EXPLICIT_DECISION_SCHEMA_SNAPSHOT_SQL;
  assert.match(sql, /format_type\(a\.atttypid, a\.atttypmod\)/);
  assert.match(sql, /pg_get_expr\(con\.conbin, con\.conrelid, false\)/);
  assert.match(sql, /pg_get_expr\(ix\.indpred, ix\.indrelid, false\)/);
  assert.doesNotMatch(sql, /pg_get_expr\(ix\.indpred, ix\.indrelid\)/);
});

test('DEC2A1 后轮权威账：14 键 + tenant/审计元数据完整定义随全量夹具无缺陷', () => {
  const snapshot = validSnapshot();
  assert.deepEqual(
    explicitDecisionSchemaDefects(snapshot).filter((item) => item.includes('explicit_decision_next_round_authority')),
    [],
  );
});

test('DEC2A1 反例：旧库整表缺席、同名半迁移缺唯一键、错型/缺列/错键序/错索引列逐项拒绝', () => {
  const missingTable = stripAuthorityTable();
  assert.deepEqual(
    explicitDecisionSchemaDefects(missingTable),
    ["explicit_decision_next_round_authority: missing table (relkind 'r') in schema public"],
  );
  const missingFake = withSnapshot(missingTable);
  assert.equal(explicitDecisionSchemaReady(missingFake.conn), false);
  assert.throws(
    () => assertExplicitDecisionSchema(missingFake.conn, '旧库控制库'),
    /旧库控制库：显式决策 schema 未真实就绪.*explicit_decision_next_round_authority: missing table/,
  );

  const halfMigrated = validSnapshot();
  halfMigrated.constraints = halfMigrated.constraints.filter(
    (item) => !(item.table === 'explicit_decision_next_round_authority'
      && (item.name === 'explicit_decision_next_round_authority_receipt_uq'
        || item.name === 'explicit_decision_next_round_authority_source_uq')),
  );
  const halfDefects = explicitDecisionSchemaDefects(halfMigrated);
  assert.ok(halfDefects.some((item) => item.includes('missing constraint explicit_decision_next_round_authority_receipt_uq')));
  assert.ok(halfDefects.some((item) => item.includes('missing constraint explicit_decision_next_round_authority_source_uq')));

  const wrongType = validSnapshot();
  const revision = wrongType.columns.find(
    (item) => item.table === 'explicit_decision_next_round_authority' && item.name === 'target_revision',
  );
  assert.ok(revision !== undefined);
  revision.type = 'text';
  assert.ok(explicitDecisionSchemaDefects(wrongType)
    .some((item) => item.includes('explicit_decision_next_round_authority.target_revision: type text, expected integer')));

  const missingAudit = validSnapshot();
  missingAudit.columns = missingAudit.columns.filter(
    (item) => !(item.table === 'explicit_decision_next_round_authority' && item.name === 'recorded_at'),
  );
  assert.ok(explicitDecisionSchemaDefects(missingAudit)
    .some((item) => item.includes('explicit_decision_next_round_authority: missing column recorded_at')));

  const wrongPkOrder = validSnapshot();
  constraintOf(wrongPkOrder, 'explicit_decision_next_round_authority_pkey').keyColumns =
    ['tenant_id', 'project_id', 'org_id', 'receipt_id'];
  assert.ok(explicitDecisionSchemaDefects(wrongPkOrder)
    .some((item) => item.includes('explicit_decision_next_round_authority_pkey: key columns')));

  const wrongSourceKey = validSnapshot();
  constraintOf(wrongSourceKey, 'explicit_decision_next_round_authority_source_uq').keyColumns =
    ['tenant_id', 'project_id', 'org_id', 'region_id', 'run_id'];
  assert.ok(explicitDecisionSchemaDefects(wrongSourceKey)
    .some((item) => item.includes('explicit_decision_next_round_authority_source_uq: key columns')));

  const wrongIndexColumns = validSnapshot();
  indexOf(wrongIndexColumns, 'explicit_decision_next_round_authority_evidence_idx').keyColumns =
    [...SCOPE, 'receipt_id'];
  assert.ok(explicitDecisionSchemaDefects(wrongIndexColumns)
    .some((item) => item.includes('explicit_decision_next_round_authority_evidence_idx: index columns')));
});

test('DEC2A2 守卫触发器：挂表/启用/事件位/无 WHEN/无列过滤/无参数/函数实体全对时全量夹具无缺陷', () => {
  const snapshot = validSnapshot();
  assert.deepEqual(
    explicitDecisionSchemaDefects(snapshot).filter((item) => item.includes('guard_trg')),
    [],
  );
  assert.ok(!explicitDecisionSchemaDefects(snapshot).some((item) => item.includes('unexpected trigger')));
});

test('DEC2A2 反例：守卫触发器缺失/禁用/内部/错事件/WHEN/列过滤/参数/转义表/额外触发器/换绑逐项拒绝', () => {
  const missing = validSnapshot();
  missing.triggers = [];
  assert.ok(explicitDecisionSchemaDefects(missing)
    .some((item) => item.includes('explicit_decision_next_round_authority: missing trigger explicit_decision_next_round_authority_guard_trg')));
  const missingReady = withSnapshot(missing);
  assert.equal(explicitDecisionSchemaReady(missingReady.conn), false);
  assert.throws(
    () => assertExplicitDecisionSchema(missingReady.conn, '触发器缺失库'),
    /触发器缺失库：显式决策 schema 未真实就绪.*missing trigger explicit_decision_next_round_authority_guard_trg/,
  );

  const disabled = validSnapshot();
  guardTriggerOf(disabled).enabled = 'D';
  assert.ok(explicitDecisionSchemaDefects(disabled)
    .some((item) => item.includes("trigger enabled='D', expected 'O'")));

  const internal = validSnapshot();
  guardTriggerOf(internal).internal = true;
  assert.ok(explicitDecisionSchemaDefects(internal)
    .some((item) => item.includes('trigger is internal, expected non-internal')));

  for (const wrongMask of [23, 31]) {
    const wrongEvents = validSnapshot();
    guardTriggerOf(wrongEvents).eventType = wrongMask;
    assert.ok(explicitDecisionSchemaDefects(wrongEvents)
      .some((item) => item.includes(`trigger event mask ${wrongMask}, expected 27 (BEFORE ROW UPDATE+DELETE)`)));
  }

  const withWhen = validSnapshot();
  guardTriggerOf(withWhen).hasWhen = true;
  assert.ok(explicitDecisionSchemaDefects(withWhen)
    .some((item) => item.includes('trigger has WHEN clause, expected none')));

  const withColumnFilter = validSnapshot();
  guardTriggerOf(withColumnFilter).columnFilter = 2;
  assert.ok(explicitDecisionSchemaDefects(withColumnFilter)
    .some((item) => item.includes('trigger column filter over 2 column(s), expected none')));

  const withArgs = validSnapshot();
  guardTriggerOf(withArgs).argCount = 1;
  assert.ok(explicitDecisionSchemaDefects(withArgs)
    .some((item) => item.includes('trigger carries 1 argument(s), expected none')));

  const withTransition = validSnapshot();
  guardTriggerOf(withTransition).transitionNewTable = 'audit';
  assert.ok(explicitDecisionSchemaDefects(withTransition)
    .some((item) => item.includes('trigger has transition NEW TABLE audit, expected none')));

  const extra = validSnapshot();
  extra.triggers.push(guardTrigger({ name: 'extra_user_trg' }));
  assert.ok(explicitDecisionSchemaDefects(extra)
    .some((item) => item.includes('explicit_decision_next_round_authority: unexpected trigger extra_user_trg')));

  const rebound = validSnapshot();
  guardTriggerOf(rebound).table = 'explicit_decisions';
  assert.ok(explicitDecisionSchemaDefects(rebound)
    .some((item) => item.includes('explicit_decision_next_round_authority: missing trigger explicit_decision_next_round_authority_guard_trg')));
});

test('DEC2A2 反例：函数实体错 schema/换名/带参/错返回/错语言/函数体漂移/缺函数体逐项拒绝', () => {
  const wrongFnSchema = validSnapshot();
  guardTriggerOf(wrongFnSchema).functionSchema = 'other';
  assert.ok(explicitDecisionSchemaDefects(wrongFnSchema)
    .some((item) => item.includes('trigger function lives in schema other, expected public')));

  const renamedFn = validSnapshot();
  guardTriggerOf(renamedFn).functionName = 'weak_guard';
  assert.ok(explicitDecisionSchemaDefects(renamedFn)
    .some((item) => item.includes('trigger function weak_guard, expected explicit_decision_next_round_authority_guard')));

  const argFn = validSnapshot();
  guardTriggerOf(argFn).functionArgCount = 1;
  guardTriggerOf(argFn).functionArgNames = ['a'];
  const argDefects = explicitDecisionSchemaDefects(argFn);
  assert.ok(argDefects.some((item) => item.includes('trigger function has 1 argument(s), expected 0')));
  assert.ok(argDefects.some((item) => item.includes('trigger function arg names [a], expected none')));

  const wrongReturn = validSnapshot();
  guardTriggerOf(wrongReturn).functionReturnType = 'language_handler';
  assert.ok(explicitDecisionSchemaDefects(wrongReturn)
    .some((item) => item.includes('trigger function returns language_handler, expected trigger')));

  const wrongLanguage = validSnapshot();
  guardTriggerOf(wrongLanguage).functionLanguage = 'sql';
  assert.ok(explicitDecisionSchemaDefects(wrongLanguage)
    .some((item) => item.includes('trigger function language sql, expected plpgsql')));

  const weakBody = validSnapshot();
  guardTriggerOf(weakBody).functionBody = MIGRATION_GUARD_BODY.replace(
    "    RAISE EXCEPTION 'explicit_decision_next_round_authority REVOKED row is frozen: no revival';\n",
    '',
  );
  assert.ok(explicitDecisionSchemaDefects(weakBody)
    .some((item) => item.includes('trigger function body != migration original')));

  const nullBody = validSnapshot();
  guardTriggerOf(nullBody).functionBody = null;
  assert.ok(explicitDecisionSchemaDefects(nullBody)
    .some((item) => item.includes('trigger function body missing')));
});

test('DEC2A2 等价：守卫体仅 CRLF 与首尾空白差异不拒绝', () => {
  const snapshot = validSnapshot();
  guardTriggerOf(snapshot).functionBody = `  \r\n${MIGRATION_GUARD_BODY.replace(/\n/g, '\r\n')}  \r\n`;
  assert.deepEqual(explicitDecisionSchemaDefects(snapshot), []);
});

test('目录查询：守卫触发器与函数实体按 pg_trigger×pg_proc 实际 OID 联查导出', () => {
  const sql = EXPLICIT_DECISION_SCHEMA_SNAPSHOT_SQL;
  assert.match(sql, /FROM pg_trigger t/);
  assert.match(sql, /JOIN pg_proc fn_p ON fn_p\.oid = t\.tgfoid/);
  assert.match(sql, /t\.tgenabled/);
  assert.match(sql, /t\.tgtype/);
  assert.match(sql, /t\.tgqual IS NOT NULL/);
  assert.match(sql, /array_length\(t\.tgattr, 1\)/);
  assert.match(sql, /t\.tgnargs/);
  assert.match(sql, /t\.tgoldtable/);
  assert.match(sql, /fn_p\.prosrc/);
  assert.match(sql, /format_type\(fn_p\.prorettype, NULL\)/);
});

test('DEC2A2 重放门：触发器缺失坏→重放补齐通过；重放后仍缺抛错不成功', () => {
  const broken = validSnapshot();
  broken.triggers = [];
  let current: ExplicitDecisionSchemaSnapshot = broken;
  const repair = fakeConn(() => ({ snapshot: current }));
  let replayCount = 0;
  ensureExplicitDecisionSchemaCurrent(
    repair.conn,
    '控制库 trg_repair',
    () => explicitDecisionSchemaReady(repair.conn),
    () => { replayCount += 1; current = validSnapshot(); },
  );
  assert.equal(replayCount, 1);

  const still = validSnapshot();
  still.triggers = [];
  const stillConn = withSnapshot(still);
  replayCount = 0;
  assert.throws(
    () => ensureExplicitDecisionSchemaCurrent(
      stillConn.conn,
      '控制库 trg_still',
      () => explicitDecisionSchemaReady(stillConn.conn),
      () => { replayCount += 1; },
    ),
    /控制库 trg_still：重放迁移后仍不完整：显式决策 schema 未真实就绪（explicit_decision_next_round_authority: missing trigger explicit_decision_next_round_authority_guard_trg/,
  );
  assert.equal(replayCount, 1);
});

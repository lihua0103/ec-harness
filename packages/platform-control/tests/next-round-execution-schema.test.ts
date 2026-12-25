/** EL-09/DEC2B2A 独立执行事实原件账 schema 校验测试：全量夹具无缺陷，反例覆盖整表缺席/
 *  目录重复登记/同名半迁移缺件/错型/可空/缺列/错键序/跨域与反向依赖权威账 FK/CHECK 弱化与
 *  未验证/守卫触发器缺失禁用换绑错事件/函数实体漂移换体，以及无库重放门与重复调用幂等。
 *  全部用例基于内存目录快照夹具，不连真实 PG。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  assertNextRoundExecutionSchema,
  ensureNextRoundExecutionSchemaCurrent,
  NEXT_ROUND_EXECUTION_SCHEMA_SNAPSHOT_SQL,
  nextRoundExecutionSchemaDefects,
  nextRoundExecutionSchemaReady,
  nextRoundExecutionSchemaSnapshot,
  type NextRoundExecutionSchemaColumn,
  type NextRoundExecutionSchemaConstraint,
  type NextRoundExecutionSchemaIndex,
  type NextRoundExecutionSchemaSnapshot,
  type NextRoundExecutionSchemaTrigger,
} from '../src/delivery/next-round-execution-schema.js';

const TABLE = 'explicit_decision_next_round_execution';
const SCOPE4 = ['tenant_id', 'project_id', 'org_id', 'region_id'];

/** 逐字照 el-09-next-round-execution.sql $fn$ 定界符之间文本（PG 两侧存首尾换行，比对前规范化）。 */
const MIGRATION_GUARD_BODY = `BEGIN
  RAISE EXCEPTION 'explicit_decision_next_round_execution append-only: UPDATE/DELETE rejected';
  RETURN NULL;
END;`;

const SCOPE_CK = `(btrim(execution_key) <> '' AND btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> '' AND btrim(evidence_id) <> '' AND btrim(receipt_id) <> '')`;
const FACTS_CK = `(btrim(run_id) <> '' AND btrim(source) <> '' AND btrim(planned_round_id) <> '' AND btrim(criterion_id) <> '' AND btrim(observed_at) <> '' AND btrim(recorded_at) <> '' AND btrim(recorded_by) <> '')`;
const OUTCOME_CK = `(outcome IN ('IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE'))`;
const BASIS_CK = `(btrim(basis_ref) <> '' AND basis_content_digest ~ '^[0-9a-f]{64}$')`;

const col = (name: string, overrides: Partial<NextRoundExecutionSchemaColumn> = {}): NextRoundExecutionSchemaColumn =>
  ({ schema: 'public', table: TABLE, name, notNull: true, type: 'text', ...overrides });

const constraint = (
  name: string,
  type: 'p' | 'u' | 'f' | 'c',
  keyColumns: string[],
  extra: Partial<Omit<NextRoundExecutionSchemaConstraint, 'schema' | 'table' | 'name' | 'type' | 'keyColumns'>> = {},
): NextRoundExecutionSchemaConstraint => ({
  schema: 'public',
  table: TABLE,
  name,
  type,
  validated: true,
  keyColumns,
  referencedSchema: null,
  referencedTable: null,
  referencedColumns: null,
  expression: null,
  ...extra,
});

const guardTrigger = (overrides: Partial<NextRoundExecutionSchemaTrigger> = {}): NextRoundExecutionSchemaTrigger => ({
  schema: 'public',
  table: TABLE,
  name: `${TABLE}_guard_trg`,
  enabled: 'O',
  internal: false,
  eventType: 27,
  hasWhen: false,
  columnFilter: null,
  argCount: 0,
  transitionOldTable: null,
  transitionNewTable: null,
  functionSchema: 'public',
  functionName: `${TABLE}_guard`,
  functionArgNames: [],
  functionArgCount: 0,
  functionReturnType: 'trigger',
  functionLanguage: 'plpgsql',
  functionBody: MIGRATION_GUARD_BODY,
  ...overrides,
});

/** 真实 PG 形索引夹具：默认有效/唯一/无谓词/无表达式/无 INCLUDE/非约束背衬。 */
const indexFixture = (
  name: string,
  keyColumns: string[],
  overrides: Partial<NextRoundExecutionSchemaIndex> = {},
): NextRoundExecutionSchemaIndex => ({
  schema: 'public',
  table: TABLE,
  name,
  unique: true,
  valid: true,
  keyColumns,
  predicate: null,
  backingConstraintName: null,
  backingConstraintType: null,
  expressionKeyCount: 0,
  includeColumnCount: 0,
  ...overrides,
});

const validSnapshot = (): NextRoundExecutionSchemaSnapshot => ({
  schema: 'public',
  relations: [{ schema: 'public', table: TABLE, kind: 'r' }],
  columns: [
    'execution_key', 'receipt_id', 'evidence_id', 'project_id', 'org_id', 'region_id',
    'run_id', 'source', 'planned_round_id', 'criterion_id', 'outcome', 'observed_at',
    'basis_ref', 'basis_content_digest', 'tenant_id', 'recorded_at', 'recorded_by',
  ].map((name) => col(name)),
  constraints: [
    constraint(`${TABLE}_pkey`, 'p', [...SCOPE4, 'execution_key']),
    constraint(`${TABLE}_execution_key_uq`, 'u', ['execution_key']),
    constraint(`${TABLE}_receipt_uq`, 'u', ['receipt_id']),
    constraint(`${TABLE}_source_uq`, 'u', [...SCOPE4, 'source']),
    constraint(`${TABLE}_evidence_fk`, 'f', [...SCOPE4, 'evidence_id'], {
      referencedSchema: 'public',
      referencedTable: 'explicit_decisions',
      referencedColumns: [...SCOPE4, 'evidence_id'],
    }),
    // 真实 PG CHECK conkey 为非空引用列数组（非预期空数组），夹具按真实形给出。
    constraint(`${TABLE}_scope_ck`, 'c', ['execution_key', 'tenant_id', 'project_id', 'org_id', 'region_id', 'evidence_id', 'receipt_id'], { expression: SCOPE_CK }),
    constraint(`${TABLE}_facts_ck`, 'c', ['run_id', 'source', 'planned_round_id', 'criterion_id', 'observed_at', 'recorded_at', 'recorded_by'], { expression: FACTS_CK }),
    constraint(`${TABLE}_outcome_ck`, 'c', ['outcome'], { expression: OUTCOME_CK }),
    constraint(`${TABLE}_basis_ck`, 'c', ['basis_ref', 'basis_content_digest'], { expression: BASIS_CK }),
  ],
  // 真实 PG 五索引形：PK/三 UNIQUE 背衬索引（conindid 绑定）+ evidence 反查索引。
  indexes: [
    indexFixture(`${TABLE}_pkey`, [...SCOPE4, 'execution_key'], { backingConstraintName: `${TABLE}_pkey`, backingConstraintType: 'p' }),
    indexFixture(`${TABLE}_execution_key_uq`, ['execution_key'], { backingConstraintName: `${TABLE}_execution_key_uq`, backingConstraintType: 'u' }),
    indexFixture(`${TABLE}_receipt_uq`, ['receipt_id'], { backingConstraintName: `${TABLE}_receipt_uq`, backingConstraintType: 'u' }),
    indexFixture(`${TABLE}_source_uq`, [...SCOPE4, 'source'], { backingConstraintName: `${TABLE}_source_uq`, backingConstraintType: 'u' }),
    indexFixture(`${TABLE}_evidence_idx`, [...SCOPE4, 'evidence_id'], { unique: false }),
  ],
  triggers: [guardTrigger()],
});

const columnOf = (snapshot: NextRoundExecutionSchemaSnapshot, name: string): NextRoundExecutionSchemaColumn => {
  const column = snapshot.columns.find((item) => item.name === name);
  assert.ok(column !== undefined, `fixture 缺列 ${name}`);
  return column;
};

const constraintOf = (snapshot: NextRoundExecutionSchemaSnapshot, name: string): NextRoundExecutionSchemaConstraint => {
  const item = snapshot.constraints.find((entry) => entry.name === name);
  assert.ok(item !== undefined, `fixture 缺约束 ${name}`);
  return item;
};

const indexOf = (snapshot: NextRoundExecutionSchemaSnapshot, name: string): NextRoundExecutionSchemaIndex => {
  const index = snapshot.indexes.find((item) => item.name === name);
  assert.ok(index !== undefined, `fixture 缺索引 ${name}`);
  return index;
};

const guardTriggerOf = (snapshot: NextRoundExecutionSchemaSnapshot): NextRoundExecutionSchemaTrigger => {
  const trigger = snapshot.triggers.find((item) => item.name === `${TABLE}_guard_trg`);
  assert.ok(trigger !== undefined, 'fixture 缺守卫触发器');
  return trigger;
};

const withSnapshot = (snapshot: NextRoundExecutionSchemaSnapshot): { conn: PgConnection } => ({
  conn: { prepare: () => ({ get: () => ({ snapshot }) }) } as unknown as PgConnection,
});

const fakeConn = (current: () => { snapshot: NextRoundExecutionSchemaSnapshot }): { conn: PgConnection } => ({
  conn: { prepare: () => ({ get: () => current() }) } as unknown as PgConnection,
});

test('DEC2B2A 全量夹具：独立执行原件 17 列/事件键与回执全局唯一/同源唯一/FK/CHECK/守卫全对无缺陷', () => {
  const snapshot = validSnapshot();
  assert.deepEqual(nextRoundExecutionSchemaDefects(snapshot), []);
  assert.equal(nextRoundExecutionSchemaReady(withSnapshot(validSnapshot()).conn), true);
});

test('DEC2B2A 反例：旧库整表缺席与目录重复登记逐项拒绝', () => {
  const missing = validSnapshot();
  missing.relations = [];
  assert.deepEqual(
    nextRoundExecutionSchemaDefects(missing),
    [`${TABLE}: missing table (relkind 'r') in schema public`],
  );
  const missingReady = withSnapshot(missing);
  assert.equal(nextRoundExecutionSchemaReady(missingReady.conn), false);
  assert.throws(
    () => assertNextRoundExecutionSchema(missingReady.conn, '旧库控制库'),
    /旧库控制库：独立执行原件 schema 未真实就绪.*missing table/,
  );

  const duplicated = validSnapshot();
  duplicated.relations = [...duplicated.relations, { schema: 'public', table: TABLE, kind: 'r' }];
  assert.ok(nextRoundExecutionSchemaDefects(duplicated).some((item) => item.includes('duplicate relation rows')));

  const wrongKind = validSnapshot();
  wrongKind.relations = [{ schema: 'public', table: TABLE, kind: 'v' }];
  assert.ok(nextRoundExecutionSchemaDefects(wrongKind).some((item) => item.includes(`missing table (relkind 'r')`)));
});

test('DEC2B2A 反例：同名半迁移缺唯一键/缺 FK 逐项拒绝', () => {
  const half = validSnapshot();
  half.constraints = half.constraints.filter((item) => !(
    item.name === `${TABLE}_execution_key_uq`
    || item.name === `${TABLE}_receipt_uq`
    || item.name === `${TABLE}_source_uq`
  ));
  const halfDefects = nextRoundExecutionSchemaDefects(half);
  for (const suffix of ['execution_key_uq', 'receipt_uq', 'source_uq']) {
    assert.ok(halfDefects.some((item) => item.includes(`missing constraint ${TABLE}_${suffix}`)));
  }

  const noFk = validSnapshot();
  noFk.constraints = noFk.constraints.filter((item) => item.name !== `${TABLE}_evidence_fk`);
  assert.ok(
    nextRoundExecutionSchemaDefects(noFk).some((item) => item.includes(`missing constraint ${TABLE}_evidence_fk`)),
  );
});

test('DEC2B2A 反例：错型/可空/缺列/多余列/错PK键序/错source键/错索引列/多余索引逐项拒绝', () => {
  const wrongType = validSnapshot();
  columnOf(wrongType, 'basis_content_digest').type = 'integer';
  assert.ok(nextRoundExecutionSchemaDefects(wrongType).some((item) => item.includes(`${TABLE}.basis_content_digest: type integer, expected text`)));

  const nullable = validSnapshot();
  columnOf(nullable, 'observed_at').notNull = false;
  assert.ok(nextRoundExecutionSchemaDefects(nullable).some((item) => item.includes(`${TABLE}.observed_at: nullable, expected NOT NULL`)));

  const missingColumn = validSnapshot();
  missingColumn.columns = missingColumn.columns.filter((item) => item.name !== 'recorded_at');
  assert.ok(nextRoundExecutionSchemaDefects(missingColumn).some((item) => item.includes(`${TABLE}: missing column recorded_at`)));

  const unexpectedColumn = validSnapshot();
  unexpectedColumn.columns.push(col('extra_col'));
  assert.ok(nextRoundExecutionSchemaDefects(unexpectedColumn).some((item) => item.includes(`${TABLE}: unexpected column extra_col`)));

  const wrongPk = validSnapshot();
  constraintOf(wrongPk, `${TABLE}_pkey`).keyColumns = ['tenant_id', 'project_id', 'org_id', 'execution_key'];
  assert.ok(nextRoundExecutionSchemaDefects(wrongPk).some((item) => item.includes(`${TABLE}_pkey: key columns`)));

  const wrongSource = validSnapshot();
  constraintOf(wrongSource, `${TABLE}_source_uq`).keyColumns = [...SCOPE4, 'run_id'];
  assert.ok(nextRoundExecutionSchemaDefects(wrongSource).some((item) => item.includes(`${TABLE}_source_uq: key columns`)));

  const wrongIndexColumns = validSnapshot();
  indexOf(wrongIndexColumns, `${TABLE}_evidence_idx`).keyColumns = [...SCOPE4, 'receipt_id'];
  assert.ok(nextRoundExecutionSchemaDefects(wrongIndexColumns).some((item) => item.includes(`${TABLE}_evidence_idx: index columns`)));

  const partialIndex = validSnapshot();
  indexOf(partialIndex, `${TABLE}_evidence_idx`).predicate = 'tenant_id IS NOT NULL';
  assert.ok(nextRoundExecutionSchemaDefects(partialIndex).some((item) => item.includes(`${TABLE}_evidence_idx: unexpected partial predicate`)));

  const extraIndex = validSnapshot();
  extraIndex.indexes.push(indexFixture('extra_idx', ['receipt_id']));
  assert.ok(nextRoundExecutionSchemaDefects(extraIndex).some((item) => item.includes(`${TABLE}: unexpected index extra_idx`)));
});

test('DEC2B2A 反例：FK 跨域/错表/反向依赖权威账/错列逐项拒绝', () => {
  const crossSchema = validSnapshot();
  constraintOf(crossSchema, `${TABLE}_evidence_fk`).referencedSchema = 'other';
  assert.ok(nextRoundExecutionSchemaDefects(crossSchema).some((item) => item.includes(`${TABLE}_evidence_fk: references schema other, expected public`)));

  const authorityRef = validSnapshot();
  constraintOf(authorityRef, `${TABLE}_evidence_fk`).referencedTable = 'explicit_decision_next_round_authority';
  assert.ok(nextRoundExecutionSchemaDefects(authorityRef).some((item) => item.includes(`${TABLE}_evidence_fk: references table explicit_decision_next_round_authority, expected explicit_decisions`)));

  const wrongColumns = validSnapshot();
  constraintOf(wrongColumns, `${TABLE}_evidence_fk`).referencedColumns = [...SCOPE4, 'receipt_id'];
  assert.ok(nextRoundExecutionSchemaDefects(wrongColumns).some((item) => item.includes(`${TABLE}_evidence_fk: referenced columns`)));

  const nullColumns = validSnapshot();
  constraintOf(nullColumns, `${TABLE}_evidence_fk`).referencedColumns = null;
  assert.ok(nextRoundExecutionSchemaDefects(nullColumns).some((item) => item.includes(`${TABLE}_evidence_fk: referenced columns`)));
});

test('DEC2B2A 五索引正例：四背衬（conindid 绑定）与 evidence 索引各就其位、CHECK conkey 非空均通过', () => {
  const snapshot = validSnapshot();
  assert.equal(snapshot.indexes.length, 5);
  assert.deepEqual(nextRoundExecutionSchemaDefects(snapshot), []);
  const nonEmptyChecks = snapshot.constraints.filter((item) => item.type === 'c' && item.keyColumns.length > 0);
  assert.equal(nonEmptyChecks.length, 4);
});

test('DEC2B2A 反例：背衬索引按 conindid 严核——孤儿同名/错绑/非p-u/缺背衬/失效/非唯一/错列/partial/表达式/INCLUDE 逐项拒绝', () => {
  const orphan = validSnapshot();
  const orphanIdx = orphan.indexes.find((item) => item.name === `${TABLE}_receipt_uq`);
  assert.ok(orphanIdx !== undefined);
  orphanIdx.backingConstraintName = null;
  orphanIdx.backingConstraintType = null;
  const orphanDefects = nextRoundExecutionSchemaDefects(orphan);
  assert.ok(orphanDefects.some((item) => item.includes(`${TABLE}: unexpected index ${TABLE}_receipt_uq`)));
  assert.ok(orphanDefects.some((item) => item.includes(`${TABLE}: missing backing index for constraint ${TABLE}_receipt_uq`)));

  const wrongBinding = validSnapshot();
  const rebound = wrongBinding.indexes.find((item) => item.name === `${TABLE}_receipt_uq`);
  assert.ok(rebound !== undefined);
  rebound.backingConstraintName = `${TABLE}_source_uq`;
  const wrongBindingDefects = nextRoundExecutionSchemaDefects(wrongBinding);
  assert.ok(wrongBindingDefects.some((item) => item.includes(`${TABLE}_receipt_uq: index name != backed constraint`)));
  assert.ok(wrongBindingDefects.some((item) => item.includes(`${TABLE}: missing backing index for constraint ${TABLE}_receipt_uq`)));
  assert.ok(wrongBindingDefects.some((item) => item.includes(`${TABLE}: multiple indexes back constraint ${TABLE}_source_uq`)));

  const fkBucket = validSnapshot();
  fkBucket.indexes.push(indexFixture(`${TABLE}_evidence_fk`, [...SCOPE4, 'evidence_id'], {
    backingConstraintName: `${TABLE}_evidence_fk`, backingConstraintType: 'f',
  }));
  assert.ok(nextRoundExecutionSchemaDefects(fkBucket).some((item) => item.includes(`index ${TABLE}_evidence_fk backs unexpected constraint`)));

  const missingBacking = validSnapshot();
  missingBacking.indexes = missingBacking.indexes.filter((item) => item.name !== `${TABLE}_pkey`);
  assert.ok(nextRoundExecutionSchemaDefects(missingBacking).some((item) => item.includes(`${TABLE}: missing backing index for constraint ${TABLE}_pkey`)));

  const mutations: Array<[string, (index: NextRoundExecutionSchemaIndex) => void, string]> = [
    ['invalid', (index) => { index.valid = false; }, 'index not valid/ready'],
    ['nonUnique', (index) => { index.unique = false; }, 'expected unique backing index'],
    ['wrongKey', (index) => { index.keyColumns = [...SCOPE4, 'receipt_id']; }, 'index columns'],
    ['partial', (index) => { index.predicate = 'tenant_id IS NOT NULL'; }, 'unexpected partial predicate'],
    ['expression', (index) => { index.expressionKeyCount = 1; }, 'expression key column(s) 1'],
    ['include', (index) => { index.includeColumnCount = 1; }, 'INCLUDE column(s) 1'],
  ];
  for (const [label, mutate, expected] of mutations) {
    const snapshot = validSnapshot();
    const pkey = snapshot.indexes.find((item) => item.name === `${TABLE}_pkey`);
    assert.ok(pkey !== undefined);
    mutate(pkey);
    const defects = nextRoundExecutionSchemaDefects(snapshot);
    assert.ok(defects.some((item) => item.includes(expected)), `${label} 漏放：${defects.join('; ')}`);
  }
});

test('DEC2B2A 反例：FK 未验证与 CHECK conkey 空逐项拒绝（未验证约束不得放行）', () => {
  const fkNotValid = validSnapshot();
  constraintOf(fkNotValid, `${TABLE}_evidence_fk`).validated = false;
  assert.ok(nextRoundExecutionSchemaDefects(fkNotValid).some((item) => item.includes(`${TABLE}_evidence_fk: FOREIGN KEY not validated`)));

  const checkEmpty = validSnapshot();
  constraintOf(checkEmpty, `${TABLE}_scope_ck`).keyColumns = [];
  assert.ok(nextRoundExecutionSchemaDefects(checkEmpty).some((item) => item.includes(`${TABLE}_scope_ck: CHECK conkey empty, expected referenced columns`)));
});

test('DEC2B2A 反例：CHECK 弱化/未验证/缺表达式/未知构造逐项拒绝', () => {
  const checks = validSnapshot().constraints.filter((item) => item.type === 'c');
  assert.equal(checks.length, 4);
  for (const item of checks) {
    const weak = validSnapshot();
    constraintOf(weak, item.name).expression = 'true';
    assert.ok(
      nextRoundExecutionSchemaDefects(weak).some((defect) => defect.includes(`${item.name}: CHECK expression`)),
      `弱 CHECK 漏放：${item.name}`,
    );
  }

  const notValidated = validSnapshot();
  constraintOf(notValidated, `${TABLE}_outcome_ck`).validated = false;
  assert.ok(nextRoundExecutionSchemaDefects(notValidated).some((item) => item.includes(`${TABLE}_outcome_ck: CHECK not validated`)));

  const nullExpression = validSnapshot();
  constraintOf(nullExpression, `${TABLE}_basis_ck`).expression = null;
  assert.ok(nextRoundExecutionSchemaDefects(nullExpression).some((item) => item.includes(`${TABLE}_basis_ck: CHECK expression missing`)));

  const unknownSyntax = validSnapshot();
  constraintOf(unknownSyntax, `${TABLE}_scope_ck`).expression = `((btrim(execution_key) <> '') OR true)`;
  assert.ok(nextRoundExecutionSchemaDefects(unknownSyntax).some((item) => item.includes(`${TABLE}_scope_ck: CHECK expression`)));

  const lowerCase = validSnapshot();
  constraintOf(lowerCase, `${TABLE}_outcome_ck`).expression =
    "(outcome = ANY (ARRAY['improved'::text, 'NOT_IMPROVED'::text, 'INCONCLUSIVE'::text]))";
  assert.ok(nextRoundExecutionSchemaDefects(lowerCase).some((item) => item.includes(`${TABLE}_outcome_ck: CHECK expression`)));
});

test('DEC2B2A 等价：CHECK 的 IN/ANY、::text、空白与冗余括号转写接受', () => {
  const inForm = validSnapshot();
  constraintOf(inForm, `${TABLE}_outcome_ck`).expression = "outcome IN ('IMPROVED', 'NOT_IMPROVED', 'INCONCLUSIVE')";
  assert.deepEqual(nextRoundExecutionSchemaDefects(inForm), []);

  const anyCast = validSnapshot();
  constraintOf(anyCast, `${TABLE}_outcome_ck`).expression =
    "(outcome = ANY (ARRAY['IMPROVED'::text, 'NOT_IMPROVED'::text, 'INCONCLUSIVE'::text]::text[]))";
  assert.deepEqual(nextRoundExecutionSchemaDefects(anyCast), []);

  const spaced = validSnapshot();
  constraintOf(spaced, `${TABLE}_scope_ck`).expression = SCOPE_CK.replace(/ <> '' /g, "  <>  ''  ");
  assert.deepEqual(nextRoundExecutionSchemaDefects(spaced), []);

  const digestCast = validSnapshot();
  constraintOf(digestCast, `${TABLE}_basis_ck`).expression =
    `( ( btrim(basis_ref) <> ''::text ) AND ( basis_content_digest ~ '^[0-9a-f]{64}$'::text ) )`;
  assert.deepEqual(nextRoundExecutionSchemaDefects(digestCast), []);
});

test('DEC2B2A 守卫触发器：全对无缺陷；缺失/禁用/内部/错事件/WHEN/列过滤/参数/转义表/额外/换绑逐项拒绝', () => {
  const snapshot = validSnapshot();
  assert.deepEqual(
    nextRoundExecutionSchemaDefects(snapshot).filter((item) => item.includes('guard_trg')),
    [],
  );
  assert.ok(!nextRoundExecutionSchemaDefects(snapshot).some((item) => item.includes('unexpected trigger')));

  const missing = validSnapshot();
  missing.triggers = [];
  assert.ok(nextRoundExecutionSchemaDefects(missing).some((item) => item.includes(`${TABLE}: missing trigger ${TABLE}_guard_trg`)));
  const missingReady = withSnapshot(missing);
  assert.throws(
    () => assertNextRoundExecutionSchema(missingReady.conn, '触发器缺失库'),
    /触发器缺失库：独立执行原件 schema 未真实就绪.*missing trigger/,
  );

  const disabled = validSnapshot();
  guardTriggerOf(disabled).enabled = 'D';
  assert.ok(nextRoundExecutionSchemaDefects(disabled).some((item) => item.includes("trigger enabled='D', expected 'O'")));

  const internal = validSnapshot();
  guardTriggerOf(internal).internal = true;
  assert.ok(nextRoundExecutionSchemaDefects(internal).some((item) => item.includes('trigger is internal, expected non-internal')));

  for (const wrongMask of [23, 31]) {
    const wrongEvents = validSnapshot();
    guardTriggerOf(wrongEvents).eventType = wrongMask;
    assert.ok(nextRoundExecutionSchemaDefects(wrongEvents).some((item) => item.includes(`trigger event mask ${wrongMask}, expected 27 (BEFORE ROW UPDATE+DELETE)`)));
  }

  const withWhen = validSnapshot();
  guardTriggerOf(withWhen).hasWhen = true;
  assert.ok(nextRoundExecutionSchemaDefects(withWhen).some((item) => item.includes('trigger has WHEN clause, expected none')));

  const withColumnFilter = validSnapshot();
  guardTriggerOf(withColumnFilter).columnFilter = 2;
  assert.ok(nextRoundExecutionSchemaDefects(withColumnFilter).some((item) => item.includes('trigger column filter over 2 column(s), expected none')));

  const withArgs = validSnapshot();
  guardTriggerOf(withArgs).argCount = 1;
  assert.ok(nextRoundExecutionSchemaDefects(withArgs).some((item) => item.includes('trigger carries 1 argument(s), expected none')));

  const withTransition = validSnapshot();
  guardTriggerOf(withTransition).transitionNewTable = 'audit';
  assert.ok(nextRoundExecutionSchemaDefects(withTransition).some((item) => item.includes('trigger has transition NEW TABLE audit, expected none')));

  const extra = validSnapshot();
  extra.triggers.push(guardTrigger({ name: 'extra_user_trg' }));
  assert.ok(nextRoundExecutionSchemaDefects(extra).some((item) => item.includes(`${TABLE}: unexpected trigger extra_user_trg`)));

  const rebound = validSnapshot();
  guardTriggerOf(rebound).table = 'explicit_decisions';
  assert.ok(nextRoundExecutionSchemaDefects(rebound).some((item) => item.includes(`${TABLE}: missing trigger ${TABLE}_guard_trg`)));
});

test('DEC2B2A 函数实体：错schema/换名/带参/错返回/错语言/换体/缺体逐项拒绝', () => {
  const wrongFnSchema = validSnapshot();
  guardTriggerOf(wrongFnSchema).functionSchema = 'other';
  assert.ok(nextRoundExecutionSchemaDefects(wrongFnSchema).some((item) => item.includes('trigger function lives in schema other, expected public')));

  const renamedFn = validSnapshot();
  guardTriggerOf(renamedFn).functionName = 'weak_guard';
  assert.ok(nextRoundExecutionSchemaDefects(renamedFn).some((item) => item.includes(`trigger function weak_guard, expected ${TABLE}_guard`)));

  const argFn = validSnapshot();
  guardTriggerOf(argFn).functionArgCount = 1;
  guardTriggerOf(argFn).functionArgNames = ['a'];
  const argDefects = nextRoundExecutionSchemaDefects(argFn);
  assert.ok(argDefects.some((item) => item.includes('trigger function has 1 argument(s), expected 0')));
  assert.ok(argDefects.some((item) => item.includes('trigger function arg names [a], expected none')));

  const wrongReturn = validSnapshot();
  guardTriggerOf(wrongReturn).functionReturnType = 'language_handler';
  assert.ok(nextRoundExecutionSchemaDefects(wrongReturn).some((item) => item.includes('trigger function returns language_handler, expected trigger')));

  const wrongLanguage = validSnapshot();
  guardTriggerOf(wrongLanguage).functionLanguage = 'sql';
  assert.ok(nextRoundExecutionSchemaDefects(wrongLanguage).some((item) => item.includes('trigger function language sql, expected plpgsql')));

  const weakBody = validSnapshot();
  guardTriggerOf(weakBody).functionBody = MIGRATION_GUARD_BODY.replace(
    "  RAISE EXCEPTION 'explicit_decision_next_round_execution append-only: UPDATE/DELETE rejected';\n",
    '',
  );
  assert.ok(nextRoundExecutionSchemaDefects(weakBody).some((item) => item.includes('trigger function body != migration original')));

  const nullBody = validSnapshot();
  guardTriggerOf(nullBody).functionBody = null;
  assert.ok(nextRoundExecutionSchemaDefects(nullBody).some((item) => item.includes('trigger function body missing')));
});

test('DEC2B2A 等价：守卫体仅 CRLF 与首尾空白差异不拒绝', () => {
  const snapshot = validSnapshot();
  guardTriggerOf(snapshot).functionBody = `  \r\n${MIGRATION_GUARD_BODY.replace(/\n/g, '\r\n')}  \r\n`;
  assert.deepEqual(nextRoundExecutionSchemaDefects(snapshot), []);
});

test('目录查询：列类型 format_type 含 typmod、CHECK 与谓词取 pg_get_expr(...,false)、pg_trigger×pg_proc OID 联查', () => {
  const sql = NEXT_ROUND_EXECUTION_SCHEMA_SNAPSHOT_SQL;
  assert.match(sql, /format_type\(a\.atttypid, a\.atttypmod\)/);
  assert.match(sql, /pg_get_expr\(con\.conbin, con\.conrelid, false\)/);
  assert.match(sql, /pg_get_expr\(ix\.indpred, ix\.indrelid, false\)/);
  assert.match(sql, /SELECT xc\.conname FROM pg_constraint xc/);
  assert.match(sql, /xc\.conindid = ix\.indexrelid AND xc\.conrelid = ix\.indrelid AND xc\.contype IN \('p', 'u'\)/);
  assert.match(sql, /WHERE k\.attnum = 0/);
  assert.match(sql, /ix\.indnatts - ix\.indnkeyatts/);
  assert.match(sql, /JOIN pg_proc fn_p ON fn_p\.oid = t\.tgfoid/);
  assert.match(sql, /t\.tgenabled/);
  assert.match(sql, /t\.tgtype/);
  assert.match(sql, /fn_p\.prosrc/);
  assert.doesNotMatch(sql, /explicit_decision_next_round_authority/);
});

test('DEC2B2A 重放门与无库重复调用：就绪零重放、损坏重放1次通过、重放后仍缺抛错、defects 幂等', () => {
  let current: NextRoundExecutionSchemaSnapshot = validSnapshot();
  const repair = fakeConn(() => ({ snapshot: current }));
  let replayCount = 0;
  const isUpToDate = () => nextRoundExecutionSchemaReady(repair.conn);
  ensureNextRoundExecutionSchemaCurrent(repair.conn, '控制库 exec_ready', isUpToDate, () => { replayCount += 1; });
  assert.equal(replayCount, 0);

  const broken = validSnapshot();
  broken.triggers = [];
  current = broken;
  ensureNextRoundExecutionSchemaCurrent(repair.conn, '控制库 exec_repair', isUpToDate, () => {
    replayCount += 1;
    current = validSnapshot();
  });
  assert.equal(replayCount, 1);

  const still = validSnapshot();
  still.triggers = [];
  const stillConn = withSnapshot(still);
  replayCount = 0;
  assert.throws(
    () => ensureNextRoundExecutionSchemaCurrent(
      stillConn.conn,
      '控制库 exec_still',
      () => nextRoundExecutionSchemaReady(stillConn.conn),
      () => { replayCount += 1; },
    ),
    /控制库 exec_still：重放迁移后仍不完整：独立执行原件 schema 未真实就绪.*missing trigger/,
  );
  assert.equal(replayCount, 1);

  const snapshot = validSnapshot();
  const first = nextRoundExecutionSchemaDefects(snapshot);
  assert.deepEqual(nextRoundExecutionSchemaDefects(snapshot), first);
  assert.deepEqual(nextRoundExecutionSchemaDefects(validSnapshot()), first);
});

test('快照解析：缺失/非对象/结构不全一律上抛，不吞错不默认就绪', () => {
  const missing = { prepare: () => ({ get: () => undefined }) } as unknown as PgConnection;
  assert.throws(() => nextRoundExecutionSchemaSnapshot(missing), /目录快照缺失或非对象/);
  const malformed = { prepare: () => ({ get: () => ({ snapshot: { schema: 'public' } }) }) } as unknown as PgConnection;
  assert.throws(() => nextRoundExecutionSchemaSnapshot(malformed), /快照字段 relations 缺失或非对象数组/);
  const badColumn = validSnapshot();
  (badColumn.columns[0] as unknown as Record<string, unknown>)['type'] = 7;
  assert.throws(
    () => nextRoundExecutionSchemaSnapshot({
      prepare: () => ({ get: () => ({ snapshot: badColumn }) }),
    } as unknown as PgConnection),
    /快照字段 type 缺失或非字符串/,
  );
});

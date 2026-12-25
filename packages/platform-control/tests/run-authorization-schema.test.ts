/** EL-09/DEC1C3RB1A run 授权 schema 真实就绪校验：无库测试（假连接只回目录快照，不连 PG、不执行 SQL）。
 *  覆盖：完整真实定义通过、一 run 唯一（run_uq 换列/缺失）、role_version 非空 CHECK 漂移、
 *  撤回账缺唯一/错 FK 引用/NOT NULL 漂移、缺列/类型漂移、索引换列/非唯一/invalid、
 *  守卫触发器（缺失/禁用/内部/错事件/WHEN/列过滤/参数/转义表/额外/换绑）、函数实体
 * （错 schema/换名/带参/错返回/错语言/函数体漂移/缺体）、重放门、快照错误传播。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  RUN_AUTHORIZATION_SCHEMA_SNAPSHOT_SQL,
  assertRunAuthorizationSchema,
  ensureRunAuthorizationSchemaCurrent,
  runAuthorizationSchemaDefects,
  runAuthorizationSchemaReady,
  runAuthorizationSchemaSnapshot,
  type RunAuthorizationSchemaColumn,
  type RunAuthorizationSchemaConstraint,
  type RunAuthorizationSchemaIndex,
  type RunAuthorizationSchemaSnapshot,
  type RunAuthorizationSchemaTrigger,
} from '../src/identity/run-authorization-schema.js';

const SCOPE = ['tenant_id', 'project_id', 'org_id', 'region_id'] as const;
const SCHEMA = 'public';

const relation = (name: string) => ({ schema: SCHEMA, name, kind: 'r' });
const column = (
  table: string,
  name: string,
  notNull: boolean,
  type = 'text',
): RunAuthorizationSchemaColumn => ({
  schema: SCHEMA, table, name, notNull, type,
});
const cols = (
  table: string,
  text: string,
  nullable: readonly string[] = [],
): RunAuthorizationSchemaColumn[] =>
  text.trim().split(/\s+/).map((name) => column(table, name, !nullable.includes(name)));
/** PG 反解析的 AND 链：左结合逐层包括号，每个比较项各自包一层（::text 已知转写）。 */
const andAll = (...conditions: readonly string[]): string =>
  conditions.map((item) => `(${item})`).reduce((accumulator, item) => `(${accumulator} AND ${item})`);
const ne = (name: string): string => `btrim(${name}) <> ''::text`;
const constraint = (
  table: string,
  name: string,
  type: string,
  keyColumns: readonly string[],
  extra: Partial<RunAuthorizationSchemaConstraint> = {},
): RunAuthorizationSchemaConstraint => ({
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
): RunAuthorizationSchemaConstraint => constraint(table, name, 'f', keyColumns, {
  referencedSchema: SCHEMA,
  referencedTable,
  referencedColumns: [...referencedColumns],
});
const check = (table: string, name: string, expression: string): RunAuthorizationSchemaConstraint =>
  constraint(table, name, 'c', [], { expression });
const index = (
  table: string,
  name: string,
  unique: boolean,
  keyColumns: readonly string[],
  predicate: string | null = null,
): RunAuthorizationSchemaIndex => ({
  schema: SCHEMA, table, name, unique, valid: true, keyColumns: [...keyColumns], predicate,
});
/** 独立于实现逐项抄自 pg/migrations/el-09-run-authorization.sql 的守卫实体夹具。 */
const guardTrigger = (
  table: string,
  name: string,
  functionName: string,
  body: string,
  extra: Partial<RunAuthorizationSchemaTrigger> = {},
): RunAuthorizationSchemaTrigger => ({
  schema: SCHEMA,
  table,
  name,
  enabled: 'O',
  internal: false,
  eventType: 27,
  hasWhen: false,
  columnFilter: 0,
  argCount: 0,
  transitionOldTable: null,
  transitionNewTable: null,
  functionSchema: SCHEMA,
  functionName,
  functionArgNames: [],
  functionArgCount: 0,
  functionReturnType: 'trigger',
  functionLanguage: 'plpgsql',
  functionBody: body,
  ...extra,
});

/** 独立抄自 el-09-run-authorization.sql 的守卫体原件（仅 CRLF 与首尾空白可差异）。 */
const ORIGINALS_GUARD_BODY = [
  'BEGIN',
  "  IF TG_OP = 'DELETE' THEN",
  "    RAISE EXCEPTION 'run_authorizations append-only: DELETE rejected';",
  '  END IF;',
  "  RAISE EXCEPTION 'run_authorizations immutable: UPDATE rejected';",
  '  RETURN NULL;',
  'END;',
].join('\n');
const REVOCATIONS_GUARD_BODY = [
  'BEGIN',
  "  IF TG_OP = 'DELETE' THEN",
  "    RAISE EXCEPTION 'run_authorization_revocations append-only: DELETE rejected';",
  '  END IF;',
  "  RAISE EXCEPTION 'run_authorization_revocations immutable: UPDATE rejected';",
  '  RETURN NULL;',
  'END;',
].join('\n');

/** 独立于实现逐项抄自 pg/migrations/el-09-run-authorization.sql 的真实定义夹具。 */
const validSnapshot = (): RunAuthorizationSchemaSnapshot => ({
  schema: SCHEMA,
  relations: [relation('run_authorizations'), relation('run_authorization_revocations')],
  columns: [
    ...cols('run_authorizations', `
      run_id actor_id project_id org_id region_id kind role role_version evidence_ref
      issued_at source valid_until tenant_id recorded_at recorded_by`),
    ...cols('run_authorization_revocations', `
      revocation_id run_id tenant_id project_id org_id region_id reason revoked_by revoked_at`,
    ['reason']),
  ],
  constraints: [
    constraint('run_authorizations', 'run_authorizations_pkey', 'p', [...SCOPE, 'run_id']),
    constraint('run_authorizations', 'run_authorizations_run_uq', 'u', ['run_id']),
    check('run_authorizations', 'run_authorizations_kind_ck', "(kind = 'operator'::text)"),
    check('run_authorizations', 'run_authorizations_role_version_ck', `(${ne('role_version')})`),
    check('run_authorizations', 'run_authorizations_scope_ck',
      andAll(ne('tenant_id'), ne('project_id'), ne('org_id'), ne('region_id'))),
    check('run_authorizations', 'run_authorizations_meta_ck',
      andAll(ne('run_id'), ne('actor_id'), ne('role'), ne('evidence_ref'), ne('issued_at'), ne('source'), ne('valid_until'), ne('recorded_at'), ne('recorded_by'))),
    constraint('run_authorization_revocations', 'run_authorization_revocations_pkey', 'p', [...SCOPE, 'revocation_id']),
    constraint('run_authorization_revocations', 'run_authorization_revocations_revocation_uq', 'u', ['revocation_id']),
    constraint('run_authorization_revocations', 'run_authorization_revocations_run_uq', 'u', [...SCOPE, 'run_id']),
    fk('run_authorization_revocations', 'run_authorization_revocations_origin_fk',
      [...SCOPE, 'run_id'], 'run_authorizations', [...SCOPE, 'run_id']),
    check('run_authorization_revocations', 'run_authorization_revocations_scope_ck',
      andAll(ne('tenant_id'), ne('project_id'), ne('org_id'), ne('region_id'), ne('run_id'), ne('revocation_id'))),
    check('run_authorization_revocations', 'run_authorization_revocations_meta_ck',
      andAll(ne('revoked_by'), ne('revoked_at'))),
  ],
  indexes: [
    index('run_authorizations', 'run_authorizations_actor_idx', false, [...SCOPE, 'actor_id']),
  ],
  triggers: [
    guardTrigger('run_authorizations', 'run_authorizations_guard_trg', 'run_authorizations_guard', ORIGINALS_GUARD_BODY),
    guardTrigger('run_authorization_revocations', 'run_authorization_revocations_guard_trg', 'run_authorization_revocations_guard', REVOCATIONS_GUARD_BODY),
  ],
});

const guardTriggerOf = (
  snapshot: RunAuthorizationSchemaSnapshot,
  table: 'run_authorizations' | 'run_authorization_revocations',
): RunAuthorizationSchemaTrigger => {
  const found = snapshot.triggers.find((item) => item.table === table);
  if (found === undefined) throw new Error(`fixture missing guard trigger for ${table}`);
  return found;
};
const constraintOf = (snapshot: RunAuthorizationSchemaSnapshot, name: string): RunAuthorizationSchemaConstraint => {
  const found = snapshot.constraints.find((item) => item.name === name);
  if (found === undefined) throw new Error(`fixture missing constraint ${name}`);
  return found;
};
const indexOf = (snapshot: RunAuthorizationSchemaSnapshot, name: string): RunAuthorizationSchemaIndex => {
  const found = snapshot.indexes.find((item) => item.name === name);
  if (found === undefined) throw new Error(`fixture missing index ${name}`);
  return found;
};

/** 假连接：只回快照 JSON，不连 PG、不执行 SQL；快照可原地替换驱动重放门。 */
const fakeConn = (get: () => unknown): { conn: PgConnection } => ({
  conn: { prepare: () => ({ get }) } as unknown as PgConnection,
});
const withSnapshot = (initial: RunAuthorizationSchemaSnapshot): {
  conn: PgConnection;
  set: (next: RunAuthorizationSchemaSnapshot) => void;
} => {
  let current: unknown = { snapshot: JSON.stringify(initial) };
  const handle = fakeConn(() => current);
  return { conn: handle.conn, set: (next) => { current = { snapshot: JSON.stringify(next) }; } };
};

test('DEC1C3RB1A 完整真实定义通过：全量夹具零缺陷且就绪', () => {
  const snapshot = validSnapshot();
  assert.deepEqual(runAuthorizationSchemaDefects(snapshot), []);
  const readyConn = withSnapshot(snapshot);
  assert.equal(runAuthorizationSchemaReady(readyConn.conn), true);
  assert.doesNotThrow(() => assertRunAuthorizationSchema(readyConn.conn, '全量就绪库'));
});

test('DEC1C3RB1A 反例：缺表/缺列/NOT NULL 漂移/类型漂移逐项拒绝', () => {
  const missingTable = validSnapshot();
  missingTable.relations = missingTable.relations.filter((item) => item.name !== 'run_authorizations');
  assert.ok(runAuthorizationSchemaDefects(missingTable)
    .some((item) => item.includes("run_authorizations: missing table (relkind 'r') in schema public")));

  const missingVersion = validSnapshot();
  missingVersion.columns = missingVersion.columns.filter(
    (item) => !(item.table === 'run_authorizations' && item.name === 'role_version'),
  );
  assert.ok(runAuthorizationSchemaDefects(missingVersion)
    .some((item) => item.includes('run_authorizations: missing column role_version')));

  const reasonNotNull = validSnapshot();
  reasonNotNull.columns = reasonNotNull.columns.map((item) => (
    item.table === 'run_authorization_revocations' && item.name === 'reason' ? { ...item, notNull: true } : item
  ));
  assert.ok(runAuthorizationSchemaDefects(reasonNotNull)
    .some((item) => item.includes('run_authorization_revocations.reason: NOT NULL is true, expected false')));

  const wrongType = validSnapshot();
  wrongType.columns = wrongType.columns.map((item) => (
    item.table === 'run_authorizations' && item.name === 'role_version' ? { ...item, type: 'integer' } : item
  ));
  assert.ok(runAuthorizationSchemaDefects(wrongType)
    .some((item) => item.includes('run_authorizations.role_version: type integer, expected text')));
});

test('DEC1C3RB1A 一 run 唯一：run_uq 换列（域内化）与缺失逐项拒绝', () => {
  const scoped = validSnapshot();
  constraintOf(scoped, 'run_authorizations_run_uq').keyColumns = [...SCOPE, 'run_id'];
  assert.ok(runAuthorizationSchemaDefects(scoped)
    .some((item) => item.includes('run_authorizations_run_uq: key columns')));

  const missing = validSnapshot();
  missing.constraints = missing.constraints.filter((item) => item.name !== 'run_authorizations_run_uq');
  assert.ok(runAuthorizationSchemaDefects(missing)
    .some((item) => item.includes('run_authorizations: missing constraint run_authorizations_run_uq')));
});

test('DEC1C3RB1A verified 非空版本：role_version_ck 表达式漂移与缺失逐项拒绝', () => {
  const weakened = validSnapshot();
  constraintOf(weakened, 'run_authorizations_role_version_ck').expression = '(true)';
  assert.ok(runAuthorizationSchemaDefects(weakened)
    .some((item) => item.includes('run_authorizations_role_version_ck: CHECK expression')));

  const missing = validSnapshot();
  missing.constraints = missing.constraints.filter(
    (item) => item.name !== 'run_authorizations_role_version_ck',
  );
  assert.ok(runAuthorizationSchemaDefects(missing)
    .some((item) => item.includes('run_authorizations: missing constraint run_authorizations_role_version_ck')));
});

test('DEC1C3RB1A 撤回账：一 run 至多一条/错 FK 引用/NOT NULL 漂移逐项拒绝', () => {
  const noRunUq = validSnapshot();
  noRunUq.constraints = noRunUq.constraints.filter(
    (item) => item.name !== 'run_authorization_revocations_run_uq',
  );
  assert.ok(runAuthorizationSchemaDefects(noRunUq)
    .some((item) => item.includes('run_authorization_revocations: missing constraint run_authorization_revocations_run_uq')));

  const wrongFk = validSnapshot();
  constraintOf(wrongFk, 'run_authorization_revocations_origin_fk').referencedTable = 'explicit_decisions';
  assert.ok(runAuthorizationSchemaDefects(wrongFk)
    .some((item) => item.includes('run_authorization_revocations_origin_fk: references table explicit_decisions, expected run_authorizations')));

  const unvalidated = validSnapshot();
  constraintOf(unvalidated, 'run_authorizations_pkey').validated = false;
  assert.ok(runAuthorizationSchemaDefects(unvalidated)
    .some((item) => item.includes('run_authorizations_pkey: constraint is not validated')));

  const revokedByNullable = validSnapshot();
  revokedByNullable.columns = revokedByNullable.columns.map((item) => (
    item.table === 'run_authorization_revocations' && item.name === 'revoked_by'
      ? { ...item, notNull: false }
      : item
  ));
  assert.ok(runAuthorizationSchemaDefects(revokedByNullable)
    .some((item) => item.includes('run_authorization_revocations.revoked_by: NOT NULL is false, expected true')));
});

test('DEC1C3RB1A 反例：索引换列/非唯一/invalid/缺失逐项拒绝', () => {
  const wrongColumns = validSnapshot();
  indexOf(wrongColumns, 'run_authorizations_actor_idx').keyColumns = [...SCOPE, 'run_id'];
  assert.ok(runAuthorizationSchemaDefects(wrongColumns)
    .some((item) => item.includes('run_authorizations_actor_idx: index columns')));

  const notUnique = validSnapshot();
  indexOf(notUnique, 'run_authorizations_actor_idx').unique = true;
  assert.ok(runAuthorizationSchemaDefects(notUnique)
    .some((item) => item.includes('run_authorizations_actor_idx: unique=true, expected false')));

  const invalid = validSnapshot();
  indexOf(invalid, 'run_authorizations_actor_idx').valid = false;
  assert.ok(runAuthorizationSchemaDefects(invalid)
    .some((item) => item.includes('run_authorizations_actor_idx: index is not valid/ready')));

  const missing = validSnapshot();
  missing.indexes = missing.indexes.filter((item) => item.name !== 'run_authorizations_actor_idx');
  assert.ok(runAuthorizationSchemaDefects(missing)
    .some((item) => item.includes('run_authorizations: missing index run_authorizations_actor_idx')));
});

test('DEC1C3RB1A 守卫触发器：两张账表全对时零缺陷；缺失/禁用/内部/错事件/WHEN/列过滤/参数/转义表/额外/换绑逐项拒绝', () => {
  const missing = validSnapshot();
  missing.triggers = missing.triggers.filter((item) => item.table !== 'run_authorizations');
  assert.ok(runAuthorizationSchemaDefects(missing)
    .some((item) => item.includes('run_authorizations: missing trigger run_authorizations_guard_trg')));
  const missingRevocations = validSnapshot();
  missingRevocations.triggers = missingRevocations.triggers.filter(
    (item) => item.table !== 'run_authorization_revocations',
  );
  assert.ok(runAuthorizationSchemaDefects(missingRevocations)
    .some((item) => item.includes('run_authorization_revocations: missing trigger run_authorization_revocations_guard_trg')));

  const disabled = validSnapshot();
  guardTriggerOf(disabled, 'run_authorizations').enabled = 'D';
  assert.ok(runAuthorizationSchemaDefects(disabled)
    .some((item) => item.includes("run_authorizations.run_authorizations_guard_trg: trigger enabled='D', expected 'O'")));

  const internal = validSnapshot();
  guardTriggerOf(internal, 'run_authorizations').internal = true;
  assert.ok(runAuthorizationSchemaDefects(internal)
    .some((item) => item.includes('run_authorizations.run_authorizations_guard_trg: trigger is internal, expected non-internal')));

  for (const wrongMask of [23, 31]) {
    const wrongEvents = validSnapshot();
    guardTriggerOf(wrongEvents, 'run_authorizations').eventType = wrongMask;
    assert.ok(runAuthorizationSchemaDefects(wrongEvents)
      .some((item) => item.includes(`trigger event mask ${wrongMask}, expected 27 (BEFORE ROW UPDATE+DELETE)`)));
  }

  const withWhen = validSnapshot();
  guardTriggerOf(withWhen, 'run_authorizations').hasWhen = true;
  assert.ok(runAuthorizationSchemaDefects(withWhen)
    .some((item) => item.includes('run_authorizations.run_authorizations_guard_trg: trigger has WHEN clause, expected none')));

  const withColumnFilter = validSnapshot();
  guardTriggerOf(withColumnFilter, 'run_authorizations').columnFilter = 2;
  assert.ok(runAuthorizationSchemaDefects(withColumnFilter)
    .some((item) => item.includes('trigger column filter over 2 column(s), expected none')));

  const withArgs = validSnapshot();
  guardTriggerOf(withArgs, 'run_authorizations').argCount = 1;
  assert.ok(runAuthorizationSchemaDefects(withArgs)
    .some((item) => item.includes('run_authorizations.run_authorizations_guard_trg: trigger carries 1 argument(s), expected none')));

  const withTransition = validSnapshot();
  guardTriggerOf(withTransition, 'run_authorizations').transitionNewTable = 'audit';
  assert.ok(runAuthorizationSchemaDefects(withTransition)
    .some((item) => item.includes('trigger has transition NEW TABLE audit, expected none')));

  const extra = validSnapshot();
  extra.triggers.push(guardTrigger('run_authorizations', 'extra_user_trg', 'run_authorizations_guard', ORIGINALS_GUARD_BODY));
  assert.ok(runAuthorizationSchemaDefects(extra)
    .some((item) => item.includes('run_authorizations: unexpected trigger extra_user_trg')));

  const rebound = validSnapshot();
  guardTriggerOf(rebound, 'run_authorizations').table = 'run_authorization_revocations';
  assert.ok(runAuthorizationSchemaDefects(rebound)
    .some((item) => item.includes('run_authorizations: missing trigger run_authorizations_guard_trg')));
});

test('DEC1C3RB1A 反例：函数实体错 schema/换名/带参/带参名/错返回/错语言/函数体漂移/缺体逐项拒绝；CRLF 等价不拒', () => {
  const wrongFnSchema = validSnapshot();
  guardTriggerOf(wrongFnSchema, 'run_authorizations').functionSchema = 'other';
  assert.ok(runAuthorizationSchemaDefects(wrongFnSchema)
    .some((item) => item.includes('trigger function lives in schema other, expected public')));

  const renamedFn = validSnapshot();
  guardTriggerOf(renamedFn, 'run_authorizations').functionName = 'weak_guard';
  assert.ok(runAuthorizationSchemaDefects(renamedFn)
    .some((item) => item.includes('trigger function weak_guard, expected run_authorizations_guard')));

  const argFn = validSnapshot();
  guardTriggerOf(argFn, 'run_authorizations').functionArgCount = 1;
  guardTriggerOf(argFn, 'run_authorizations').functionArgNames = ['a'];
  const argDefects = runAuthorizationSchemaDefects(argFn);
  assert.ok(argDefects.some((item) => item.includes('trigger function has 1 argument(s), expected 0')));
  assert.ok(argDefects.some((item) => item.includes('trigger function arg names [a], expected none')));

  const wrongReturn = validSnapshot();
  guardTriggerOf(wrongReturn, 'run_authorizations').functionReturnType = 'language_handler';
  assert.ok(runAuthorizationSchemaDefects(wrongReturn)
    .some((item) => item.includes('trigger function returns language_handler, expected trigger')));

  const wrongLanguage = validSnapshot();
  guardTriggerOf(wrongLanguage, 'run_authorizations').functionLanguage = 'sql';
  assert.ok(runAuthorizationSchemaDefects(wrongLanguage)
    .some((item) => item.includes('trigger function language sql, expected plpgsql')));

  const weakBody = validSnapshot();
  guardTriggerOf(weakBody, 'run_authorizations').functionBody = ORIGINALS_GUARD_BODY.replace(
    "  RAISE EXCEPTION 'run_authorizations immutable: UPDATE rejected';\n",
    '',
  );
  assert.ok(runAuthorizationSchemaDefects(weakBody)
    .some((item) => item.includes('run_authorizations.run_authorizations_guard_trg: trigger function body != migration original')));

  const weakRevocationsBody = validSnapshot();
  guardTriggerOf(weakRevocationsBody, 'run_authorization_revocations').functionBody =
    REVOCATIONS_GUARD_BODY.replace(' RETURN NULL;', '');
  assert.ok(runAuthorizationSchemaDefects(weakRevocationsBody)
    .some((item) => item.includes('run_authorization_revocations.run_authorization_revocations_guard_trg: trigger function body != migration original')));

  const nullBody = validSnapshot();
  guardTriggerOf(nullBody, 'run_authorizations').functionBody = null;
  assert.ok(runAuthorizationSchemaDefects(nullBody)
    .some((item) => item.includes('trigger function body missing')));

  const crlf = validSnapshot();
  guardTriggerOf(crlf, 'run_authorizations').functionBody =
    `  \r\n${ORIGINALS_GUARD_BODY.replace(/\n/g, '\r\n')}  \r\n`;
  assert.deepEqual(runAuthorizationSchemaDefects(crlf), []);
});

test('DEC1C3RB1A 重放门：守卫缺失坏→重放补齐通过；重放后仍缺抛错不成功', () => {
  const broken = validSnapshot();
  broken.triggers = broken.triggers.filter((item) => item.table !== 'run_authorizations');
  let current: RunAuthorizationSchemaSnapshot = broken;
  const repair = fakeConn(() => ({ snapshot: JSON.stringify(current) }));
  let replayCount = 0;
  ensureRunAuthorizationSchemaCurrent(
    repair.conn,
    '控制库 runauth_repair',
    () => runAuthorizationSchemaReady(repair.conn),
    () => { replayCount += 1; current = validSnapshot(); },
  );
  assert.equal(replayCount, 1);

  const still = validSnapshot();
  still.triggers = still.triggers.filter((item) => item.table !== 'run_authorizations');
  const stillConn = withSnapshot(still);
  replayCount = 0;
  assert.throws(
    () => ensureRunAuthorizationSchemaCurrent(
      stillConn.conn,
      '控制库 runauth_still',
      () => runAuthorizationSchemaReady(stillConn.conn),
      () => { replayCount += 1; },
    ),
    /控制库 runauth_still：重放迁移后仍不完整：run 授权 schema 未真实就绪（run_authorizations: missing trigger run_authorizations_guard_trg/,
  );
  assert.equal(replayCount, 1);
});

test('目录查询：守卫触发器与函数实体按 pg_trigger×pg_proc 实际 OID 联查导出', () => {
  const sql = RUN_AUTHORIZATION_SCHEMA_SNAPSHOT_SQL;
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
  assert.match(sql, /'run_authorizations', 'run_authorization_revocations'/);
});

test('快照错误传播：查询失败/缺失/坏 JSON/结构不全一律上抛，不默认就绪', () => {
  const queryFails = fakeConn(() => { throw new Error('catalog unavailable'); });
  assert.throws(() => runAuthorizationSchemaSnapshot(queryFails.conn), /catalog unavailable/);

  const missing = { prepare: () => ({ get: () => undefined }) } as unknown as PgConnection;
  assert.throws(() => runAuthorizationSchemaSnapshot(missing), /快照缺失或非对象/);

  const badJson = fakeConn(() => ({ snapshot: '{not-json' }));
  assert.throws(() => runAuthorizationSchemaSnapshot(badJson.conn), /目录快照 JSON 解析失败/);

  const incomplete = fakeConn(() => ({ snapshot: JSON.stringify({ schema: SCHEMA }) }));
  assert.throws(() => runAuthorizationSchemaSnapshot(incomplete.conn), /目录快照结构不完整/);

  const noSchema = validSnapshot();
  noSchema.schema = '';
  assert.deepEqual(runAuthorizationSchemaDefects(noSchema), ['snapshot has no current_schema()']);
});

test('DEC1C3RB1AR/CR01 防复发：indexes SQL 实际输出字段与消费端一致（含 schema 映射）', () => {
  const sql = RUN_AUTHORIZATION_SCHEMA_SNAPSHOT_SQL;
  const indexesBlock = sql.slice(sql.indexOf("'indexes'"), sql.indexOf("'triggers'"));
  assert.match(indexesBlock, /json_build_object\(\s*\n\s*'schema', n\.nspname,/);
});

test('DEC1C3RB1AR/CR01 防复发：快照索引行缺 schema 即拒（消费端真依赖该字段）', () => {
  const noSchema = validSnapshot();
  indexOf(noSchema, 'run_authorizations_actor_idx').schema = undefined as unknown as string;
  assert.ok(runAuthorizationSchemaDefects(noSchema)
    .some((item) => item.includes('run_authorizations_actor_idx: index lives in schema undefined, expected public')));
  const readyConn = withSnapshot(noSchema);
  assert.equal(runAuthorizationSchemaReady(readyConn.conn), false);
});

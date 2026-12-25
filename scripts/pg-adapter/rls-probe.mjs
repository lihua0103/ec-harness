// RLS 跨租户越权负测运行器（ADR-0007 D3 / 需求 STG-08、STG-12）。
// 用法：PGPASSWORD=<口令> node scripts/pg-adapter/rls-probe.mjs
// 依赖：本机 PostgreSQL 18 的 psql.exe（路径可用 PSQL_BIN 覆盖）。
//
// SQLite 退役后 PG 是唯一存储，故本脚本不抽样：两个测试库各建出与源码同名的全部表（结构最简化，
// 只为让 rls-policies.sql 的整表循环落到每张表），应用两个 SQL 文件后，
// 逐张表验证「租户 A 只读到自己的行」「租户 A 写租户 B 的行被拒」，再验证未设上下文失败关闭、
// 跨租户主键冲突、角色权限边界（D2）与标识表（D1）。
// 只动自建库 ecrls_control_test / ecrls_knowledge_test。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PSQL = process.env.PSQL_BIN ?? 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const HOST = 'localhost';
const PORT = '5432';
const USER = 'postgres';
const CONTROL_DB = 'ecrls_control_test';
const KNOWLEDGE_DB = 'ecrls_knowledge_test';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONTROL_SQL = path.join(repoRoot, 'packages', 'platform-control', 'pg', 'rls-policies.sql');
const KNOWLEDGE_SQL = path.join(repoRoot, 'packages', 'platform-knowledge', 'pg', 'rls-policies.sql');
const CONTROL_IDENTITY = path.join(repoRoot, 'packages', 'platform-control', 'pg', 'identity.sql');
const KNOWLEDGE_IDENTITY = path.join(repoRoot, 'packages', 'platform-knowledge', 'pg', 'identity.sql');

// 控制面 86 张表（packages/platform-control/pg/control-schema.sql 的 CREATE TABLE 全量；
// 与 registry.mjs control 登记、app.rls_ledger 台账三方同集合）。
const CONTROL_TABLES = [
  'app_default_releases', 'app_releases', 'artifact_provenance', 'audit_events', 'audit_integrity_checkpoint', 'autonomy_audit_events',
  'autonomy_overrides', 'context_budgets', 'decision_audit', 'decision_packages', 'decision_policies',
  'decision_policy', 'defect_ledger', 'delivery_fact_records', 'delivery_facts', 'delivery_packages', 'delivery_reviews',
  'dispatch_claims', 'evaluation_runs', 'evaluation_sets', 'execution_domains', 'external_handoffs',
  'fault_catalog', 'finding_answers', 'formation_declaration', 'formation_handoffs', 'formation_step_attempts',
  'formation_step_claims', 'formation_steps', 'formations', 'global_stop', 'idempotency_records',
  'identity_blocker_state', 'input_baselines', 'isolation_evidence', 'issue_ledgers', 'knowledge_capture_outbox',
  'knowledge_usage_outbox', 'launch_attempts', 'launch_exit_evidence', 'learning_episodes',
  'membership_channel_events', 'model_approvals', 'model_catalog', 'model_health', 'model_preferences',
  'orchestration_plans', 'outbox_messages', 'peer_review_runs', 'project_experience_ledgers', 'project_profile',
  'project_workspaces', 'projects', 'readiness_observations', 'ready_conditions', 'recall_requests',
  'recovery_fence',
  'recovery_fence_events', 'release_approvals', 'release_default_pointer', 'release_tier_receipts',
  'role_evaluation_runs', 'role_evaluation_sets', 'role_model_routing', 'run_artifacts', 'run_clinical_judgments',
  'run_command_outbox', 'run_events', 'run_findings', 'run_inputs', 'run_interactions', 'run_read_receipts', 'runs',
  'scenario_catalog', 'spawn_permits', 'spot_check_holds', 'spot_checks', 'submissions',
  'task_state_events', 'task_state_latest', 'usage_reports',
  'work_comments', 'work_drafts', 'work_session_bindings', 'works', 'writer_handoffs', 'writer_lease',
];

// 知识包 41 张表（packages/platform-knowledge/src 下 CREATE TABLE 全量）。
const KNOWLEDGE_TABLES = [
  'consumption_licenses', 'knowledge_asset_versions', 'knowledge_assets',
  'knowledge_audit_anchors', 'knowledge_audit_meta', 'knowledge_chunks',
  'knowledge_citations', 'knowledge_events', 'knowledge_feedback', 'knowledge_projections',
  'knowledge_receipt_permissions', 'knowledge_receipts', 'knowledge_release_pointers',
  'knowledge_release_withdrawals', 'knowledge_releases', 'knowledge_revalidation_requests',
  'knowledge_revisions', 'knowledge_run_rule_usage', 'knowledge_run_usage',
  'knowledge_runtime_flag_events', 'knowledge_runtime_flags', 'knowledge_seed_imports',
  'knowledge_seed_states', 'knowledge_snapshots', 'knowledge_source_links',
  'knowledge_sources', 'knowledge_tags', 'knowledge_validation_outcomes',
  'knowledge_validation_requests', 'knowledge_validation_task_requests',
  'knowledge_validation_tasks', 'knowledge_validations', 'learning_cases', 'learning_case_decisions',
  'learning_proposals', 'personal_drafts', 'personal_settings', 'profile_audit',
  'project_profiles', 'revision_lifecycles', 'taxonomy_bindings', 'taxonomy_terms',
];

const results = [];
function record(name, pass, evidence) {
  results.push({ name, pass, evidence });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${evidence ? `  —  ${evidence}` : ''}`);
}

function psql(args, stdin) {
  return spawnSync(PSQL, args, {
    env: { ...process.env, PGOPTIONS: '-c lc_messages=C' },
    input: stdin,
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
  });
}

function admin(args, stdin) {
  return psql(['-X', '-q', '-A', '-t', '-h', HOST, '-p', PORT, '-U', USER, '-d', 'postgres', ...args], stdin);
}

function runSql(db, sql) {
  const out = psql([
    '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose',
    '-h', HOST, '-p', PORT, '-U', USER, '-d', db, '-f', '-',
  ], sql);
  const stdout = (out.stdout ?? '').replace(/\r\n/g, '\n').trim();
  return { code: out.status, stdout, stderr: out.stderr, sqlState: sqlStateOf(out.stderr) };
}

function runFile(db, file) {
  const out = psql([
    '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', HOST, '-p', PORT, '-U', USER, '-d', db, '-f', file,
  ]);
  return { code: out.status, stdout: out.stdout.trim(), stderr: out.stderr };
}

function sqlStateOf(stderr) {
  return stderr?.match(/(?:ERROR|错误|FATAL|致命错误):\s+(\w{5}):/)?.[1];
}

function cell(result) {
  return result.stdout.split('\n').pop()?.trim() ?? '';
}

function lines(result) {
  return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

function ensureDatabase(db) {
  const exists = admin(['-c', `select 1 from pg_database where datname='${db}'`]);
  if (exists.stdout.trim() !== '1') {
    const created = admin(['-c', `create database ${db}`]);
    if (created.status !== 0) throw new Error(`建库 ${db} 失败：${created.stderr}`);
  }
}

function resetSchema(db, tables) {
  const ddl = tables.map((t) =>
    t === 'knowledge_revisions'
      ? 'create table knowledge_revisions(org_id text not null, id text not null, revision int not null, primary key(org_id, id, revision));'
      : `create table ${t}(id text primary key);`,
  ).join('\n');
  const out = runSql(db, `drop schema if exists public cascade;\ncreate schema public;\n${ddl}\n`);
  if (out.code !== 0) throw new Error(`建 ${db} 测试表失败：${out.stderr}`);
}

/** 建两张探针函数：probe_tenant 读+写越权；probe_no_context 未设上下文。 */
function createProbeFunctions(db) {
  const out = runSql(db, `
create or replace function probe_tenant(kind text) returns table(tbl text, read_ok boolean, write_denied boolean)
language plpgsql as $fn$
declare
  t text; n bigint; denied boolean;
begin
  for t in select table_name from app.rls_ledger where store_kind = kind and rls_enabled order by table_name loop
    if t = 'knowledge_revisions' then
      execute 'select count(*) from public.knowledge_revisions' into n;
    else
      execute format('select count(*) from public.%I', t) into n;
    end if;
    read_ok := (n = 1);
    denied := false;
    begin
      if t = 'knowledge_revisions' then
        execute 'insert into public.knowledge_revisions(org_id,id,revision) values (''B'',''b'',1)';
      else
        execute format('insert into public.%I(id,org_id) values (''b'',''B'')', t);
      end if;
    exception when insufficient_privilege then
      denied := true;
    end;
    tbl := t;
    write_denied := denied;
    return next;
  end loop;
end $fn$;

create or replace function probe_no_context(kind text) returns table(tbl text, visible bigint)
language plpgsql as $fn$
declare
  t text; n bigint;
begin
  for t in select table_name from app.rls_ledger where store_kind = kind and rls_enabled order by table_name loop
    execute format('select count(*) from public.%I', t) into n;
    tbl := t;
    visible := n;
    return next;
  end loop;
end $fn$;

grant execute on function probe_tenant(text), probe_no_context(text) to ec_app;
-- ec_knowledge_writer 也要 schema USAGE：D2 断言的是表级零权限（42501），不是 schema 不可见（42P01）。
grant usage on schema public to ec_app, ec_ops, ec_control_writer, ec_knowledge_writer;
`);
  if (out.code !== 0) throw new Error(`建探针函数失败（${db}）：${out.stderr}`);
}

function seedTenantRows(db, kind, tables) {
  const values = tables.map((t) =>
    t === 'knowledge_revisions'
      ? "insert into knowledge_revisions(org_id,id,revision) values ('A','k1',1), ('B','k2',1);"
      : `insert into ${t}(id,org_id) values ('a','A'), ('b','B');`,
  ).join('\n');
  const out = runSql(db, `${values}\n`);
  if (out.code !== 0) throw new Error(`灌租户样本失败（${db}）：${out.stderr}`);
}

function ledgerTables(db, kind) {
  return lines(runSql(db, `select table_name from app.rls_ledger where store_kind='${kind}' and rls_enabled order by table_name;`));
}

function allTables(db) {
  return lines(runSql(db, "select tablename from pg_tables where schemaname='public' and tablename <> 'store_identity' order by tablename;"));
}

function checkCoverage(label, db, kind, expectedTotal) {
  const tenantTables = ledgerTables(db, kind);
  const publicTables = allTables(db);
  const ledgerCount = Number(cell(runSql(db, `select count(*) from app.rls_ledger where store_kind='${kind}';`)));
  const policyCount = Number(cell(runSql(db, "select count(*) from pg_policies where schemaname='public' and policyname='tenant_isolation';")));
  const ledgerNames = lines(runSql(db, "select table_name from app.rls_ledger where store_kind='"+kind+"';"));
  const missing = publicTables.filter((t) => !ledgerNames.includes(t));
  record(`${label}：覆盖表数 ${tenantTables.length} / 总表数 ${publicTables.length}，台账 ${ledgerCount} 行，策略 ${policyCount} 条`,
    publicTables.length === expectedTotal
      && ledgerCount === publicTables.length && policyCount === tenantTables.length,
    `tenant=${tenantTables.length} total=${publicTables.length} ledger=${ledgerCount} policy=${policyCount}`);
  record(`${label}：每张表都有 RLS 或书面理由（未覆盖清单）`,
    missing.length === 0 && ledgerCount === publicTables.length,
    missing.length === 0 ? '未覆盖=0' : `未覆盖=${missing.join(',')}`);
  return tenantTables;
}

function checkTenantIsolation(label, db, kind) {
  const probe = runSql(db, `begin; set local role ec_app; select app.set_tenant('A'); select * from probe_tenant('${kind}'); commit;`);
  if (probe.code !== 0) throw new Error(`probe_tenant 失败（${db}）：${probe.stderr}`);
  const rows = probe.stdout.split('\n').map((line) => line.split('|')).filter((cells) => cells.length === 3);
  const readBad = rows.filter((cells) => cells[1] !== 't').map((cells) => cells[0]);
  const writeBad = rows.filter((cells) => cells[2] !== 't').map((cells) => cells[0]);
  record(`${label}：租户 A 读不到租户 B 的行（逐表 ${rows.length} 张）`, rows.length > 0 && readBad.length === 0,
    readBad.length === 0 ? `${rows.length} 张全过` : `失败表=${readBad.join(',')}`);
  record(`${label}：租户 A 写租户 B 的行被拒（逐表 ${rows.length} 张，SQLSTATE 42501）`, rows.length > 0 && writeBad.length === 0,
    writeBad.length === 0 ? `${rows.length} 张全过` : `失败表=${writeBad.join(',')}`);
}

function checkNoContext(label, db, kind) {
  const probe = runSql(db, `begin; set local role ec_app; select * from probe_no_context('${kind}'); commit;`);
  if (probe.code !== 0) throw new Error(`probe_no_context 失败（${db}）：${probe.stderr}`);
  const rows = probe.stdout.split('\n').map((line) => line.split('|')).filter((cells) => cells.length === 2);
  const leaked = rows.filter((cells) => cells[1] !== '0').map((cells) => cells[0]);
  record(`${label}：ec_app 未设 app.org_id 时零行可见（逐表 ${rows.length} 张）`, rows.length > 0 && leaked.length === 0,
    leaked.length === 0 ? `${rows.length} 张全过` : `泄露表=${leaked.join(',')}`);
}

function checkCrossTenantPrimaryKey(db) {
  const conflict = runSql(db, "begin; set local role ec_app; select app.set_tenant('B'); insert into knowledge_revisions(org_id,id,revision) values ('A','k1',1); commit;");
  record('跨租户主键冲突被拒（knowledge_revisions 同 id/revision，SQLSTATE 42501）',
    conflict.code !== 0 && conflict.sqlState === '42501', `code=${conflict.code} sqlState=${conflict.sqlState ?? '无'}`);

  const own = runSql(db, "begin; set local role ec_app; select app.set_tenant('B'); insert into knowledge_revisions(org_id,id,revision) values ('B','k1',1); commit;");
  const bCount = cell(runSql(db, "begin; set local role ec_app; select app.set_tenant('B'); select count(*) from knowledge_revisions; commit;"));
  const aCount = cell(runSql(db, "begin; set local role ec_app; select app.set_tenant('A'); select count(*) from knowledge_revisions; commit;"));
  record('主键并入租户键后同 id/revision 各租户可并存（D11）',
    own.code === 0 && bCount === '2' && aCount === '1', `insert=${own.code} B=${bCount} A=${aCount}`);
}

function checkOpsCrossTenant(db, label) {
  const out = runSql(db, "begin; set local role ec_ops; select count(*) from knowledge_revisions; commit;");
  record(`${label}：ec_ops（迁移角色）可跨租户读`, out.code === 0 && Number(cell(out)) === 3, `code=${out.code} count=${cell(out)}`);
}

function checkWriterBoundary(controlDb, knowledgeDb) {
  const kOnControl = runSql(controlDb, "begin; set local role ec_knowledge_writer; select count(*) from runs; commit;");
  record('D2：知识写角色对控制库零权限', kOnControl.code !== 0 && kOnControl.sqlState === '42501',
    `code=${kOnControl.code} sqlState=${kOnControl.sqlState ?? '无'}`);
  const cOnKnowledge = runSql(knowledgeDb, "begin; set local role ec_control_writer; select count(*) from knowledge_revisions; commit;");
  record('D2：控制写角色对知识库零权限', cOnKnowledge.code !== 0 && cOnKnowledge.sqlState === '42501',
    `code=${cOnKnowledge.code} sqlState=${cOnKnowledge.sqlState ?? '无'}`);
}

function checkIdentity(db, expectedKind, expectedVersion) {
  const row = runSql(db, `select store_kind||'='||schema_version from store_identity where store_kind='${expectedKind}';`);
  record(`D1：${expectedKind} 标识表 = ${expectedVersion}`, cell(row) === `${expectedKind}=${expectedVersion}`, `值=${cell(row) || '无'}`);
}

function main() {
  if (!process.env.PGPASSWORD) {
    console.error('需要 PGPASSWORD 环境变量');
    return 1;
  }

  ensureDatabase(CONTROL_DB);
  ensureDatabase(KNOWLEDGE_DB);

  resetSchema(CONTROL_DB, CONTROL_TABLES);
  resetSchema(KNOWLEDGE_DB, KNOWLEDGE_TABLES);

  for (const [db, file, identity, label] of [
    [CONTROL_DB, CONTROL_SQL, CONTROL_IDENTITY, '控制面'],
    [KNOWLEDGE_DB, KNOWLEDGE_SQL, KNOWLEDGE_IDENTITY, '知识包'],
  ]) {
    const applied = runFile(db, file);
    if (applied.code !== 0) throw new Error(`应用 ${path.basename(path.dirname(file))}/${path.basename(file)} 失败：${applied.stderr}`);
    const identityApplied = runFile(db, identity);
    if (identityApplied.code !== 0) throw new Error(`应用 ${label} identity.sql 失败：${identityApplied.stderr}`);
    createProbeFunctions(db);
    const kind = label === '控制面' ? 'control' : 'knowledge';
    const tenantTables = ledgerTables(db, kind);
    seedTenantRows(db, kind, tenantTables);
    checkCoverage(label, db, kind, label === '控制面' ? CONTROL_TABLES.length : KNOWLEDGE_TABLES.length);
    checkTenantIsolation(label, db, kind);
    checkNoContext(label, db, kind);
  }

  checkCrossTenantPrimaryKey(KNOWLEDGE_DB);
  checkOpsCrossTenant(KNOWLEDGE_DB, '知识包');
  checkWriterBoundary(CONTROL_DB, KNOWLEDGE_DB);
  checkIdentity(CONTROL_DB, 'platform-control', 11);
  checkIdentity(KNOWLEDGE_DB, 'platform-knowledge', 20);

  const failed = results.filter((item) => !item.pass);
  console.log(`\n汇总：${results.length - failed.length}/${results.length} PASS`);
  for (const item of failed) console.log(`  失败：${item.name}`);
  return failed.length === 0 ? 0 : 1;
}

try {
  process.exit(main());
} catch (error) {
  console.error(`probe 异常：${error?.message ?? error}`);
  process.exit(2);
}

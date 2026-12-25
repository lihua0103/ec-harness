// STG-12：启用行级安全的租户业务表「跨租户读写被拒」负测（真实 PostgreSQL，统一建库入口 createFixtureDatabase 建 ecpknw_ 族临时库）。
// 覆盖 pg/rls-policies.sql tenant_tables 的全部表（25 张原有 + KNW-03/PLT-01 追加的 work_baselines /
// work_baseline_bindings 和处置账，共 28 张；KG5 r1 AC3 再追加 knowledge_revision_holds，共 29 张）：以租户 A 写入一行后切到租户 B，断言 SELECT 不可见、
// UPDATE / DELETE 影响 0 行；再切回 A 断言该行仍在。
// 另有三条绕过路径负测：①直连（整会话以受限角色身份，不经事务内 set local role）、
// ②表 owner / 超级用户直连的防线（FORCE RLS + 服务角色无 BYPASSRLS/SUPERUSER，目录断言逐表核对）、
// ③SECURITY DEFINER 函数调用（属主为受限角色时函数内仍受 RLS 约束；属主为超级用户/BYPASSRLS 即绕过，由目录断言禁止）。
// 仅隔离包装器自建实例运行（EC_TEST_PG_RUN 未设置时全部用例 skip，不伪造通过）；门禁仍会执行本文件，skip 不等于通过。
// 运行（包目录内）：node scripts/run-tests.mjs tests/stg-12-rls-negative.test.ts
import test from 'node:test';
import { isolatedPgTarget, testPgUrl } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// 隔离实例标记：集中校验包装器注入的真实 PG 配置（绝不回落硬编码 PSQL 路径/缺省口令）。
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const SKIP_REASON = '只在隔离自建实例运行（EC_TEST_PG_RUN 未设置）';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const IDENTITY = join(PACKAGE_ROOT, 'pg', 'identity.sql');
const LADDER = join(PACKAGE_ROOT, 'pg', 'schema-ladder.sql');
const RLS = join(PACKAGE_ROOT, 'pg', 'rls-policies.sql');
// 统一建库入口建库（before 里判隔离 env 后调用）：库名 ecpknw_ 族随机，记账延迟删库在入口内完成。
let DATABASE: string;
const env = { ...process.env };
const TS = "'2026-01-01T00:00:00Z'";

function psql(args: string[]): string {
  if (!PG) throw new Error(SKIP_REASON);
  const result = spawnSync(PG.psqlBin, ['-v', 'ON_ERROR_STOP=1', ...args], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.error?.message ?? result.stderr}`);
  return result.stdout;
}

/** 取唯一的计数值（跳过 BEGIN/COMMIT 等命令标签与 set_tenant 的空行）。 */
function scalar(sql: string): string {
  const out = psql(['-d', DATABASE, '-tA', '-c', sql]);
  const numbers = out.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => /^\d+$/.test(line));
  assert.equal(numbers.length, 1, `期望单个计数值，实际输出：${JSON.stringify(out)}`);
  return numbers[0];
}

/** 以指定租户身份、受限角色 ec_knowledge_writer 执行语句（同一事务内 set_config 与 set local role 生效）。 */
function runAs(tenant: 'A' | 'B', sql: string): void {
  psql(['-d', DATABASE, '-tA', '-c', `begin;\nselect app.set_tenant('${tenant}');\nset local role ec_knowledge_writer;\n${sql};\ncommit;`]);
}

function countAs(tenant: 'A' | 'B', table: string): string {
  return scalar(`begin; select app.set_tenant('${tenant}'); set local role ec_knowledge_writer; select count(*) from public.${table} where org_id = 'A'; commit;`);
}

function affectedAs(tenant: 'A' | 'B', table: string, verb: 'update' | 'delete'): string {
  const body = verb === 'update'
    ? `with changed as (update public.${table} set org_id = 'A' where org_id = 'A' returning 1) select count(*) from changed;`
    : `with changed as (delete from public.${table} where org_id = 'A' returning 1) select count(*) from changed;`;
  return scalar(`begin; select app.set_tenant('${tenant}'); set local role ec_knowledge_writer; ${body} commit;`);
}

/** 不吞错地跑一段 SQL：返回退出码与 SQLSTATE，供「越权必须被拒」的断言使用。 */
function psqlTry(sql: string): { status: number | null; stdout: string; stderr: string; sqlState: string | undefined } {
  if (!PG) throw new Error(SKIP_REASON);
  const result = spawnSync(PG.psqlBin, ['-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose',
    '-tA', '-d', DATABASE, '-c', sql], { env, encoding: 'utf8' });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    sqlState: /(?:ERROR|错误|FATAL|致命错误):\s+([0-9A-Z]{5}):/.exec(result.stderr ?? '')?.[1],
  };
}

/**
 * 直连绕过：整个会话以受限角色 ec_app 的身份执行（set session authorization 等价于「直接以该角色连库」），
 * 全程不出现事务内的 set local role——这是绕过路径①的形态。租户上下文仍走 app.set_tenant（服务正常做法）。
 * 返回 psql 结果，调用方自行断言「被过滤」或「被拒」。
 */
function directAs(tenant: 'A' | 'B' | null, sql: string) {
  const tenantStep = tenant === null ? '' : `select app.set_tenant('${tenant}');\n`;
  return psqlTry(`set session authorization ec_app;\n${tenantStep}${sql}`);
}

/** 取单个计数值；直连形态的失败同样以断言暴露，不静默返回空串。 */
function directScalar(tenant: 'A' | 'B' | null, sql: string): string {
  const result = directAs(tenant, sql);
  assert.equal(result.status, 0, `直连查询失败（tenant=${tenant ?? '未设'}）：${result.stderr}`);
  const numbers = result.stdout.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => /^\d+$/.test(line));
  assert.equal(numbers.length, 1, `期望单个计数值，实际输出：${JSON.stringify(result.stdout)}`);
  return numbers[0];
}

/** 以受限角色 ec_app 整会话身份调用 SECURITY DEFINER 测试函数（绕过路径③的形态）。 */
function callDirect(tenant: 'A' | 'B', call: string) {
  return directAs(tenant, `select ${call};`);
}

// 与 rls-policies.sql tenant_tables 一一对应；每张表只插一行最小必需列（org_id 统一为 A）。
const TABLES: Array<{ table: string; insert: string }> = [
  { table: 'knowledge_revisions', insert: `insert into public.knowledge_revisions (id, revision, digest, state, scope, plugin_id, body, created_at, org_id) values ('r1', 1, 'd1', 'CANDIDATE', 'project', 'p1', '{}', ${TS}, 'A')` },
  { table: 'knowledge_validation_requests', insert: `insert into public.knowledge_validation_requests (request_id, idempotency_key, plugin_id, org_id, region, knowledge_id, revision, candidate_digest, validator_id, validator_version, validator_digest, case_set_digest, execution_epoch, issued_at, body) values ('vr1', 'ik-vr1', 'p1', 'A', 'r', 'k1', 1, 'cd1', 'v1', '1', 'vd1', 'cs1', 1, ${TS}, '{}')` },
  { table: 'knowledge_validation_tasks', insert: `insert into public.knowledge_validation_tasks (task_id, idempotency_key, plugin_id, org_id, region, knowledge_id, revision, candidate_digest, validator_id, state, attempt, execution_epoch, next_attempt_at, created_at, updated_at) values ('vt1', 'ik-vt1', 'p1', 'A', 'r', 'k1', 1, 'cd1', 'v1', 'QUEUED', 0, 1, ${TS}, ${TS}, ${TS})` },
  { table: 'personal_settings', insert: `insert into public.personal_settings (org_id, region, owner, plugin_key, key, revision, state, updated_at) values ('A', 'r', 'u1', '', 'k', 1, 'ACTIVE', ${TS})` },
  { table: 'personal_drafts', insert: `insert into public.personal_drafts (draft_id, org_id, region, owner, revision, body, digest, state, created_at, updated_at) values ('d1', 'A', 'r', 'u1', 1, '{}', 'dg', 'ACTIVE', ${TS}, ${TS})` },
  { table: 'learning_cases', insert: `insert into public.learning_cases (case_id, org_id, region, plugin_id, event_id, source_event, hypothesis_key, status, created_at, updated_at) values ('lc1', 'A', 'r', 'p1', 'e1', 'se1', 'h1', 'PENDING', ${TS}, ${TS})` },
  { table: 'learning_proposals', insert: `insert into public.learning_proposals (org_id, region, idempotency_key, case_id, knowledge_id, revision, content_digest, draft_digest, created_at) values ('A', 'r', 'ik-lp1', 'lc1', 'k1', 1, 'c1', 'd1', ${TS})` },
  { table: 'knowledge_releases', insert: `insert into public.knowledge_releases (release_id, plugin_id, org_id, region, audience, entries, manifest_digest, approver, created_at) values ('rel1', 'p1', 'A', 'r', 'all', '[]', 'm1', 'a1', ${TS})` },
  { table: 'knowledge_release_pointers', insert: `insert into public.knowledge_release_pointers (plugin_id, org_id, region, release_id, version, updated_at) values ('p1', 'A', 'r', 'rel1', 1, ${TS})` },
  { table: 'knowledge_feedback', insert: `insert into public.knowledge_feedback (feedback_id, org_id, region, plugin_id, knowledge_id, revision, kind, recorded_by, recorded_at) values ('fb1', 'A', 'r', 'p1', 'k1', 1, 'USED', 'u1', ${TS})` },
  { table: 'knowledge_revalidation_requests', insert: `insert into public.knowledge_revalidation_requests (request_id, org_id, region, plugin_id, knowledge_id, revision, reason_code, requested_by, state, created_at) values ('rr1', 'A', 'r', 'p1', 'k1', 1, 'OTHER', 'u1', 'OPEN', ${TS})` },
  { table: 'knowledge_asset_versions', insert: `insert into public.knowledge_asset_versions (owner_plugin_id, org_id, region, version, asset_id, registered_at) values ('p1', 'A', 'r', 1, 'a1', ${TS})` },
  { table: 'consumption_licenses', insert: `insert into public.consumption_licenses (license_id, knowledge_id, revision, region, document, created_at, org_id) values ('lic1', 'k1', 1, 'r', '{}', ${TS}, 'A')` },
  { table: 'knowledge_assets', insert: `insert into public.knowledge_assets (asset_id, sha256, byte_size, media_type, relative_path, created_at, org_id) values ('a1', 's1', 1, 'text/plain', 'x', ${TS}, 'A')` },
  { table: 'knowledge_chunks', insert: `insert into public.knowledge_chunks (chunk_id, doc_path, doc_digest, line_start, line_end, heading, heading_path, body, locale, indexed_at, org_id) values (1, 'doc.md', 'dd1', 1, 1, 'h', 'h', 'b', 'zh', ${TS}, 'A')` },
  { table: 'knowledge_citations', insert: `insert into public.knowledge_citations (run_id, snapshot_digest, knowledge_id, revision, digest, cited_by, cited_at, org_id) values ('run1', 'sd1', 'k1', 1, 'd1', 'u1', ${TS}, 'A')` },
  // STG-08：派生对象表带 org_id 后并入租户清单（主键前置 org_id）。
  { table: 'knowledge_events', insert: `insert into public.knowledge_events (org_id, region, sequence, id, revision, operation, details, created_at) values ('A', 'r', 1, 'k1', 1, 'CANDIDATE_CAPTURED', '{}', ${TS})` },
  { table: 'knowledge_tags', insert: `insert into public.knowledge_tags (org_id, region, id, revision, facet, value) values ('A', 'r', 'k1', 1, 'topics', 't1')` },
  { table: 'knowledge_impact_index', insert: `insert into public.knowledge_impact_index (org_id, region, impact_id, knowledge_id, revision, change_kind, scope, affected_release_ids, status, created_at) values ('A', 'r', 'i1', 'k1', 1, 'SUITE_CHANGED', '{}', '[]', 'PENDING_VALIDATION', ${TS})` },
  { table: 'knowledge_projections', insert: `insert into public.knowledge_projections (projection_key, plugin_id, event_id, contributor, projection_version, outcome, knowledge_id, detail, created_at, org_id) values ('pk1', 'p1', 'e1', 'c1', '1', 'APPLIED', 'k1', '{}', ${TS}, 'A')` },
  { table: 'knowledge_receipt_permissions', insert: `insert into public.knowledge_receipt_permissions (permission_id, request_id, issued_to, execution_epoch, nonce, issued_at, expires_at, org_id) values ('perm1', 'vr1', 'u1', 1, 'n1', ${TS}, ${TS}, 'A')` },
  { table: 'knowledge_receipts', insert: `insert into public.knowledge_receipts (receipt_digest, request_id, plugin_id, knowledge_id, revision, executor_id, outcome, validation_scope, detail, applied_at, org_id) values ('rd1', 'req1', 'p1', 'k1', 1, 'x1', 'APPLIED', 's', '{}', ${TS}, 'A')` },
  { table: 'knowledge_validations', insert: `insert into public.knowledge_validations (id, knowledge_id, revision, candidate_digest, body, org_id) values ('val1', 'k1', 1, 'cd1', '{}', 'A')` },
  { table: 'project_profiles', insert: `insert into public.project_profiles (project_id, revision, document, input_digest, protocol_version, als_version, status, actor, created_at, org_id) values ('proj1', 1, '{}', 'id1', '1', '1', 'draft', 'u1', ${TS}, 'A')` },
  { table: 'revision_lifecycles', insert: `insert into public.revision_lifecycles (knowledge_id, revision, lifecycle, org_id) values ('k1', 1, 'CANDIDATE', 'A')` },
  // KNW-03 / PLT-01：Work 基线与角色上下文登记（rls-policies.sql tenant_tables 后补的两张，之前漏在负测之外）。
  { table: 'work_baselines', insert: `insert into public.work_baselines (work_id, baseline_version, source_run_id, projection_digest, created_at, org_id) values ('w1', 1, 'run1', 'pd1', ${TS}, 'A')` },
  { table: 'work_baseline_bindings', insert: `insert into public.work_baseline_bindings (work_id, baseline_version, role_id, binding_ref, context_digest, created_at, org_id) values ('w1', 1, 'role-1', 'br1', 'cd1', ${TS}, 'A')` },
  // KG5 r1 AC3：修订挂起（hold）登记，随修订 (org_id,region,knowledge_id,revision) 归属租户。
  { table: 'knowledge_revision_holds', insert: `insert into public.knowledge_revision_holds (org_id, region, knowledge_id, revision, held, version) values ('A', 'r', 'k1', 1, true, 1)` },
];

// 未在隔离包装器环境（EC_TEST_PG_RUN 未设置）时逐用例 skip 并打印原因，不伪造通过；绝不探测/连接既有实例。
const UNAVAILABLE = PG_READY ? null : SKIP_REASON;

test.before(() => {
  if (UNAVAILABLE) return;
  // 统一建库入口建库 + 记账延迟删库（运行期零 DROP）；identity/ladder/RLS 首行是 \encoding 元命令，
  // 只能仍走 psql -f 灌库（knowledge-schema.sql 为纯 SQL，一并保持 psql -f 原口径）。
  ({ database: DATABASE } = createFixtureDatabase({ prefix: 'ecpknw_' }));
  psql(['-d', testPgUrl(DATABASE), '-f', SCHEMA]);
  psql(['-d', testPgUrl(DATABASE), '-f', IDENTITY]);
  psql(['-d', testPgUrl(DATABASE), '-f', LADDER]);
  psql(['-d', testPgUrl(DATABASE), '-f', RLS]);
  ensureDefinerFunctions();
});

for (const spec of TABLES) {
  test(`跨租户读写被拒：${spec.table}`, (t) => {
    if (UNAVAILABLE) {
      t.skip(UNAVAILABLE);
      return;
    }
    runAs('A', spec.insert);
    assert.equal(countAs('A', spec.table), '1', `${spec.table}: 租户 A 应能看到自己的行`);
    assert.equal(countAs('B', spec.table), '0', `${spec.table}: 租户 B 不应看到租户 A 的行`);
    assert.equal(affectedAs('B', spec.table, 'update'), '0', `${spec.table}: 租户 B 的 UPDATE 应影响 0 行`);
    assert.equal(affectedAs('B', spec.table, 'delete'), '0', `${spec.table}: 租户 B 的 DELETE 应影响 0 行`);
    assert.equal(countAs('A', spec.table), '1', `${spec.table}: 负测后租户 A 的行应仍在`);
  });
}

// ── 绕过路径②的对照工具与绕过路径①③的用例 ────────────────────────────────────────────

/** 取多行文本结果（逐行 trim、去空行），用于目录断言（pg_class / pg_roles 等）。 */
function rows(sql: string): string[] {
  return psql(['-d', DATABASE, '-tA', '-c', sql])
    .split('\n').map((line) => line.replace(/\r$/, '').trim()).filter(Boolean);
}

/** 测试内建 SECURITY DEFINER 函数（只在临时库里建，不碰生产函数）：
 *  属主改为受限角色 ec_knowledge_writer（nosuperuser、nobypassrls），因此函数体内仍然受 RLS 约束。 */
function ensureDefinerFunctions(): void {
  psql(['-d', DATABASE, '-c', `
create or replace function app.stg12_read_other_tenant() returns bigint
language sql stable security definer set search_path = public, app
as $$ select count(*) from public.knowledge_revisions where org_id = 'A' and id = 'direct-a' $$;
create or replace function app.stg12_write_other_tenant() returns void
language plpgsql security definer set search_path = public, app
as $fn$ begin
  insert into public.knowledge_revisions (id, revision, digest, state, scope, plugin_id, body, created_at, org_id)
  values ('definer-row', 1, 'dd', 'CANDIDATE', 'project', 'p1', '{}', '2026-01-01T00:00:00Z', 'A');
end $fn$;
alter function app.stg12_read_other_tenant() owner to ec_knowledge_writer;
alter function app.stg12_write_other_tenant() owner to ec_knowledge_writer;
grant execute on function app.stg12_read_other_tenant(), app.stg12_write_other_tenant() to ec_app;
`]);
}

const REVISIONS_INSERT_OWN_A = `insert into public.knowledge_revisions (id, revision, digest, state, scope, plugin_id, body, created_at, org_id) values ('direct-a', 1, 'da', 'CANDIDATE', 'project', 'p1', '{}', ${TS}, 'A')`;
const REVISIONS_INSERT_A = `insert into public.knowledge_revisions (id, revision, digest, state, scope, plugin_id, body, created_at, org_id) values ('direct-b', 1, 'd', 'CANDIDATE', 'project', 'p1', '{}', ${TS}, 'A')`;

// 绕过路径①：直连（整会话以受限角色 ec_app 身份，不经事务内 set local role）。
test('绕过①直连：以 ec_app 整会话身份读写另一租户的行 → 被 RLS 过滤或拒绝', (t) => {
  if (UNAVAILABLE) {
    t.skip(UNAVAILABLE);
    return;
  }
  runAs('A', REVISIONS_INSERT_OWN_A);
  // 反向对照：同一连接形态以租户 A 身份能读到自己的行，证明下面不是「一律返回 0」的假绿。
  assert.equal(directScalar('A', `select count(*) from public.knowledge_revisions where org_id = 'A' and id = 'direct-a'`), '1');
  // 租户 B 身份：跨租户读被 RLS 过滤。
  assert.equal(directScalar('B', `select count(*) from public.knowledge_revisions where org_id = 'A'`), '0');
  // 未设租户上下文：失败关闭，零行可见。
  assert.equal(directScalar(null, 'select count(*) from public.knowledge_revisions'), '0');
  // 跨租户写：INSERT 另一租户的行必须被拒（WITH CHECK 违反 → 42501）。
  const insert = directAs('B', REVISIONS_INSERT_A);
  assert.notEqual(insert.status, 0, `直连跨租户 INSERT 应失败，实际输出：${JSON.stringify(insert.stdout)}`);
  assert.equal(insert.sqlState, '42501', `直连跨租户 INSERT 应以 42501 被拒，实际 ${insert.sqlState ?? insert.stderr}`);
  // 跨租户改/删：影响 0 行。
  assert.equal(directScalar('B', `with changed as (update public.knowledge_revisions set digest = 'x' where org_id = 'A' returning 1) select count(*) from changed`), '0');
  assert.equal(directScalar('B', `with changed as (delete from public.knowledge_revisions where org_id = 'A' returning 1) select count(*) from changed`), '0');
  assert.equal(directScalar('A', `select count(*) from public.knowledge_revisions where org_id = 'A' and id = 'direct-a' and digest = 'da'`), '1',
    '直连负测后租户 A 的行应原样保留');
});

// 绕过路径②的防线：表 owner / 超级用户形态的直连。超级用户按 PG 设计必然绕过 RLS，
// 因此这里断言的是「让 owner 形态也不成立」的两条前提，而不是假装超级用户被拦。
test('绕过②owner/超级用户直连的防线：租户表全部 FORCE RLS，且服务角色无 SUPERUSER/BYPASSRLS', (t) => {
  if (UNAVAILABLE) {
    t.skip(UNAVAILABLE);
    return;
  }
  // 逐表核对（不抽样）：rls-policies.sql 启用了 RLS 的每张表都必须同时 FORCE，否则表 owner 可绕过策略。
  const enabledNotForced = rows(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not c.relforcerowsecurity order by 1`);
  assert.deepEqual(enabledNotForced, [], `已启 RLS 但未 FORCE 的表（owner 可绕过）：${enabledNotForced.join(',')}`);
  // RLS 台账里标记启用的表必须与 pg_class 实测一致（台账失真即门禁失效）。
  const ledgerEnabled = rows("select table_name from app.rls_ledger where store_kind = 'knowledge' and rls_enabled order by 1");
  const reallyEnabled = rows(`select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity order by 1`);
  assert.ok(ledgerEnabled.length > 0, 'RLS 台账里应有已启用的表');
  assert.deepEqual(ledgerEnabled, reallyEnabled, 'RLS 台账的启用清单必须与 pg_class 实测一致');
  // 服务连接角色不得具备超级用户或 BYPASSRLS 能力，否则直连即绕过。
  const privileged = rows("select rolname from pg_roles where rolname in ('ec_app', 'ec_knowledge_writer') and (rolsuper or rolbypassrls) order by 1");
  assert.deepEqual(privileged, [], `服务角色不得有 SUPERUSER/BYPASSRLS：${privileged.join(',')}`);
  // ec_ops 是迁移角色（BYPASSRLS）：断言它存在且确实是 BYPASSRLS，说明「绕过」只能来自这个受控角色。
  assert.deepEqual(rows("select rolname from pg_roles where rolname = 'ec_ops' and rolbypassrls"), ['ec_ops'],
    'ec_ops 应是唯一的 BYPASSRLS 角色（迁移专用，不授给业务连接）');
});

// 绕过路径③：函数调用（SECURITY DEFINER）。
test('绕过③函数调用：SECURITY DEFINER 函数（属主为受限角色）读写另一租户行 → 仍被 RLS 过滤/拒绝', (t) => {
  if (UNAVAILABLE) {
    t.skip(UNAVAILABLE);
    return;
  }
  // 反向对照：租户 A 调用能读到自己那一行，证明函数本身可用（不是恒返回 0）。
  assert.equal(directScalar('A', 'select app.stg12_read_other_tenant()'), '1');
  // 租户 B 调用：函数体内的查询仍受 RLS 约束 → 0 行。
  assert.equal(directScalar('B', 'select app.stg12_read_other_tenant()'), '0',
    'SECURITY DEFINER 函数不得把另一租户的行漏给租户 B');
  // 租户 B 调用写函数：WITH CHECK 违反 → 42501。
  const write = callDirect('B', 'app.stg12_write_other_tenant()');
  assert.notEqual(write.status, 0, `definer 写函数跨租户 INSERT 应失败，实际输出：${JSON.stringify(write.stdout)}`);
  assert.equal(write.sqlState, '42501', `definer 写函数跨租户 INSERT 应以 42501 被拒，实际 ${write.sqlState ?? write.stderr}`);
  // 目录断言：属主为超级用户或 BYPASSRLS 角色的 SECURITY DEFINER 函数就是真正的绕过口（函数内不受 RLS 约束），
  // 这种形态一个都不许有。
  const leaking = rows(`select p.proname from pg_proc p join pg_roles r on r.oid = p.proowner
    join pg_namespace n on n.oid = p.pronamespace
    where p.prosecdef and n.nspname in ('public', 'app') and (r.rolsuper or r.rolbypassrls) order by 1`);
  assert.deepEqual(leaking, [], `SECURITY DEFINER 属主为超级用户/BYPASSRLS 会绕过 RLS：${leaking.join(',')}`);
  // 负测后租户 A 的行仍在，写函数没有真的写进去。
  assert.equal(directScalar('A', `select count(*) from public.knowledge_revisions where id = 'definer-row'`), '0');
});

test('learning_case_decisions 同租户只追加、跨租户不可见、普通通道不可读正文', t => {
  if (UNAVAILABLE) return t.skip(UNAVAILABLE);
  runAs('A', `insert into learning_cases(case_id,org_id,region,plugin_id,event_id,source_event,hypothesis_key,status,created_at,updated_at)
     values('case-decision','A','r','p1','e-decision','{}','h','CONFLICT',${TS},${TS})`);
  runAs('A', `insert into learning_case_decisions(decision_id,org_id,region,plugin_id,case_id,previous_status,next_status,
    expected_updated_at,decided_at,actor_id,actor_kind,source_digest,reason_code,decision_reason)
    values('decision1','A','r','p1','case-decision','PENDING','CONFLICT',${TS},${TS},'reviewer','operator',
    'synthetic','CONFLICT_REPORTED','synthetic reason')`);
  assert.equal(countAs('A', 'learning_case_decisions'), '1');
  assert.equal(countAs('B', 'learning_case_decisions'), '0');
  for (const statement of ['delete from learning_case_decisions', "update learning_case_decisions set actor_id='x'"])
    assert.equal(psqlTry(`begin; select app.set_tenant('A'); set local role ec_knowledge_writer; ${statement}; commit;`).sqlState, '42501');
  assert.equal(psqlTry("begin; select app.set_tenant('A'); set local role ec_app; select decision_reason from learning_case_decisions; commit;").sqlState, '42501');
});

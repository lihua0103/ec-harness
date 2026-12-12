// STG-12：启用行级安全的租户业务表「跨租户读写被拒」负测（真实 PostgreSQL，临时库 stg12rls_<随机>，测试后 drop）。
// 覆盖 rls-policies.sql tenant_tables 的全部 25 张表：以租户 A 写入一行后切到租户 B，
// 断言 SELECT 不可见、UPDATE / DELETE 影响 0 行；再切回 A 断言该行仍在。
// 运行（包目录内）：node scripts/run-tests.mjs tests/stg-12-rls-negative.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PSQL = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const SCHEMA = join(PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const IDENTITY = join(PACKAGE_ROOT, 'pg', 'identity.sql');
const LADDER = join(PACKAGE_ROOT, 'pg', 'schema-ladder.sql');
const RLS = join(PACKAGE_ROOT, 'pg', 'rls-policies.sql');
const DATABASE = `stg12rls_${randomBytes(4).toString('hex')}`;
const env = { ...process.env, PGPASSWORD: process.env.PGPASSWORD ?? '123456' };
const TS = "'2026-01-01T00:00:00Z'";

function psql(args: string[]): string {
  const result = spawnSync(PSQL, ['-h', '127.0.0.1', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', ...args], { env, encoding: 'utf8' });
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
];

// 无本地 PostgreSQL（psql 缺失或连接失败）时逐表 skip 并打印原因，不伪造通过。
const probe = spawnSync(PSQL, ['-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-tAc', 'select 1'], { env, encoding: 'utf8' });
const UNAVAILABLE = probe.error
  ? `psql 不可用：${probe.error.message}`
  : probe.status !== 0
    ? `本地 PostgreSQL 连接失败（PGPASSWORD=${process.env.PGPASSWORD === undefined ? '未设，使用默认值' : '已设'}）：${(probe.stderr ?? '').trim()}`
    : null;

test.before(() => {
  if (UNAVAILABLE) return;
  psql(['-d', 'postgres', '-c', `drop database if exists ${DATABASE} with (force)`]);
  psql(['-d', 'postgres', '-c', `create database ${DATABASE}`]);
  psql(['-d', DATABASE, '-f', SCHEMA]);
  psql(['-d', DATABASE, '-f', IDENTITY]);
  psql(['-d', DATABASE, '-f', LADDER]);
  psql(['-d', DATABASE, '-f', RLS]);
});

test.after(() => {
  if (UNAVAILABLE) return;
  psql(['-d', 'postgres', '-c', `drop database if exists ${DATABASE} with (force)`]);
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

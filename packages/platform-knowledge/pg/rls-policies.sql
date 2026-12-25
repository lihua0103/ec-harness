\encoding UTF8
-- 知识库 PostgreSQL 租户隔离 DDL（ADR-0007 D2/D3/D11；需求 STG-08 / STG-12）
-- 用法：PGPASSWORD=... psql -v ON_ERROR_STOP=1 -f rls-policies.sql
--
-- SQLite 退役后 PG 是唯一存储，行级安全是唯一的租户隔离手段（ADR-0007 D3），因此本文件覆盖知识库
-- 已登记表，每张表都在 app.rls_ledger 里登记一行（启用 RLS 或写明不启用的原因）。
--  * 租户业务表（30 张）：补 org_id 列、ENABLE/FORCE RLS、建 tenant_isolation 策略。
--    已有默认值的租户列保留原有语义，写入方须显式提供正确的 org_id。
--  * 全局登记 / 审计 / 内部协调表未启用 RLS，原因入台账。
--    其中 writer_lease / writer_handoffs / schema_migrations 由 schema-ladder.sql 建出，
--    是全局单写者与迁移账本表，不含租户维度，按书面豁免登记。
--  * D11：knowledge_revisions 租户命名空间唯一键 (org_id, region, id, revision)（v21/STG-08，PG 建表时以
--    kr_namespace 唯一索引落实）；本文件只补列与策略。
--  * D2 单一写者：知识库写权限只授给 ec_knowledge_writer 与 RLS 受限的 ec_app；控制写角色显式 REVOKE。
--  * 幂等：可重复执行；表尚未建出时跳过。

begin;

create schema if not exists app;

create or replace function app.set_tenant(p_org text) returns void
language plpgsql as $$
begin
  perform set_config('app.org_id', coalesce(p_org, ''), true);
end $$;

create or replace function app.current_tenant() returns text
language sql stable as $$ select nullif(current_setting('app.org_id', true), '') $$;

create table if not exists app.rls_ledger (
  store_kind  text not null,
  table_name  text not null,
  rls_enabled boolean not null,
  reason      text,
  primary key (store_kind, table_name)
);

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'ec_app') then
    create role ec_app nologin nosuperuser nobypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'ec_ops') then
    create role ec_ops nologin nosuperuser bypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'ec_knowledge_writer') then
    create role ec_knowledge_writer nologin nosuperuser nobypassrls;
  end if;
  -- 控制写角色（另一库可能已建；独立集群部署时这里补建，仅用于显式 REVOKE）
  if not exists (select 1 from pg_roles where rolname = 'ec_control_writer') then
    create role ec_control_writer nologin nosuperuser nobypassrls;
  end if;
end $$;

grant usage on schema app to ec_app, ec_ops, ec_knowledge_writer, ec_control_writer;
grant execute on function app.set_tenant(text), app.current_tenant() to ec_app, ec_ops, ec_knowledge_writer, ec_control_writer;
grant select on app.rls_ledger to ec_app, ec_ops, ec_knowledge_writer;

do $$
declare
  t text;
  -- 租户业务表：registry REASON_TENANT 22 张 + 3 张已有 org_id 的协调表（v19/STG-08 再并入 3 张派生表）
  tenant_tables text[] := array[
    -- 已有 org_id 列
    'knowledge_revisions', 'knowledge_validation_requests', 'knowledge_validation_tasks',
    'personal_settings', 'personal_drafts', 'learning_cases', 'learning_case_decisions', 'learning_proposals',
    'knowledge_releases', 'knowledge_release_pointers', 'knowledge_feedback',
    'knowledge_revalidation_requests', 'knowledge_asset_versions',
    -- v19/STG-08：派生对象表补租户键后并入
    'knowledge_events', 'knowledge_tags', 'knowledge_impact_index',
    -- registry 登记为租户数据、当前无 org_id 列（本文件补列）
    'consumption_licenses', 'knowledge_assets', 'knowledge_chunks', 'knowledge_citations',
    -- KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1 v24：chunk 级 embedding 主存，自带 org_id/region
    --   租户列（租户前置主键），与 knowledge_chunks 同属租户业务数据
    'knowledge_chunk_embeddings',
    'knowledge_projections', 'knowledge_receipt_permissions', 'knowledge_receipts',
    'knowledge_validations', 'project_profiles', 'revision_lifecycles',
    -- KNW-03 / PLT-01 Work 基线与角色上下文登记：按 work 归属租户，当前无 org_id 列（本文件补列）
    'work_baselines', 'work_baseline_bindings',
    -- KG5 r1 AC3：修订挂起（hold）登记，自带 org_id/region 租户键，随 knowledge_revisions 同命名空间归属租户
    'knowledge_revision_holds'
  ];
begin
  foreach t in array tenant_tables loop
    if to_regclass('public.' || t) is null then
      raise notice 'skip % (表不存在)', t;
      continue;
    end if;
    execute format('alter table public.%I add column if not exists org_id text', t);
    -- 仅给无默认值的租户列设置后续 INSERT 的缺省表达式。ALTER COLUMN 不回填历史 NULL。
    -- 显式输入仍受 WITH CHECK 核对；未绑定租户时默认值为 NULL，受限连接不可写入。
    if exists (
      select 1 from pg_catalog.pg_attribute
      where attrelid = format('public.%I', t)::regclass and attname = 'org_id'
        and not attisdropped and not atthasdef
    ) then
      execute format('alter table public.%I alter column org_id set default app.current_tenant()', t);
    end if;
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('drop policy if exists tenant_isolation on public.%I', t);
    execute format(
      'create policy tenant_isolation on public.%I using (org_id = app.current_tenant()) with check (org_id = app.current_tenant())',
      t);
    execute format('grant select, insert, update, delete on public.%I to ec_app', t);
    execute format('grant select, insert, update, delete on public.%I to ec_knowledge_writer', t);
    execute format('grant select, insert, update, delete on public.%I to ec_ops', t);
    execute format('revoke all on public.%I from ec_control_writer', t);
    if t = 'learning_case_decisions' then
      revoke all on public.learning_case_decisions from ec_app, public;
      -- 普通通道只可核对本机构的处置计数，不可读取正文或修改决策。
      grant select(org_id) on public.learning_case_decisions to ec_app;
      revoke update, delete, truncate on public.learning_case_decisions from ec_knowledge_writer, ec_ops;
      revoke insert on public.learning_case_decisions from ec_ops;
    end if;
    execute format('insert into app.rls_ledger(store_kind, table_name, rls_enabled, reason) values (''knowledge'', %L, true, ''租户业务数据：org_id 行级安全'') on conflict (store_kind, table_name) do update set rls_enabled = excluded.rls_enabled, reason = excluded.reason', t);
  end loop;
end $$;

do $$
declare
  t text;
  global_tables text[] := array[
    'knowledge_runtime_flags', 'knowledge_source_links', 'knowledge_source_record_links', 'knowledge_sources',
    -- KNW-30 分诊决定：无 org_id 列，个案标识全局唯一，按个案全局登记
    'knowledge_triage_decisions',
    'taxonomy_bindings', 'taxonomy_terms'
  ];
  audit_tables text[] := array[
    'knowledge_audit_anchors', 'knowledge_audit_meta',
    'knowledge_release_withdrawals', 'knowledge_run_rule_usage', 'knowledge_run_usage',
    'knowledge_runtime_flag_events', 'knowledge_snapshots', 'profile_audit',
    'knowledge_usage_facts',
    -- KNW-13 使用事实的运行范围维度：按 fact_id 随事实同笔写入，无 org_id 列
    'knowledge_usage_fact_scope',
    -- KNW-11 业务负责人绑定：org_id 可空（未限定租户的全局登记），不做行级租户隔离
    'business_owner_bindings',
    -- KNW-28 撤回墓碑：只追加审计事实，org_id 随发布受众标识、读取按发布台账全局失效，不做行级租户隔离
    'knowledge_release_tombstones'
  ];
  coord_tables text[] := array[
    'knowledge_seed_imports', 'knowledge_seed_states', 'knowledge_validation_outcomes',
    'knowledge_validation_task_requests', 'learning_budget',
    -- WP-A 服务面补齐：FAL-10 区域撤回水位（(org_id,region) upsert）与 KNW-23 检索调用账本（只追加），
    --   只由知识服务主体读写，不面向租户查询（scripts/storage-contract/rls/registry.mjs 同步登记）
    'knowledge_region_watermarks', 'knowledge_retrieval_calls'
  ];
  -- 全局单写者与迁移账本表（schema-ladder.sql 建出）：无 org_id，不按租户分行
  ledger_tables text[] := array[
    'writer_lease', 'writer_handoffs', 'schema_migrations',
    -- KNOWLEDGE-UPGRADE-PLAN-20261221 Phase 1 v24：回填批任务进度（knowledge-schema.sql 建出），
    --   task 唯一行的全局运维账，无租户维度，与 schema_migrations 同级
    'knowledge_backfill_progress'
  ];
  reason text;
begin
  foreach t in array global_tables loop
    reason := '全局登记数据，不按租户分行；访问受发布受众与授权策略约束（registry REASON_GLOBAL）';
    if to_regclass('public.' || t) is null then
      raise notice 'skip % (表不存在)', t;
      continue;
    end if;
    execute format('grant select on public.%I to ec_app', t);
    execute format('grant select, insert, update, delete on public.%I to ec_knowledge_writer', t);
    execute format('grant select, insert, update, delete on public.%I to ec_ops', t);
    execute format('revoke all on public.%I from ec_control_writer', t);
    execute format('insert into app.rls_ledger(store_kind, table_name, rls_enabled, reason) values (''knowledge'', %L, false, %L) on conflict (store_kind, table_name) do update set rls_enabled = excluded.rls_enabled, reason = excluded.reason', t, reason);
  end loop;

  foreach t in array audit_tables loop
    reason := '只追加审计与证据（含审计链），写入只经知识服务内部路径，读取受审计检索授权约束（registry REASON_AUDIT）';
    if t = 'business_owner_bindings' then
      reason := '业务负责人绑定：org_id 可空，跨租户全局登记';
    elsif t = 'knowledge_release_tombstones' then
      reason := '撤回墓碑：只追加审计事实，org_id 随发布受众标识，读取按发布台账全局失效（跨租户），不做行级租户隔离';
    end if;
    if to_regclass('public.' || t) is null then
      raise notice 'skip % (表不存在)', t;
      continue;
    end if;
    execute format('grant select on public.%I to ec_app', t);
    execute format('grant select, insert on public.%I to ec_knowledge_writer', t);
    execute format('grant select, insert on public.%I to ec_ops', t);
    execute format('revoke all on public.%I from ec_control_writer', t);
    execute format('insert into app.rls_ledger(store_kind, table_name, rls_enabled, reason) values (''knowledge'', %L, false, %L) on conflict (store_kind, table_name) do update set rls_enabled = excluded.rls_enabled, reason = excluded.reason', t, reason);
  end loop;

  -- 业务负责人绑定走 upsert（bind 的 ON CONFLICT DO UPDATE），审计类表的 select/insert 之外补 update。
  if to_regclass('public.business_owner_bindings') is not null then
    execute 'grant update on public.business_owner_bindings to ec_knowledge_writer';
    execute 'grant update on public.business_owner_bindings to ec_ops';
  end if;

  foreach t in array coord_tables loop
    reason := '内部协调队列与租约，只由知识服务主体读写，不面向租户查询（registry REASON_COORD）';
    if to_regclass('public.' || t) is null then
      raise notice 'skip % (表不存在)', t;
      continue;
    end if;
    execute format('grant select, insert, update, delete on public.%I to ec_knowledge_writer', t);
    execute format('grant select, insert, update, delete on public.%I to ec_ops', t);
    execute format('revoke all on public.%I from ec_control_writer', t);
    execute format('insert into app.rls_ledger(store_kind, table_name, rls_enabled, reason) values (''knowledge'', %L, false, %L) on conflict (store_kind, table_name) do update set rls_enabled = excluded.rls_enabled, reason = excluded.reason', t, reason);
  end loop;

  foreach t in array ledger_tables loop
    reason := '全局单写者/迁移账本表，不含租户维度，无 org_id 分区（schema-ladder.sql 建出，书面豁免）';
    if t = 'knowledge_backfill_progress' then
      reason := '回填批任务进度（全局运维账）：task 唯一行，无租户维度，与 schema_migrations 同级（knowledge-schema.sql v24 建出，书面豁免）';
    end if;
    if to_regclass('public.' || t) is null then
      raise notice 'skip % (表不存在)', t;
      continue;
    end if;
    execute format('grant select, insert, update on public.%I to ec_knowledge_writer', t);
    execute format('grant select on public.%I to ec_ops', t);
    execute format('revoke all on public.%I from ec_control_writer', t);
    execute format('insert into app.rls_ledger(store_kind, table_name, rls_enabled, reason) values (''knowledge'', %L, false, %L) on conflict (store_kind, table_name) do update set rls_enabled = excluded.rls_enabled, reason = excluded.reason', t, reason);
  end loop;
end $$;

-- 控制面连接对知识库零权限（D2 单一写者）
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'ec_control_writer') then
    execute 'revoke all on all tables in schema public from ec_control_writer';
  end if;
end $$;

commit;

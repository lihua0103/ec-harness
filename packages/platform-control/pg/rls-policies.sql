\encoding UTF8
-- 控制面库 PostgreSQL 租户隔离 DDL（ADR-0007 D2/D3；需求 STG-08 / STG-12）
-- 用法：PGPASSWORD=... psql -v ON_ERROR_STOP=1 -f rls-policies.sql
--
-- SQLite 退役后 PG 是唯一存储，行级安全是唯一的租户隔离手段（ADR-0007 D3），因此本文件覆盖控制面
-- 全部 94 张表，不留「以后再说」：每张表都在 app.rls_ledger 里登记一行（启用 RLS 或写明不启用的原因）。
--  * 租户业务表（39 张）：补 org_id 列、ENABLE/FORCE RLS、建 tenant_isolation 策略。
--  * 全局登记 / 审计 / 内部协调表（50 张）：按设计不分租户行，不建 org_id、不启用 RLS，原因入台账。
--  * 租户上下文取 app.org_id；未设置时为 NULL，谓词为 NULL，任何行不可见（失败关闭）。
--  * D2 单一写者：控制库写权限只授给 ec_control_writer 与 RLS 受限的 ec_app；知识写角色零权限。
--  * ec_ops 仅迁移用（BYPASSRLS），按 D2 授予全表权限但默认不对业务连接开放。
--  * 幂等：可重复执行；表尚未建出时跳过该表（存量库渐进迁移）。

begin;

create schema if not exists app;

-- 事务级租户上下文；事务结束自动失效，避免连接池串租户
create or replace function app.set_tenant(p_org text) returns void
language plpgsql as $$
begin
  perform set_config('app.org_id', coalesce(p_org, ''), true);
end $$;

create or replace function app.current_tenant() returns text
language sql stable as $$ select nullif(current_setting('app.org_id', true), '') $$;

-- 覆盖台账：每张表一行，rls_enabled=false 必须带 reason，供门禁核对「新增表未登记即失败」
create table if not exists app.rls_ledger (
  store_kind  text not null,
  table_name  text not null,
  rls_enabled boolean not null,
  reason      text,
  primary key (store_kind, table_name)
);

-- 角色（集群级，两个库共用）
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'ec_app') then
    create role ec_app nologin nosuperuser nobypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'ec_ops') then
    create role ec_ops nologin nosuperuser bypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'ec_control_writer') then
    create role ec_control_writer nologin nosuperuser nobypassrls;
  end if;
end $$;

grant usage on schema app to ec_app, ec_ops, ec_control_writer;
grant execute on function app.set_tenant(text), app.current_tenant() to ec_app, ec_ops, ec_control_writer;
grant select on app.rls_ledger to ec_app, ec_ops, ec_control_writer;

do $$
declare
  t text;
  -- 租户业务表（registry.mjs REASON_TENANT 33 张 + 3 张登记滞后：artifact_provenance、
  -- readiness_observations、ready_conditions；+ 5 张按 project_id/run_id/work_id 归属租户的表：
  -- membership_channel_events、peer_review_runs、project_profile、run_corrections、work_shares）
  tenant_tables text[] := array[
    'autonomy_overrides', 'delivery_fact_records', 'delivery_facts', 'delivery_packages',
    'delivery_reviews', 'evaluation_runs', 'evaluation_sets', 'finding_answers',
    'formations', 'formation_steps', 'input_baselines', 'issue_ledgers',
    'launch_attempts', 'learning_episodes', 'orchestration_plans', 'project_workspaces',
    'projects', 'role_evaluation_runs', 'role_evaluation_sets', 'run_artifacts',
    'run_clinical_judgments', 'run_findings', 'run_inputs', 'run_interactions',
    'runs', 'spot_checks', 'submissions', 'usage_reports',
    'work_comments', 'work_drafts', 'work_session_bindings', 'works',
    'idempotency_records',
    'artifact_provenance', 'readiness_observations', 'ready_conditions',
    'membership_channel_events', 'peer_review_runs', 'project_profile',
    -- ORC-08 人工纠正记录按 run_id 归属租户；WB-09 工作共享按 work_id 归属租户
    'run_corrections', 'work_shares'
  ];
begin
  foreach t in array tenant_tables loop
    if to_regclass('public.' || t) is null then
      raise notice 'skip % (表不存在)', t;
      continue;
    end if;
    -- 补租户键（存量表无 org_id 时）
    execute format('alter table public.%I add column if not exists org_id text', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('drop policy if exists tenant_isolation on public.%I', t);
    execute format(
      'create policy tenant_isolation on public.%I using (org_id = app.current_tenant()) with check (org_id = app.current_tenant())',
      t);
    execute format('grant select, insert, update, delete on public.%I to ec_app', t);
    execute format('grant select, insert, update, delete on public.%I to ec_control_writer', t);
    execute format('grant select, insert, update, delete on public.%I to ec_ops', t);
    execute format('insert into app.rls_ledger(store_kind, table_name, rls_enabled, reason) values (''control'', %L, true, ''租户业务数据：org_id 行级安全'') on conflict (store_kind, table_name) do update set rls_enabled = excluded.rls_enabled, reason = excluded.reason', t);
  end loop;
end $$;

do $$
declare
  t text;
  -- 全局登记数据（不按租户分行，访问受发布受众与授权策略约束）
  global_tables text[] := array[
    'app_default_releases', 'app_releases', 'decision_policies', 'execution_domains',
    'global_stop',
    -- 原生会话治理主体撤权登记（ADR-0014 §5）：subject_id 为主键、无 org_id 列，全局登记
    'governed_session_subjects',
    'model_catalog', 'model_health', 'model_preferences',
    -- 2026-12-11 补登记：控制面全局目录与部署级配置，无租户语义（不按 org_id 分行）
    'context_budgets', 'decision_policy', 'fault_catalog', 'scenario_catalog',
    'formation_declaration', 'identity_blocker_state', 'isolation_evidence',
    'release_default_pointer', 'role_model_routing',
    -- FAL-10 发布撤回水位：release_id 为主键、无 org_id 列，全局登记
    'release_withdrawals',
    -- PRJ-07 用户当前项目偏好：actor_id 为主键、无 org_id 列（与 model_preferences 同口径）
    'user_project_preferences'
  ];
  -- 只追加的审计与证据（写入只经服务内部路径，读取受审计检索授权约束）
  audit_tables text[] := array[
    'audit_events', 'autonomy_audit_events', 'recovery_fence_events', 'decision_audit',
    'launch_exit_evidence', 'model_approvals', 'project_experience_ledgers',
    'release_approvals', 'release_tier_receipts', 'run_events', 'run_read_receipts'
  ];
  -- 内部协调队列与租约（只由服务主体读写，不面向租户查询）
  coord_tables text[] := array[
    'decision_packages', 'dispatch_claims', 'formation_handoffs', 'formation_step_attempts',
    'formation_step_claims', 'knowledge_capture_outbox', 'knowledge_usage_outbox',
    'external_handoffs', 'outbox_messages', 'recovery_fence', 'run_command_outbox',
    -- PLT-13 幂等 UNKNOWN 审计行：无 org_id，与 run_command_outbox 同口径
    'command_outbox_idempotency_unknowns',
    'spot_check_holds', 'spawn_permits', 'writer_handoffs', 'writer_lease',
    -- ENT-05 外部写入台账：只由服务主体读写的幂等写账本
    'integration_write_ledger'
  ];
  -- 插件 task-outbox 摄取表（owner 是插件会话标识 session.header.id，不是 org_id；无租户列）
  plugin_owner_tables text[] := array['task_state_events', 'task_state_latest'];
  -- 企业级 P0 全局主数据/策略表（schema-ladder.sql 建出）：无 org_id，不按租户分行
  enterprise_global_tables text[] := array[
    'tenant_directory', 'asset_catalog', 'slo_targets',
    'release_compat_window', 'release_rollout_plan',
    -- ENT-02/03：区域拓扑与配额策略/用量，无 org_id 分区，全局登记
    'region_topology', 'region_data_authority', 'region_replica_grant',
    'quota_policy', 'quota_usage',
    -- ENT-05 连接器登记、OPS-05 保留策略、STG-05 回退窗口：企业级主数据/策略，无 org_id 分区
    'integration_connectors', 'retention_policies', 'rollback_window'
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
    execute format('grant select, insert, update, delete on public.%I to ec_control_writer', t);
    execute format('grant select, insert, update, delete on public.%I to ec_ops', t);
    execute format('insert into app.rls_ledger(store_kind, table_name, rls_enabled, reason) values (''control'', %L, false, %L) on conflict (store_kind, table_name) do update set rls_enabled = excluded.rls_enabled, reason = excluded.reason', t, reason);
  end loop;

  foreach t in array audit_tables loop
    reason := '只追加审计与证据，写入只经服务内部路径，读取受审计检索授权约束（registry REASON_AUDIT）';
    if to_regclass('public.' || t) is null then
      raise notice 'skip % (表不存在)', t;
      continue;
    end if;
    execute format('grant select on public.%I to ec_app', t);
    execute format('grant select, insert on public.%I to ec_control_writer', t);
    execute format('grant select, insert on public.%I to ec_ops', t);
    execute format('insert into app.rls_ledger(store_kind, table_name, rls_enabled, reason) values (''control'', %L, false, %L) on conflict (store_kind, table_name) do update set rls_enabled = excluded.rls_enabled, reason = excluded.reason', t, reason);
  end loop;

  foreach t in array coord_tables loop
    reason := '内部协调队列与租约，只由服务主体读写，不面向租户查询（registry REASON_COORD）';
    if to_regclass('public.' || t) is null then
      raise notice 'skip % (表不存在)', t;
      continue;
    end if;
    execute format('grant select, insert, update, delete on public.%I to ec_control_writer', t);
    execute format('grant select, insert, update, delete on public.%I to ec_ops', t);
    execute format('insert into app.rls_ledger(store_kind, table_name, rls_enabled, reason) values (''control'', %L, false, %L) on conflict (store_kind, table_name) do update set rls_enabled = excluded.rls_enabled, reason = excluded.reason', t, reason);
  end loop;

  foreach t in array plugin_owner_tables loop
    reason := '插件 task-outbox 摄取表，owner 是插件会话标识（session.header.id）而非 org_id；无 org_id 列不按租户分行（registry REASON_PLUGIN_OWNER）';
    if to_regclass('public.' || t) is null then
      raise notice 'skip % (表不存在)', t;
      continue;
    end if;
    execute format('grant select, insert, update, delete on public.%I to ec_control_writer', t);
    execute format('grant select, insert, update, delete on public.%I to ec_ops', t);
    execute format('insert into app.rls_ledger(store_kind, table_name, rls_enabled, reason) values (''control'', %L, false, %L) on conflict (store_kind, table_name) do update set rls_enabled = excluded.rls_enabled, reason = excluded.reason', t, reason);
  end loop;

  foreach t in array enterprise_global_tables loop
    reason := '全局主数据/策略表，不含租户维度，无 org_id 分区';
    if to_regclass('public.' || t) is null then
      raise notice 'skip % (表不存在)', t;
      continue;
    end if;
    execute format('grant select on public.%I to ec_app', t);
    execute format('grant select, insert, update, delete on public.%I to ec_control_writer', t);
    execute format('grant select, insert, update, delete on public.%I to ec_ops', t);
    execute format('insert into app.rls_ledger(store_kind, table_name, rls_enabled, reason) values (''control'', %L, false, %L) on conflict (store_kind, table_name) do update set rls_enabled = excluded.rls_enabled, reason = excluded.reason', t, reason);
  end loop;
end $$;

-- 知识写角色对控制库零权限（D2 单一写者；独立集群首次部署时角色可能尚未建出）
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'ec_knowledge_writer') then
    execute 'revoke all on all tables in schema public from ec_knowledge_writer';
  end if;
end $$;

commit;

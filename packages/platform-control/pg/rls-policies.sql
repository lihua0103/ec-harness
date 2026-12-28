\encoding UTF8
-- 控制面库 PostgreSQL 租户隔离 DDL（ADR-0007 D2/D3；需求 STG-08 / STG-12）
-- 用法：PGPASSWORD=... psql -v ON_ERROR_STOP=1 -f rls-policies.sql
--
-- SQLite 退役后 PG 是唯一存储，行级安全是唯一的租户隔离手段（ADR-0007 D3），因此本文件覆盖控制面
-- 全部 122 张登记表（2026-12-17 对齐 pg/control-schema.sql），不留「以后再说」：每张表都在 app.rls_ledger
-- 里登记一行（启用 RLS 或写明不启用的原因）。
--  * 租户业务表（51 张）：补 org_id 列、ENABLE/FORCE RLS、建 tenant_isolation 策略。
--  * 全局登记 / 审计 / 内部协调表（71 张）：按设计不分租户行，不建 org_id、不启用 RLS，原因入台账。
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
    'run_corrections', 'work_shares',
    -- 2026-12-13 补登记（CTL-RLS-01 对齐 12 表差额）：按 work_id/run_id/project_id 归属租户的
    -- 业务表（与 run_corrections、work_shares、project_profile 同口径；建表无独立 org_id 列，
    -- 由下方循环补租户键）：
    -- 工作取消记录（work-cancel.ts，work_id）、预算延长审批（budget-extension.ts，work_id）、
    -- 运行上下文摘要（run_id）、项目档案中心绑定（project_profile_center_bindings，project_id）、
    -- 会诊结论（consult-conclusion.ts，run_id+formation_id+step_id）
    'work_cancellations', 'work_budget_extensions', 'run_context_summaries',
    'project_profile_center_bindings', 'consult_conclusions',
    -- 2026-12-14 补登记（CTL-RLS-01 对齐 3 表差额）：知识绑定域三张表进控制面建库脚本
    -- （knowledge-authoritative-binding.ts / knowledge-work-baseline.ts）。权威绑定自带 org_id；
    -- 基线两张按 work_id 归属租户，与知识库同名两张表 KNW-03/PLT-01 口径一致
    -- （建表无独立 org_id 列，由下方循环补租户键）
    'knowledge_bindings', 'work_baselines', 'work_baseline_bindings',
    -- 2026-12-15 补登记（W3 迁移既有 PG）：版本化命令 outbox 从 coord_tables 迁入租户行级安全。
    -- 表在 pg/control-schema.sql「W3 既有库补列」分节带 org_id/entity_type/entity_id 等意图列，
    -- 走上方统一补租户键 + tenant_isolation 策略；旧无租户 bind 行 org_id 为 NULL，租户上下文
    -- 不可见（失败关闭），不推断、不重放、不删除
    'run_command_outbox',
    -- 2026-12-16 补登记（W4 召回请求）：召回请求按租户隔离（org_id 为幂等键首段）；系统消费拍
    -- 须走租户事务（app.set_tenant）才能看见并认领本租户的行
    'recall_requests'
  ];
begin
  foreach t in array tenant_tables loop
    if to_regclass('public.' || t) is null then
      raise notice 'skip % (表不存在)', t;
      continue;
    end if;
    -- 补租户键（存量表无 org_id 时）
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
    -- FAL-10 发布撤回水位：主键 (org_id, region, release_id)（2026-12-16 起 control-schema 该表
    -- 已带 org_id 列，存量缺省 'legacy'）；撤回对账与发布可见性由系统主体跨租户执行，暂全局登记
    'release_withdrawals',
    -- PRJ-07 用户当前项目偏好：actor_id 为主键、无 org_id 列（与 model_preferences 同口径）
    'user_project_preferences',
    -- 2026-12-13 补登记（CTL-RLS-01 对齐 12 表差额）：
    -- autonomy 撤权登记按 package/role/scenario 主体登记，无租户维度（relax-confirmation.ts，
    -- 与 governed_session_subjects 同口径）；缺陷模式目录 owner 是角色（owner_role_id），
    -- 全局目录（与 scenario_catalog/fault_catalog 同口径）
    'autonomy_relaxations', 'defect_patterns'
  ];
  -- 只追加的审计与证据（写入只经服务内部路径，读取受审计检索授权约束）
  audit_tables text[] := array[
    'audit_events', 'autonomy_audit_events', 'recovery_fence_events', 'decision_audit',
    'launch_exit_evidence', 'model_approvals', 'project_experience_ledgers',
    'release_approvals', 'release_tier_receipts', 'run_events', 'run_read_receipts',
    -- 2026-12-13 补登记（CTL-RLS-01 对齐 12 表差额）：只追加的仲裁/演练/校验证据
    -- 死锁仲裁裁决（evidence_refs 证据引用）、恢复演练记录（evidence_ref）、
    -- 修订校验记录（original/revised digest 对照），写入只经服务内部路径
    'deadlock_arbitrations', 'restore_drills', 'revision_verifications',
    -- 2026-12-16 补登记：缺陷台账只追加审计证据，无 org_id 列（registry.mjs REASON_AUDIT 同口径）
    'defect_ledger',
    -- EL-16 角色评测预登记：只增不改不删的封存留档（content/digest 证据），虽带 tenant_id/project_id
    -- 归属列但暂未启用行级安全，按只追加证据登记（registry.mjs 同口径 rls=false）
    'role_evaluation_preregistrations'
  ];
  -- 内部协调队列与租约（只由服务主体读写，不面向租户查询）
  coord_tables text[] := array[
    'decision_packages', 'dispatch_claims', 'formation_handoffs', 'formation_step_attempts',
    'formation_step_claims', 'knowledge_capture_outbox', 'knowledge_usage_outbox',
    'external_handoffs', 'outbox_messages', 'recovery_fence',
    -- PLT-13 幂等 UNKNOWN 审计行：无 org_id（2026-12-15 起 run_command_outbox 已迁租户 RLS，
    -- 见 tenant_tables 补登记，此处不再收录）
    'command_outbox_idempotency_unknowns',
    'spot_check_holds', 'spawn_permits', 'writer_handoffs', 'writer_lease',
    -- ENT-05 外部写入台账：只由服务主体读写的幂等写账本
    'integration_write_ledger',
    -- 2026-12-13 补登记（CTL-RLS-01 对齐 12 表差额）：跨应用接力交接登记（registration_key+
    -- accepted），只由服务主体读写，不面向租户查询（与 writer_handoffs/external_handoffs 同口径）
    'relay_handoffs',
    -- OPS-02 审计链完整性检查点（2026-12-20）：全局单行检查点，无 org_id 不按租户分行，
    -- 只由控制面只读 worker/服务主体读写（与 coord 同口径）
    'audit_integrity_checkpoint'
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
    'integration_connectors', 'retention_policies', 'rollback_window',
    -- 2026-12-13 补登记（CTL-RLS-01 对齐 12 表差额）：企业资产处置动作，按 asset_id 登记，
    -- 跟随资产主数据不按租户分行（与 asset_catalog 同口径）
    'asset_impact_actions'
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

-- 跨租户发现专用只读视图（C-19）：上面 tenant_tables 的 recall_requests / run_command_outbox
-- 已启用并 FORCE 行级安全（using org_id = app.current_tenant()），调度/召回的消费拍在未绑定
-- 租户连接上直接查表恒得零行，发现拍失效。发现统一改走本节视图：视图以迁移执行角色（具
-- BYPASSRLS，见文件头角色定义）为属主，普通受限角色只能经视图读到「待办租户/org 清单」
-- 这一个最小面，不能借它绕开基表的租户隔离。视图只暴露发现所需列且只读。
CREATE OR REPLACE VIEW recall_request_due_tenants AS
  SELECT DISTINCT org_id FROM recall_requests WHERE state = 'PENDING' AND org_id IS NOT NULL;

CREATE OR REPLACE VIEW run_command_due_orgs AS
  SELECT DISTINCT org_id, next_attempt_at FROM run_command_outbox
   WHERE state = 'PENDING'
     AND NOT (kind = 'run.bind-knowledge' AND org_id IS NULL)
     AND org_id IS NOT NULL;

-- 视图授权用不带 schema 限定的名字（与 control-schema.sql 尾部同口径）：硬编码 public. 会在
-- 测试 schema（search_path 非 public，视图建在测试 schema）下指向不存在的对象；不带限定随
-- search_path 解析到当前 schema（生产 search_path=public 行为不变）。
grant select on recall_request_due_tenants to ec_app;
grant select on run_command_due_orgs to ec_app;
grant select on recall_request_due_tenants to ec_control_writer;
grant select on run_command_due_orgs to ec_control_writer;

commit;

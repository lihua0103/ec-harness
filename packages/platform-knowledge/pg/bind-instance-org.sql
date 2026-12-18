\encoding UTF8
\set ON_ERROR_STOP on
-- 仅由具备原有全库可见性和 DDL 权限的 DBA 在停写、备份后执行，详见 bind-instance-org.md。
-- psql -X -v instance_org=org-a -d <知识库名> -f bind-instance-org.sql
-- 不推断归属，不更新业务数据，不改变角色、策略和权限。任一不匹配整批回滚。
begin;
set local search_path = pg_catalog, public;
set local lock_timeout = '5s';
select set_config('app.enrollment_org', :'instance_org', true) is not null as enrollment_input_received;

do $bind$
declare
  tenant text := current_setting('app.enrollment_org');
  expected text;
  tbl record;
  seen integer := 0;
  seen_events boolean := false;
  authority_id text;
  previous_id text;
  previous_version text;
  existing_data boolean;
  previously_bound boolean := true;
begin
  if tenant is null or length(tenant) not between 1 and 160
     or tenant collate "C" !~ '^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$' then
    raise exception 'KNOWLEDGE_CONFIG_INVALID:instanceOrg';
  end if;
  expected := format('((org_id IS NOT NULL) AND (org_id = %L::text))', tenant);
  if (select count(*) from public.store_identity) <> 1 or not exists (
    select from public.store_identity where store_kind='platform-knowledge' and schema_version=21
  ) then
    raise exception 'KNOWLEDGE_CONFIG_INVALID:instanceOrgIdentity';
  end if;
  lock table public.knowledge_audit_meta in share row exclusive mode;
  if exists (select from public.knowledge_audit_meta where key='audit_instance_org_id' and value <> tenant) then
    raise exception 'KNOWLEDGE_CONFIG_INVALID:instanceOrgConflict';
  end if;
  for tbl in
    select l.table_name, c.oid, c.relrowsecurity, c.relforcerowsecurity
    from app.rls_ledger l
    left join pg_class c on c.oid = to_regclass(format('public.%I', l.table_name))
    where l.store_kind='knowledge' and l.rls_enabled order by l.table_name
  loop
    if tbl.oid is null or not tbl.relrowsecurity or not tbl.relforcerowsecurity or row_security_active(tbl.oid) then
      raise exception 'KNOWLEDGE_CONFIG_INVALID:instanceOrgInspection %', tbl.table_name;
    end if;
    -- ADD CHECK 逐行验证存量；混租、未归属、空串任一情况均由 PG 拒绝，不使用 NOT VALID。
    if not exists (select from pg_constraint where conrelid=tbl.oid and conname='knowledge_instance_org_check') then
      -- 升级路径只接受新增且空的处置账，原 27 张表仍须保留完整的已校验机构约束。
      if tbl.table_name <> 'learning_case_decisions' or exists (select from public.learning_case_decisions) then
        previously_bound := false;
      end if;
      execute format('alter table public.%I add constraint knowledge_instance_org_check check (org_id is not null and org_id = %L::text)', tbl.table_name, tenant);
    end if;
    if not exists (
      select from pg_constraint
       where conrelid=tbl.oid and conname='knowledge_instance_org_check' and contype='c'
         and convalidated and pg_get_expr(conbin, conrelid) = expected
    ) then
      raise exception 'KNOWLEDGE_CONFIG_INVALID:instanceOrgConstraint %', tbl.table_name;
    end if;
    seen := seen+1;
    seen_events := seen_events or tbl.table_name='knowledge_events';
  end loop;
  if seen <> 28 or not seen_events or not exists (
    select from app.rls_ledger where store_kind='knowledge' and rls_enabled and table_name='learning_case_decisions'
  ) then
    raise exception 'KNOWLEDGE_CONFIG_INVALID:instanceOrgRegistry';
  end if;
  -- 已登记的权威 ID 随库迁移。受限应用无需建表、改表或取得旧权限。
  select value into authority_id from public.knowledge_audit_meta where key='authority_id';
  if to_regclass('public.authority_store_meta') is not null then
    select value into previous_id from public.authority_store_meta where key='authority_id';
    select value into previous_version from public.authority_store_meta where key='schema_version';
    if nullif(btrim(previous_id),'') is null or previous_version is distinct from '1'
       or (authority_id is not null and authority_id <> previous_id) then
      raise exception 'AUTHORITY_STORE_HANDSHAKE_FAILED:LEGACY_METADATA';
    end if;
  end if;
  -- 只有全新空库可生成新标识。已绑定库须保留完整身份，老库须有可核实的旧权威记录。
  if exists (select from public.knowledge_audit_meta where key='audit_instance_org_id') and
     (authority_id is null or not exists (
       select from public.knowledge_audit_meta where key='authority_schema_version' and value='1'
     )) then
    raise exception 'AUTHORITY_STORE_HANDSHAKE_FAILED:INCOMPLETE_IDENTITY';
  end if;
  if previous_id is null and (not previously_bound or not exists (
      select from public.knowledge_audit_meta where key='audit_instance_org_id'
  )) then
    for tbl in select tablename from pg_tables where schemaname='public'
      and tablename not in ('store_identity','schema_migrations') order by tablename
    loop
      execute format('select exists(select from public.%I)', tbl.tablename) into existing_data;
      if existing_data then
        raise exception 'AUTHORITY_STORE_HANDSHAKE_FAILED:EXISTING_DATA_WITHOUT_IDENTITY';
      end if;
    end loop;
  end if;
  if nullif(btrim(coalesce(authority_id,previous_id,'new')),'') is null or exists (
      select from public.knowledge_audit_meta where key='authority_schema_version' and value<>'1'
  ) then
    raise exception 'AUTHORITY_STORE_HANDSHAKE_FAILED:SCHEMA_VERSION_MISMATCH';
  end if;
  insert into public.knowledge_audit_meta(key,value)
    values ('audit_instance_org_id',tenant), ('authority_schema_version','1'),
           ('authority_id',coalesce(authority_id, previous_id, gen_random_uuid()::text))
    on conflict(key) do nothing;
end
$bind$;
commit;

\encoding UTF8
-- 知识库库级标识表（ADR-0007 D1：替代 SQLite PRAGMA application_id 的精确匹配）
-- 用法：PGPASSWORD=... psql -v ON_ERROR_STOP=1 -f identity.sql
-- 数值出处：packages/platform-knowledge/src/store.ts:22 APPLICATION_ID = 1162038091
--           packages/platform-control/src/backup.ts:22 KNOWLEDGE_APPLICATION_ID = 1162038091（两处一致）
-- 知识库 SCHEMA_VERSION：先写 20，schema-ladder.sql 按阶梯抬到当前值
-- （packages/platform-knowledge/src/store.ts SCHEMA_VERSION，现为 22）。

begin;

create table if not exists store_identity (
  store_kind      text primary key,
  schema_version  integer not null,
  created_at      timestamptz not null default now()
);

insert into store_identity(store_kind, schema_version, created_at)
values ('platform-knowledge', 20, now())
on conflict (store_kind) do update set schema_version = excluded.schema_version;

-- Idempotent cluster-level role creation (same as rls-policies.sql); must precede any grant.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'ec_app') then
    create role ec_app nologin nosuperuser nobypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'ec_knowledge_writer') then
    create role ec_knowledge_writer nologin nosuperuser nobypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'ec_ops') then
    create role ec_ops nologin nosuperuser bypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'ec_control_writer') then
    create role ec_control_writer nologin nosuperuser nobypassrls;
  end if;
end $$;

-- 单一写者（D2）：只有知识服务写角色能写标识表；控制面角色零权限
revoke all on store_identity from public;
grant select on store_identity to ec_app;
grant select, insert, update on store_identity to ec_knowledge_writer;
grant select on store_identity to ec_ops;
revoke all on store_identity from ec_control_writer;

commit;

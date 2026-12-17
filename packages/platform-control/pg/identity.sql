\encoding UTF8
-- 控制面库库级标识表（ADR-0007 D1：替代 SQLite PRAGMA application_id 的精确匹配）
-- 用法：PGPASSWORD=... psql -v ON_ERROR_STOP=1 -f identity.sql
-- 数值出处：packages/platform-control/src/store.ts:104 CONTROL_APPLICATION_ID = 1162038092
--           packages/platform-control/src/store.ts:959 CONTROL_SCHEMA_VERSION = 11
-- schema_version 记当前 CONTROL_SCHEMA_VERSION（11），等价于 SQLite 的 user_version；
-- 阶梯每级应用情况另见 schema-ladder.sql 的 schema_migrations。

begin;

create table if not exists store_identity (
  store_kind      text primary key,
  schema_version  integer not null,
  created_at      timestamptz not null default now()
);

-- 只向前抬：已记录的版本更高时不回写，避免把新版库悄悄降级（新版库应由 assert_schema_version 拒开）。
insert into store_identity(store_kind, schema_version, created_at)
values ('platform-control', 11, now())
on conflict (store_kind) do update
  set schema_version = greatest(store_identity.schema_version, excluded.schema_version);

-- Idempotent cluster-level role creation (same as rls-policies.sql); must precede any grant to ec_app.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'ec_app') then
    create role ec_app nologin nosuperuser nobypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'ec_control_writer') then
    create role ec_control_writer nologin nosuperuser nobypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'ec_ops') then
    create role ec_ops nologin nosuperuser bypassrls;
  end if;
end $$;

-- 单一写者（D2）：只有控制面写角色能写标识表
revoke all on store_identity from public;
grant select on store_identity to ec_app;
grant select, insert, update on store_identity to ec_control_writer;
grant select on store_identity to ec_ops;

commit;

-- 仅由 DBA 在停写、备份并完成 identity / schema-ladder / rls-policies 后执行。
-- 原表只作一次性基线，后续权威读写只走追加历史。严禁与旧进程混跑。
begin;
lock table public.release_approvals, public.model_approvals in share mode;
select pg_advisory_xact_lock(hashtext('ec-control-approval-history-v1'));

do $install$
begin
  if to_regclass('app.approval_history_install') is not null then
    if to_regclass('app.approval_history') is null or
       not exists (select 1 from app.approval_history_install where version = 1) then
      raise exception 'approval history incomplete; restore from backup';
    end if;
    return;
  end if;
  if to_regclass('app.approval_history') is not null then
    raise exception 'approval history installation marker missing; restore from backup';
  end if;
  create table app.approval_history_install (
    version integer primary key check(version=1),
    installed_at timestamptz not null default now()
  );
  create table app.approval_history (
    kind text not null check(kind in ('release','model')),
    resource_id text not null,
    version_id text not null,
    revision bigint not null check(revision > 0),
    state text not null check(state in ('ACTIVE','REVOKED')),
    body text not null,
    primary key(kind,resource_id,version_id,revision),
    check ((body::jsonb ->> 'state') is not distinct from state),
    check ((body::jsonb ->> 'revision')::bigint is not distinct from revision),
    check ((body::jsonb ->> 'approvalId') is not null),
    check ((kind='release' and (body::jsonb ->> 'appId') is not distinct from resource_id
            and (body::jsonb ->> 'appVersion') is not distinct from version_id and version_id <> '')
        or (kind='model' and (body::jsonb ->> 'selectionId') is not distinct from resource_id and version_id=''))
  );
  if exists(select 1 from public.release_approvals
    where release_digest is distinct from (body::jsonb ->> 'releaseDigest')
       or approval_id is distinct from (body::jsonb ->> 'approvalId'))
     or exists(select 1 from public.model_approvals
       where approval_id is distinct from (body::jsonb ->> 'approvalId')) then
    raise exception 'approval baseline mismatch; reconcile before migration';
  end if;
  -- 部分老库的 release_approvals.revision 是后加列，取权威记录正文修订号，缺省取列值。
  insert into app.approval_history
  select 'release',app_id,app_version,coalesce((body::jsonb ->> 'revision')::bigint,revision),state,
         jsonb_set(body::jsonb,'{revision}',to_jsonb(coalesce((body::jsonb ->> 'revision')::bigint,revision)))::text
    from public.release_approvals;
  insert into app.approval_history
  select 'model',selection_id,'',coalesce((body::jsonb ->> 'revision')::bigint,1),state,
         jsonb_set(body::jsonb,'{revision}',to_jsonb(coalesce((body::jsonb ->> 'revision')::bigint,1)))::text
    from public.model_approvals;
  insert into app.approval_history_install(version) values (1);
end $install$;

revoke all on app.approval_history, app.approval_history_install from public;
grant select, insert on app.approval_history to ec_control_writer;
grant select on app.approval_history_install to ec_control_writer;
commit;

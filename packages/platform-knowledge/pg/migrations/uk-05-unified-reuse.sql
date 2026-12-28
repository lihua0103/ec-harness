-- UK-05 统一知识库跨项目复用与生命周期增量 DDL（expand-only、可重放，M5）。
-- 角色镜头/再验证触发/去项目化血缘/语义类型与缺口补盲队列；不改既有列语义。
alter table knowledge_unified_entries add column if not exists revalidate_when jsonb not null default '{}'::jsonb;
alter table knowledge_unified_entries add column if not exists lineage jsonb not null default '{}'::jsonb;
alter table knowledge_unified_entries add column if not exists entry_kind text;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'knowledge_unified_entries_kind_check') then
    alter table knowledge_unified_entries
      add constraint knowledge_unified_entries_kind_check check (entry_kind is null or entry_kind in ('experience', 'rule', 'exemplar'));
  end if;
end $$;

alter table knowledge_unified_gaps add column if not exists status text not null default 'OPEN';
alter table knowledge_unified_gaps add column if not exists consequence text;
alter table knowledge_unified_gaps add column if not exists owner text;
alter table knowledge_unified_gaps add column if not exists resolved_at text;
alter table knowledge_unified_gaps add column if not exists resolution text;

create index if not exists knowledge_unified_gaps_queue_idx
  on knowledge_unified_gaps (org_id, region, status, consequence, attempts desc);

create index if not exists knowledge_unified_entries_revalidate_idx
  on knowledge_unified_entries (org_id, region, status, valid_until);

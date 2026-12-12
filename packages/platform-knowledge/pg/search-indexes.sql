\encoding UTF8
-- 知识库中文检索索引层（方案 D：自建 bigram / chars + GIN）。
-- 出处：docs/PG-ZH-SEARCH-SELECTION-20261211.md 第 9 节，实测脚本 scripts/pg-schema/zh-bigram.mjs。
--
-- 执行顺序：identity.sql -> schema-ladder.sql -> 本文件（schema-ladder 之后执行）。
-- 本文件只新增检索所需的列/约束/索引/函数，不修改既有 schema 文件
--   （knowledge-schema.sql、schema-ladder.sql、rls-policies.sql 均不动）。
-- 可重放、幂等：重复执行不报错、不丢数据。
--
-- 注意：新增 bigram/chars 列不会自动填充。写入侧需在插入/更新时调用
--   zh_bigrams(body) / zh_chars(body)，存量数据需按下文「回填」段单独回填。

begin;

-- pg_trgm：三字+ 查询走 body gin_trgm_ops（ILIKE '%..%' 可用索引）。
create extension if not exists pg_trgm;

-- 中文 bigram：相邻两字切片；zh_chars：逐字切片。均 immutable，写入时算一次。
create or replace function zh_bigrams(t text) returns text[] language sql immutable as $fn$
  select coalesce(array_agg(substr(t, i, 2)), '{}'::text[])
  from generate_series(1, char_length(t) - 1) i
$fn$;

create or replace function zh_chars(t text) returns text[] language sql immutable as $fn$
  select coalesce(array_agg(substr(t, i, 1)), '{}'::text[])
  from generate_series(1, char_length(t)) i
$fn$;

-- 正文列：两表均为 body text not null（knowledge-schema.sql:5 / :159）。
alter table knowledge_revisions add column if not exists body_bigrams text[];
alter table knowledge_revisions add column if not exists body_chars   text[];
alter table knowledge_chunks    add column if not exists body_bigrams text[];
alter table knowledge_chunks    add column if not exists body_chars   text[];

-- 列约束：bigram 个数必须等于 char_length(body)-1（空串为 0）。
-- 用 pg_constraint 先查再加，保证可重放。
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'kr_body_bigrams_chk') then
    alter table knowledge_revisions add constraint kr_body_bigrams_chk
      check (cardinality(body_bigrams) = greatest(char_length(body) - 1, 0));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'kr_body_chars_chk') then
    alter table knowledge_revisions add constraint kr_body_chars_chk
      check (cardinality(body_chars) = char_length(body));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'kc_body_bigrams_chk') then
    alter table knowledge_chunks add constraint kc_body_bigrams_chk
      check (cardinality(body_bigrams) = greatest(char_length(body) - 1, 0));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'kc_body_chars_chk') then
    alter table knowledge_chunks add constraint kc_body_chars_chk
      check (cardinality(body_chars) = char_length(body));
  end if;
end $$;

-- GIN：双字走 body_bigrams @> ARRAY[q]；单字走 body_chars @> ARRAY[q]。
create index if not exists kr_body_bigrams_gin on knowledge_revisions using gin (body_bigrams);
create index if not exists kr_body_chars_gin   on knowledge_revisions using gin (body_chars);
create index if not exists kc_body_bigrams_gin on knowledge_chunks    using gin (body_bigrams);
create index if not exists kc_body_chars_gin   on knowledge_chunks    using gin (body_chars);

-- 三字+：body ILIKE '%词%' 走 trigram。
create index if not exists kr_body_trgm_gin on knowledge_revisions using gin (body gin_trgm_ops);
create index if not exists kc_body_trgm_gin on knowledge_chunks    using gin (body gin_trgm_ops);

-- 排序：长度优先（不用 similarity / 出现次数排序）。
create index if not exists kr_blen_idx on knowledge_revisions (char_length(body));
create index if not exists kc_blen_idx on knowledge_chunks    (char_length(body));

commit;

-- 回填（不自动执行：存量可能很大，按需在低峰期单独跑，或分批按主键推进）：
--   update knowledge_revisions set body_bigrams = zh_bigrams(body), body_chars = zh_chars(body)
--     where body_bigrams is null or body_chars is null;
--   update knowledge_chunks set body_bigrams = zh_bigrams(body), body_chars = zh_chars(body)
--     where body_bigrams is null or body_chars is null;

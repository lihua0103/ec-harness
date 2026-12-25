-- EL-10 ExperiencePattern v1 增量 DDL（expand-only、可重放、幂等）。
-- 只新增表/索引，不删旧表旧列、不改既有版本锚点；旧版记录保持只读，不补默认共享字段。
-- 用法：psql -v ON_ERROR_STOP=1 -f el-10-experience-pattern.sql

create table if not exists knowledge_experience_patterns (
  schema_version       text not null check (schema_version = 'experience-pattern/v1'),
  pattern_id           text not null,
  revision             bigint not null check (revision >= 1),
  source_case_ids      jsonb not null,
  scope_org_id         text not null,
  scope_region_id      text not null,
  scope_project_id     text not null,
  scope_shared         boolean not null,
  scope_scene_id       text not null,
  role_scope           jsonb not null,
  risk_level           text not null check (risk_level in ('LOW','MEDIUM','HIGH')),
  condition            jsonb not null,
  why                  text not null check (char_length(why) between 1 and 2000),
  how                  text not null check (char_length(how) between 1 and 2000),
  counterexamples      jsonb not null,
  invalid_when         jsonb not null,
  valid_from           text not null,
  expires_at           text not null,
  evidence_refs        jsonb not null,
  conflicts_with       jsonb not null default '[]'::jsonb,
  correction_mapping   jsonb not null,
  validation_strategy  text not null check (char_length(validation_strategy) between 1 and 1000),
  limitations          jsonb not null,
  synthetic_cases      jsonb not null,
  status               text not null check (status in ('CANDIDATE','ACTIVE','REVOKED','SUPERSEDED','CONFLICT')),
  legacy               boolean not null default false,
  created_at           timestamptz not null default now(),
  primary key (pattern_id, revision)
);

create index if not exists knowledge_experience_patterns_status_idx
  on knowledge_experience_patterns (status, scope_scene_id);
create index if not exists knowledge_experience_patterns_scope_idx
  on knowledge_experience_patterns (scope_org_id, scope_region_id, scope_project_id);

-- EL-09 DecisionEvidence v1 与反馈收件箱增量 DDL（expand-only、可重放、幂等）。
-- 只新增表/索引，不删旧表旧列、不改既有版本锚点；开关 DECISION_EVIDENCE_V1 默认关。
-- 用法：psql -v ON_ERROR_STOP=1 -f el-09-decision-evidence.sql

-- DecisionEvidence 追加账：幂等键唯一；撤回/纠错追加新记录并引用被纠错记录，不原地改不删。
create table if not exists knowledge_decision_evidence (
  schema_version            text not null check (schema_version = 'decision-evidence/v1'),
  evidence_id               text primary key,
  idempotency_key           text not null,
  run_id                    text not null,
  project_id                text not null,
  scenario_id               text not null,
  role_id                   text not null,
  target_object_type        text not null check (target_object_type in ('artifact','field','rule','case')),
  target_business_object_id text not null,
  target_version            text not null,
  target_revision           bigint not null check (target_revision >= 1),
  target_sha256             text not null check (target_sha256 ~ '^[0-9a-f]{64}$'),
  target_visit_id           text,
  target_form_id            text,
  target_field_name         text,
  knowledge_entry_id        text not null,
  knowledge_revision        bigint not null check (knowledge_revision >= 1),
  knowledge_content_digest  text not null check (knowledge_content_digest ~ '^[0-9a-f]{64}$'),
  knowledge_scope           text not null check (knowledge_scope in ('shared','plugin','project')),
  decision                  text not null check (decision in ('ADOPTED','REJECTED','DEFERRED','NOT_USED')),
  reason_code               text not null check (reason_code in (
                              'APPLICABLE','CONDITION_MISMATCH','PROJECT_SPECIFIC','OUT_OF_SCOPE',
                              'WRONG_VERSION','CONFLICT','INSUFFICIENT_EVIDENCE','OTHER')),
  rationale                 text not null check (char_length(rationale) between 1 and 2000),
  next_round_planned_round_id text not null,
  next_round_criterion_id   text not null,
  next_round_status         text not null check (next_round_status in ('PENDING','PASSED','FAILED','NOT_RUN')),
  usage_events              jsonb not null default '[]'::jsonb,
  correction_id             text,
  retracts_evidence_id      text,
  observed_at               text not null,
  source_event_id           text not null,
  state                     text not null check (state in ('ACTIVE','RETRACTED')),
  created_at                timestamptz not null default now()
);

create unique index if not exists knowledge_decision_evidence_idempotency_key_idx
  on knowledge_decision_evidence (idempotency_key);
create index if not exists knowledge_decision_evidence_project_run_idx
  on knowledge_decision_evidence (project_id, run_id);
create index if not exists knowledge_decision_evidence_target_idx
  on knowledge_decision_evidence (project_id, target_visit_id, target_form_id, target_field_name);
create index if not exists knowledge_decision_evidence_artifact_idx
  on knowledge_decision_evidence (target_business_object_id, target_version, target_revision, target_sha256);
create index if not exists knowledge_decision_evidence_knowledge_idx
  on knowledge_decision_evidence (knowledge_entry_id, knowledge_revision);
create index if not exists knowledge_decision_evidence_retracts_idx
  on knowledge_decision_evidence (retracts_evidence_id) where retracts_evidence_id is not null;

-- 反馈收件箱：跨服务 outbox 投递先去重落收件箱再应用；重复投递直接确认不重放。
create table if not exists feedback_inbox (
  event_id        text primary key,
  idempotency_key text not null,
  source_service  text not null,
  project_id      text,
  payload_digest  text not null check (payload_digest ~ '^[0-9a-f]{64}$'),
  state           text not null check (state in ('RECEIVED','APPLIED','REJECTED')),
  error_code      text,
  received_at     timestamptz not null default now(),
  applied_at      timestamptz
);

create unique index if not exists feedback_inbox_idempotency_key_idx
  on feedback_inbox (idempotency_key);
create index if not exists feedback_inbox_state_idx
  on feedback_inbox (state, received_at);

-- 下一轮验证回执：与 evidence 的 (planned_round_id, criterion_id) 一一对应；重复回执同内容幂等返回、
-- 异内容拒绝（IDEMPOTENCY_KEY_REUSED），不覆盖既有回执。效果只在决策记录 + 回执齐备时可查。
create table if not exists knowledge_decision_receipt (
  evidence_id      text not null references knowledge_decision_evidence(evidence_id),
  planned_round_id text not null,
  criterion_id     text not null,
  outcome          text not null check (outcome in ('IMPROVED','NOT_IMPROVED','INCONCLUSIVE')),
  receipt_id       text primary key,
  observed_at      text not null,
  created_at       timestamptz not null default now(),
  unique (evidence_id, planned_round_id, criterion_id)
);

-- EL-11/L3：纠错事实（PC clinical_corrections outbox 经 feedback_inbox 同事务落账；expand-only 可重放）。
-- 最小化留存：只存脱敏元数据与证据摘要（scope 为脱敏字段条件，无前后值正文、无患者/业务明文）。
-- effect 恒 NOT_PROVEN：纠错只证明操作发生，不意味着已采用，不产生决策回执。
create table if not exists knowledge_correction_facts (
  correction_message_id     text primary key,
  idempotency_key           text not null,
  run_id                    text not null,
  project_id                text not null,
  target_object_type        text not null check (target_object_type = 'artifact'),
  target_business_object_id text not null,
  target_version            text not null,
  target_revision           bigint not null check (target_revision >= 1),
  target_sha256             text not null check (target_sha256 ~ '^[0-9a-f]{64}$'),
  scope                     jsonb not null default '{}'::jsonb,
  reason_code               text not null,
  evidence_digest           text not null,
  operator_ref              text not null,
  confirmed_at              text not null,
  effect                    text not null check (effect = 'NOT_PROVEN'),
  created_at                timestamptz not null default now()
);

create unique index if not exists knowledge_correction_facts_idempotency_key_idx
  on knowledge_correction_facts (idempotency_key);
create index if not exists knowledge_correction_facts_project_run_idx
  on knowledge_correction_facts (project_id, run_id);
create index if not exists knowledge_correction_facts_target_idx
  on knowledge_correction_facts (target_business_object_id, target_version, target_revision, target_sha256);

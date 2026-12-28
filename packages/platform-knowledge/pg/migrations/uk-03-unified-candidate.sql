-- UK-03 统一知识库：候选修订状态（M1 / D01）。
-- 取代有效条目的新修订先作为 CANDIDATE 写入，不进入发布版本；旧修订保持 ACTIVE，
-- 直到候选通过验证或专家确认后才在同一事务内切换并写入撤回台账。
alter table knowledge_unified_entries drop constraint if exists knowledge_unified_entries_status_check;
alter table knowledge_unified_entries
  add constraint knowledge_unified_entries_status_check
  check (status in ('ACTIVE','SUPERSEDED','REVOKED','CANDIDATE'));

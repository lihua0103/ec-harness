-- UK-04 统一知识库：学习信号入口（M2 / D03）。
-- 捕获 outbox 的唯一投递目标：缺口（零命中/无适用）与学习信号（纠正/QC/评审/决定）共用
-- 统一缺口/待学习队列，按 event_id 幂等；不保存自由文本或临床原文。
alter table knowledge_unified_gaps add column if not exists event_id text;
create unique index if not exists knowledge_unified_gaps_event_uidx
  on knowledge_unified_gaps (org_id, region, event_id) where event_id is not null;

-- EL-09 DecisionEvidence 原始可信域增量 DDL（DE04/CR01-03；expand-only、可重放、幂等）。
-- 依赖 el-09-decision-evidence.sql 先建出 knowledge_decision_evidence / knowledge_decision_receipt。
-- 只追加 org_id/region_id 两列，不回填旧行：旧行保持 NULL 表示未绑定历史，不得背书、撤回、重放或跨域命中；
-- 新写绑定实例可信 org 与独立受信 region（无区域合法域为 ''，与未绑定 NULL 严格区分）。
-- 不改授权/RLS/索引身份；用法：psql -v ON_ERROR_STOP=1 -f el-09-decision-scope.sql
alter table knowledge_decision_evidence add column if not exists org_id text;
alter table knowledge_decision_evidence add column if not exists region_id text;
alter table knowledge_decision_receipt add column if not exists org_id text;
alter table knowledge_decision_receipt add column if not exists region_id text;

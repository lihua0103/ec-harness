-- EL-06 M1 增量迁移（addendum，expand-only 幂等可重放）：
-- 1) 新增作业级租约/进展账 scheduler_jobs（el-06-scheduler.sql 只有尝试/死信/outbox 三张
--    按次/按事件表，作业级租约纪元、心跳与有效进展没有落点，重启恢复缺载体）；
-- 2) 给前三张表补 tenant_id/project_id 隔离列（守护式 ALTER：前置迁移未跑时静默跳过，
--    注册顺序见 store.ts CONTROL_PG_MIGRATION_PATHS 交接——先 el-06-scheduler.sql 后本文件）。
-- 约束：只新增表/列/索引，不删除任何旧表/旧列，不动 schema_migrations 锚点；所有 CREATE 均为
-- IF NOT EXISTS，重复执行不报错。状态一律显式枚举 + CHECK，不用 NULL 代表有效。
-- 回滚：先关应用开关 SCHEDULER_PROGRESS_V2 并停止新写入/消费，本迁移保持 expand-only 不回删；
-- 已写租约/尝试/死信/outbox 去重记录只读保留，不得删除未完成事件或死信。

-- 1) 调度作业租约/进展账：每 (tenant, project, job) 一行；租约纪元 CAS、心跳与有效进展
--    分字段（heartbeat_at 只由心跳写，progress_* 只由有效进展写），DEGRADED 为显式终态。
CREATE TABLE IF NOT EXISTS scheduler_jobs (
  tenant_id            TEXT NOT NULL,
  project_id           TEXT NOT NULL,
  job_id               TEXT NOT NULL,
  step_id              TEXT,
  state                TEXT NOT NULL DEFAULT 'QUEUED' CHECK (
                         state IN ('QUEUED','RUNNING','COMPLETED','DEGRADED','FAILED','TIMEOUT','DEAD_LETTER')),
  lease_owner          TEXT,
  lease_epoch          INTEGER NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  lease_expires_at_ms  INTEGER NOT NULL DEFAULT 0 CHECK (lease_expires_at_ms >= 0),
  lease_ttl_ms         INTEGER NOT NULL DEFAULT 30000 CHECK (lease_ttl_ms > 0),
  lease_takeover_count INTEGER NOT NULL DEFAULT 0 CHECK (lease_takeover_count >= 0),
  heartbeat_at         TEXT,
  progress_seq         INTEGER NOT NULL DEFAULT 0 CHECK (progress_seq >= 0),
  progress_digest      TEXT,
  artifact_digest      TEXT,
  contribution_count   INTEGER NOT NULL DEFAULT 0 CHECK (contribution_count >= 0),
  attempt_count        INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at      TEXT,
  dead_letter_reason   TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, job_id)
);
CREATE INDEX IF NOT EXISTS scheduler_jobs_lease_expiry_idx
  ON scheduler_jobs (tenant_id, project_id, lease_expires_at_ms);
CREATE INDEX IF NOT EXISTS scheduler_jobs_state_idx
  ON scheduler_jobs (tenant_id, project_id, state, next_attempt_at);

-- 2) 租户/项目隔离列：守护式补列（表不存在时跳过；列已存在时 ADD COLUMN IF NOT EXISTS 幂等）。
--    既有行以 '' 兜底表示平台级历史数据；新行由应用层强制非空 scope 写入。
DO $$
BEGIN
  IF to_regclass('scheduler_job_attempts') IS NOT NULL THEN
    ALTER TABLE scheduler_job_attempts ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE scheduler_job_attempts ADD COLUMN IF NOT EXISTS project_id TEXT NOT NULL DEFAULT '';
    CREATE INDEX IF NOT EXISTS scheduler_job_attempts_scope_idx
      ON scheduler_job_attempts (tenant_id, project_id, job_id, attempt);
  END IF;
  IF to_regclass('scheduler_dead_letters') IS NOT NULL THEN
    ALTER TABLE scheduler_dead_letters ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE scheduler_dead_letters ADD COLUMN IF NOT EXISTS project_id TEXT NOT NULL DEFAULT '';
    CREATE INDEX IF NOT EXISTS scheduler_dead_letters_scope_idx
      ON scheduler_dead_letters (tenant_id, project_id, status, first_failed_at);
  END IF;
  IF to_regclass('scheduler_outbox_dedup') IS NOT NULL THEN
    ALTER TABLE scheduler_outbox_dedup ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE scheduler_outbox_dedup ADD COLUMN IF NOT EXISTS project_id TEXT NOT NULL DEFAULT '';
    CREATE INDEX IF NOT EXISTS scheduler_outbox_dedup_scope_idx
      ON scheduler_outbox_dedup (tenant_id, project_id, event_id);
  END IF;
END $$;

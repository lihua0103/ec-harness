-- EL-06 调度进展/心跳分离、有界重试、死信与 outbox 幂等去重增量迁移（expand-only，幂等可重放）
-- 约束：只新增表、索引与约束，不删除任何旧表/旧列，不改动既有 schema_migrations 版本锚点；
-- 所有 CREATE 均为 IF NOT EXISTS，重复执行不报错。状态一律显式枚举 + CHECK，不用 NULL 代表有效。
-- 回滚：先关应用开关 SCHEDULER_PROGRESS_V2 并停止新写入/消费，本迁移保持 expand-only 不回删；
-- 已写尝试/死信/outbox 去重记录只读保留，不得删除未完成事件或死信。

-- 1) 调度作业尝试记录：每次尝试一行，按 (job_id, idempotency_key) 唯一，重启恢复按幂等键不重复。
CREATE TABLE IF NOT EXISTS scheduler_job_attempts (
  job_id           TEXT NOT NULL,
  attempt          INTEGER NOT NULL CHECK (attempt >= 1),
  idempotency_key  TEXT NOT NULL,
  lease_owner      TEXT,
  lease_epoch      INTEGER NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  reason_code      TEXT,
  started_at       TEXT NOT NULL,
  failed_at        TEXT,
  next_attempt_at  TEXT,
  dead_lettered    BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (job_id, attempt),
  CONSTRAINT scheduler_job_attempts_idempotency_uq UNIQUE (job_id, idempotency_key),
  CONSTRAINT scheduler_job_attempts_failure_chk CHECK (
    failed_at IS NULL OR reason_code IS NOT NULL
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS scheduler_job_attempts_idempotency_uq_idx
  ON scheduler_job_attempts (job_id, idempotency_key);
CREATE INDEX IF NOT EXISTS scheduler_job_attempts_job_idx
  ON scheduler_job_attempts (job_id, attempt);

-- 2) 调度死信：每个 job 一条记录，只有 PENDING_REPLAY/REPLAYED/DISMISSED 三态；
-- 重放必须带人工批准人（approved_by 非空）且记录 replayed_at，禁止自动无限重试或自动重放。
CREATE TABLE IF NOT EXISTS scheduler_dead_letters (
  job_id           TEXT PRIMARY KEY,
  attempts         INTEGER NOT NULL CHECK (attempts >= 1),
  reason_code      TEXT NOT NULL CHECK (reason_code <> ''),
  first_failed_at  TEXT NOT NULL,
  last_failed_at   TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('PENDING_REPLAY','REPLAYED','DISMISSED')),
  approved_by      TEXT,
  replayed_at      TEXT,
  CONSTRAINT scheduler_dead_letters_replay_chk CHECK (
    (status = 'PENDING_REPLAY' AND approved_by IS NULL AND replayed_at IS NULL)
    OR (status = 'REPLAYED' AND approved_by IS NOT NULL AND approved_by <> '' AND replayed_at IS NOT NULL)
    OR (status = 'DISMISSED' AND (approved_by IS NULL OR approved_by <> ''))
  )
);
CREATE INDEX IF NOT EXISTS scheduler_dead_letters_status_idx
  ON scheduler_dead_letters (status, first_failed_at);

-- 3) outbox 幂等去重账：event_id 唯一；重复派发只累加 suppression_count 并记 last_suppressed_at
-- （应用层对应 OUTBOX_DUPLICATE_SUPPRESSED），不重复生成 run 或通知。
CREATE TABLE IF NOT EXISTS scheduler_outbox_dedup (
  event_id             TEXT PRIMARY KEY,
  event_type           TEXT NOT NULL DEFAULT '',
  aggregate_id         TEXT,
  recorded_at          TEXT NOT NULL,
  suppression_count    INTEGER NOT NULL DEFAULT 0 CHECK (suppression_count >= 0),
  last_suppressed_at   TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS scheduler_outbox_dedup_event_uq
  ON scheduler_outbox_dedup (event_id);
CREATE INDEX IF NOT EXISTS scheduler_outbox_dedup_aggregate_idx
  ON scheduler_outbox_dedup (aggregate_id, recorded_at);

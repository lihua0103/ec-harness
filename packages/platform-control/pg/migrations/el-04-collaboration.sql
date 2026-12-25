-- EL-04 协作修订链 / 持久化写预留 / reviewAttempt 增量迁移（expand-only，幂等可重放）
-- 约束：只新增表与索引，不删除任何旧表/旧列，不改动既有 schema_migrations 版本锚点；
-- 所有 CREATE 均为 IF NOT EXISTS，重复执行不报错。不使用 NULL 代表共享/授权/有效，
-- 状态一律显式枚举 + CHECK；主键/唯一键含幂等键唯一索引与 fence 列。
-- 回滚：先关应用开关 COLLAB_REVISION_FLOW 并停止新写入/消费，本迁移保持 expand-only 不回删。

-- 1) 协作修订链：草稿 -> 贡献 -> 整合 -> 修订物化 -> QC -> 终稿 的每步回执与确切版本。
CREATE TABLE IF NOT EXISTS collaboration_revisions (
  plan_id          TEXT NOT NULL,
  tenant_id        TEXT NOT NULL,
  project_id       TEXT NOT NULL,
  artifact_id      TEXT NOT NULL,
  revision         BIGINT NOT NULL CHECK (revision >= 1),
  idempotency_key  TEXT NOT NULL CHECK (idempotency_key <> ''),
  receipt_id       TEXT NOT NULL,
  receipt_type     TEXT NOT NULL CHECK (receipt_type IN ('draft','contribution','integrated','revision','qc','final')),
  stage            TEXT NOT NULL CHECK (stage IN (
    'FROZEN','DRAFTED','INTEGRATED','MATERIALIZED','QC_PENDING','REVISE',
    'APPROVED','RECEIPTED','SCORED','ESCALATED','FAILED_TECH')),
  attempt_id       TEXT NOT NULL,
  artifact_path    TEXT NOT NULL CHECK (artifact_path <> '' AND artifact_path !~ E'(^/|[A-Za-z]:|\\\\|(^|/)\\.\\.(/|$))'),
  artifact_sha256  TEXT NOT NULL CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
  parent_receipt_id TEXT,
  fence_token      TEXT NOT NULL CHECK (fence_token <> ''),
  payload          TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, artifact_id, revision),
  UNIQUE (receipt_id)
);
-- 幂等键唯一：同提交幂等重放返回原 revision / 原回执，同键不同载荷由应用层映射 IDEMPOTENCY_KEY_REUSED。
CREATE UNIQUE INDEX IF NOT EXISTS collaboration_revisions_idempotency_uq
  ON collaboration_revisions (idempotency_key);
CREATE INDEX IF NOT EXISTS collaboration_revisions_artifact_rev_idx
  ON collaboration_revisions (tenant_id, project_id, artifact_id, revision DESC);
CREATE INDEX IF NOT EXISTS collaboration_revisions_attempt_idx
  ON collaboration_revisions (attempt_id);

-- 2) 持久化写预留：幂等键、目标相对路径、owner、租约、fenceToken、预期摘要与状态；
--    同目标至多一个占位（含不确定隔离，禁止自动重试同一路径），第二写者由唯一索引拒绝 WRITE_RESERVED。
CREATE TABLE IF NOT EXISTS write_reservations (
  reservation_id      TEXT PRIMARY KEY,
  idempotency_key     TEXT NOT NULL CHECK (idempotency_key <> ''),
  artifact_key        TEXT,
  target_key          TEXT NOT NULL CHECK (target_key <> ''),
  relative_path       TEXT NOT NULL CHECK (relative_path <> '' AND relative_path !~ E'(^/|[A-Za-z]:|\\\\|(^|/)\\.\\.(/|$))'),
  owner               TEXT NOT NULL CHECK (owner <> ''),
  attempt_id          TEXT NOT NULL CHECK (attempt_id <> ''),
  revision            BIGINT NOT NULL CHECK (revision >= 1),
  lease_expires_at    TEXT NOT NULL,
  fence_token         TEXT NOT NULL CHECK (fence_token <> ''),
  fence_epoch         BIGINT NOT NULL CHECK (fence_epoch >= 1),
  expected_sha256     TEXT CHECK (expected_sha256 IS NULL OR expected_sha256 ~ '^[a-f0-9]{64}$'),
  expected_size_bytes BIGINT CHECK (expected_size_bytes IS NULL OR expected_size_bytes >= 0),
  actual_sha256       TEXT CHECK (actual_sha256 IS NULL OR actual_sha256 ~ '^[a-f0-9]{64}$'),
  actual_size_bytes   BIGINT CHECK (actual_size_bytes IS NULL OR actual_size_bytes >= 0),
  state               TEXT NOT NULL CHECK (state IN (
    'PENDING','RESERVED','WRITING','WRITTEN','COMMITTED','DELIVERED',
    'FAILED','TIMEOUT','PARTIAL','ORPHAN','RECONCILED_AFTER_CRASH',
    'WRITE_RECONCILE_UNCERTAIN','REVOKED')),
  reason              TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS write_reservations_idempotency_uq
  ON write_reservations (idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS write_reservations_target_active_uq
  ON write_reservations (target_key)
  WHERE state IN (
    'PENDING','RESERVED','WRITING','WRITTEN','COMMITTED','DELIVERED',
    'RECONCILED_AFTER_CRASH','WRITE_RECONCILE_UNCERTAIN');
CREATE INDEX IF NOT EXISTS write_reservations_target_idx
  ON write_reservations (target_key, created_at DESC);
CREATE INDEX IF NOT EXISTS write_reservations_attempt_idx
  ON write_reservations (attempt_id);

-- 3) reviewAttempt 留痕：受控接管开启新尝试（新暂存、新预留、新 fence），旧 attempt/旧判定只读保留。
CREATE TABLE IF NOT EXISTS review_attempts (
  attempt_id              TEXT PRIMARY KEY,
  plan_id                 TEXT NOT NULL,
  tenant_id               TEXT NOT NULL,
  project_id              TEXT NOT NULL,
  artifact_id             TEXT NOT NULL,
  formation_id            TEXT NOT NULL,
  idempotency_key         TEXT NOT NULL CHECK (idempotency_key <> ''),
  state                   TEXT NOT NULL CHECK (state IN (
    'FROZEN','DRAFTED','INTEGRATED','MATERIALIZED','QC_PENDING','REVISE',
    'APPROVED','RECEIPTED','SCORED','ESCALATED','FAILED_TECH')),
  staging_dir             TEXT NOT NULL CHECK (staging_dir <> '' AND staging_dir !~ E'(^/|[A-Za-z]:|\\\\|(^|/)\\.\\.(/|$))'),
  reservation_key         TEXT NOT NULL CHECK (reservation_key <> ''),
  fence_token             TEXT NOT NULL CHECK (fence_token <> ''),
  fence_epoch             BIGINT NOT NULL CHECK (fence_epoch >= 1),
  superseded_by_attempt_id TEXT,
  close_reason            TEXT,
  created_at              TEXT NOT NULL,
  closed_at               TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS review_attempts_idempotency_uq
  ON review_attempts (idempotency_key);
CREATE INDEX IF NOT EXISTS review_attempts_artifact_idx
  ON review_attempts (tenant_id, project_id, artifact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS review_attempts_formation_idx
  ON review_attempts (formation_id);

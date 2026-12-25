-- EL-03 FinalReceipt v1 / 单调修订分配 / 资格 / Outbox 增量迁移（expand-only，幂等可重放）
-- 约束：只新增表、索引与触发器，不删除任何旧表/旧列，不改动既有 schema_migrations 版本锚点；
-- 所有 CREATE 均为 IF NOT EXISTS，重复执行不报错。新逻辑不使用 NULL 代表共享/授权/有效，
-- 状态一律显式枚举 + CHECK；主键/唯一键使用四列身份 (tenant_id, project_id, artifact_id, revision)。
-- 回滚：先关应用开关 DELIVERY_FINAL_RECEIPT_V1 并停止新写入/消费，本迁移保持 expand-only 不回删。

-- 1) 单调修订分配：跨撤回/替代/失败历史严格递增、永不复用；不依赖存活包/文件名/目录名。
CREATE TABLE IF NOT EXISTS delivery_revision_allocations (
  tenant_id       TEXT NOT NULL,
  project_id      TEXT NOT NULL,
  artifact_id     TEXT NOT NULL,
  revision        BIGINT NOT NULL CHECK (revision >= 1),
  idempotency_key TEXT NOT NULL,
  issuance_key    TEXT NOT NULL,
  receipt_id      TEXT,
  content_sha256  TEXT NOT NULL CHECK (content_sha256 ~ '^[a-f0-9]{64}$'),
  allocated_at    TEXT NOT NULL,
  fence_token     TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, artifact_id, revision),
  UNIQUE (receipt_id),
  UNIQUE (issuance_key)
);
-- 同一幂等键只能对应一个修订/一条分配；幂等重放返回原行，同键不同内容由应用层映射 ISSUANCE_CONFLICT。
CREATE UNIQUE INDEX IF NOT EXISTS delivery_revision_allocations_idempotency_uq
  ON delivery_revision_allocations (idempotency_key);
-- 按制品取历史最大版本：SELECT revision FROM delivery_revision_allocations
--   WHERE tenant_id=$1 AND project_id=$2 AND artifact_id=$3 ORDER BY revision DESC LIMIT 1 FOR UPDATE;
CREATE INDEX IF NOT EXISTS delivery_revision_allocations_artifact_rev_idx
  ON delivery_revision_allocations (tenant_id, project_id, artifact_id, revision DESC);

-- 2) 资格冻结（开始冻结 frozenAt + snapshotDigest；提交/放行复验；旧判定只留痕并另开 reviewAttempt）。
CREATE TABLE IF NOT EXISTS delivery_eligibility (
  eligibility_id   TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  project_id       TEXT NOT NULL,
  artifact_id      TEXT NOT NULL,
  revision         BIGINT NOT NULL CHECK (revision >= 1),
  review_attempt_id TEXT NOT NULL,
  state            TEXT NOT NULL CHECK (state IN ('ELIGIBLE','INELIGIBLE','REVOKED')),
  frozen_at        TEXT NOT NULL,
  snapshot_digest  TEXT NOT NULL CHECK (snapshot_digest ~ '^[a-f0-9]{64}$'),
  rechecked_at     TEXT,
  valid_until      TEXT,
  superseded_by_attempt TEXT,
  created_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_eligibility_identity_attempt_uq
  ON delivery_eligibility (tenant_id, project_id, artifact_id, revision, review_attempt_id);
CREATE INDEX IF NOT EXISTS delivery_eligibility_review_attempt_idx
  ON delivery_eligibility (review_attempt_id);

-- 3) 权威 FinalReceipt v1：receipt_id 主键、idempotency_key 唯一、身份四列唯一、write-once。
CREATE TABLE IF NOT EXISTS delivery_final_receipts (
  receipt_id           TEXT PRIMARY KEY,
  schema_version       TEXT NOT NULL CHECK (schema_version = 'final-receipt/v1'),
  idempotency_key      TEXT NOT NULL UNIQUE CHECK (idempotency_key ~ '^[a-f0-9]{64}$'),
  issuance_key         TEXT NOT NULL UNIQUE,
  tenant_id            TEXT NOT NULL,
  project_id           TEXT NOT NULL,
  artifact_id          TEXT NOT NULL,
  revision             BIGINT NOT NULL CHECK (revision >= 1),
  receipt_type         TEXT NOT NULL CHECK (receipt_type IN ('draft','contribution','integrated','revision','qc','final')),
  terminal_state       TEXT NOT NULL CHECK (terminal_state IN ('COMPLETE','FAILED','TIMEOUT','PARTIAL','MISSING_DIGEST','STALE_ARTIFACT')),
  state                TEXT NOT NULL CHECK (state IN ('ACTIVE','REVOKED','SUPERSEDED')),
  previous_state       TEXT CHECK (previous_state IS NULL OR previous_state IN ('ACTIVE','REVOKED','SUPERSEDED')),
  state_changed_at     TEXT,
  producer_run_id      TEXT NOT NULL,
  formation_id         TEXT NOT NULL,
  review_attempt_id    TEXT NOT NULL,
  consumer_run_id      TEXT,
  consumer_purpose     TEXT NOT NULL CHECK (consumer_purpose IN ('evaluation','learning','scoring')),
  consumer_authorized  BOOLEAN NOT NULL,
  eligibility_state    TEXT NOT NULL CHECK (eligibility_state IN ('ELIGIBLE','INELIGIBLE','REVOKED')),
  eligibility_frozen_at TEXT NOT NULL,
  eligibility_snapshot_digest TEXT NOT NULL CHECK (eligibility_snapshot_digest ~ '^[a-f0-9]{64}$'),
  fence_token          TEXT NOT NULL,
  parent_receipt_id    TEXT,
  -- E-string 语义：E'\\\\' 生成正则 \\（匹配单个反斜杠）；E'\\.\\.' 生成正则 \.\.（匹配字面 ..）。
  artifact_path        TEXT NOT NULL CHECK (artifact_path <> '' AND artifact_path !~ E'(^/|\\\\|^[A-Za-z]:|(^|/)\\.\\.(/|$))'),
  artifact_sha256      TEXT NOT NULL CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
  artifact_size_bytes  BIGINT NOT NULL CHECK (artifact_size_bytes >= 0),
  artifact_media_type  TEXT NOT NULL,
  receipt_digest       TEXT NOT NULL CHECK (receipt_digest ~ '^[a-f0-9]{64}$'),
  payload              TEXT NOT NULL,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  revoked_by           TEXT,
  revoked_reason       TEXT,
  supersedes           TEXT,
  outbox_event_id      TEXT NOT NULL,
  CONSTRAINT delivery_final_receipts_identity_uq UNIQUE (tenant_id, project_id, artifact_id, revision),
  CONSTRAINT delivery_final_receipts_state_prev_chk CHECK (
    (state = 'ACTIVE' AND previous_state IS NULL AND state_changed_at IS NULL AND revoked_by IS NULL AND revoked_reason IS NULL)
    OR (state IN ('REVOKED','SUPERSEDED') AND previous_state IS NOT NULL AND state_changed_at IS NOT NULL AND revoked_by IS NOT NULL AND revoked_reason IS NOT NULL)
  )
);
-- 幂等补列（若本文件此前已建表）：只增不删，可重放。
ALTER TABLE delivery_final_receipts ADD COLUMN IF NOT EXISTS state_changed_at TEXT;
CREATE INDEX IF NOT EXISTS delivery_final_receipts_artifact_rev_idx
  ON delivery_final_receipts (tenant_id, project_id, artifact_id, revision DESC);
CREATE INDEX IF NOT EXISTS delivery_final_receipts_producer_run_idx
  ON delivery_final_receipts (producer_run_id);
CREATE INDEX IF NOT EXISTS delivery_final_receipts_review_attempt_idx
  ON delivery_final_receipts (review_attempt_id);

-- write-once：回执只允许状态字段（state/previous_state/state_changed_at/revoked_by/revoked_reason/updated_at）
-- 从 ACTIVE 迁到 REVOKED/SUPERSEDED 一次；其余内容字段一律不可改，禁止物理删除。
CREATE OR REPLACE FUNCTION delivery_final_receipts_write_once_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FINAL_RECEIPT_WRITE_ONCE: delete forbidden';
  END IF;
  IF OLD.state <> 'ACTIVE' THEN
    RAISE EXCEPTION 'FINAL_RECEIPT_CONFLICT: receipt % already %', OLD.receipt_id, OLD.state;
  END IF;
  IF NEW.receipt_id <> OLD.receipt_id
     OR NEW.schema_version <> OLD.schema_version
     OR NEW.idempotency_key <> OLD.idempotency_key
     OR NEW.issuance_key <> OLD.issuance_key
     OR NEW.tenant_id <> OLD.tenant_id
     OR NEW.project_id <> OLD.project_id
     OR NEW.artifact_id <> OLD.artifact_id
     OR NEW.revision <> OLD.revision
     OR NEW.receipt_type <> OLD.receipt_type
     OR NEW.terminal_state <> OLD.terminal_state
     OR NEW.producer_run_id <> OLD.producer_run_id
     OR NEW.formation_id <> OLD.formation_id
     OR NEW.review_attempt_id <> OLD.review_attempt_id
     OR NEW.consumer_run_id IS DISTINCT FROM OLD.consumer_run_id
     OR NEW.consumer_purpose <> OLD.consumer_purpose
     OR NEW.consumer_authorized <> OLD.consumer_authorized
     OR NEW.eligibility_state <> OLD.eligibility_state
     OR NEW.eligibility_frozen_at <> OLD.eligibility_frozen_at
     OR NEW.eligibility_snapshot_digest <> OLD.eligibility_snapshot_digest
     OR NEW.fence_token <> OLD.fence_token
     OR NEW.parent_receipt_id IS DISTINCT FROM OLD.parent_receipt_id
     OR NEW.artifact_path <> OLD.artifact_path
     OR NEW.artifact_sha256 <> OLD.artifact_sha256
     OR NEW.artifact_size_bytes <> OLD.artifact_size_bytes
     OR NEW.artifact_media_type <> OLD.artifact_media_type
     OR NEW.receipt_digest <> OLD.receipt_digest
     OR NEW.payload <> OLD.payload
     OR NEW.created_at <> OLD.created_at
     OR NEW.supersedes IS DISTINCT FROM OLD.supersedes
     OR NEW.outbox_event_id <> OLD.outbox_event_id THEN
    RAISE EXCEPTION 'FINAL_RECEIPT_INVALID: immutable field changed on %', OLD.receipt_id;
  END IF;
  IF NEW.state NOT IN ('REVOKED','SUPERSEDED')
     OR NEW.previous_state IS DISTINCT FROM OLD.state
     OR NEW.state_changed_at IS NULL
     OR NEW.revoked_by IS NULL
     OR NEW.revoked_reason IS NULL
     OR NEW.updated_at IS NULL THEN
    RAISE EXCEPTION 'FINAL_RECEIPT_CONFLICT: invalid state transition on %', OLD.receipt_id;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS delivery_final_receipts_write_once ON delivery_final_receipts;
CREATE TRIGGER delivery_final_receipts_write_once
  BEFORE UPDATE OR DELETE ON delivery_final_receipts
  FOR EACH ROW EXECUTE FUNCTION delivery_final_receipts_write_once_guard();

-- 4) 控制面 outbox：业务事务内与回执同写；派发幂等、至少一次投递、收件端去重。
CREATE TABLE IF NOT EXISTS delivery_outbox (
  outbox_event_id  TEXT PRIMARY KEY,
  aggregate_id     TEXT NOT NULL,
  event_type       TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  payload          TEXT NOT NULL,
  state            TEXT NOT NULL CHECK (state IN ('PENDING','DELIVERED','DEAD_LETTER')),
  attempt_count    INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  created_at       TEXT NOT NULL,
  delivered_at     TEXT,
  UNIQUE (idempotency_key, event_type)
);
CREATE INDEX IF NOT EXISTS delivery_outbox_pending_idx
  ON delivery_outbox (state, created_at)
  WHERE state = 'PENDING';
CREATE INDEX IF NOT EXISTS delivery_outbox_aggregate_idx
  ON delivery_outbox (aggregate_id, created_at);

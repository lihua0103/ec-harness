-- EL-03 消费授权账本 delivery_consumer_grants（expand-only，幂等可重放）
-- 约束：只新增表、索引与触发器，不删除/不改动既有表列；CREATE/INDEX 均 IF NOT EXISTS。
-- 行语义：显式授予某 consumer_run_id 对 (tenant, project, artifact, revision, sha256) 的确切
-- 用途消费权；独立签发与撤回，过期按 expires_at 动态失效（读取方 fail-closed 拒绝）。
-- 回滚：关闭 DELIVERY_FINAL_RECEIPT_V1 并停止签发/消费，本迁移保持 expand-only 不回删。

CREATE TABLE IF NOT EXISTS delivery_consumer_grants (
  grant_id        TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL CHECK (tenant_id <> ''),
  project_id      TEXT NOT NULL CHECK (project_id <> ''),
  artifact_id     TEXT NOT NULL CHECK (artifact_id <> ''),
  revision        BIGINT NOT NULL CHECK (revision >= 1),
  artifact_sha256 TEXT NOT NULL CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
  consumer_run_id TEXT NOT NULL CHECK (consumer_run_id <> '' AND consumer_run_id <> 'scoring'),
  purpose         TEXT NOT NULL CHECK (purpose IN ('evaluation','learning','scoring')),
  state           TEXT NOT NULL CHECK (state IN ('ACTIVE','REVOKED')),
  idempotency_key TEXT NOT NULL CHECK (idempotency_key <> ''),
  authorized_by   TEXT NOT NULL CHECK (authorized_by <> ''),
  authorized_at   TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  revoked_by      TEXT,
  revoked_at      TEXT,
  revoke_reason   TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  CONSTRAINT delivery_consumer_grants_state_chk CHECK (
    (state = 'ACTIVE' AND revoked_by IS NULL AND revoked_at IS NULL AND revoke_reason IS NULL)
    OR (state = 'REVOKED' AND revoked_by IS NOT NULL AND revoked_at IS NOT NULL AND revoke_reason IS NOT NULL)
  )
);

-- 幂等键：同租户同 idempotency_key 唯一；重放同内容返回原行，同键不同内容由应用层拒绝。
CREATE UNIQUE INDEX IF NOT EXISTS delivery_consumer_grants_idempotency_uq
  ON delivery_consumer_grants (tenant_id, idempotency_key);
-- 消费读取精确绑定 tuple（tenant/project/artifact/revision/sha/consumer/purpose/state）。
CREATE INDEX IF NOT EXISTS delivery_consumer_grants_lookup_idx
  ON delivery_consumer_grants (tenant_id, project_id, artifact_id, revision, artifact_sha256, consumer_run_id, purpose, state);
CREATE INDEX IF NOT EXISTS delivery_consumer_grants_consumer_run_idx
  ON delivery_consumer_grants (consumer_run_id, state);

-- 授权账本写一次：禁止物理删除；除 ACTIVE→REVOKED 状态列与撤回列外不可改。
CREATE OR REPLACE FUNCTION delivery_consumer_grants_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'CONSUMER_GRANT_WRITE_ONCE: delete forbidden';
  END IF;
  IF OLD.state <> 'ACTIVE' THEN
    RAISE EXCEPTION 'CONSUMER_GRANT_CONFLICT: grant % already %', OLD.grant_id, OLD.state;
  END IF;
  IF NEW.grant_id <> OLD.grant_id
     OR NEW.tenant_id <> OLD.tenant_id
     OR NEW.project_id <> OLD.project_id
     OR NEW.artifact_id <> OLD.artifact_id
     OR NEW.revision <> OLD.revision
     OR NEW.artifact_sha256 <> OLD.artifact_sha256
     OR NEW.consumer_run_id <> OLD.consumer_run_id
     OR NEW.purpose <> OLD.purpose
     OR NEW.idempotency_key <> OLD.idempotency_key
     OR NEW.authorized_by <> OLD.authorized_by
     OR NEW.authorized_at <> OLD.authorized_at
     OR NEW.expires_at <> OLD.expires_at
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'CONSUMER_GRANT_INVALID: immutable field changed on %', OLD.grant_id;
  END IF;
  IF NEW.state <> 'REVOKED' OR NEW.revoked_by IS NULL OR NEW.revoked_at IS NULL
     OR NEW.revoke_reason IS NULL OR NEW.updated_at IS NULL THEN
    RAISE EXCEPTION 'CONSUMER_GRANT_CONFLICT: invalid state transition on %', OLD.grant_id;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS delivery_consumer_grants_guard ON delivery_consumer_grants;
CREATE TRIGGER delivery_consumer_grants_guard
  BEFORE UPDATE OR DELETE ON delivery_consumer_grants
  FOR EACH ROW EXECUTE FUNCTION delivery_consumer_grants_guard();

-- EL-09/DEC1C3RB1A Run 执行授权独立原件与撤回追加账（expand-only，幂等可重放；由调用方持有事务写入，不触碰现有表契约与权限/RLS）
-- 目的：RA1 已定的 Run 执行授权事实九字段（runId/actorId/projectId/kind/role/roleVersion/orgId/regionId/
-- evidenceRef）外加受信签发元数据 issuedAt/source/validUntil、可信域 tenant_id 与审计元数据
-- recorded_at/recorded_by，按原字段封闭存储。
-- 写入契约：一 run 唯一不可变——run_id 全局唯一（跨域不可重挂），BEFORE UPDATE/DELETE 行级守卫整行冻结；
-- 禁止重签补录；role_version 非空（verified 版本必非空，禁默认版本）。
-- 撤回独立追加账：复核撤销写独立追加行引用原件（同域复合 FK），一 run 至多一条撤回，撤回行同样 append-only。
-- 历史不补：本迁移只建账，不回填任何历史 Run（历史无资格只拒学习，不补原件）。
-- 独立性：与 runs（运行记录）分表，不 FK 挂 runs 表契约；消费/写读接线不在本迁移（RB2 另批）。
-- 不授予权限、不改 RLS。回滚：expand-only 不回删；停止写入生产者即停用本账。
CREATE TABLE IF NOT EXISTS run_authorizations (
  run_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  role TEXT NOT NULL,
  role_version TEXT NOT NULL,
  evidence_ref TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  source TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, org_id, region_id, run_id),
  CONSTRAINT run_authorizations_run_uq UNIQUE (run_id),
  CONSTRAINT run_authorizations_kind_ck CHECK (kind = 'operator'),
  CONSTRAINT run_authorizations_role_version_ck CHECK (btrim(role_version) <> ''),
  CONSTRAINT run_authorizations_scope_ck CHECK (btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> ''),
  CONSTRAINT run_authorizations_meta_ck CHECK (btrim(run_id) <> '' AND btrim(actor_id) <> '' AND btrim(role) <> '' AND btrim(evidence_ref) <> '' AND btrim(issued_at) <> '' AND btrim(source) <> '' AND btrim(valid_until) <> '' AND btrim(recorded_at) <> '' AND btrim(recorded_by) <> '')
);
CREATE INDEX IF NOT EXISTS run_authorizations_actor_idx
  ON run_authorizations(tenant_id, project_id, org_id, region_id, actor_id);
CREATE TABLE IF NOT EXISTS run_authorization_revocations (
  revocation_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  org_id TEXT NOT NULL,
  region_id TEXT NOT NULL,
  reason TEXT,
  revoked_by TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, org_id, region_id, revocation_id),
  CONSTRAINT run_authorization_revocations_revocation_uq UNIQUE (revocation_id),
  CONSTRAINT run_authorization_revocations_run_uq UNIQUE (tenant_id, project_id, org_id, region_id, run_id),
  CONSTRAINT run_authorization_revocations_origin_fk FOREIGN KEY (tenant_id, project_id, org_id, region_id, run_id)
    REFERENCES run_authorizations (tenant_id, project_id, org_id, region_id, run_id),
  CONSTRAINT run_authorization_revocations_scope_ck CHECK (btrim(tenant_id) <> '' AND btrim(project_id) <> '' AND btrim(org_id) <> '' AND btrim(region_id) <> '' AND btrim(run_id) <> '' AND btrim(revocation_id) <> ''),
  CONSTRAINT run_authorization_revocations_meta_ck CHECK (btrim(revoked_by) <> '' AND btrim(revoked_at) <> '')
);

-- 一 run 唯一不可变守卫：函数幂等（CREATE OR REPLACE），触发器以 DO 块守护创建（重放不先删、
-- 不重复建，规避热库触发器缺失窗口）。守卫在列/约束/索引目录清单之外，缺失窗口由哨兵判据兜底。
CREATE OR REPLACE FUNCTION run_authorizations_guard() RETURNS trigger AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'run_authorizations append-only: DELETE rejected';
  END IF;
  RAISE EXCEPTION 'run_authorizations immutable: UPDATE rejected';
  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql;
DO $blk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'run_authorizations_guard_trg'
      AND tgrelid = to_regclass(format('%I.run_authorizations', current_schema()))
  ) THEN
    CREATE TRIGGER run_authorizations_guard_trg
      BEFORE UPDATE OR DELETE ON run_authorizations
      FOR EACH ROW EXECUTE FUNCTION run_authorizations_guard();
  END IF;
END;
$blk$;

-- 撤回追加账同款守卫：追加行落库后整行冻结（UPDATE/DELETE 均拒）。
CREATE OR REPLACE FUNCTION run_authorization_revocations_guard() RETURNS trigger AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'run_authorization_revocations append-only: DELETE rejected';
  END IF;
  RAISE EXCEPTION 'run_authorization_revocations immutable: UPDATE rejected';
  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql;
DO $blk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'run_authorization_revocations_guard_trg'
      AND tgrelid = to_regclass(format('%I.run_authorization_revocations', current_schema()))
  ) THEN
    CREATE TRIGGER run_authorization_revocations_guard_trg
      BEFORE UPDATE OR DELETE ON run_authorization_revocations
      FOR EACH ROW EXECUTE FUNCTION run_authorization_revocations_guard();
  END IF;
END;
$blk$;

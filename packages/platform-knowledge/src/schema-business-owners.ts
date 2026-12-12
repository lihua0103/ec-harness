// KNW-11：具名业务负责人绑定表——项目 × 业务用途维度的负责人登记。只新增表，不改动既有表。
import type { DatabaseSync } from 'node:sqlite';

/** 建绑定表：binding_id 为（项目、负责人、用途、租户）的摘要，重复登记幂等；revoked_at 非空即失效。
 *  purpose 为空串表示项目级负责人（不限用途）；org_id/region 为空串表示未限定租户。 */
export function applyBusinessOwnerSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS business_owner_bindings(
    binding_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT '',
    org_id TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT '',
    bound_by TEXT NOT NULL,
    bound_at TEXT NOT NULL,
    valid_until TEXT,
    revoked_at TEXT
  ) STRICT;`);
  db.exec('CREATE INDEX IF NOT EXISTS bob_project_purpose ON business_owner_bindings(project_id,purpose);');
}

/** ENT-01 企业租户目录：把企业、组织单位、Sponsor、项目与成本中心映射到受控身份域。
 *
 *  租户主数据是全局表（无上级租户维度）：不建 org_id、不启用 RLS，书面豁免见
 *  TENANT_DIRECTORY_RLS_EXEMPTION，与 pg/rls-policies.sql 的 global_tables 登记口径一致。
 *  生命周期动作（启用/调岗/撤权/停用/删除）一律按版本 CAS 写并记责任人 updated_by；删除按
 *  status=CLOSED 软删，保留版本与责任人。本模块不读系统时钟，now 由调用方给。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError, identifier } from '../registry.js';

/** tenant_directory 的 DDL 原文；CREATE TABLE IF NOT EXISTS，可重放。 */
export const TENANT_DIRECTORY_SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS tenant_directory(
      tenant_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      cost_center TEXT NOT NULL,
      region TEXT NOT NULL,
      data_class TEXT NOT NULL CHECK(data_class IN ('PUBLIC','INTERNAL','CONFIDENTIAL','RESTRICTED')),
      budget TEXT NOT NULL,
      auth_source TEXT NOT NULL,
      owner TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('ACTIVE','SUSPENDED','CLOSED')),
      version BIGINT NOT NULL,
      updated_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
`;

/** 书面豁免理由：租户主数据无上级租户维度，不建 org_id、不启用行级安全。 */
export const TENANT_DIRECTORY_RLS_EXEMPTION =
  '租户主数据，无上级租户维度：全局登记表，不建 org_id、不启用行级安全；访问受发布受众与授权策略约束';

export type TenantDataClass = 'PUBLIC' | 'INTERNAL' | 'CONFIDENTIAL' | 'RESTRICTED';
export type TenantStatus = 'ACTIVE' | 'SUSPENDED' | 'CLOSED';

/** 登记新租户的入参：所有者、数据分类、地域、预算与授权来源是必填项。 */
export interface TenantDirectoryInput {
  tenantId: string;
  name: string;
  costCenter: string;
  region: string;
  dataClass: TenantDataClass;
  budget: string;
  authSource: string;
  owner: string;
}

/** 租户目录的一行：version 每次变更 +1，updatedBy 是本次变更责任人。 */
export interface TenantDirectoryRecord extends TenantDirectoryInput {
  status: TenantStatus;
  version: number;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 变更入参：只允许改登记字段与状态，租户标识不可变。 */
export type TenantDirectoryPatch = Partial<Omit<TenantDirectoryInput, 'tenantId'>> & { status?: TenantStatus };

const TENANT_COLUMNS = 'tenant_id,name,cost_center,region,data_class,budget,auth_source,owner,status,version,updated_by,created_at,updated_at';

/** 行 → 记录；version 按 PG BIGINT 的文本回读转数字。 */
function toTenant(row: Record<string, unknown>): TenantDirectoryRecord {
  return {
    tenantId: String(row.tenant_id),
    name: String(row.name),
    costCenter: String(row.cost_center),
    region: String(row.region),
    dataClass: String(row.data_class) as TenantDataClass,
    budget: String(row.budget),
    authSource: String(row.auth_source),
    owner: String(row.owner),
    status: String(row.status) as TenantStatus,
    version: Number(row.version),
    updatedBy: String(row.updated_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/** 建表；副作用：可能建表，重复执行无副作用。 */
export function applyTenantDirectorySchema(conn: PgConnection): void {
  conn.exec(TENANT_DIRECTORY_SCHEMA_DDL);
}

/** 读一个租户；不存在返回 null。 */
export function tenantDirectoryGet(conn: PgConnection, tenantId: string): TenantDirectoryRecord | null {
  const row = conn.prepare(`SELECT ${TENANT_COLUMNS} FROM tenant_directory WHERE tenant_id=?`).get(tenantId);
  return row === undefined ? null : toTenant(row);
}

/** 读一个租户，不存在时抛 TENANT_DIRECTORY_NOT_FOUND。 */
function requireTenant(conn: PgConnection, tenantId: string): TenantDirectoryRecord {
  const record = tenantDirectoryGet(conn, tenantId);
  if (record === null) throw new PlatformError('TENANT_DIRECTORY_NOT_FOUND', tenantId);
  return record;
}

/** 登记新租户：version=1、status=ACTIVE、责任人=owner；已存在则抛 TENANT_DIRECTORY_EXISTS。 */
export function tenantDirectoryRegister(conn: PgConnection, input: TenantDirectoryInput, now: string): TenantDirectoryRecord {
  const tenantId = identifier(input.tenantId);
  const result = conn
    .prepare(
      `INSERT INTO tenant_directory(${TENANT_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,'ACTIVE',1,?,?,?)
       ON CONFLICT(tenant_id) DO NOTHING`,
    )
    .run(tenantId, input.name, input.costCenter, input.region, input.dataClass, input.budget, input.authSource, input.owner, input.owner, now, now);
  if (Number(result.changes) !== 1) throw new PlatformError('TENANT_DIRECTORY_EXISTS', tenantId);
  return requireTenant(conn, tenantId);
}

/** 按版本 CAS 变更：expectedVersion 不符抛 TENANT_DIRECTORY_VERSION_CONFLICT，不静默覆盖。 */
export function tenantDirectoryUpdate(
  conn: PgConnection,
  tenantId: string,
  patch: TenantDirectoryPatch,
  expectedVersion: number,
  updatedBy: string,
  now: string,
): TenantDirectoryRecord {
  const current = requireTenant(conn, tenantId);
  if (current.version !== expectedVersion) {
    throw new PlatformError('TENANT_DIRECTORY_VERSION_CONFLICT', `${tenantId}@${expectedVersion}`);
  }
  const next = { ...current, ...patch };
  const result = conn
    .prepare(
      `UPDATE tenant_directory SET name=?,cost_center=?,region=?,data_class=?,budget=?,auth_source=?,owner=?,status=?,version=?,updated_by=?,updated_at=?
       WHERE tenant_id=? AND version=?`,
    )
    .run(next.name, next.costCenter, next.region, next.dataClass, next.budget, next.authSource, next.owner, next.status,
      expectedVersion + 1, updatedBy, now, tenantId, expectedVersion);
  if (Number(result.changes) !== 1) throw new PlatformError('TENANT_DIRECTORY_VERSION_CONFLICT', `${tenantId}@${expectedVersion}`);
  return requireTenant(conn, tenantId);
}

/** 列出租户；给 status 时按状态过滤。 */
export function tenantDirectoryList(conn: PgConnection, status?: TenantStatus): TenantDirectoryRecord[] {
  const rows = status === undefined
    ? conn.prepare(`SELECT ${TENANT_COLUMNS} FROM tenant_directory ORDER BY tenant_id`).all()
    : conn.prepare(`SELECT ${TENANT_COLUMNS} FROM tenant_directory WHERE status=? ORDER BY tenant_id`).all(status);
  return rows.map(toTenant);
}

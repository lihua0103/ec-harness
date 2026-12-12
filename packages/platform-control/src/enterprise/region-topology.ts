/** ENT-02 区域拓扑：每个 region 声明本地控制、知识、索引、执行与日志/备份边界，
 *  每类数据指定唯一权威写者与可切换的备用节点；跨区域副本必须单独取得权利授予。
 *
 *  三张表都是全局登记（无 org_id、不启用 RLS），书面豁免见 REGION_TOPOLOGY_RLS_EXEMPTION。
 *  权威写者按 (region, data_kind) 唯一：重复登记或非权威节点提交一律拒绝，避免同一权威双写；
 *  切换只认版本 CAS，旧写者在切换后失去提交权。本模块不读系统时钟，now 由调用方给。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError, identifier } from '../registry.js';

/** 三张表的 DDL 原文；CREATE TABLE IF NOT EXISTS，可重放。 */
export const REGION_TOPOLOGY_SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS region_topology(
      region_id TEXT PRIMARY KEY,
      control_boundary TEXT NOT NULL,
      knowledge_boundary TEXT NOT NULL,
      index_boundary TEXT NOT NULL,
      execution_boundary TEXT NOT NULL,
      log_backup_boundary TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('ACTIVE','DEGRADED','OFFLINE')),
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS region_data_authority(
      region_id TEXT NOT NULL,
      data_kind TEXT NOT NULL CHECK(data_kind IN ('CONTROL','KNOWLEDGE','INDEX','EXECUTION','LOG_BACKUP')),
      authority_node TEXT NOT NULL,
      standby_node TEXT NOT NULL,
      version BIGINT NOT NULL,
      switched_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(region_id, data_kind)
    );
    CREATE TABLE IF NOT EXISTS region_replica_grant(
      source_region TEXT NOT NULL,
      target_region TEXT NOT NULL,
      data_kind TEXT NOT NULL CHECK(data_kind IN ('CONTROL','KNOWLEDGE','INDEX','EXECUTION','LOG_BACKUP')),
      granted_by TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('ACTIVE','REVOKED')),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(source_region, target_region, data_kind),
      CHECK(source_region <> target_region)
    );
`;

/** 书面豁免理由：区域拓扑是部署级全局配置，不按租户分行。 */
export const REGION_TOPOLOGY_RLS_EXEMPTION =
  '区域拓扑与权威写者登记，无上级租户维度：全局登记表，不建 org_id、不启用行级安全；访问受发布受众与授权策略约束';

export type RegionStatus = 'ACTIVE' | 'DEGRADED' | 'OFFLINE';
export type RegionDataKind = 'CONTROL' | 'KNOWLEDGE' | 'INDEX' | 'EXECUTION' | 'LOG_BACKUP';
export type ReplicaGrantStatus = 'ACTIVE' | 'REVOKED';

/** 登记一个 region 的本地边界：五类边界各自声明，缺一即拒。 */
export interface RegionTopologyInput {
  regionId: string;
  controlBoundary: string;
  knowledgeBoundary: string;
  indexBoundary: string;
  executionBoundary: string;
  logBackupBoundary: string;
}
/** 区域拓扑的一行：status 由运维按实测健康度改写。 */
export interface RegionTopologyRecord extends RegionTopologyInput { status: RegionStatus; updatedAt: string }
/** 权威写者登记入参：同一 region + data_kind 只能有一个权威节点。 */
export interface RegionAuthorityInput {
  regionId: string;
  dataKind: RegionDataKind;
  authorityNode: string;
  standbyNode: string;
}
/** 权威写者的一行：version 每次切换 +1，switchedAt 记录最近一次切换时刻。 */
export interface RegionAuthorityRecord extends RegionAuthorityInput {
  version: number;
  switchedAt: string | null;
  updatedAt: string;
}
/** 跨区副本授予入参：源区、目标区与数据类别唯一确定一条授予。 */
export interface RegionReplicaGrantInput {
  sourceRegion: string;
  targetRegion: string;
  dataKind: RegionDataKind;
  grantedBy: string;
}
/** 跨区副本授予的一行：撤销后保留记录，便于事后核对。 */
export interface RegionReplicaGrantRecord extends RegionReplicaGrantInput {
  status: ReplicaGrantStatus;
  grantedAt: string;
  updatedAt: string;
}
/** 权威判定结论：admitted=false 时 refusal 给出拒绝码，供写入口拒绝提交。 */
export interface RegionAuthorityOutcome { admitted: boolean; refusal?: string }
/** 跨区副本判定结论：没有 ACTIVE 授予即拒绝。 */
export interface RegionReplicaOutcome { admitted: boolean; refusal?: string }

const TOPOLOGY_COLUMNS = 'region_id,control_boundary,knowledge_boundary,index_boundary,execution_boundary,log_backup_boundary,status,updated_at';
const AUTHORITY_COLUMNS = 'region_id,data_kind,authority_node,standby_node,version,switched_at,updated_at';
const GRANT_COLUMNS = 'source_region,target_region,data_kind,granted_by,granted_at,status,updated_at';

/** 行 → 区域拓扑。 */
function toTopology(row: Record<string, unknown>): RegionTopologyRecord {
  return {
    regionId: String(row.region_id), controlBoundary: String(row.control_boundary),
    knowledgeBoundary: String(row.knowledge_boundary), indexBoundary: String(row.index_boundary),
    executionBoundary: String(row.execution_boundary), logBackupBoundary: String(row.log_backup_boundary),
    status: String(row.status) as RegionStatus, updatedAt: String(row.updated_at),
  };
}
/** 行 → 权威写者；switched_at 可空。 */
function toAuthority(row: Record<string, unknown>): RegionAuthorityRecord {
  return {
    regionId: String(row.region_id), dataKind: String(row.data_kind) as RegionDataKind,
    authorityNode: String(row.authority_node), standbyNode: String(row.standby_node),
    version: Number(row.version), switchedAt: row.switched_at === null ? null : String(row.switched_at),
    updatedAt: String(row.updated_at),
  };
}
/** 行 → 跨区副本授予。 */
function toGrant(row: Record<string, unknown>): RegionReplicaGrantRecord {
  return {
    sourceRegion: String(row.source_region), targetRegion: String(row.target_region),
    dataKind: String(row.data_kind) as RegionDataKind, grantedBy: String(row.granted_by),
    grantedAt: String(row.granted_at), status: String(row.status) as ReplicaGrantStatus,
    updatedAt: String(row.updated_at),
  };
}

/** 建表；副作用：可能建三张表，重复执行无副作用。 */
export function applyRegionTopologySchema(conn: PgConnection): void {
  conn.exec(REGION_TOPOLOGY_SCHEMA_DDL);
}

/** 读区域拓扑；不存在返回 null。 */
export function regionTopologyGet(conn: PgConnection, regionId: string): RegionTopologyRecord | null {
  const row = conn.prepare(`SELECT ${TOPOLOGY_COLUMNS} FROM region_topology WHERE region_id=?`).get(regionId);
  return row === undefined ? null : toTopology(row);
}

/** 读区域拓扑，不存在时抛 REGION_TOPOLOGY_NOT_FOUND。 */
function requireTopology(conn: PgConnection, regionId: string): RegionTopologyRecord {
  const record = regionTopologyGet(conn, regionId);
  if (record === null) throw new PlatformError('REGION_TOPOLOGY_NOT_FOUND', regionId);
  return record;
}

/** 登记区域边界：初始 ACTIVE；已存在则抛 REGION_TOPOLOGY_EXISTS。 */
export function regionTopologyRegister(conn: PgConnection, input: RegionTopologyInput, now: string): RegionTopologyRecord {
  const regionId = identifier(input.regionId);
  const result = conn
    .prepare(
      `INSERT INTO region_topology(${TOPOLOGY_COLUMNS}) VALUES(?,?,?,?,?,?,'ACTIVE',?)
       ON CONFLICT(region_id) DO NOTHING`,
    )
    .run(regionId, input.controlBoundary, input.knowledgeBoundary, input.indexBoundary,
      input.executionBoundary, input.logBackupBoundary, now);
  if (Number(result.changes) !== 1) throw new PlatformError('REGION_TOPOLOGY_EXISTS', regionId);
  return requireTopology(conn, regionId);
}

/** 读权威写者；不存在返回 null。 */
export function regionAuthorityGet(conn: PgConnection, regionId: string, dataKind: RegionDataKind): RegionAuthorityRecord | null {
  const row = conn.prepare(`SELECT ${AUTHORITY_COLUMNS} FROM region_data_authority WHERE region_id=? AND data_kind=?`)
    .get(regionId, dataKind);
  return row === undefined ? null : toAuthority(row);
}

/** 登记权威写者：区域必须已登记，权威与备用不得同名；重复登记抛 REGION_AUTHORITY_CONFLICT。 */
export function regionAuthorityRegister(conn: PgConnection, input: RegionAuthorityInput, now: string): RegionAuthorityRecord {
  requireTopology(conn, input.regionId);
  const authorityNode = identifier(input.authorityNode);
  const standbyNode = identifier(input.standbyNode);
  if (authorityNode === standbyNode) throw new PlatformError('REGION_AUTHORITY_INVALID', `${input.regionId}/${input.dataKind}`);
  const result = conn
    .prepare(
      `INSERT INTO region_data_authority(${AUTHORITY_COLUMNS}) VALUES(?,?,?,?,1,NULL,?)
       ON CONFLICT(region_id, data_kind) DO NOTHING`,
    )
    .run(input.regionId, input.dataKind, authorityNode, standbyNode, now);
  if (Number(result.changes) !== 1) {
    throw new PlatformError('REGION_AUTHORITY_CONFLICT', `${input.regionId}/${input.dataKind}`);
  }
  return regionAuthorityGet(conn, input.regionId, input.dataKind) as RegionAuthorityRecord;
}

/** 权威判定：只有当前权威节点可提交；未登记或非权威一律拒绝，不抛异常。 */
export function regionAuthorityAdmit(
  conn: PgConnection,
  regionId: string,
  dataKind: RegionDataKind,
  writerNode: string,
): RegionAuthorityOutcome {
  const record = regionAuthorityGet(conn, regionId, dataKind);
  if (record === null) return { admitted: false, refusal: 'REGION_AUTHORITY_NOT_FOUND' };
  if (record.authorityNode !== writerNode) return { admitted: false, refusal: 'REGION_AUTHORITY_CONFLICT' };
  return { admitted: true };
}

/** 切换到备用节点：权威与备用互换，version+1；expectedVersion 不符抛 REGION_AUTHORITY_VERSION_CONFLICT。 */
export function regionAuthorityFailover(
  conn: PgConnection,
  regionId: string,
  dataKind: RegionDataKind,
  expectedVersion: number,
  now: string,
): RegionAuthorityRecord {
  const current = regionAuthorityGet(conn, regionId, dataKind);
  if (current === null) throw new PlatformError('REGION_AUTHORITY_NOT_FOUND', `${regionId}/${dataKind}`);
  if (current.version !== expectedVersion) {
    throw new PlatformError('REGION_AUTHORITY_VERSION_CONFLICT', `${regionId}/${dataKind}@${expectedVersion}`);
  }
  const result = conn
    .prepare(
      `UPDATE region_data_authority SET authority_node=?,standby_node=?,version=?,switched_at=?,updated_at=?
       WHERE region_id=? AND data_kind=? AND version=?`,
    )
    .run(current.standbyNode, current.authorityNode, expectedVersion + 1, now, now, regionId, dataKind, expectedVersion);
  if (Number(result.changes) !== 1) {
    throw new PlatformError('REGION_AUTHORITY_VERSION_CONFLICT', `${regionId}/${dataKind}@${expectedVersion}`);
  }
  return regionAuthorityGet(conn, regionId, dataKind) as RegionAuthorityRecord;
}

/** 读跨区副本授予；不存在返回 null。 */
export function regionReplicaGrantGet(
  conn: PgConnection,
  sourceRegion: string,
  targetRegion: string,
  dataKind: RegionDataKind,
): RegionReplicaGrantRecord | null {
  const row = conn.prepare(
    `SELECT ${GRANT_COLUMNS} FROM region_replica_grant WHERE source_region=? AND target_region=? AND data_kind=?`,
  ).get(sourceRegion, targetRegion, dataKind);
  return row === undefined ? null : toGrant(row);
}

/** 授予跨区副本权利：源区/目标区必须已登记且不同；重复授予抛 REGION_REPLICA_GRANT_EXISTS。 */
export function regionReplicaGrant(conn: PgConnection, input: RegionReplicaGrantInput, now: string): RegionReplicaGrantRecord {
  requireTopology(conn, input.sourceRegion);
  requireTopology(conn, input.targetRegion);
  if (input.sourceRegion === input.targetRegion) {
    throw new PlatformError('REGION_REPLICA_GRANT_INVALID', input.sourceRegion);
  }
  const result = conn
    .prepare(
      `INSERT INTO region_replica_grant(${GRANT_COLUMNS}) VALUES(?,?,?,?,?,'ACTIVE',?)
       ON CONFLICT(source_region, target_region, data_kind) DO NOTHING`,
    )
    .run(input.sourceRegion, input.targetRegion, input.dataKind, identifier(input.grantedBy), now, now);
  if (Number(result.changes) !== 1) {
    throw new PlatformError('REGION_REPLICA_GRANT_EXISTS', `${input.sourceRegion}->${input.targetRegion}/${input.dataKind}`);
  }
  return regionReplicaGrantGet(conn, input.sourceRegion, input.targetRegion, input.dataKind) as RegionReplicaGrantRecord;
}

/** 撤销跨区副本权利：把 ACTIVE 授予置 REVOKED 并保留记录；无 ACTIVE 授予抛 REGION_REPLICA_GRANT_NOT_FOUND。 */
export function regionReplicaRevoke(
  conn: PgConnection,
  sourceRegion: string,
  targetRegion: string,
  dataKind: RegionDataKind,
  now: string,
): RegionReplicaGrantRecord {
  const result = conn.prepare(
    `UPDATE region_replica_grant SET status='REVOKED',updated_at=?
     WHERE source_region=? AND target_region=? AND data_kind=? AND status='ACTIVE'`,
  ).run(now, sourceRegion, targetRegion, dataKind);
  if (Number(result.changes) !== 1) {
    throw new PlatformError('REGION_REPLICA_GRANT_NOT_FOUND', `${sourceRegion}->${targetRegion}/${dataKind}`);
  }
  return regionReplicaGrantGet(conn, sourceRegion, targetRegion, dataKind) as RegionReplicaGrantRecord;
}

/** 跨区副本判定：只有 ACTIVE 授予放行；没有授予返回 REGION_REPLICA_RIGHT_MISSING。 */
export function regionReplicaAdmit(
  conn: PgConnection,
  sourceRegion: string,
  targetRegion: string,
  dataKind: RegionDataKind,
): RegionReplicaOutcome {
  const grant = regionReplicaGrantGet(conn, sourceRegion, targetRegion, dataKind);
  if (grant === null || grant.status !== 'ACTIVE') return { admitted: false, refusal: 'REGION_REPLICA_RIGHT_MISSING' };
  return { admitted: true };
}

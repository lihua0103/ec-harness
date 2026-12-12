/** ENT-06 SLO 定义：按服务与数据等级声明 SLI/SLO、采样窗口、错误预算、RPO/RTO 与负责人。
 *  目标可来自部署配置（JSON）或控制库 slo_targets 登记表，两处解析同一形状，避免「面板一个
 *  口径、告警另一个口径」。阈值未获批准（approvedBy 为空）时只报观测值，不得当成生产 SLO
 *  签认，见 sloPanelFacts 的 note。slo_targets 是全局登记表（无 org_id），书面豁免见
 *  SLO_TARGETS_RLS_EXEMPTION。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError, identifier } from '../registry.js';

/** slo_targets 的 DDL 原文；CREATE TABLE IF NOT EXISTS，可重放。 */
export const SLO_TARGETS_SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS slo_targets(
      service_id TEXT NOT NULL,
      data_class TEXT NOT NULL CHECK(data_class IN ('PUBLIC','INTERNAL','CONFIDENTIAL','RESTRICTED')),
      availability_target DOUBLE PRECISION NOT NULL CHECK(availability_target > 0 AND availability_target <= 1),
      latency_p95_ms BIGINT NOT NULL CHECK(latency_p95_ms > 0),
      error_rate_target DOUBLE PRECISION NOT NULL CHECK(error_rate_target >= 0 AND error_rate_target <= 1),
      sampling_window TEXT NOT NULL,
      error_budget TEXT NOT NULL,
      rpo TEXT NOT NULL,
      rto TEXT NOT NULL,
      owner TEXT NOT NULL,
      approved_by TEXT,
      approved_at TEXT,
      version BIGINT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(service_id, data_class)
    );
`;

/** 书面豁免理由：SLO 目标是部署级全局配置，不按租户分行。 */
export const SLO_TARGETS_RLS_EXEMPTION =
  '部署级 SLO 配置，无上级租户维度：全局登记表，不建 org_id、不启用行级安全；访问受发布受众与授权策略约束';

export type SloDataClass = 'PUBLIC' | 'INTERNAL' | 'CONFIDENTIAL' | 'RESTRICTED';

/** 一条 SLO 目标：阈值 + 采样窗口 + 错误预算 + RPO/RTO + 负责人。 */
export interface SloTarget {
  serviceId: string; dataClass: SloDataClass; availabilityTarget: number; latencyP95Ms: number;
  errorRateTarget: number; samplingWindow: string; errorBudget: string; rpo: string; rto: string;
  owner: string; approvedBy: string | null; approvedAt: string | null; version: number;
}
/** 面板用的 SLO 视图：targets=null 表示尚未定义，note 说明口径，绝不冒充达标。 */
export interface SloPanelFacts { targets: SloTarget[] | null; note: string }

const SLO_COLUMNS = 'service_id,data_class,availability_target,latency_p95_ms,error_rate_target,sampling_window,error_budget,rpo,rto,owner,approved_by,approved_at,version';

/** 行 → 目标；DOUBLE PRECISION 可能回读为字符串，统一转数字。 */
function toSloTarget(row: Record<string, unknown>): SloTarget {
  const nullable = (value: unknown): string | null => (value === null ? null : String(value));
  return {
    serviceId: String(row.service_id), dataClass: String(row.data_class) as SloDataClass,
    availabilityTarget: Number(row.availability_target), latencyP95Ms: Number(row.latency_p95_ms),
    errorRateTarget: Number(row.error_rate_target), samplingWindow: String(row.sampling_window),
    errorBudget: String(row.error_budget), rpo: String(row.rpo), rto: String(row.rto),
    owner: String(row.owner), approvedBy: nullable(row.approved_by), approvedAt: nullable(row.approved_at),
    version: Number(row.version),
  };
}

/** 建表；副作用：可能建表，重复执行无副作用。 */
export function applySloTargetsSchema(conn: PgConnection): void {
  conn.exec(SLO_TARGETS_SCHEMA_DDL);
}

/** 从部署配置读 SLO 目标：接受 JSON 字符串或已解析数组；形状不符抛 SLO_TARGETS_INVALID。 */
export function parseSloTargets(value: unknown): SloTarget[] {
  const raw = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(raw)) throw new PlatformError('SLO_TARGETS_INVALID', 'SLO 配置必须是数组');
  return raw.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) throw new PlatformError('SLO_TARGETS_INVALID', '条目必须是对象');
    const item = entry as Record<string, unknown>;
    const availabilityTarget = Number(item.availabilityTarget);
    const latencyP95Ms = Number(item.latencyP95Ms);
    const errorRateTarget = Number(item.errorRateTarget);
    if (!Number.isFinite(availabilityTarget) || availabilityTarget <= 0 || availabilityTarget > 1) {
      throw new PlatformError('SLO_TARGETS_INVALID', 'availabilityTarget 须在 (0,1]');
    }
    if (!Number.isFinite(latencyP95Ms) || latencyP95Ms <= 0) throw new PlatformError('SLO_TARGETS_INVALID', 'latencyP95Ms 须为正数');
    if (!Number.isFinite(errorRateTarget) || errorRateTarget < 0 || errorRateTarget > 1) {
      throw new PlatformError('SLO_TARGETS_INVALID', 'errorRateTarget 须在 [0,1]');
    }
    const text = (key: string): string => {
      const value = item[key];
      if (typeof value !== 'string' || value.trim() === '') throw new PlatformError('SLO_TARGETS_INVALID', key);
      return value;
    };
    return {
      serviceId: identifier(text('serviceId')), dataClass: text('dataClass') as SloDataClass,
      availabilityTarget, latencyP95Ms, errorRateTarget, samplingWindow: text('samplingWindow'),
      errorBudget: text('errorBudget'), rpo: text('rpo'), rto: text('rto'), owner: text('owner'),
      approvedBy: typeof item.approvedBy === 'string' ? item.approvedBy : null,
      approvedAt: typeof item.approvedAt === 'string' ? item.approvedAt : null,
      version: Number(item.version ?? 1),
    };
  });
}

/** 读登记表里的全部 SLO 目标。 */
export function readSloTargets(conn: PgConnection): SloTarget[] {
  return conn.prepare(`SELECT ${SLO_COLUMNS} FROM slo_targets ORDER BY service_id, data_class`).all().map(toSloTarget);
}

/** 写一条 SLO 目标：同 (service_id, data_class) 覆盖写，version 由调用方递增。 */
export function upsertSloTarget(conn: PgConnection, target: SloTarget, now: string): SloTarget {
  conn.prepare(
    `INSERT INTO slo_targets(${SLO_COLUMNS},updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(service_id, data_class) DO UPDATE SET
       availability_target=excluded.availability_target, latency_p95_ms=excluded.latency_p95_ms,
       error_rate_target=excluded.error_rate_target, sampling_window=excluded.sampling_window,
       error_budget=excluded.error_budget, rpo=excluded.rpo, rto=excluded.rto, owner=excluded.owner,
       approved_by=excluded.approved_by, approved_at=excluded.approved_at, version=excluded.version,
       updated_at=excluded.updated_at`,
  ).run(target.serviceId, target.dataClass, target.availabilityTarget, target.latencyP95Ms, target.errorRateTarget,
    target.samplingWindow, target.errorBudget, target.rpo, target.rto, target.owner,
    target.approvedBy, target.approvedAt, target.version, now);
  return toSloTarget(conn.prepare(`SELECT ${SLO_COLUMNS} FROM slo_targets WHERE service_id=? AND data_class=?`)
    .get(target.serviceId, target.dataClass) as Record<string, unknown>);
}

/** 面板口径：无目标时 targets=null 并写明「尚未定义」；有目标时给条数与批准状态，不冒充达标。 */
export function sloPanelFacts(targets: readonly SloTarget[] | null): SloPanelFacts {
  if (targets === null || targets.length === 0) {
    return { targets: null, note: '尚未定义 SLO 目标；本面板展示实测分布（p50/p95/p99），不冒充达标。' };
  }
  const approved = targets.filter((target) => target.approvedBy !== null).length;
  return {
    targets: [...targets],
    note: `已登记 ${targets.length} 条 SLO 目标（其中 ${approved} 条已批准）；本面板仍展示实测分布，不冒充达标。`,
  };
}

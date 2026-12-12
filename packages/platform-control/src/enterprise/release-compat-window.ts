/** ENT-08 兼容窗与分批发布：版本 N 与 N-1 的共存期，以及按技术指标与错误预算判定的逐级扩量。
 *
 *  兼容窗（release_compat_window）声明新旧两版必须共存的区间，窗内冻结引用与在途 Run 必须
 *  兼容，窗过期或撤销后旧版本拒读。分批发布（release_rollout_plan）按 stage 记目标比例与
 *  观察期，判定只认实测指标：越线即暂停，错误预算低于下限即回退，观察期未满不扩量。
 *  两表都是全局发布治理登记（无 org_id），书面豁免见 RELEASE_GOVERNANCE_RLS_EXEMPTION。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError, identifier } from '../registry.js';

/** 两张表的 DDL 原文；CREATE TABLE IF NOT EXISTS，可重放。 */
export const RELEASE_COMPAT_SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS release_compat_window(
      release_id TEXT PRIMARY KEY,
      current_version TEXT NOT NULL,
      previous_version TEXT NOT NULL,
      opens_at TEXT NOT NULL,
      closes_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('OPEN','CLOSED','REVOKED')),
      frozen_refs TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS release_rollout_plan(
      release_id TEXT NOT NULL,
      stage INTEGER NOT NULL,
      target_percent INTEGER NOT NULL CHECK(target_percent > 0 AND target_percent <= 100),
      observation_ms BIGINT NOT NULL CHECK(observation_ms > 0),
      error_budget_floor DOUBLE PRECISION NOT NULL CHECK(error_budget_floor >= 0 AND error_budget_floor <= 1),
      latency_p95_ms BIGINT NOT NULL CHECK(latency_p95_ms > 0),
      error_rate_ceiling DOUBLE PRECISION NOT NULL CHECK(error_rate_ceiling >= 0 AND error_rate_ceiling <= 1),
      state TEXT NOT NULL CHECK(state IN ('PENDING','ACTIVE','PAUSED','ROLLED_BACK','COMPLETED')),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(release_id, stage)
    );
`;

/** 书面豁免理由：发布治理登记是部署级全局配置，不按租户分行。 */
export const RELEASE_GOVERNANCE_RLS_EXEMPTION =
  '发布治理登记（兼容窗/分批计划），无上级租户维度：全局登记表，不建 org_id、不启用行级安全；访问受发布受众与授权策略约束';

export type CompatWindowStatus = 'OPEN' | 'CLOSED' | 'REVOKED';
export type RolloutState = 'PENDING' | 'ACTIVE' | 'PAUSED' | 'ROLLED_BACK' | 'COMPLETED';

/** 一条兼容窗：frozenRefs 是窗内冻结的引用清单（JSON 文本）。 */
export interface CompatWindowRecord {
  releaseId: string; currentVersion: string; previousVersion: string; opensAt: string;
  closesAt: string; status: CompatWindowStatus; frozenRefs: string; updatedAt: string;
}
/** 一条分批发布级：目标比例、观察期与三条回滚阈值。 */
export interface RolloutStageRecord {
  releaseId: string; stage: number; targetPercent: number; observationMs: number;
  errorBudgetFloor: number; latencyP95Ms: number; errorRateCeiling: number;
  state: RolloutState; updatedAt: string;
}
/** 扩量判定入参：实测指标 + 观察期已过时长 + 当前错误预算剩余。 */
export interface RolloutObservation {
  latencyP95Ms: number; errorRate: number; errorBudgetRemaining: number; observedMs: number;
}
/** 扩量判定结论：advance 才可进入下一级；否则 action 说明暂停还是回退及原因码。 */
export interface RolloutDecision { advance: boolean; action: 'ADVANCE' | 'HOLD' | 'PAUSE' | 'ROLLBACK'; refusal?: string }

const WINDOW_COLUMNS = 'release_id,current_version,previous_version,opens_at,closes_at,status,frozen_refs,updated_at';
const STAGE_COLUMNS = 'release_id,stage,target_percent,observation_ms,error_budget_floor,latency_p95_ms,error_rate_ceiling,state,updated_at';

/** 行 → 兼容窗。 */
function toWindow(row: Record<string, unknown>): CompatWindowRecord {
  return {
    releaseId: String(row.release_id), currentVersion: String(row.current_version),
    previousVersion: String(row.previous_version), opensAt: String(row.opens_at),
    closesAt: String(row.closes_at), status: String(row.status) as CompatWindowStatus,
    frozenRefs: String(row.frozen_refs), updatedAt: String(row.updated_at),
  };
}
/** 行 → 分批发布级；stage/BIGINT 与 DOUBLE PRECISION 统一转数字。 */
function toStage(row: Record<string, unknown>): RolloutStageRecord {
  return {
    releaseId: String(row.release_id), stage: Number(row.stage), targetPercent: Number(row.target_percent),
    observationMs: Number(row.observation_ms), errorBudgetFloor: Number(row.error_budget_floor),
    latencyP95Ms: Number(row.latency_p95_ms), errorRateCeiling: Number(row.error_rate_ceiling),
    state: String(row.state) as RolloutState, updatedAt: String(row.updated_at),
  };
}

/** 建表；副作用：可能建两张表，重复执行无副作用。 */
export function applyReleaseCompatSchema(conn: PgConnection): void {
  conn.exec(RELEASE_COMPAT_SCHEMA_DDL);
}

/** 登记兼容窗：初始 OPEN；已存在则抛 RELEASE_COMPAT_WINDOW_EXISTS。 */
export function compatWindowRegister(conn: PgConnection, window: Omit<CompatWindowRecord, 'status' | 'updatedAt'>, now: string): CompatWindowRecord {
  const releaseId = identifier(window.releaseId);
  const result = conn
    .prepare(`INSERT INTO release_compat_window(${WINDOW_COLUMNS}) VALUES(?,?,?,?,?,'OPEN',?,?) ON CONFLICT(release_id) DO NOTHING`)
    .run(releaseId, window.currentVersion, window.previousVersion, window.opensAt, window.closesAt, window.frozenRefs, now);
  if (Number(result.changes) !== 1) throw new PlatformError('RELEASE_COMPAT_WINDOW_EXISTS', releaseId);
  return readCompatWindow(conn, releaseId) as CompatWindowRecord;
}

/** 读兼容窗；不存在返回 null。 */
export function readCompatWindow(conn: PgConnection, releaseId: string): CompatWindowRecord | null {
  const row = conn.prepare(`SELECT ${WINDOW_COLUMNS} FROM release_compat_window WHERE release_id=?`).get(releaseId);
  return row === undefined ? null : toWindow(row);
}

/** 兼容窗判定：OPEN 且 now 落在 [opensAt, closesAt) 内才允许旧版本继续被引用。纯函数。 */
export function compatWindowAllows(window: CompatWindowRecord | null, now: string): boolean {
  return window !== null && window.status === 'OPEN' && window.opensAt <= now && now < window.closesAt;
}

/** 登记一级分批发布计划：初始 PENDING；重复登记抛 RELEASE_ROLLOUT_STAGE_EXISTS。 */
export function rolloutStageRegister(conn: PgConnection, stage: Omit<RolloutStageRecord, 'state' | 'updatedAt'>, now: string): RolloutStageRecord {
  const releaseId = identifier(stage.releaseId);
  const result = conn
    .prepare(`INSERT INTO release_rollout_plan(${STAGE_COLUMNS}) VALUES(?,?,?,?,?,?,?,'PENDING',?) ON CONFLICT(release_id, stage) DO NOTHING`)
    .run(releaseId, stage.stage, stage.targetPercent, stage.observationMs, stage.errorBudgetFloor,
      stage.latencyP95Ms, stage.errorRateCeiling, now);
  if (Number(result.changes) !== 1) throw new PlatformError('RELEASE_ROLLOUT_STAGE_EXISTS', `${releaseId}#${stage.stage}`);
  return readRolloutStage(conn, releaseId, stage.stage) as RolloutStageRecord;
}

/** 读一级分批发布计划；不存在返回 null。 */
export function readRolloutStage(conn: PgConnection, releaseId: string, stage: number): RolloutStageRecord | null {
  const row = conn.prepare(`SELECT ${STAGE_COLUMNS} FROM release_rollout_plan WHERE release_id=? AND stage=?`).get(releaseId, stage);
  return row === undefined ? null : toStage(row);
}

/** 改某一级状态（ACTIVE/PAUSED/ROLLED_BACK/COMPLETED）；该级不存在抛 RELEASE_ROLLOUT_STAGE_NOT_FOUND。 */
export function rolloutStageSetState(conn: PgConnection, releaseId: string, stage: number, state: RolloutState, now: string): RolloutStageRecord {
  if (readRolloutStage(conn, releaseId, stage) === null) {
    throw new PlatformError('RELEASE_ROLLOUT_STAGE_NOT_FOUND', `${releaseId}#${stage}`);
  }
  conn.prepare('UPDATE release_rollout_plan SET state=?,updated_at=? WHERE release_id=? AND stage=?').run(state, now, releaseId, stage);
  return readRolloutStage(conn, releaseId, stage) as RolloutStageRecord;
}

/** 扩量判定：延迟/错误率越线 PAUSE；错误预算低于该级下限 ROLLBACK；观察期未满 HOLD；全过 ADVANCE。纯函数。 */
export function rolloutDecisionOf(stage: RolloutStageRecord, observation: RolloutObservation): RolloutDecision {
  if (observation.errorBudgetRemaining < stage.errorBudgetFloor) {
    return { advance: false, action: 'ROLLBACK', refusal: 'RELEASE_ROLLOUT_ERROR_BUDGET_EXHAUSTED' };
  }
  if (observation.latencyP95Ms > stage.latencyP95Ms) {
    return { advance: false, action: 'PAUSE', refusal: 'RELEASE_ROLLOUT_LATENCY_OVER_TARGET' };
  }
  if (observation.errorRate > stage.errorRateCeiling) {
    return { advance: false, action: 'PAUSE', refusal: 'RELEASE_ROLLOUT_ERROR_RATE_OVER_CEILING' };
  }
  if (observation.observedMs < stage.observationMs) {
    return { advance: false, action: 'HOLD', refusal: 'RELEASE_ROLLOUT_OBSERVATION_PENDING' };
  }
  return { advance: true, action: 'ADVANCE' };
}

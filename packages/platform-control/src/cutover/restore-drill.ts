/** OPS-03：写切换前的恢复演练放行闸——新环境必须先有一条「演练通过」的可核对记录，
 *  才允许把写入切过去；演练结果不再只用来卡回退窗口关闭。
 *  本模块只读写演练登记（restore_drills），不执行演练本身，也不判定演练是否真实：
 *  记录必须带证据引用（evidenceRef），由运维在演练后登记，门禁只认 passed===steps 的记录。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { identifier, PlatformError } from '../registry.js';

/** 一次恢复演练登记：steps 为计划步数，passed 为通过步数，evidenceRef 指向演练证据。 */
export interface RestoreDrillInput {
  drillId: string;
  environment: string;
  executedAt: string;
  steps: number;
  passed: number;
  evidenceRef: string;
}

/** 演练登记的读回形态。 */
export interface RestoreDrillRecord extends RestoreDrillInput {}

const CREATE = `CREATE TABLE IF NOT EXISTS restore_drills(
  drill_id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  executed_at TEXT NOT NULL,
  steps INTEGER NOT NULL,
  passed INTEGER NOT NULL,
  evidence_ref TEXT NOT NULL
)`;

/** 建表（CREATE TABLE IF NOT EXISTS，重复执行无副作用）。 */
export function applyRestoreDrillSchema(db: PgConnection): void {
  db.exec(CREATE);
}

const decode = (row: Record<string, unknown>): RestoreDrillRecord => ({
  drillId: String(row.drill_id),
  environment: String(row.environment),
  executedAt: String(row.executed_at),
  steps: Number(row.steps),
  passed: Number(row.passed),
  evidenceRef: String(row.evidence_ref),
});

/** 登记一条演练记录：形状不合法抛 RESTORE_DRILL_INVALID（零写入）。 */
export function recordRestoreDrill(db: PgConnection, input: RestoreDrillInput): RestoreDrillRecord {
  const fail = (detail: string): never => {
    throw new PlatformError('RESTORE_DRILL_INVALID', detail);
  };
  try {
    identifier(input.drillId);
    identifier(input.environment);
  } catch {
    fail('drillId/environment');
  }
  if (Number.isNaN(Date.parse(input.executedAt))) fail('executedAt');
  if (!Number.isSafeInteger(input.steps) || input.steps < 1) fail('steps');
  if (!Number.isSafeInteger(input.passed) || input.passed < 0 || input.passed > input.steps) fail('passed');
  if (typeof input.evidenceRef !== 'string' || input.evidenceRef.trim() === '') fail('evidenceRef');
  if (!db.migratedControlSchema) applyRestoreDrillSchema(db);
  db.prepare(
    `INSERT INTO restore_drills(drill_id, environment, executed_at, steps, passed, evidence_ref)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(drill_id) DO UPDATE SET environment=excluded.environment, executed_at=excluded.executed_at,
       steps=excluded.steps, passed=excluded.passed, evidence_ref=excluded.evidence_ref`,
  ).run(input.drillId, input.environment, input.executedAt, input.steps, input.passed, input.evidenceRef);
  return input;
}

/** 指定环境下最近一条演练记录（按执行时间倒序，同刻按 drillId 倒序）。 */
export function latestRestoreDrill(db: PgConnection, environment?: string): RestoreDrillRecord | undefined {
  if (!db.migratedControlSchema) applyRestoreDrillSchema(db);
  const row = (environment === undefined
    ? db.prepare('SELECT * FROM restore_drills ORDER BY executed_at DESC, drill_id DESC LIMIT 1').get()
    : db.prepare('SELECT * FROM restore_drills WHERE environment=? ORDER BY executed_at DESC, drill_id DESC LIMIT 1')
      .get(environment)) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : decode(row);
}

/** 写切换放行闸：最近一条演练必须「步数通过齐全」；无记录或不齐全一律拒绝切换。 */
export function requireRestoreDrillPassed(db: PgConnection, environment?: string): RestoreDrillRecord {
  const drill = latestRestoreDrill(db, environment);
  if (drill === undefined) {
    throw new PlatformError(
      'CUTOVER_RESTORE_DRILL_REQUIRED',
      environment === undefined ? 'no drill recorded' : `no drill recorded for ${environment}`,
    );
  }
  if (drill.passed !== drill.steps) {
    throw new PlatformError(
      'CUTOVER_RESTORE_DRILL_REQUIRED',
      `${drill.drillId}: ${drill.passed}/${drill.steps}`,
    );
  }
  return drill;
}

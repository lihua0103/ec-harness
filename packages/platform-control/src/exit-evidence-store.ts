/** 启动退出证据的持久化（exit-evidence-store）：launch_exit_evidence 一张表的读写。
 *  process_tree_exited 是 0/1/NULL 三态（NULL 表示未知），在模块里转 boolean|null。
 *  全部函数收 db 参数，供 PlatformStore 一行委托；不自带事务。 */
import type { PgConnection } from './pg/pg-connection.js';

/** launch_exit_evidence 一行的内存形态；processTreeExited=null 表示进程树是否退出未知。 */
export interface LaunchExitEvidenceRecord {
  launchId: string;
  runId: string;
  /** 退出证据覆盖的范围（如 process-tree / container），由调用方给封闭值。 */
  exitScope: string;
  processTreeExited: boolean | null;
  /** 证据引用（摘要或外部引用）；未采集时为 null。 */
  evidenceRef: string | null;
  observedAt: string;
}

const nullableText = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** 三态列解码：0→false、1→true、NULL→null；其余值视为脏行。 */
function triStateOf(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  if (number === 0) return false;
  if (number === 1) return true;
  throw new Error(`EXIT_EVIDENCE_ROW_INVALID process_tree_exited=${String(value)}`);
}

/** launch_exit_evidence 一行的解码；可空列如实给 null。 */
const decodeRow = (row: Record<string, unknown>): LaunchExitEvidenceRecord => ({
  launchId: String(row.launch_id),
  runId: String(row.run_id),
  exitScope: String(row.exit_scope),
  processTreeExited: triStateOf(row.process_tree_exited),
  evidenceRef: nullableText(row.evidence_ref),
  observedAt: String(row.observed_at),
});

/** 按 launch_id 做 UPSERT，覆盖整条证据；不自带事务。副作用：插入或覆盖一行。 */
export function launchExitEvidencePut(db: PgConnection, record: LaunchExitEvidenceRecord): void {
  db.prepare(
    `INSERT INTO launch_exit_evidence(launch_id,run_id,exit_scope,process_tree_exited,evidence_ref,observed_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(launch_id) DO UPDATE SET run_id=excluded.run_id, exit_scope=excluded.exit_scope,
       process_tree_exited=excluded.process_tree_exited, evidence_ref=excluded.evidence_ref,
       observed_at=excluded.observed_at`,
  ).run(
    record.launchId, record.runId, record.exitScope,
    record.processTreeExited === null ? null : record.processTreeExited ? 1 : 0,
    record.evidenceRef, record.observedAt,
  );
}

/** 按 launch_id 读取一条退出证据；不存在返回 undefined。只读。 */
export function launchExitEvidenceGet(db: PgConnection, launchId: string): LaunchExitEvidenceRecord | undefined {
  const row = db.prepare('SELECT * FROM launch_exit_evidence WHERE launch_id=?').get(launchId);
  return row ? decodeRow(row) : undefined;
}

/** 某 Run 的全部退出证据，按 observed_at、launch_id 升序；没有返回空数组。只读。 */
export function launchExitEvidenceListByRun(db: PgConnection, runId: string): LaunchExitEvidenceRecord[] {
  const rows = db.prepare('SELECT * FROM launch_exit_evidence WHERE run_id=? ORDER BY observed_at, launch_id')
    .all(runId);
  return rows.map((row) => decodeRow(row));
}

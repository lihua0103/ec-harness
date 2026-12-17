/** 接力交接留痕（SCN-05）：跨应用接力每次放行交接都落一行，注册键由登记三元组冻结、不由请求方
 *  自报；读口供「已注册的跑通一次交接」核对。一张表 CREATE TABLE IF NOT EXISTS，重复执行无副作用。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';

/** 一条接力交接留痕：队形、场景、源→目标应用、步骤、注册键与是否接受。 */
export interface RelayHandoffRecord {
  handoffId: string;
  formationId: string;
  scenarioId: string;
  fromAppId: string;
  toAppId: string;
  stepId: string;
  registrationKey: string;
  accepted: boolean;
  note?: string;
  at: string;
}

/** 建表。 */
export function applyRelayHandoffSchema(db: PgConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS relay_handoffs(
    handoff_id TEXT PRIMARY KEY,
    formation_id TEXT NOT NULL,
    scenario_id TEXT NOT NULL,
    from_app_id TEXT NOT NULL,
    to_app_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    registration_key TEXT NOT NULL,
    accepted INTEGER NOT NULL,
    note TEXT,
    at TEXT NOT NULL,
    CHECK(accepted IN (0,1))
  )`);
}

const requireText = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new PlatformError('RELAY_HANDOFF_INVALID', field);
  return value.trim();
};

/** 写一条交接留痕；形状非法抛 RELAY_HANDOFF_INVALID（零写入）。不自带事务。 */
export function relayHandoffInsert(db: PgConnection, record: RelayHandoffRecord): void {
  db.prepare(
    `INSERT INTO relay_handoffs(handoff_id,formation_id,scenario_id,from_app_id,to_app_id,step_id,
       registration_key,accepted,note,at)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    requireText(record.handoffId, 'handoffId'),
    requireText(record.formationId, 'formationId'),
    requireText(record.scenarioId, 'scenarioId'),
    requireText(record.fromAppId, 'fromAppId'),
    requireText(record.toAppId, 'toAppId'),
    requireText(record.stepId, 'stepId'),
    requireText(record.registrationKey, 'registrationKey'),
    record.accepted ? 1 : 0,
    record.note ?? null,
    requireText(record.at, 'at'),
  );
}

/** 读某队的全部交接留痕（按时间升序）；不给 formationId 时读全部。只读。 */
export function relayHandoffsOf(db: PgConnection, formationId?: string): RelayHandoffRecord[] {
  // rowid 在 PG 无对应物：改用 handoff_id 列定序（主键，与插入序等价的确定序列）。
  const rows = formationId === undefined
    ? db.prepare('SELECT * FROM relay_handoffs ORDER BY at ASC, handoff_id ASC').all()
    : db.prepare('SELECT * FROM relay_handoffs WHERE formation_id=? ORDER BY at ASC, handoff_id ASC').all(formationId);
  return rows.map((row) => ({
    handoffId: String(row.handoff_id),
    formationId: String(row.formation_id),
    scenarioId: String(row.scenario_id),
    fromAppId: String(row.from_app_id),
    toAppId: String(row.to_app_id),
    stepId: String(row.step_id),
    registrationKey: String(row.registration_key),
    accepted: Number(row.accepted) === 1,
    ...(row.note === null || row.note === undefined ? {} : { note: String(row.note) }),
    at: String(row.at),
  }));
}

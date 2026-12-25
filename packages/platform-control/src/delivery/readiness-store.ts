/** 完整性分母与就绪条件的持久化（DLV-07）：ready_conditions 与 readiness_observations 两张表的读写。
 *  条件按 (app_id, version) 一行，登记即新版本，旧版本原样保留；观察按 (work_id, item, sequence) 只追加，
 *  sequence 在同一 Work 同一条目内从 1 递增。已迁移连接不再建表。
 *  全部方法收本模块的 db，供服务层一行委托；写方法自带事务，其余只读。 */
import type { PgConnection } from '../pg/pg-connection.js';
import { PlatformError } from '../registry.js';
import {
  READINESS_OBSERVATION_STATES,
  applyReadinessSchema,
  type ReadinessObservationState,
} from './readiness-schema.js';

/** 一条获准例外：条目、原因、批准人与批准时刻。 */
export interface ReadyConditionException {
  item: string;
  reason: string;
  approvedBy: string;
  approvedAt: string;
}

/** ready_conditions 一行的内存形态；required 与 exceptions 已从 JSON 列解码。 */
export interface ReadyConditionRow {
  appId: string;
  version: number;
  required: string[];
  exceptions: ReadyConditionException[];
  registeredBy: string;
  registeredAt: string;
}

/** readiness_observations 一行的内存形态：reason 仅在 UNCOVERED 时有值。 */
export interface ReadinessObservationRow {
  workId: string;
  item: string;
  sequence: number;
  state: ReadinessObservationState;
  reason: string | null;
  actor: string;
  recordedAt: string;
}

/** 待登记的条件：版本与登记人、时刻由存储层补齐。 */
export interface ReadyConditionDraft {
  appId: string;
  required: string[];
  exceptions: ReadyConditionException[];
  registeredBy: string;
  registeredAt: string;
}

/** 待追加的观察：序号由存储层补齐。 */
export interface ReadinessObservationDraft {
  workId: string;
  item: string;
  state: ReadinessObservationState;
  reason: string | null;
  actor: string;
  recordedAt: string;
}

/** 条件与观察的读写口。 */
export interface ReadinessStore {
  /** 登记新版本（当前最大版本加一，从 1 起）并返回写入的行。 */
  registerCondition(draft: ReadyConditionDraft): ReadyConditionRow;
  /** 取某应用某版本的条件；没有返回 null。只读。 */
  conditionAt(appId: string, version: number): ReadyConditionRow | null;
  /** 取某应用最新版本的条件；没有登记返回 null。只读。 */
  latestCondition(appId: string): ReadyConditionRow | null;
  /** 追加一条观察并返回写入的行。 */
  appendObservation(draft: ReadinessObservationDraft): ReadinessObservationRow;
  /** 某 Work 的全部观察，按条目与序号升序；没有返回空数组。只读。 */
  observationsFor(workId: string): ReadinessObservationRow[];
  /** 某 Work 每个条目的最新一条观察，按条目名升序；没有观察的条目不出现在结果里。只读。 */
  latestObservations(workId: string): ReadinessObservationRow[];
}

/** 行内 JSON 列解成数组：形状不对按库侧数据坏了报错，不补默认值。 */
function jsonArrayOf(value: unknown, column: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(value));
  } catch {
    throw new PlatformError('READINESS_ROW_INVALID', column);
  }
  if (!Array.isArray(parsed)) throw new PlatformError('READINESS_ROW_INVALID', column);
  return parsed;
}

/** required_json 的解码：只收字符串项，非字符串按库侧数据坏了报错。 */
function requiredOf(value: unknown): string[] {
  return jsonArrayOf(value, 'required_json').map((item) => {
    if (typeof item !== 'string') throw new PlatformError('READINESS_ROW_INVALID', 'required_json');
    return item;
  });
}

/** exceptions_json 的解码：逐项按四个字段取，缺字段按库侧数据坏了报错。 */
function exceptionsOf(value: unknown): ReadyConditionException[] {
  return jsonArrayOf(value, 'exceptions_json').map((entry) => {
    const source = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    const { item, reason, approvedBy, approvedAt } = source;
    if (typeof item !== 'string' || typeof reason !== 'string') {
      throw new PlatformError('READINESS_ROW_INVALID', 'exceptions_json');
    }
    if (typeof approvedBy !== 'string' || typeof approvedAt !== 'string') {
      throw new PlatformError('READINESS_ROW_INVALID', 'exceptions_json');
    }
    return { item, reason, approvedBy, approvedAt };
  });
}

/** 观察状态的收敛：越界值按库侧数据坏了报错，不悄悄带出去。 */
function stateOf(value: unknown): ReadinessObservationState {
  const text = String(value);
  const hit = READINESS_OBSERVATION_STATES.find((item) => item === text);
  if (hit === undefined) throw new PlatformError('READINESS_ROW_INVALID', `state=${text}`);
  return hit;
}

/** 条件一行的解码。 */
const decodeConditionRow = (row: Record<string, unknown>): ReadyConditionRow => ({
  appId: String(row.app_id),
  version: Number(row.version),
  required: requiredOf(row.required_json),
  exceptions: exceptionsOf(row.exceptions_json),
  registeredBy: String(row.registered_by),
  registeredAt: String(row.registered_at),
});

/** 观察一行的解码；reason 为空时给 null。 */
const decodeObservationRow = (row: Record<string, unknown>): ReadinessObservationRow => ({
  workId: String(row.work_id),
  item: String(row.item),
  sequence: Number(row.sequence),
  state: stateOf(row.state),
  reason: row.reason === null ? null : String(row.reason),
  actor: String(row.actor),
  recordedAt: String(row.recorded_at),
});

/** 某应用的下一个版本号：当前最大值加一，没有登记从 1 起。只读。 */
function nextVersion(db: PgConnection, appId: string): number {
  const row = db.prepare('SELECT COALESCE(MAX(version),0)+1 AS next FROM ready_conditions WHERE app_id=?')
    .get(appId);
  return Number(row?.next ?? 1);
}

/** 某 Work 某条目的下一个序号：当前最大值加一，没有观察从 1 起。只读。 */
function nextSequence(db: PgConnection, workId: string, item: string): number {
  const row = db.prepare(
    'SELECT COALESCE(MAX(sequence),0)+1 AS next FROM readiness_observations WHERE work_id=? AND item=?',
  ).get(workId, item);
  return Number(row?.next ?? 1);
}

/** 追加一个新版本条件：事务内取下一个版本号并插入，返回写入的行。
 *  副作用：至多插入一行。 */
function insertCondition(db: PgConnection, draft: ReadyConditionDraft): ReadyConditionRow {
  db.exec('BEGIN IMMEDIATE');
  let version = 0;
  try {
    version = nextVersion(db, draft.appId);
    db.prepare(
      `INSERT INTO ready_conditions(app_id,version,required_json,exceptions_json,registered_by,registered_at)
       VALUES(?,?,?,?,?,?)`,
    ).run(
      draft.appId, version, JSON.stringify(draft.required), JSON.stringify(draft.exceptions),
      draft.registeredBy, draft.registeredAt,
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return {
    appId: draft.appId,
    version,
    required: draft.required,
    exceptions: draft.exceptions,
    registeredBy: draft.registeredBy,
    registeredAt: draft.registeredAt,
  };
}

/** 观察原因的守门：UNCOVERED 必须有非空白原因，缺了按入参非法拒绝，不落库。 */
function requireReasonOf(draft: ReadinessObservationDraft): void {
  if (draft.state !== 'UNCOVERED') return;
  if (draft.reason === null || draft.reason.trim() === '') {
    throw new PlatformError('READINESS_REASON_REQUIRED', 'reason');
  }
}

/** 追加一条观察：取下一个序号并插入，返回写入的行。
 *  取号与插入在同一事务内；UNCOVERED 缺原因直接拒绝。副作用：插入一行。 */
function insertObservation(db: PgConnection, draft: ReadinessObservationDraft): ReadinessObservationRow {
  requireReasonOf(draft);
  db.exec('BEGIN IMMEDIATE');
  let sequence = 0;
  try {
    sequence = nextSequence(db, draft.workId, draft.item);
    db.prepare(
      `INSERT INTO readiness_observations(work_id,item,sequence,state,reason,actor,recorded_at)
       VALUES(?,?,?,?,?,?,?)`,
    ).run(draft.workId, draft.item, sequence, draft.state, draft.reason, draft.actor, draft.recordedAt);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { ...draft, sequence };
}

/** 某 Work 每个条目的最新一条观察：子查询取每个条目的最大序号再回连。只读。 */
function selectLatestObservations(db: PgConnection, workId: string): ReadinessObservationRow[] {
  const rows = db.prepare(
    `SELECT o.* FROM readiness_observations o
       JOIN (SELECT item, MAX(sequence) AS sequence FROM readiness_observations WHERE work_id=? GROUP BY item) m
         ON o.item=m.item AND o.sequence=m.sequence
      WHERE o.work_id=?
      ORDER BY o.item`,
  ).all(workId, workId);
  return rows.map((row) => decodeObservationRow(row));
}

/** DEV-01：某应用全部 Work 行的去重项目归属（项目域不由请求提交，一律从 Work 行反查）；
 *  含归档 Work——条件按应用登记，读域不因 Work 归档消失。没有 Work 返回空数组。只读。 */
export function workProjectsByApp(db: PgConnection, appId: string): string[] {
  const rows = db
    .prepare('SELECT DISTINCT project_id FROM works WHERE app_id=? AND project_id IS NOT NULL ORDER BY project_id')
    .all(appId) as Array<Record<string, unknown>>;
  return rows.map((row) => String(row.project_id));
}

/** 只有独立夹具需要建表，已迁移控制库直接读写。 */
export function openReadinessStore(db: PgConnection): ReadinessStore {
  if (!db.migratedControlSchema) applyReadinessSchema(db);

  return {
    registerCondition: (draft) => insertCondition(db, draft),

    conditionAt(appId, version) {
      const row = db.prepare('SELECT * FROM ready_conditions WHERE app_id=? AND version=?').get(appId, version);
      return row === undefined ? null : decodeConditionRow(row);
    },

    latestCondition(appId) {
      const row = db.prepare('SELECT * FROM ready_conditions WHERE app_id=? ORDER BY version DESC LIMIT 1')
        .get(appId);
      return row === undefined ? null : decodeConditionRow(row);
    },

    appendObservation: (draft) => insertObservation(db, draft),

    observationsFor(workId) {
      const rows = db.prepare(
        'SELECT * FROM readiness_observations WHERE work_id=? ORDER BY item, sequence',
      ).all(workId);
      return rows.map((row) => decodeObservationRow(row));
    },

    latestObservations: (workId) => selectLatestObservations(db, workId),
  };
}

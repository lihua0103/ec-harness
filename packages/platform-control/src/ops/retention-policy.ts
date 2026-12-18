/** OPS-05 对象保留与恢复策略：控制记录、会话、输入、代码、成果五类对象各有成文的保留期限
 *  与恢复路径。策略落在 retention_policies（object_class 为主键），seed 幂等覆盖；到期统计只
 *  按类计数、不删除任何对象（删除与抽样恢复由运维按恢复路径执行）。
 *
 *  期限为默认值，可按监管要求调整：控制记录与成果按 7 年（2555 天）留档，会话 1 年，
 *  输入 2 年，代码（应用发布）3 年。恢复路径是演练与抽样恢复的操作口径，不是自动化流程。
 *  SQLite 与 PG 共用同一段 DDL：CREATE TABLE IF NOT EXISTS，可重放。 */
import { PlatformError } from '../registry.js';

/** 五类对象，顺序即报告与策略列表的固定顺序。 */
export const RETENTION_OBJECT_CLASSES = ['control_record', 'session', 'input', 'code', 'artifact'] as const;
export type RetentionObjectClass = (typeof RETENTION_OBJECT_CLASSES)[number];

/** 保留策略的一行；legalBasis 可空，表示尚未写明监管依据。 */
export interface RetentionPolicy {
  objectClass: RetentionObjectClass;
  retentionDays: number;
  restorePath: string;
  legalBasis: string | null;
  updatedAt: string;
}

/** 默认策略：retentionDays 与恢复路径成对给出，legalBasis 缺省为 null。 */
export interface RetentionDefault {
  retentionDays: number;
  restorePath: string;
  legalBasis: string | null;
}

/** 五类对象的默认保留期限与恢复路径；期限可按监管要求调整，调整后由 seed 覆盖写。 */
export const RETENTION_DEFAULTS: Readonly<Record<RetentionObjectClass, RetentionDefault>> = {
  control_record: {
    retentionDays: 2555,
    restorePath: '备份演练 + 按类抽样恢复：从控制面备份重放审计事件，抽样核对 sequence 连续',
    legalBasis: null,
  },
  session: {
    retentionDays: 365,
    restorePath: '备份演练 + 按会话键抽样恢复：从控制面备份恢复会话绑定，抽样核对 work/domain/session 三元组',
    legalBasis: null,
  },
  input: {
    retentionDays: 730,
    restorePath: '备份演练 + 按 run/提交序号抽样恢复：恢复输入提交并核对内容摘要',
    legalBasis: null,
  },
  code: {
    retentionDays: 1095,
    restorePath: '发布备份 + 按 app/version 抽样重放：恢复发布记录与发布摘要，核对 release_digest',
    legalBasis: null,
  },
  artifact: {
    retentionDays: 2555,
    restorePath: '产物封存备份 + 按 run/name 抽样校验恢复：恢复封存产物并重算摘要',
    legalBasis: null,
  },
};

/** 每类对象到期计数的来源表与时间列；只读计数，不删除。 */
export const RETENTION_SOURCES: Readonly<Record<RetentionObjectClass, { table: string; timestampColumn: string }>> = {
  control_record: { table: 'audit_events', timestampColumn: 'created_at' },
  session: { table: 'work_session_bindings', timestampColumn: 'created_at' },
  input: { table: 'run_inputs', timestampColumn: 'created_at' },
  code: { table: 'app_releases', timestampColumn: 'created_at' },
  artifact: { table: 'run_artifacts', timestampColumn: 'created_at' },
};

/** 建表 DDL 原文；SQLite 与 PG 同文，CREATE TABLE IF NOT EXISTS 可重放。 */
export const RETENTION_SCHEMA_DDL = `
    CREATE TABLE IF NOT EXISTS retention_policies(
      object_class TEXT PRIMARY KEY CHECK(object_class IN ('control_record','session','input','code','artifact')),
      retention_days INTEGER NOT NULL CHECK(retention_days > 0),
      restore_path TEXT NOT NULL,
      legal_basis TEXT,
      updated_at TEXT NOT NULL
    );
`;

/** 策略读写只需 prepare/exec；PgConnection 即满足该形状。 */
export interface RetentionStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

export interface RetentionStore {
  readonly migratedControlSchema?: boolean;
  exec(sql: string): void;
  prepare(sql: string): RetentionStatement;
}

/** 建表；重复执行无副作用。 */
export function applyRetentionPolicySchema(store: RetentionStore): void {
  store.exec(RETENTION_SCHEMA_DDL);
}

/** 取一类的默认策略；未知类别抛 RETENTION_CLASS_UNKNOWN。 */
export function retentionDefaultsFor(objectClass: string): RetentionDefault {
  const defaults = (RETENTION_DEFAULTS as Record<string, RetentionDefault | undefined>)[objectClass];
  if (defaults === undefined) throw new PlatformError('RETENTION_CLASS_UNKNOWN', objectClass);
  return defaults;
}

const POLICY_COLUMNS = 'object_class,retention_days,restore_path,legal_basis,updated_at';

/** 行 → 策略；legal_basis 可空，retention_days 统一转数字。 */
function toPolicy(row: Record<string, unknown>): RetentionPolicy {
  return {
    objectClass: String(row.object_class) as RetentionObjectClass,
    retentionDays: Number(row.retention_days),
    restorePath: String(row.restore_path),
    legalBasis: row.legal_basis === null || row.legal_basis === undefined ? null : String(row.legal_basis),
    updatedAt: String(row.updated_at),
  };
}

/** 幂等写入五类默认策略：同 object_class 覆盖写，重复 seed 仍是五行。 */
export function seedRetentionPolicies(store: RetentionStore, now: string = new Date().toISOString()): void {
  if (!store.migratedControlSchema) applyRetentionPolicySchema(store);
  const statement = store.prepare(
    `INSERT INTO retention_policies(${POLICY_COLUMNS}) VALUES(?,?,?,?,?)
     ON CONFLICT(object_class) DO UPDATE SET retention_days=excluded.retention_days,
       restore_path=excluded.restore_path, legal_basis=excluded.legal_basis, updated_at=excluded.updated_at`,
  );
  for (const objectClass of RETENTION_OBJECT_CLASSES) {
    const defaults = RETENTION_DEFAULTS[objectClass];
    statement.run(objectClass, defaults.retentionDays, defaults.restorePath, defaults.legalBasis, now);
  }
}

/** 读全部策略，按五类固定顺序返回；库里缺某类时不补行。 */
export function listRetentionPolicies(store: RetentionStore): RetentionPolicy[] {
  if (!store.migratedControlSchema) applyRetentionPolicySchema(store);
  const rows = store.prepare(`SELECT ${POLICY_COLUMNS} FROM retention_policies`).all();
  const byClass = new Map(rows.map((row) => [String(row.object_class), toPolicy(row)]));
  return RETENTION_OBJECT_CLASSES.flatMap((objectClass) => {
    const policy = byClass.get(objectClass);
    return policy === undefined ? [] : [policy];
  });
}

/** 一类对象的到期统计：cutoff 之前的对象计为到期；只计数，不删除。 */
export interface RetentionEvaluation {
  objectClass: RetentionObjectClass;
  retentionDays: number;
  cutoff: string;
  expiredCount: number;
}

const DAY_MS = 86_400_000;

/** 按类统计到期数量；now 必须是可解析的时间串。只读，不删除任何对象。 */
export function evaluateRetention(store: RetentionStore, now: string): RetentionEvaluation[] {
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) throw new PlatformError('RETENTION_NOW_INVALID', now);
  return listRetentionPolicies(store).map((policy) => {
    const cutoff = new Date(nowMs - policy.retentionDays * DAY_MS).toISOString();
    const source = RETENTION_SOURCES[policy.objectClass];
    const row = store.prepare(
      `SELECT COUNT(*) AS expired_count FROM ${source.table} WHERE ${source.timestampColumn} < ?`,
    ).get(cutoff);
    return {
      objectClass: policy.objectClass,
      retentionDays: policy.retentionDays,
      cutoff,
      expiredCount: Number(row?.expired_count ?? 0),
    };
  });
}

/** 调整一类对象保留策略的输入：期限、恢复路径与（可空）监管依据。 */
export interface RetentionPolicyUpdate {
  objectClass: string;
  retentionDays: number;
  restorePath: string;
  legalBasis?: string | null;
}

/** 校验形状：期限为正整数、恢复路径非空；不合法抛 RETENTION_UPDATE_INVALID（零写入）。 */
function assertUpdate(input: RetentionPolicyUpdate): RetentionObjectClass {
  const objectClass = RETENTION_OBJECT_CLASSES.find((item) => item === input.objectClass);
  if (objectClass === undefined) throw new PlatformError('RETENTION_CLASS_UNKNOWN', String(input.objectClass));
  if (!Number.isSafeInteger(input.retentionDays) || input.retentionDays < 1) {
    throw new PlatformError('RETENTION_UPDATE_INVALID', 'retentionDays');
  }
  if (typeof input.restorePath !== 'string' || input.restorePath.trim() === '') {
    throw new PlatformError('RETENTION_UPDATE_INVALID', 'restorePath');
  }
  if (input.legalBasis !== undefined && input.legalBasis !== null && typeof input.legalBasis !== 'string') {
    throw new PlatformError('RETENTION_UPDATE_INVALID', 'legalBasis');
  }
  return objectClass;
}

/** 按类覆盖写一条保留策略（不改其它类别）；返回写后读回的行。副作用：UPSERT 一行。 */
export function updateRetentionPolicy(
  store: RetentionStore,
  input: RetentionPolicyUpdate,
  now: string = new Date().toISOString(),
): RetentionPolicy {
  const objectClass = assertUpdate(input);
  if (Number.isNaN(Date.parse(now))) throw new PlatformError('RETENTION_NOW_INVALID', now);
  if (!store.migratedControlSchema) applyRetentionPolicySchema(store);
  store.prepare(
    `INSERT INTO retention_policies(${POLICY_COLUMNS}) VALUES(?,?,?,?,?)
     ON CONFLICT(object_class) DO UPDATE SET retention_days=excluded.retention_days,
       restore_path=excluded.restore_path, legal_basis=excluded.legal_basis, updated_at=excluded.updated_at`,
  ).run(objectClass, input.retentionDays, input.restorePath, input.legalBasis ?? null, now);
  const row = store.prepare(`SELECT ${POLICY_COLUMNS} FROM retention_policies WHERE object_class=?`).get(objectClass);
  if (row === undefined) throw new PlatformError('RETENTION_UPDATE_INVALID', objectClass);
  return toPolicy(row);
}

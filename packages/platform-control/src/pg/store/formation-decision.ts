/** PostgreSQL 版队形（formations / formation_steps / formation_step_attempts / formation_handoffs）
 *  与决策（decision_packages / decision_policies / decision_audit）读写：SQL 文本与 SQLite 版
 *  （formation-store.ts / formation-attempt-store.ts / decision-store.ts / decision-package-store.ts）
 *  同口径，差异集中在：
 *  - `PRAGMA table_info(x)` → `information_schema.columns`（沿用「按库内已有列裁剪」的写法）；
 *  - `INSERT OR IGNORE` 在本批方法里没有出现；`lastInsertRowid` → `RETURNING sequence`；
 *  - `scenario_id IS ?`（SQLite 的 NULL 安全比较）→ `IS NOT DISTINCT FROM ?`；
 *  - `json_valid` / `json_each` → `pg_input_is_valid(...,'jsonb')` / `jsonb_array_elements_text`；
 *  - SQLite 升序把 NULL 排在最前，PG 默认排在最后，`valid_until` 排序显式加 `NULLS FIRST`；
 *  - BIGINT 列经 pg 驱动回读为字符串，解码处统一 Number()。
 *  全部函数收 conn 参数；多语句方法不自带事务（与 SQLite 版一致）。 */
import { parseDecisionPolicy, type DecisionPolicy } from '@ec-clinical/platform-runtime';
import type { PgConnection, PgRow } from '../pg-connection.js';
import { PlatformError } from '../../registry.js';
import type {
  FormationHandoffRecord, FormationRecord, FormationSnapshot, FormationStepPatch,
  FormationStepRecord, FormationStepState,
} from '../../formation-store.js';
import type { FormationAttemptOutcome, FormationStepAttemptRecord } from '../../formation-attempt-store.js';
import type { DecisionAuditRecord, DecisionPolicyRecord, DecisionPolicyScope } from '../../decision-store.js';
import type {
  DecisionPackagePage, DecisionPackageQuery, DecisionPackageRecord, DecisionPackageStatus,
} from '../../decision-package-store.js';

// ── 解码：与 SQLite 版逐字段同口径（行来自 pg 驱动，BIGINT 为字符串）──────────────────

const STEP_STATES: readonly FormationStepState[] = [
  'PENDING', 'RUNNING', 'UNKNOWN', 'DONE', 'FAILED', 'CANCELLED', 'SKIPPED', 'DEGRADED',
];

const ATTEMPT_OUTCOMES: readonly FormationAttemptOutcome[] = ['DONE', 'FAILED', 'UNKNOWN', 'CANCELLED'];

const PACKAGE_STATUSES: readonly DecisionPackageStatus[] = [
  'PENDING', 'ESCALATED', 'DECIDED', 'EXPIRED', 'WITHDRAWN',
];

const POLICY_SCOPES: readonly DecisionPolicyScope[] = ['global', 'scenario'];
const POLICY_STATUSES: readonly DecisionPolicyRecord['status'][] = ['active', 'retired'];

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  const text = String(value);
  const hit = allowed.find((item) => item === text);
  if (hit === undefined) throw new Error(`ROW_INVALID ${field}=${text}`);
  return hit;
}

const stepStateOf = (value: unknown): FormationStepState => oneOf(value, STEP_STATES, 'state');

const attemptOutcomeOf = (value: unknown): FormationAttemptOutcome | null => {
  if (value === null || value === undefined) return null;
  return oneOf(value, ATTEMPT_OUTCOMES, 'outcome');
};

const packageStatusOf = (value: unknown): DecisionPackageStatus => {
  const text = String(value);
  const hit = PACKAGE_STATUSES.find((item) => item === text);
  if (hit === undefined) throw new PlatformError('DECISION_PACKAGE_DOCUMENT_INVALID', `status=${text}`);
  return hit;
};

const nullableText = (value: unknown): string | null =>
  (value === null || value === undefined ? null : String(value));

const decodeDependencies = (value: unknown): string[] => {
  const parsed: unknown = JSON.parse(String(value));
  if (!Array.isArray(parsed)) throw new Error('FORMATION_ROW_INVALID depends_on');
  return parsed.map((item) => String(item));
};

const decodeJsonArrayColumn = (column: string, value: unknown): string => {
  const text = String(value);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PlatformError('FORMATION_ROW_INVALID', column);
  }
  if (!Array.isArray(parsed)) throw new PlatformError('FORMATION_ROW_INVALID', column);
  return text;
};

const decodeFormationRow = (row: PgRow): FormationRecord => ({
  formationId: String(row.formation_id),
  workId: String(row.work_id),
  runId: String(row.run_id),
  scenarioId: String(row.scenario_id),
  formationKind: String(row.formation_kind),
  planRevision: Number(row.plan_revision),
  state: String(row.state),
  planId: String(row.plan_id),
  planVersion: Number(row.plan_version),
  maxConcurrency: Number(row.max_concurrency),
  degradable: String(row.degradable),
  degradations: decodeJsonArrayColumn('degradations', row.degradations),
  resolutions: decodeJsonArrayColumn('resolutions', row.resolutions),
  cancelRequested: Number(row.cancel_requested),
  initiatedBy: row.initiated_by === null || row.initiated_by === undefined ? '' : String(row.initiated_by),
  initiatorKind: row.initiator_kind === 'service' ? 'service' : 'operator',
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const decodeStepRow = (row: PgRow): FormationStepRecord => ({
  formationId: String(row.formation_id),
  stepId: String(row.step_id),
  roleId: String(row.role_id),
  kind: String(row.kind),
  dependsOn: decodeDependencies(row.depends_on),
  position: Number(row.position),
  state: stepStateOf(row.state),
  ...(row.active_run_id !== null && row.active_run_id !== undefined ? { activeRunId: String(row.active_run_id) } : {}),
  attempts: Number(row.attempts),
  ...(row.output_revision !== null && row.output_revision !== undefined ? { outputRevision: String(row.output_revision) } : {}),
  ...(row.input_revision !== null && row.input_revision !== undefined ? { inputRevision: String(row.input_revision) } : {}),
  ...(row.degraded_to !== null && row.degraded_to !== undefined ? { degradedTo: String(row.degraded_to) } : {}),
  ...(row.escalation_level !== null && row.escalation_level !== undefined ? { escalationLevel: String(row.escalation_level) } : {}),
  updatedAt: String(row.updated_at),
});

const decodeAttemptRow = (row: PgRow): FormationStepAttemptRecord => ({
  formationId: String(row.formation_id),
  stepId: String(row.step_id),
  attempt: Number(row.attempt),
  runId: String(row.run_id),
  outcome: attemptOutcomeOf(row.outcome),
  claimedAt: String(row.claimed_at),
  settledAt: nullableText(row.settled_at),
});

const decodePackageRow = (row: PgRow): DecisionPackageRecord => ({
  packageId: String(row.package_id),
  runId: String(row.run_id),
  workId: row.work_id === null || row.work_id === undefined ? null : String(row.work_id),
  scenarioId: String(row.scenario_id),
  subject: String(row.subject),
  status: packageStatusOf(row.status),
  level: Number(row.level),
  validUntil: row.valid_until === null || row.valid_until === undefined ? null : String(row.valid_until),
  document: String(row.document),
  createdAt: String(row.created_at),
  updatedAt: String(row.updated_at),
});

const decodePolicyRow = (row: PgRow): DecisionPolicyRecord => ({
  policyId: String(row.policy_id),
  scope: oneOf(row.scope, POLICY_SCOPES, 'scope'),
  ...(row.scenario_id !== null && row.scenario_id !== undefined ? { scenarioId: String(row.scenario_id) } : {}),
  version: Number(row.version),
  status: oneOf(row.status, POLICY_STATUSES, 'status'),
  document: String(row.document),
  createdBy: String(row.created_by),
  createdAt: String(row.created_at),
});

const decodeAuditRow = (row: PgRow): DecisionAuditRecord => ({
  ...(row.run_id !== null && row.run_id !== undefined ? { runId: String(row.run_id) } : {}),
  ...(row.work_id !== null && row.work_id !== undefined ? { workId: String(row.work_id) } : {}),
  action: String(row.action),
  ...(row.scenario_id !== null && row.scenario_id !== undefined ? { scenarioId: String(row.scenario_id) } : {}),
  ...(row.role_id !== null && row.role_id !== undefined ? { roleId: String(row.role_id) } : {}),
  autonomyLevel: String(row.autonomy_level),
  rejected: Number(row.rejected) === 1,
  ...(row.reason !== null && row.reason !== undefined ? { reason: String(row.reason) } : {}),
  basis: String(row.basis),
  ...(row.policy_version !== null && row.policy_version !== undefined ? { policyVersion: Number(row.policy_version) } : {}),
  ...(row.correlation_id !== null && row.correlation_id !== undefined ? { correlationId: String(row.correlation_id) } : {}),
  createdAt: String(row.created_at),
});

// ── 队形：formations / formation_steps / formation_handoffs ─────────────────────────

/** 库内某表的现有列（按 ordinal_position），替代 SQLite 的 PRAGMA table_info。 */
const tableColumns = (conn: PgConnection, table: string): string[] => {
  const rows = conn
    .prepare(
      'SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=? ORDER BY ordinal_position',
    )
    .all(table);
  return rows.map((row) => String(row.column_name));
};

const STEP_PATCH_COLUMNS: ReadonlyArray<{
  column: string;
  key: 'state' | 'activeRunId' | 'outputRevision' | 'inputRevision' | 'degradedTo' | 'escalationLevel' | 'attempts';
}> = [
  { column: 'state', key: 'state' },
  { column: 'active_run_id', key: 'activeRunId' },
  { column: 'output_revision', key: 'outputRevision' },
  { column: 'input_revision', key: 'inputRevision' },
  { column: 'degraded_to', key: 'degradedTo' },
  { column: 'escalation_level', key: 'escalationLevel' },
  { column: 'attempts', key: 'attempts' },
];

/** 插入队形与其全部步骤；按库内已有列裁剪（与 SQLite 版同口径）。不自带事务。 */
export function formationInsert(
  conn: PgConnection,
  formation: FormationRecord,
  steps: readonly FormationStepRecord[],
): void {
  const present = new Set(tableColumns(conn, 'formations'));
  const stepColumns = new Set(tableColumns(conn, 'formation_steps'));
  const values = ([
    ['formation_id', formation.formationId],
    ['work_id', formation.workId],
    ['run_id', formation.runId],
    ['scenario_id', formation.scenarioId],
    ['formation_kind', formation.formationKind],
    ['plan_revision', formation.planRevision],
    ['state', formation.state],
    ['created_at', formation.createdAt],
    ['updated_at', formation.updatedAt],
    ['plan_id', formation.planId],
    ['plan_version', formation.planVersion],
    ['max_concurrency', formation.maxConcurrency],
    ['degradable', formation.degradable],
    ['degradations', formation.degradations],
    ['resolutions', formation.resolutions],
    ['cancel_requested', formation.cancelRequested],
    ['initiated_by', formation.initiatedBy ?? null],
    ['initiator_kind', formation.initiatorKind ?? 'operator'],
  ] as Array<[string, string | number | null]>).filter(([column]) => present.has(column));
  conn.prepare(
    `INSERT INTO formations(${values.map(([column]) => column).join(',')}) VALUES(${values.map(() => '?').join(',')})`,
  ).run(...values.map(([, value]) => value));
  for (const step of steps) {
    const stepValues: Array<[string, string | number | null]> = [
      ['formation_id', step.formationId],
      ['step_id', step.stepId],
      ['role_id', step.roleId],
      ['kind', step.kind],
      ['depends_on', JSON.stringify(step.dependsOn)],
      ['position', step.position],
      ['state', step.state],
      ['active_run_id', step.activeRunId ?? null],
      ['attempts', step.attempts],
      ['output_revision', step.outputRevision ?? null],
      ['input_revision', step.inputRevision ?? null],
      ['degraded_to', step.degradedTo ?? null],
      ['escalation_level', step.escalationLevel ?? null],
      ['updated_at', step.updatedAt],
    ];
    const kept = stepValues.filter(([column]) => stepColumns.has(column));
    conn.prepare(
      `INSERT INTO formation_steps(${kept.map(([column]) => column).join(',')}) VALUES(${kept.map(() => '?').join(',')})`,
    ).run(...kept.map(([, value]) => value));
  }
}

/** 某队形的全部步骤，按 position、step_id 升序；没有返回空数组。只读。 */
export function formationStepsList(conn: PgConnection, formationId: string): FormationStepRecord[] {
  const rows = conn
    .prepare('SELECT * FROM formation_steps WHERE formation_id=? ORDER BY position, step_id')
    .all(formationId);
  return rows.map((row) => decodeStepRow(row));
}

/** 读取队形与全部步骤；队形不存在返回 undefined。只读。 */
export function formationGet(conn: PgConnection, formationId: string): FormationSnapshot | undefined {
  const row = conn.prepare('SELECT * FROM formations WHERE formation_id=?').get(formationId);
  if (!row) return undefined;
  return { formation: decodeFormationRow(row), steps: formationStepsList(conn, formationId) };
}

/** 某 Work 的最新一个队形；没有返回 undefined。只读。 */
export function formationLatestByWork(conn: PgConnection, workId: string): FormationSnapshot | undefined {
  const row = conn
    .prepare('SELECT * FROM formations WHERE work_id=? ORDER BY created_at DESC, formation_id DESC LIMIT 1')
    .get(workId);
  if (!row) return undefined;
  return { formation: decodeFormationRow(row), steps: formationStepsList(conn, String(row.formation_id)) };
}

/** 仍有至少一步处于非终态的队形，按创建时间升序。只读。 */
export function formationListActive(conn: PgConnection): FormationSnapshot[] {
  const rows = conn
    .prepare(
      `SELECT * FROM formations WHERE formation_id IN (
         SELECT formation_id FROM formation_steps WHERE state IN ('PENDING','RUNNING','UNKNOWN')
       ) ORDER BY created_at, formation_id`,
    )
    .all();
  return rows.map((row) => ({
    formation: decodeFormationRow(row),
    steps: formationStepsList(conn, String(row.formation_id)),
  }));
}

/** 更新步骤的可达字段；返回是否命中一行。不自带事务。 */
export function formationStepUpdate(
  conn: PgConnection,
  formationId: string,
  stepId: string,
  patch: FormationStepPatch,
): boolean {
  const values: Array<string | number | null> = [];
  const sets: string[] = [];
  for (const entry of STEP_PATCH_COLUMNS) {
    const value = patch[entry.key];
    if (value === undefined) continue;
    sets.push(`${entry.column}=?`);
    values.push(value);
  }
  sets.push('updated_at=?');
  values.push(patch.updatedAt);
  const result = conn
    .prepare(`UPDATE formation_steps SET ${sets.join(',')} WHERE formation_id=? AND step_id=?`)
    .run(...values, formationId, stepId);
  return result.changes === 1;
}

/** 追加一次交接记录；(formation_id, from_step, to_step, revision) 重复由 UNIQUE 当场拒绝。 */
export function formationHandoffAppend(conn: PgConnection, handoff: FormationHandoffRecord): void {
  conn.prepare(
    'INSERT INTO formation_handoffs(handoff_id,formation_id,from_step,to_step,run_id,artifact_digest,revision,created_at) VALUES(?,?,?,?,?,?,?,?)',
  ).run(
    handoff.handoffId, handoff.formationId, handoff.fromStep, handoff.toStep, handoff.runId,
    handoff.artifactDigest ?? null, handoff.revision, handoff.createdAt,
  );
}

// ── 步骤尝试：formation_step_attempts ─────────────────────────────────────────────

/** 插入一次步骤尝试；主键重复由 UNIQUE 当场拒绝。 */
export function formationAttemptInsert(conn: PgConnection, record: FormationStepAttemptRecord): void {
  conn.prepare(
    'INSERT INTO formation_step_attempts(formation_id,step_id,attempt,run_id,outcome,claimed_at,settled_at) VALUES(?,?,?,?,?,?,?)',
  ).run(
    record.formationId, record.stepId, record.attempt, record.runId, record.outcome, record.claimedAt,
    record.settledAt,
  );
}

/** 结算一次尝试：只在 outcome 仍为 NULL 时写入，返回是否改动一行。 */
export function formationAttemptSettle(
  conn: PgConnection,
  formationId: string,
  stepId: string,
  attempt: number,
  outcome: FormationAttemptOutcome,
  settledAt: string,
): boolean {
  const result = conn
    .prepare(
      'UPDATE formation_step_attempts SET outcome=?, settled_at=? WHERE formation_id=? AND step_id=? AND attempt=? AND outcome IS NULL',
    )
    .run(outcome, settledAt, formationId, stepId, attempt);
  return result.changes === 1;
}

/** 按 run_id 索引取尝试；没有返回 undefined。只读。 */
export function formationAttemptByRun(
  conn: PgConnection,
  runId: string,
): FormationStepAttemptRecord | undefined {
  const row = conn.prepare('SELECT * FROM formation_step_attempts WHERE run_id=? LIMIT 1').get(runId);
  return row ? decodeAttemptRow(row) : undefined;
}

// ── 决策策略与审计：decision_policies / decision_audit ────────────────────────────

/** 插入一条策略行；仅当自身 active 时把同 scope 旧 active 置 retired（同一调用方事务内）。 */
export function decisionPolicyPut(conn: PgConnection, record: DecisionPolicyRecord): void {
  if (record.status === 'active') {
    conn
      .prepare("UPDATE decision_policies SET status='retired' WHERE scope=? AND status='active' AND scenario_id IS NOT DISTINCT FROM ?")
      .run(record.scope, record.scenarioId ?? null);
  }
  conn.prepare(
    'INSERT INTO decision_policies(policy_id,scope,scenario_id,version,status,document,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)',
  ).run(
    record.policyId, record.scope, record.scenarioId ?? null, record.version, record.status,
    record.document, record.createdBy, record.createdAt,
  );
}

/** 读取该 scope 当前的 active 策略；没有返回 undefined。只读。 */
export function decisionPolicyGetActive(
  conn: PgConnection,
  scope: DecisionPolicyScope,
  scenarioId?: string,
): DecisionPolicyRecord | undefined {
  const row = conn
    .prepare("SELECT * FROM decision_policies WHERE scope=? AND status='active' AND scenario_id IS NOT DISTINCT FROM ?")
    .get(scope, scenarioId ?? null);
  return row ? decodePolicyRow(row) : undefined;
}

/** 追加一条决策审计事实，返回库内分配的 sequence。 */
export function decisionAuditAppend(conn: PgConnection, record: DecisionAuditRecord): number {
  const row = conn
    .prepare(
      `INSERT INTO decision_audit(run_id,work_id,action,scenario_id,role_id,autonomy_level,rejected,reason,basis,policy_version,correlation_id,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?) RETURNING sequence`,
    )
    .get(
      record.runId ?? null, record.workId ?? null, record.action, record.scenarioId ?? null,
      record.roleId ?? null, record.autonomyLevel, record.rejected ? 1 : 0, record.reason ?? null,
      record.basis, record.policyVersion ?? null, record.correlationId ?? null, record.createdAt,
    );
  return Number(row?.sequence ?? 0);
}

/** 读取某 Run 某动作最近一条未拒绝的决策审计；没有返回 undefined。只读。 */
export function decisionAuditLatestForRun(
  conn: PgConnection,
  runId: string,
  action: string,
): DecisionAuditRecord | undefined {
  const row = conn
    .prepare('SELECT * FROM decision_audit WHERE run_id=? AND action=? AND rejected=0 ORDER BY sequence DESC LIMIT 1')
    .get(runId, action);
  return row ? decodeAuditRow(row) : undefined;
}

/** 按场景加载现行决策策略：scenario active 优先，缺省回退 global active；
 *  document 解析失败抛 DECISION_POLICY_INVALID；两处都没有返回 undefined。只读。 */
export function decisionPolicyForScenario(conn: PgConnection, scenarioId: string): DecisionPolicy | undefined {
  const record = decisionPolicyGetActive(conn, 'scenario', scenarioId) ?? decisionPolicyGetActive(conn, 'global');
  if (!record) return undefined;
  try {
    return parseDecisionPolicy(JSON.parse(record.document));
  } catch (error) {
    throw new PlatformError('DECISION_POLICY_INVALID', error instanceof Error ? error.message : record.policyId);
  }
}

// ── 决策包：decision_packages ────────────────────────────────────────────────────

/** 按 package_id 读取一条决定包；不存在返回 undefined。只读。 */
export function decisionPackageGet(
  conn: PgConnection,
  packageId: string,
): DecisionPackageRecord | undefined {
  const row = conn.prepare('SELECT * FROM decision_packages WHERE package_id=?').get(packageId);
  return row ? decodePackageRow(row) : undefined;
}

/** 某 Run 的全部决定包，按 created_at、package_id 升序；没有返回空数组。只读。 */
export function decisionPackageListByRun(conn: PgConnection, runId: string): DecisionPackageRecord[] {
  const rows = conn
    .prepare('SELECT * FROM decision_packages WHERE run_id=? ORDER BY created_at, package_id')
    .all(runId);
  return rows.map((row) => decodePackageRow(row));
}

/** 单页上限；超过直接拒绝而不截断。 */
const QUERY_LIMIT_MAX = 200;

/** 未决的 SQL 片段，与模块顶部「只有 PENDING/ESCALATED 算未决」一致。 */
const OPEN_STATUS_CLAUSE = "status IN ('PENDING','ESCALATED')";

/** 候选人匹配：document 不是合法 JSON、或 routing.assignees 不是数组时等价于没有候选人。
 *  SQLite 的 json_valid/json_each 在 PG 侧用 pg_input_is_valid + jsonb_array_elements_text 表达；
 *  嵌套 CASE 保证非法 JSON 不会被强转。 */
const ASSIGNEE_CLAUSE = 'EXISTS (SELECT 1 FROM jsonb_array_elements_text('
  + "CASE WHEN pg_input_is_valid(decision_packages.document,'jsonb')"
  + " THEN CASE WHEN jsonb_typeof(decision_packages.document::jsonb->'routing'->'assignees')='array'"
  + " THEN decision_packages.document::jsonb->'routing'->'assignees' END END) AS t(assignee)"
  + ' WHERE assignee=?)';

function assertQueryWindow(limit: number, offset: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > QUERY_LIMIT_MAX) {
    throw new PlatformError('DECISION_PACKAGE_QUERY_INVALID', 'limit');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new PlatformError('DECISION_PACKAGE_QUERY_INVALID', 'offset');
  }
}

function queryFilter(query: DecisionPackageQuery): { where: string; params: Array<string | number> } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (query.runId !== undefined) {
    clauses.push('run_id=?');
    params.push(query.runId);
  }
  if (query.workId !== undefined) {
    clauses.push('work_id=?');
    params.push(query.workId);
  }
  if (query.status === 'OPEN') {
    clauses.push(OPEN_STATUS_CLAUSE);
  } else if (query.status !== undefined) {
    clauses.push('status=?');
    params.push(query.status);
  }
  if (query.assignee !== undefined) {
    clauses.push(ASSIGNEE_CLAUSE);
    params.push(query.assignee);
  }
  return { where: clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`, params };
}

/** 共用的一页读取：同一份条件先数总数再取当页。只读。 */
function queryPage(
  conn: PgConnection,
  query: DecisionPackageQuery,
  orderBy: string,
): DecisionPackagePage {
  assertQueryWindow(query.limit, query.offset);
  const { where, params } = queryFilter(query);
  const counted = conn
    .prepare(`SELECT COUNT(*) AS total FROM decision_packages${where}`)
    .get(...params);
  const total = Number(counted?.total ?? 0);
  const rows = conn
    .prepare(`SELECT * FROM decision_packages${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
    .all(...params, query.limit, query.offset);
  return { items: rows.map((row) => decodePackageRow(row)), total };
}

/** 按 run/work/status/assignee 组合筛选并分页；排序 created_at 降序、package_id 升序。只读。 */
export function decisionPackageQuery(conn: PgConnection, query: DecisionPackageQuery): DecisionPackagePage {
  return queryPage(conn, query, 'created_at DESC, package_id ASC');
}

/** 某人的未决待办：PENDING/ESCALATED 且 routing.assignees 含该人；valid_until 升序时
 *  SQLite 把 NULL 排在最前，PG 默认排最后，这里显式 NULLS FIRST 保持同序。只读。 */
export function decisionPackageListForAssignee(
  conn: PgConnection,
  assignee: string,
  limit: number,
  offset: number,
): DecisionPackagePage {
  return queryPage(conn, { status: 'OPEN', assignee, limit, offset }, 'valid_until ASC NULLS FIRST, created_at, package_id');
}

/** 插入一条决定包；package_id 重复由主键当场拒绝。不自带事务。副作用：插一行。 */
export function decisionPackageInsert(conn: PgConnection, record: DecisionPackageRecord): void {
  conn.prepare(
    `INSERT INTO decision_packages(package_id,run_id,work_id,scenario_id,subject,status,level,valid_until,document,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    record.packageId, record.runId, record.workId, record.scenarioId, record.subject, record.status,
    record.level, record.validUntil, record.document, record.createdAt, record.updatedAt,
  );
}

/** 按 package_id 整体更新 status/level/valid_until/document/updated_at；返回是否命中一行，
 *  不存在返回 false 且零写入。不自带事务。副作用：至多改一行。 */
export function decisionPackageSave(conn: PgConnection, record: DecisionPackageRecord): boolean {
  const result = conn
    .prepare(
      'UPDATE decision_packages SET status=?, level=?, valid_until=?, document=?, updated_at=? WHERE package_id=?',
    )
    .run(record.status, record.level, record.validUntil, record.document, record.updatedAt, record.packageId);
  return result.changes === 1;
}

/** 列出已到期且未决（PENDING/ESCALATED）的决定包，按 valid_until 升序、package_id 稳定排序；
 *  最多 limit 条，没有返回空数组。只读。 */
export function decisionPackageDue(conn: PgConnection, now: string, limit: number): DecisionPackageRecord[] {
  const rows = conn
    .prepare(
      "SELECT * FROM decision_packages WHERE status IN ('PENDING','ESCALATED') AND valid_until<=? ORDER BY valid_until, package_id LIMIT ?",
    )
    .all(now, limit);
  return rows.map((row) => decodePackageRow(row));
}

/** 带比对的整体更新：只有库内行仍是 expected 的 status 与 level 时才写入，返回 'SAVED'。
 *  命中 0 行时按 package_id 重读：行不存在或已到终态抛 DECISION_PACKAGE_CLOSED，
 *  行未决但状态或层级已被别人改过抛 DECISION_PACKAGE_CHANGED。不自带事务。 */
export function decisionPackageCompareAndSave(
  conn: PgConnection,
  record: DecisionPackageRecord,
  expected: { status: DecisionPackageStatus; level: number },
): 'SAVED' {
  const result = conn
    .prepare(
      'UPDATE decision_packages SET status=?, level=?, valid_until=?, document=?, updated_at=?'
      + ' WHERE package_id=? AND status=? AND level=?',
    )
    .run(
      record.status, record.level, record.validUntil, record.document, record.updatedAt,
      record.packageId, expected.status, expected.level,
    );
  if (result.changes === 1) return 'SAVED';
  const current = decisionPackageGet(conn, record.packageId);
  if (current === undefined || current.status === 'DECIDED' || current.status === 'EXPIRED'
    || current.status === 'WITHDRAWN') {
    throw new PlatformError('DECISION_PACKAGE_CLOSED', record.packageId);
  }
  throw new PlatformError('DECISION_PACKAGE_CHANGED', record.packageId);
}

/** 到期候选的键集分页读取：未决且 updated_at 不晚于 staleBefore，按 updated_at、package_id
 *  排序；after 为上一页最后一行，null 表示从头读。最多 limit 条。只读。 */
export function decisionPackageDueOpen(
  conn: PgConnection,
  staleBefore: string,
  after: { updatedAt: string; packageId: string } | null,
  limit: number,
): DecisionPackageRecord[] {
  const rows = after === null
    ? conn
      .prepare(
        "SELECT * FROM decision_packages WHERE status IN ('PENDING','ESCALATED') AND updated_at<=?"
        + ' ORDER BY updated_at, package_id LIMIT ?',
      )
      .all(staleBefore, limit)
    : conn
      .prepare(
        "SELECT * FROM decision_packages WHERE status IN ('PENDING','ESCALATED') AND updated_at<=?"
        + ' AND (updated_at>? OR (updated_at=? AND package_id>?))'
        + ' ORDER BY updated_at, package_id LIMIT ?',
      )
      .all(staleBefore, after.updatedAt, after.updatedAt, after.packageId, limit);
  return rows.map((row) => decodePackageRow(row));
}

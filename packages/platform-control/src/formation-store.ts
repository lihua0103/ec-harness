/** 队形执行的持久化（formation-store）：formations / formation_steps / formation_step_claims /
 *  formation_handoffs 四张表的读写。每步同一时刻至多一个活动 attempt 的互斥由
 *  formation_step_claims 的主键表达：认领成功即插一行，RUNNING 与 UNKNOWN 都算占用，
 *  按证据处置后才释放。全部函数收 db 参数，供 PlatformStore 一行委托；多语句方法不自带事务。 */
import type { PgConnection } from './pg/pg-connection.js';
import { PlatformError } from './registry.js';
import type { Principal } from './policy.js';

/** 步骤状态的封闭枚举：RUNNING 与 UNKNOWN 都占认领槽位，按证据处置后才释放。 */
export type FormationStepState =
  | 'PENDING' | 'RUNNING' | 'UNKNOWN' | 'DONE' | 'FAILED' | 'CANCELLED' | 'SKIPPED' | 'DEGRADED';

/** 仍未终态的步骤状态：只要有一步处于其中，队形就还在活动中。 */
const NON_TERMINAL_STEP_STATES: readonly FormationStepState[] = ['PENDING', 'RUNNING', 'UNKNOWN'];

/** formations 一行的内存形态：基础 9 列、第 5 级的 7 个编排列（原始列值，JSON 列仍为文本）与
 *  第 6 级的发起人两列。insert 缺省发起人（NULL / operator），读回恒带值（存量行 initiatedBy
 *  收敛为空串）；所有步骤 Run 以发起人为创建主体。 */
export interface FormationRecord {
  formationId: string;
  workId: string;
  runId: string;
  scenarioId: string;
  formationKind: string;
  planRevision: number;
  state: string;
  planId: string;
  planVersion: number;
  maxConcurrency: number;
  degradable: string;
  degradations: string;
  resolutions: string;
  cancelRequested: number;
  initiatedBy?: string;
  initiatorKind?: Principal['kind'];
  createdAt: string;
  updatedAt: string;
}

/** formation_steps 一行的内存形态；dependsOn 由 depends_on 列的 JSON 文本解出。 */
export interface FormationStepRecord {
  formationId: string;
  stepId: string;
  roleId: string;
  kind: string;
  /** 依赖的前置 stepId 列表，以 JSON 文本存 depends_on 列。 */
  dependsOn: string[];
  position: number;
  state: FormationStepState;
  activeRunId?: string;
  attempts: number;
  outputRevision?: string;
  inputRevision?: string;
  degradedTo?: string;
  /** 该步骤的升级发现级别（五级之一）；未定级不写键。 */
  escalationLevel?: string;
  /** SCN-07：该步骤 Run 派发时的角色级凭据引用（不含签名/明文）；未签发不写键。 */
  credentialRef?: string;
  /** SCN-07：该步骤在计划里声明的预算（JSON 文本，原样留存）。 */
  budgetJson?: string;
  updatedAt: string;
}

/** formation_handoffs 一行的内存形态。 */
export interface FormationHandoffRecord {
  handoffId: string;
  formationId: string;
  fromStep: string;
  toStep: string;
  runId: string;
  artifactDigest?: string;
  /** 交接锁定的工件修订；同 (formation, from, to, revision) 只许一条。 */
  revision: string;
  createdAt: string;
}

/** formationGet 的返回：队形头一行加全部步骤（按 position 升序）。 */
export interface FormationSnapshot {
  formation: FormationRecord;
  steps: FormationStepRecord[];
}

/** formationStepUpdate 的增量：只带要改的字段；updated_at 必带（每次推进都留时刻）。 */
export interface FormationStepPatch {
  state?: FormationStepState;
  /** null 表示清空活动认领；undefined 表示不动。 */
  activeRunId?: string | null;
  outputRevision?: string;
  inputRevision?: string;
  degradedTo?: string;
  /** 升级发现级别；undefined 表示不动。 */
  escalationLevel?: string | null;
  /** SCN-07：角色级凭据引用；undefined 表示不动。 */
  credentialRef?: string | null;
  /** SCN-07：步骤预算 JSON 文本；undefined 表示不动。 */
  budgetJson?: string | null;
  /** 已用尝试数；undefined 表示不动。 */
  attempts?: number;
  updatedAt: string;
}

const STEP_STATES: readonly FormationStepState[] = [
  'PENDING', 'RUNNING', 'UNKNOWN', 'DONE', 'FAILED', 'CANCELLED', 'SKIPPED', 'DEGRADED',
];
const PATCH_COLUMNS: ReadonlyArray<{
  column: string;
  key: 'state' | 'activeRunId' | 'outputRevision' | 'inputRevision' | 'degradedTo' | 'escalationLevel'
    | 'credentialRef' | 'budgetJson' | 'attempts';
}> = [
  { column: 'state', key: 'state' },
  { column: 'active_run_id', key: 'activeRunId' },
  { column: 'output_revision', key: 'outputRevision' },
  { column: 'input_revision', key: 'inputRevision' },
  { column: 'degraded_to', key: 'degradedTo' },
  { column: 'escalation_level', key: 'escalationLevel' },
  { column: 'credential_ref', key: 'credentialRef' },
  { column: 'budget_json', key: 'budgetJson' },
  { column: 'attempts', key: 'attempts' },
];

/** 把行里的 state 收敛到封闭枚举；越界值在这里显式报错而不是悄悄带出去。 */
function stepStateOf(value: unknown): FormationStepState {
  const text = String(value);
  const hit = STEP_STATES.find((item) => item === text);
  if (hit === undefined) throw new Error(`FORMATION_ROW_INVALID state=${text}`);
  return hit;
}

const decodeDependencies = (value: unknown): string[] => {
  const parsed: unknown = JSON.parse(String(value));
  if (!Array.isArray(parsed)) throw new Error('FORMATION_ROW_INVALID depends_on');
  return parsed.map((item) => String(item));
};

const decodeStepRow = (row: Record<string, unknown>): FormationStepRecord => ({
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
  ...(row.credential_ref !== null && row.credential_ref !== undefined ? { credentialRef: String(row.credential_ref) } : {}),
  ...(row.budget_json !== null && row.budget_json !== undefined ? { budgetJson: String(row.budget_json) } : {}),
  updatedAt: String(row.updated_at),
});

/** 用途：读 JSON 数组文本列；不是合法 JSON 数组即抛 FORMATION_ROW_INVALID。
 *  参数：column 为列名，value 为行里的原始列值。
 *  返回：原文文本。 */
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

const decodeFormationRow = (row: Record<string, unknown>): FormationRecord => ({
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

/** 插入队形与其全部步骤。基础 9 列连同第 5 级编排列与发起人两列一次 INSERT 写全；停在更早级
 *  的库没有这些列，按库内已有列裁剪（升级后存量行按建表缺省读回）。步骤行同理按 formation_steps
 *  已有列裁剪，级别列缺失时只是不写该列。
 *  不自带事务。副作用：formations 插一行、formation_steps 插 steps.length 行。 */
export function formationInsert(db: PgConnection, formation: FormationRecord, steps: readonly FormationStepRecord[]): void {
  // PG 无 PRAGMA：按库内已有列裁剪走 information_schema（同 formation-decision.ts 的 tableColumns）。
  const tableColumns = (table: string): string[] =>
    (
      db.prepare('SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name=? ORDER BY ordinal_position')
        .all(table) as Array<{ column_name: string }>
    ).map((row) => String(row.column_name));
  const present = new Set(tableColumns('formations'));
  const stepColumns = tableColumns('formation_steps');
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
  db.prepare(
    `INSERT INTO formations(${values.map(([column]) => column).join(',')}) VALUES(${values.map(() => '?').join(',')})`,
  ).run(...values.map(([, value]) => value));
  const insertStep = db.prepare(
    `INSERT INTO formation_steps(${stepColumns.join(',')}) VALUES(${stepColumns.map(() => '?').join(',')})`,
  );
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
      ['credential_ref', step.credentialRef ?? null],
      ['budget_json', step.budgetJson ?? null],
      ['updated_at', step.updatedAt],
    ];
    insertStep.run(...stepValues.filter(([column]) => stepColumns.includes(column)).map(([, value]) => value));
  }
}

/** 读取队形与全部步骤（步骤按 position 升序）；队形不存在返回 undefined。只读。 */
export function formationGet(db: PgConnection, formationId: string): FormationSnapshot | undefined {
  const row = db.prepare('SELECT * FROM formations WHERE formation_id=?').get(formationId);
  if (!row) return undefined;
  return { formation: decodeFormationRow(row), steps: formationStepsList(db, formationId) };
}

/** 某 Work 的最新一个队形（创建时间倒序取一个，同刻按 formation_id 稳定排序）；没有返回 undefined。只读。 */
export function formationLatestByWork(db: PgConnection, workId: string): FormationSnapshot | undefined {
  const row = db
    .prepare('SELECT * FROM formations WHERE work_id=? ORDER BY created_at DESC, formation_id DESC LIMIT 1')
    .get(workId);
  if (!row) return undefined;
  return { formation: decodeFormationRow(row), steps: formationStepsList(db, String(row.formation_id)) };
}

/** 仍有至少一步处于非终态（PENDING/RUNNING/UNKNOWN）的队形，按创建时间升序。只读。
 *  终态集合与 formation-executor 的 TERMINAL_STEP_STATES 同域：DONE/FAILED/CANCELLED/SKIPPED/DEGRADED。 */
export function formationListActive(db: PgConnection): FormationSnapshot[] {
  const placeholders = NON_TERMINAL_STEP_STATES.map((state) => `'${state}'`).join(',');
  const rows = db
    .prepare(
      `SELECT * FROM formations WHERE formation_id IN (
         SELECT formation_id FROM formation_steps WHERE state IN (${placeholders})
       ) ORDER BY created_at, formation_id`,
    )
    .all();
  return rows.map((row) => ({ formation: decodeFormationRow(row), steps: formationStepsList(db, String(row.formation_id)) }));
}

/** 认领步骤槽位：向 formation_step_claims 插一行（主键 (formation_id, step_id)），已有占用即
 *  返回 false——RUNNING 与 UNKNOWN 的占用都靠这张表表达。步骤不存在（formations 里没有
 *  该 (formation_id, step_id)）同样返回 false 且零写入。成功同时把步骤置 RUNNING、
 *  active_run_id 记 runId、attempts 加一并更新 updated_at。不自带事务。
 *  副作用：成功时 claims 插一行、steps 改一行；失败时零写入。 */
export function formationStepClaim(db: PgConnection, formationId: string, stepId: string, runId: string): boolean {
  const stepExists = db
    .prepare('SELECT 1 AS one FROM formation_steps WHERE formation_id=? AND step_id=?')
    .get(formationId, stepId);
  if (!stepExists) return false;
  const claimedAt = new Date().toISOString();
  const result = db
    .prepare('INSERT INTO formation_step_claims(formation_id,step_id,run_id,claimed_at) VALUES(?,?,?,?) ON CONFLICT (formation_id, step_id) DO NOTHING')
    .run(formationId, stepId, runId, claimedAt);
  if (Number(result.changes) === 0) return false;
  db.prepare(
    "UPDATE formation_steps SET state='RUNNING', active_run_id=?, attempts=attempts+1, updated_at=? WHERE formation_id=? AND step_id=?",
  ).run(runId, claimedAt, formationId, stepId);
  return true;
}

/** 释放步骤槽位：仅当 claims 行的 run_id 与传入一致才删除（旧 runId 晚到不释放、返回 false）。
 *  成功时顺带清掉步骤上的 active_run_id；状态本身由 formationStepUpdate 按处置证据改。
 *  不自带事务。副作用：成功时 claims 删一行、steps 改一行 active_run_id；失败时零写入。 */
export function formationStepRelease(db: PgConnection, formationId: string, stepId: string, runId: string): boolean {
  const result = db
    .prepare('DELETE FROM formation_step_claims WHERE formation_id=? AND step_id=? AND run_id=?')
    .run(formationId, stepId, runId);
  if (Number(result.changes) === 0) return false;
  db.prepare('UPDATE formation_steps SET active_run_id=NULL WHERE formation_id=? AND step_id=?')
    .run(formationId, stepId);
  return true;
}

/** IDN-03：队形头行状态回写。formations.state 是开放字符串（无 schema 变更）；STOPPED 是撤权
 *  封存的终态语义——重新授权后不自动恢复，只由显式重建队形打开。返回是否命中一行。
 *  不自带事务。副作用：至多改一行。 */
export function formationStateUpdate(db: PgConnection, formationId: string, state: string): boolean {
  const result = db
    .prepare('UPDATE formations SET state=?, updated_at=? WHERE formation_id=?')
    .run(state, new Date().toISOString(), formationId);
  return Number(result.changes) === 1;
}

/** IDN-03：把仍处 QUEUED 的 Run 取消为 CANCELLED（最小路径，专供队形停编排例程；完整取消流程
 *  仍走控制面 cancelRun）。带 revision 护栏并写 run_events 留痕；非 QUEUED（已派发或已终态）
 *  一律不动，返回 false。不自带事务。副作用：至多改 runs 一行、插 run_events 一行。 */
export function runStateCancel(db: PgConnection, runId: string, actor: string): boolean {
  const row = db.prepare('SELECT revision, body FROM runs WHERE run_id=?').get(runId) as
    | { revision: unknown; body: unknown }
    | undefined;
  if (row === undefined) return false;
  const record = JSON.parse(String(row.body)) as {
    snapshot?: { state?: string; cancelRequested?: boolean; reason?: string };
  };
  const snapshot = record.snapshot;
  if (snapshot === undefined || snapshot.state !== 'QUEUED') return false;
  const nextRevision = Number(row.revision) + 1;
  const next = {
    ...record,
    snapshot: {
      ...snapshot,
      state: 'CANCELLED' as const,
      cancelRequested: true,
      reason: 'FORMATION_STOPPED_ACCESS_REVOKED',
      revision: nextRevision,
    },
  };
  const at = new Date().toISOString();
  const update = db
    .prepare('UPDATE runs SET state=?, revision=?, body=?, updated_at=? WHERE run_id=? AND revision=?')
    .run('CANCELLED', nextRevision, JSON.stringify(next), at, runId, Number(row.revision));
  if (Number(update.changes) !== 1) return false;
  db.prepare('INSERT INTO run_events(run_id,revision,event,actor,created_at) VALUES(?,?,?,?,?)')
    .run(runId, nextRevision, JSON.stringify({ type: 'cancel' }), actor, at);
  return true;
}

/** 更新步骤的可达字段（state / active_run_id / 输入输出修订 / 降级目标 / 升级级别 / 尝试数），
 *  updated_at 必带。
 *  返回是否命中一行（步骤不存在返回 false）。不自带事务。副作用：至多改一行。 */
export function formationStepUpdate(db: PgConnection, formationId: string, stepId: string, patch: FormationStepPatch): boolean {
  const values: Array<string | number | null> = [];
  const sets: string[] = [];
  for (const entry of PATCH_COLUMNS) {
    const value = patch[entry.key];
    if (value === undefined) continue;
    sets.push(`${entry.column}=?`);
    values.push(value);
  }
  sets.push('updated_at=?');
  values.push(patch.updatedAt);
  const result = db.prepare(`UPDATE formation_steps SET ${sets.join(',')} WHERE formation_id=? AND step_id=?`)
    .run(...values, formationId, stepId);
  return Number(result.changes) === 1;
}

/** K10/CR04：带期望旧态/activeRunId/attempts 的步骤补丁 CAS（协作续作重开用）。仅当存储现值
 *  state、active_run_id（期望无 active 时 IS NULL）、attempts 三项全部匹配才更新，原子一条 UPDATE；
 *  返回是否命中并改写一行。不自带事务。副作用：至多改一行。 */
export function formationStepCas(
  db: PgConnection,
  formationId: string,
  stepId: string,
  patch: FormationStepPatch,
  expected: { state: FormationStepState; activeRunId?: string; attempts: number },
): boolean {
  const values: Array<string | number | null> = [];
  const sets: string[] = [];
  for (const entry of PATCH_COLUMNS) {
    const value = patch[entry.key];
    if (value === undefined) continue;
    sets.push(`${entry.column}=?`);
    values.push(value);
  }
  sets.push('updated_at=?');
  values.push(patch.updatedAt);
  const activeSql = expected.activeRunId === undefined ? 'active_run_id IS NULL' : 'active_run_id=?';
  const activeArgs = expected.activeRunId === undefined ? [] : [expected.activeRunId];
  const result = db.prepare(
    `UPDATE formation_steps SET ${sets.join(',')}
      WHERE formation_id=? AND step_id=? AND state=? AND attempts=? AND ${activeSql}`,
  ).run(...values, formationId, stepId, expected.state, expected.attempts, ...activeArgs);
  return Number(result.changes) === 1;
}

/** 某队形的全部步骤，按 position 升序（同位次按 step_id 稳定排序）；没有返回空数组。只读。 */
export function formationStepsList(db: PgConnection, formationId: string): FormationStepRecord[] {
  const rows = db.prepare('SELECT * FROM formation_steps WHERE formation_id=? ORDER BY position, step_id')
    .all(formationId);
  return rows.map((row) => decodeStepRow(row));
}

/** 追加一次交接记录；(formation_id, from_step, to_step, revision) 重复由 UNIQUE 当场拒绝
 *  （原始 SqliteError 向上抛）。不自带事务。副作用：插一行。 */
export function formationHandoffAppend(db: PgConnection, handoff: FormationHandoffRecord): void {
  db.prepare(
    'INSERT INTO formation_handoffs(handoff_id,formation_id,from_step,to_step,run_id,artifact_digest,revision,created_at) VALUES(?,?,?,?,?,?,?,?)',
  ).run(
    handoff.handoffId, handoff.formationId, handoff.fromStep, handoff.toStep, handoff.runId,
    handoff.artifactDigest ?? null, handoff.revision, handoff.createdAt,
  );
}

/** W5F 受控生产执行适配：把 PG 同事务锁登记与真实 run 取证接到 W5B 领域服务
 *  createEvaluationExecution。全部通道只用传入的 store.db（须与 db 同一连接；不一致即拒绝，
 *  防锁与事实账本落在不同连接导致跨连接锁失效）与 db.transaction：行锁、事实账本追加与失败
 *  回滚都在同一连接同一事务内完成。
 *
 *  登记锁：role_evaluation_preregistrations 按 preregistration_id 做行锁（FOR UPDATE），
 *  核四域（tenant_id/project_id/preregistration_id/set_id）一致、登记人 created_by 非空，
 *  再经 requireSealedPreregistration 复算摘要、校验 sealed/封存时刻一致；缺租户/项目列时
 *  显式转成 ROLE_EVALUATION_STORAGE_NOT_MIGRATED（fail-closed，不静默丢绑定）。
 *  真实 run：runs×works 行锁（FOR UPDATE，租户取 runs.org_id 与 works.org_id 须一致非空，
 *  项目取 works.project_id），与 store.runGet 在同一事务内交叉核对身份/状态/修订/建单时刻/输入摘要；
 *  runSetResult/runSetDispatchedThrough 等后投影只改列 updated_at（decodeRun 不覆盖 body.updatedAt），
 *  故不要求 body 与列时刻相等，仍以行 revision+快照与 run_events 重放核对。
 *  受控四维配置只从真实 run 的生产字段复原：model、clinicalRoleSelection.roles（缺或多义拒，
 *  须唯一 {id,version}）、release{appId,appVersion,releaseDigest}、knowledge{snapshotDigest}；
 *  输入体/摘要不自证：runs.input_body 列必须为规范 canonical JSON（null 亦合法）且与 runGet.input
 *  的 canonical 一致，再按生产 runInputDigest 算法 sha256(canonical(input)) 重算并与
 *  runs.input_digest/runGet.inputDigest 核对，任何异值同摘要、改列或改体均拒；不读取、不信任
 *  input.evaluation（任何请求/输入自报绑定一律不采信）。
 *  run_events 事件历史在同一事务内按 sequence 读取并用 platform-runtime 真实状态机逐条重放：
 *  状态/修订/launchId/fencingToken/cancelRequested/barrier/reason 须与快照一致；只有存在
 *  reconciledAt 和解证据时才允许快照修订高于末事件；终态时刻只取独立终态事件的 created_at
 *  （runSetResult/runMarkReconciled/runSetDispatchedThrough 等后投影只改 updated_at，不得当终态）；
 *  launchCount 计全部 dispatch 事件，重试回 QUEUED 后 launchId 虽被清空但历史已有 launch，
 *  禁止伪首次 BIND；缺事件、伪造状态机或时刻非法一律拒绝。 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';
import { transition, type RunEvent, type RunSnapshot } from '@ec-clinical/platform-runtime';
import type { PgConnection } from '../pg/pg-connection.js';
import type { RunRecord } from '../store.js';
import { canonical } from '../canonical.js';
import { canonicalJson } from './preregistration.js';
import {
  createEvaluationExecution,
  type EvaluationExecution,
  type ExecutionRunFact,
} from './role-evaluation-execution.js';
import { createEvaluationFactStore } from './role-evaluation-fact-store.js';
import {
  requireSealedPreregistration,
  type RoleEvaluationPreregistrationRecord,
} from './role-evaluation-preregistration.js';
import type { LockedPreregistrationRecord } from './role-evaluation-freeze.js';
import {
  isPlainRecord,
  isStrictInstant,
  isTokenOf,
  sha256Canonical,
  validateScopeShape,
  type EvaluationFactScope,
  type RunLifecycleState,
} from './role-evaluation-fact-ports.js';

/** 生产适配需要的 run 存储口：runGet 必须与事实账本共用同一连接（store.db === db）。 */
export interface ProductionEvaluationStore {
  readonly db: unknown;
  runGet(runId: string): RunRecord | undefined;
}

export interface ProductionEvaluationExecutionDeps {
  readonly store: ProductionEvaluationStore;
  readonly db: PgConnection;
  now(): string;
}

const LIFECYCLE_STATES: readonly RunLifecycleState[] = [
  'QUEUED', 'STARTING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN',
];
const TERMINAL_STATES: readonly RunLifecycleState[] = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'];
const HEX64 = /^[0-9a-f]{64}$/;

const PREREG_LOCK_SQL = 'SELECT preregistration_id, digest, set_id, role_id, scenario_id, content,'
  + ' registered_at, created_by, tenant_id, project_id'
  + ' FROM role_evaluation_preregistrations WHERE preregistration_id=? FOR UPDATE';
const RUN_LOCK_SQL = 'SELECT r.run_id AS run_id, r.work_id AS work_id, r.state AS state,'
  + ' r.revision AS revision, r.created_at AS created_at, r.updated_at AS updated_at,'
  + ' r.input_digest AS input_digest, r.input_body AS input_body, r.org_id AS run_org_id, r.body AS body,'
  + ' w.project_id AS work_project_id, w.org_id AS work_org_id'
  + ' FROM runs r JOIN works w ON r.work_id = w.work_id WHERE r.run_id = ? FOR UPDATE';
const RUN_EVENTS_SQL = 'SELECT sequence, revision, event, actor, created_at FROM run_events'
  + ' WHERE run_id=? ORDER BY sequence ASC';

const textOrNull = (value: unknown): string | null =>
  value === null || value === undefined || String(value) === '' ? null : String(value);

function runtimeInvalid(detail: string): never {
  throw new PlatformError('ROLE_EVALUATION_RUNTIME_INVALID', detail);
}
function mismatch(detail: string): never {
  throw new PlatformError('PREREGISTRATION_MISMATCH', detail);
}
function insufficient(detail: string): never {
  throw new PlatformError('INSUFFICIENT_EVIDENCE', detail);
}
function runRowInvalid(detail: string): never {
  throw new PlatformError('ROLE_EVALUATION_RUN_ROW_INVALID', detail);
}

/** 旧库缺租户/项目列不静默当缺证或丢绑定：显式转 ROLE_EVALUATION_STORAGE_NOT_MIGRATED。 */
function translateStorageError(error: unknown, columns: RegExp, hint: string): never {
  if (error instanceof PlatformError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  if (columns.test(message) && /(column|no such|relation|does not exist)/i.test(message)) {
    throw new PlatformError('ROLE_EVALUATION_STORAGE_NOT_MIGRATED', hint);
  }
  throw error;
}

function sameScope(left: EvaluationFactScope, right: EvaluationFactScope): boolean {
  return left.tenantId === right.tenantId && left.projectId === right.projectId
    && left.preregistrationId === right.preregistrationId
    && left.evaluationSetId === right.evaluationSetId;
}

/** 从真实 run 的生产字段复原受控四维配置（model/role/release/knowledge），不复用任何嵌入载荷。
 *  缺字段或多义（角色选角不唯一）一律 INSUFFICIENT_EVIDENCE，绝不单摘要替代或猜配。 */
function readControlledArmConfig(record: RunRecord): {
  readonly config: Record<string, unknown>;
  readonly digest: string;
} {
  const model = record.model;
  if (!isPlainRecord(model) || Object.keys(model).length === 0) {
    insufficient('真实 run 缺少冻结模型配置（model）');
  }
  const appId = record.appId;
  const appVersion = record.appVersion;
  const releaseDigest = record.releaseDigest;
  if (typeof appId !== 'string' || appId.trim() === '' || appId !== appId.trim()
      || typeof appVersion !== 'string' || appVersion.trim() === '' || appVersion !== appVersion.trim()
      || typeof releaseDigest !== 'string' || !HEX64.test(releaseDigest)) {
    insufficient('真实 run 缺少受控发布配置（appId/appVersion/releaseDigest）');
  }
  const selection = record.clinicalRoleSelection;
  if (!isPlainRecord(selection) || !Array.isArray(selection.roles)) {
    insufficient('真实 run 缺少临床角色选角（clinicalRoleSelection.roles）');
  }
  const roles = selection.roles;
  if (roles.length !== 1) insufficient('真实 run 临床角色缺失或多义：要求唯一 role');
  const role = roles[0];
  if (!isPlainRecord(role) || !isTokenOf(role.id) || !isTokenOf(role.version)) {
    insufficient('真实 run 临床角色选角非法');
  }
  const knowledge = record.knowledge;
  if (!isPlainRecord(knowledge) || typeof knowledge.snapshotDigest !== 'string'
      || knowledge.snapshotDigest.trim() === '' || knowledge.snapshotDigest !== knowledge.snapshotDigest.trim()) {
    insufficient('真实 run 缺少知识快照摘要（knowledge.snapshotDigest）');
  }
  const config: Record<string, unknown> = {
    model,
    role: { id: role.id, version: role.version },
    release: { appId, appVersion, releaseDigest },
    knowledge: { snapshotDigest: knowledge.snapshotDigest },
  };
  return { config, digest: sha256Canonical(config) };
}

interface LockedPreregRow {
  readonly record: RoleEvaluationPreregistrationRecord;
  readonly setRowId: string;
}

/** 锁登记行并解码：FOR UPDATE 必须已在事务内调用（由 createProductionEvaluationExecution 保证）。 */
function readLockedPreregistrationRow(db: PgConnection, scope: EvaluationFactScope): LockedPreregRow | undefined {
  let row: Record<string, unknown> | undefined;
  try {
    row = db.prepare(PREREG_LOCK_SQL).get(scope.preregistrationId) as Record<string, unknown> | undefined;
  } catch (error) {
    translateStorageError(error, /(tenant_id|project_id)/i,
      '预登记留档表缺租户/项目列，请先执行 schema-ladder 迁移');
  }
  if (row === undefined) return undefined;
  let content: unknown;
  try {
    content = JSON.parse(String(row.content));
  } catch {
    throw new PlatformError('PREREGISTRATION_DIGEST_INVALID', '预登记留档 content 不是合法 JSON');
  }
  if (!isPlainRecord(content)) {
    throw new PlatformError('PREREGISTRATION_DIGEST_INVALID', '预登记留档 content 非对象');
  }
  const record: RoleEvaluationPreregistrationRecord = {
    preregistrationId: String(row.preregistration_id ?? ''),
    digest: String(row.digest ?? ''),
    tenantId: textOrNull(row.tenant_id),
    projectId: textOrNull(row.project_id),
    setId: String(row.set_id ?? ''),
    roleId: String(row.role_id ?? ''),
    scenarioId: String(row.scenario_id ?? ''),
    content,
    registeredAt: String(row.registered_at ?? ''),
    createdBy: String(row.created_by ?? ''),
  };
  return { record, setRowId: String(row.set_id ?? '') };
}

/** 锁内核对四域、登记人与封存摘要；返回 W5B 领域服务消费的密封登记视图。 */
function validateLockedPreregistration(
  row: LockedPreregRow,
  scope: EvaluationFactScope,
): LockedPreregistrationRecord {
  const { record } = row;
  if (record.tenantId === null || record.projectId === null
      || record.tenantId !== scope.tenantId || record.projectId !== scope.projectId
      || record.preregistrationId !== scope.preregistrationId
      || row.setRowId !== scope.evaluationSetId) {
    mismatch('锁定登记与事实域不一致');
  }
  if (!isTokenOf(record.createdBy)) insufficient('锁定登记缺少合法登记人');
  if (!isTokenOf(record.roleId) || !isTokenOf(record.scenarioId)) {
    insufficient('锁定登记缺少合法角色/场景归属');
  }
  const content = requireSealedPreregistration(record, scope.preregistrationId);
  if (content.preregistrationId !== scope.preregistrationId) {
    mismatch('预登记身份与事实域不符');
  }
  const evaluationSet = content.evaluationSet;
  if (!isPlainRecord(evaluationSet) || evaluationSet.setId !== scope.evaluationSetId) {
    mismatch('预登记评测集与事实域不符');
  }
  return {
    tenantId: record.tenantId,
    projectId: record.projectId,
    preregistrationId: record.preregistrationId,
    evaluationSetId: row.setRowId,
    registrantId: record.createdBy,
    preregistration: content,
  };
}

interface RunEventRow {
  readonly sequence: number;
  readonly revision: number;
  readonly event: RunEvent;
  readonly createdAt: string;
}

/** 同一事务内按 sequence 读取独立 run_events 事件历史；坏行/表缺失显式拒绝，不静默跳过。 */
function readRunEvents(db: PgConnection, runId: string): readonly RunEventRow[] {
  let rows: unknown;
  try {
    rows = db.prepare(RUN_EVENTS_SQL).all(runId);
  } catch (error) {
    translateStorageError(error, /run_events/i,
      'run_events 事件表不可用，请先应用含 run_events 的 schema 迁移');
  }
  if (!Array.isArray(rows)) runRowInvalid('真实 run 事件查询未返回行数组');
  const out: RunEventRow[] = [];
  let lastSequence = 0;
  let lastCreatedAt: string | null = null;
  for (const raw of rows) {
    if (!isPlainRecord(raw)) runRowInvalid('真实 run 事件行不是对象');
    const sequence = Number(raw.sequence);
    if (!Number.isSafeInteger(sequence) || sequence <= lastSequence) runRowInvalid('真实 run 事件序号非法');
    lastSequence = sequence;
    const revision = Number(raw.revision);
    if (!Number.isSafeInteger(revision) || revision < 2) runRowInvalid('真实 run 事件修订非法');
    if (!isStrictInstant(raw.created_at)) runRowInvalid('真实 run 事件时刻非法');
    if (lastCreatedAt !== null && Date.parse(raw.created_at) < Date.parse(lastCreatedAt)) {
      runRowInvalid('真实 run 事件时刻回退');
    }
    lastCreatedAt = raw.created_at;
    if (typeof raw.actor !== 'string' || raw.actor.trim() === '') runRowInvalid('真实 run 事件操作者非法');
    let event: unknown;
    try {
      event = JSON.parse(String(raw.event));
    } catch {
      runRowInvalid('真实 run 事件不是合法 JSON');
    }
    if (!isPlainRecord(event) || typeof event.type !== 'string') runRowInvalid('真实 run 事件形状非法');
    out.push({ sequence, revision, event: event as unknown as RunEvent, createdAt: raw.created_at });
  }
  return out;
}

/** 用 platform-runtime 真实状态机重放事件历史并核对 run 快照；终态时刻只取独立终态事件，
 *  绝不取可能被后投影改写的 updated_at；launchCount 以 dispatch 事件全量计数防伪首次绑定。 */
function replayRunHistory(
  runId: string,
  snapshot: RunSnapshot,
  reconciledAt: unknown,
  events: readonly RunEventRow[],
): { readonly terminalAt: string | null; readonly launchCount: number } {
  let current: RunSnapshot = {
    runId,
    state: 'QUEUED',
    revision: 1,
    cancelRequested: false,
    fencingToken: 0,
    barrier: { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false },
  };
  let launchCount = 0;
  let terminalAt: string | null = null;
  for (const row of events) {
    if (row.revision !== current.revision + 1) runRowInvalid('真实 run 事件修订与状态机不连续');
    let next: RunSnapshot;
    try {
      next = transition(current, row.event);
    } catch (error) {
      runRowInvalid(`真实 run 事件历史违反状态机: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (row.event.type === 'dispatch') launchCount += 1;
    current = next;
    if (TERMINAL_STATES.includes(current.state)) terminalAt = row.createdAt;
  }
  if (current.state !== snapshot.state) runRowInvalid('真实 run 状态与事件历史不一致');
  if (current.launchId !== snapshot.launchId) runRowInvalid('真实 run launchId 与事件历史不一致');
  if (current.fencingToken !== snapshot.fencingToken) runRowInvalid('真实 run fencingToken 与事件历史不一致');
  if (current.cancelRequested !== snapshot.cancelRequested) runRowInvalid('真实 run cancelRequested 与事件历史不一致');
  if (canonicalJson(current.barrier) !== canonicalJson(snapshot.barrier)) {
    runRowInvalid('真实 run barrier 与事件历史不一致');
  }
  if (current.reason !== snapshot.reason) runRowInvalid('真实 run reason 与事件历史不一致');
  if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < current.revision) {
    runRowInvalid('真实 run 修订低于事件历史');
  }
  if (snapshot.revision > current.revision && !isStrictInstant(reconciledAt)) {
    runRowInvalid('真实 run 修订推进缺少和解证据');
  }
  if (TERMINAL_STATES.includes(current.state) && terminalAt === null) {
    runRowInvalid('真实 run 终态缺独立终态事件');
  }
  return { terminalAt, launchCount };
}

/** 锁真实 runs×works 行并取证：只读实际列与 run 自带生产字段，与 store.runGet 交叉核对，
 *  事件历史同事务读取，绝不读取 input.evaluation 自报绑定。 */
function readLockedRunFact(
  store: ProductionEvaluationStore,
  db: PgConnection,
  scope: EvaluationFactScope,
  runId: string,
): ExecutionRunFact | undefined {
  let row: Record<string, unknown> | undefined;
  try {
    row = db.prepare(RUN_LOCK_SQL).get(runId) as Record<string, unknown> | undefined;
  } catch (error) {
    translateStorageError(error, /org_id/i,
      'runs/works 缺 org_id 租户列，请先应用 pg/rls-policies.sql（或含租户列的 schema 迁移）');
  }
  if (row === undefined) return undefined;
  if (String(row.run_id ?? '') !== runId) runRowInvalid('真实 run 身份不符');
  const workId = textOrNull(row.work_id);
  if (workId === null) insufficient('真实 run 缺少 work 归属');
  const stateText = textOrNull(row.state);
  if (stateText === null || !LIFECYCLE_STATES.includes(stateText as RunLifecycleState)) {
    insufficient('真实 run 状态缺失或非法');
  }
  const state = stateText as RunLifecycleState;
  const createdAt = textOrNull(row.created_at);
  const updatedAt = textOrNull(row.updated_at);
  if (createdAt === null || updatedAt === null || !isStrictInstant(createdAt) || !isStrictInstant(updatedAt)) {
    runRowInvalid('真实 run 创建/更新时刻非法');
  }
  const runOrg = textOrNull(row.run_org_id);
  const workOrg = textOrNull(row.work_org_id);
  if (runOrg === null || workOrg === null || runOrg !== workOrg) {
    mismatch('真实 run 租户证据缺失或不一致（runs.org_id/works.org_id）');
  }
  if (runOrg !== scope.tenantId) mismatch('真实 run 跨租户');
  const projectId = textOrNull(row.work_project_id);
  if (projectId === null) insufficient('真实 run 缺少项目归属（works.project_id）');
  if (projectId !== scope.projectId) mismatch('真实 run 跨项目');
  const revision = Number(row.revision);
  if (!Number.isSafeInteger(revision) || revision < 1) runRowInvalid('真实 run 修订号非法');
  const inputDigestColumn = textOrNull(row.input_digest);
  if (inputDigestColumn === null) runRowInvalid('真实 run 缺输入摘要列');
  const inputBodyColumn = row.input_body;
  if (typeof inputBodyColumn !== 'string' || inputBodyColumn === '') runRowInvalid('真实 run 缺输入体列');

  // 同一事务内用 store 正式解码口交叉核对（store.db === db，锁与读在同一连接）。
  // 后投影（runSetResult/runSetDispatchedThrough）只改列 updated_at，decodeRun 不覆盖 body.updatedAt，
  // 故不比较 body.updatedAt 与列 updated_at，仍核对状态/修订/建单时刻/身份。
  const decoded = store.runGet(runId);
  if (!isPlainRecord(decoded)) runRowInvalid('真实 run 读回失败');
  const record = decoded as unknown as RunRecord;
  const snapshot = record.snapshot;
  if (!isPlainRecord(snapshot) || record.runId !== runId || snapshot.state !== state
      || snapshot.revision !== revision
      || record.createdAt !== createdAt || record.workId !== workId) {
    runRowInvalid('真实 run 行与 runGet 交叉核对不符');
  }
  if (typeof record.inputDigest !== 'string' || record.inputDigest.trim() === ''
      || record.inputDigest !== record.inputDigest.trim()
      || record.inputDigest !== inputDigestColumn) {
    runRowInvalid('真实 run 输入摘要与行交叉核对不符');
  }
  // 输入体与摘要不复用自证：input_body 必须是规范 canonical JSON（真实 null 合法），
  // 与 runGet.input 的 canonical 一致，再按生产 runInputDigest（sha256(canonical(input))）重算。
  let parsedInputBody: unknown;
  try {
    parsedInputBody = JSON.parse(inputBodyColumn);
  } catch {
    runRowInvalid('真实 run 输入体列不是合法 JSON');
  }
  if (canonical(parsedInputBody) !== inputBodyColumn) {
    runRowInvalid('真实 run 输入体列不是规范 canonical JSON');
  }
  if (canonical(record.input) !== inputBodyColumn) {
    runRowInvalid('真实 run 输入记录体与输入体列不一致');
  }
  const inputDigest = createHash('sha256').update(inputBodyColumn).digest('hex');
  if (inputDigest !== inputDigestColumn || record.inputDigest !== inputDigest) {
    runRowInvalid('真实 run 输入摘要与输入体复算不符');
  }
  const launchId = snapshot.launchId;
  if (launchId !== undefined && !isTokenOf(launchId)) runRowInvalid('真实 run launchId 非法');
  if (typeof snapshot.cancelRequested !== 'boolean'
      || typeof snapshot.fencingToken !== 'number' || !Number.isSafeInteger(snapshot.fencingToken)
      || snapshot.fencingToken < 0) {
    runRowInvalid('真实 run 快照字段非法');
  }
  const events = readRunEvents(db, runId);
  const history = replayRunHistory(runId, snapshot as unknown as RunSnapshot, record.reconciledAt, events);
  const controlled = readControlledArmConfig(record);
  return {
    runId,
    tenantId: runOrg,
    projectId,
    state,
    createdAt,
    updatedAt,
    terminalAt: history.terminalAt,
    ...(launchId === undefined ? {} : { launchId }),
    inputDigest,
    armConfig: controlled.config,
    configDigest: controlled.digest,
    launchCount: history.launchCount,
  };
}

function isPgConnectionLike(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  return typeof value.prepare === 'function' && typeof value.transaction === 'function';
}

/** 生产装配：只用同一 store.db 连接与事务，委托真实事实账本与 W5B 领域服务。 */
export function createProductionEvaluationExecution(
  deps: ProductionEvaluationExecutionDeps,
): EvaluationExecution {
  if (!isPlainRecord(deps) || !isPlainRecord(deps.store) || typeof deps.store.runGet !== 'function'
      || typeof deps.now !== 'function') {
    runtimeInvalid('生产执行适配依赖不完整');
  }
  if (!isPgConnectionLike(deps.db)) runtimeInvalid('生产执行适配缺少可用 PG 连接');
  const store = deps.store;
  if (store.db !== deps.db) {
    runtimeInvalid('run 存储连接与事实库连接不一致：锁与事实账本必须在同一连接同一事务');
  }
  const connection = deps.db;
  const facts = createEvaluationFactStore(connection);
  let txScope: EvaluationFactScope | undefined;
  let txLockedPrereg: LockedPreregistrationRecord | undefined;
  const requireTransaction = (label: string): void => {
    if (txScope === undefined) runtimeInvalid(`${label} 必须在事务锁内调用`);
  };

  return createEvaluationExecution({
    facts,
    now: deps.now,
    transaction<T>(scope: EvaluationFactScope, work: () => T): T {
      validateScopeShape(scope);
      if (txScope !== undefined) runtimeInvalid('评测执行事务不支持嵌套');
      return connection.transaction(() => {
        txScope = scope;
        try {
          const row = readLockedPreregistrationRow(connection, scope);
          if (row === undefined) throw new PlatformError('INSUFFICIENT_EVIDENCE', '同域密封登记不存在');
          txLockedPrereg = validateLockedPreregistration(row, scope);
          return work();
        } finally {
          txScope = undefined;
          txLockedPrereg = undefined;
        }
      });
    },
    preregistrations: {
      getAndLock(scope: EvaluationFactScope): LockedPreregistrationRecord | undefined {
        requireTransaction('预登记加锁');
        if (txScope === undefined || !sameScope(scope, txScope)) {
          mismatch('预登记加锁事实域与事务域不一致');
        }
        return txLockedPrereg;
      },
    },
    runs: {
      getAndLock(scope: EvaluationFactScope, runId: string): ExecutionRunFact | undefined {
        requireTransaction('真实 run 加锁');
        if (txScope === undefined || !sameScope(scope, txScope)) {
          mismatch('真实 run 加锁事实域与事务域不一致');
        }
        if (!isTokenOf(runId)) insufficient('runId 非法');
        return readLockedRunFact(store, connection, scope, runId);
      },
    },
  });
}

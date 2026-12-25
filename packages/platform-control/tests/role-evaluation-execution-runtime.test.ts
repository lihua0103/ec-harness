/** W5F 生产执行适配测试（无库合同验证）：独立的先写后读内存 PG 适配（不 mock 五口），走真实
 *  createEvaluationFactStore + W5B createEvaluationExecution，验证同事务锁登记、真实
 *  runs×works run 取证、run_events 真实状态机重放、受控四维配置复原（model/临床角色/release/
 *  知识快照）与冻结原件全量比较、输入摘要不自嵌、终态时刻取独立终态事件（不受后投影
 *  updated_at 影响）、重试伪首次 BIND 拒绝、批次 SAFETY 空 run 与事务锁/回滚合同。
 *  PG 实测不在本组执行：内存适配按真实 SQL 与同步事务语义模拟（FOR UPDATE 必须在事务内、
 *  唯一冲突 23505、失败回滚），不伪报真实数据库实测。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonical } from '../src/canonical.js';
import { computePreregistrationDigest } from '../src/training/preregistration.js';
import { createEvaluationFactStore } from '../src/training/role-evaluation-fact-store.js';
import { sha256Canonical } from '../src/training/role-evaluation-fact-ports.js';
import {
  createProductionEvaluationExecution,
  type ProductionEvaluationStore,
} from '../src/training/role-evaluation-execution-runtime.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import type { RunRecord } from '../src/store.js';

type MemoryRow = Record<string, unknown>;
interface MemoryStatement {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number };
  all(...params: unknown[]): unknown;
}

/** 独立内存 PG 适配：只支持本适配器实际使用的真实 SQL 语句；事务内 FOR UPDATE、唯一冲突 23505、
 *  失败回滚都按 PG 语义模拟，语句记录可核是否都在事务内；未识别 SQL 一律抛错防伪绿。 */
class MemoryDb {
  readonly preregistrations = new Map<string, MemoryRow>();
  readonly runs = new Map<string, MemoryRow>();
  readonly works = new Map<string, MemoryRow>();
  readonly runEvents = new Map<string, MemoryRow[]>();
  facts: MemoryRow[] = [];
  transactionDepth = 0;
  readonly queries: Array<{ sql: string; inTransaction: boolean }> = [];

  prepare(sql: string): MemoryStatement {
    const flat = sql.replace(/\s+/g, ' ').trim();
    return {
      get: (...params: unknown[]) => this.selectGet(flat, params),
      run: (...params: unknown[]) => this.mutateRun(flat, params),
      all: (...params: unknown[]) => this.selectAll(flat, params),
    };
  }

  transaction<T>(callback: () => T): T {
    const backup = this.facts.map((row) => ({ ...row }));
    this.transactionDepth += 1;
    try {
      return callback();
    } catch (error) {
      this.facts = backup;
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  private record(flat: string): void {
    this.queries.push({ sql: flat, inTransaction: this.transactionDepth > 0 });
  }

  private selectGet(flat: string, params: readonly unknown[]): unknown {
    this.record(flat);
    if (/FOR UPDATE/i.test(flat) && this.transactionDepth === 0) {
      throw new Error('FOR UPDATE cannot be used outside a transaction block');
    }
    if (flat.startsWith('SELECT preregistration_id, digest, set_id')) {
      return this.preregistrations.get(String(params[0]));
    }
    if (flat.includes('FROM runs r JOIN works w ON r.work_id = w.work_id')) {
      const run = this.runs.get(String(params[0]));
      if (run === undefined) return undefined;
      const work = this.works.get(String(run.work_id));
      if (work === undefined) return undefined;
      return {
        run_id: run.run_id,
        work_id: run.work_id,
        state: run.state,
        revision: run.revision,
        created_at: run.created_at,
        updated_at: run.updated_at,
        input_digest: run.input_digest,
        input_body: run.input_body,
        run_org_id: run.org_id,
        work_org_id: work.org_id,
        work_project_id: work.project_id,
        body: run.body,
      };
    }
    throw new Error(`UNEXPECTED_SELECT: ${flat}`);
  }

  private mutateRun(flat: string, params: readonly unknown[]): { changes: number } {
    this.record(flat);
    if (flat.startsWith('INSERT INTO role_evaluation_execution_facts')) {
      const row: MemoryRow = {
        tenant_id: params[0],
        project_id: params[1],
        preregistration_id: params[2],
        evaluation_set_id: params[3],
        kind: params[4],
        fact_key: params[5],
        run_id: params[6],
        actor_id: params[7],
        created_at: params[8],
        payload: params[9],
      };
      const duplicate = this.facts.some((item) => item.tenant_id === row.tenant_id
        && item.project_id === row.project_id && item.preregistration_id === row.preregistration_id
        && item.evaluation_set_id === row.evaluation_set_id && item.kind === row.kind
        && item.fact_key === row.fact_key);
      if (duplicate) {
        const error = new Error('duplicate key value violates unique constraint') as Error & { code?: string };
        error.code = '23505';
        throw error;
      }
      this.facts.push(row);
      return { changes: 1 };
    }
    throw new Error(`UNEXPECTED_WRITE: ${flat}`);
  }

  private selectAll(flat: string, params: readonly unknown[]): unknown {
    this.record(flat);
    if (flat.startsWith('SELECT tenant_id, project_id, preregistration_id, evaluation_set_id, kind, fact_key')) {
      return this.facts
        .filter((row) => row.tenant_id === params[0] && row.project_id === params[1]
          && row.preregistration_id === params[2] && row.evaluation_set_id === params[3])
        .sort((left, right) => String(left.created_at).localeCompare(String(right.created_at))
          || String(left.kind).localeCompare(String(right.kind))
          || String(left.fact_key).localeCompare(String(right.fact_key)))
        .map((row) => ({ ...row }));
    }
    if (flat === 'SELECT sequence, revision, event, actor, created_at FROM run_events WHERE run_id=? ORDER BY sequence ASC') {
      const rows = this.runEvents.get(String(params[0])) ?? [];
      return rows.map((row) => ({ ...row })).sort((left, right) => Number(left.sequence) - Number(right.sequence));
    }
    throw new Error(`UNEXPECTED_ALL: ${flat}`);
  }
}

function memoryStore(db: MemoryDb): ProductionEvaluationStore {
  return {
    db: db as unknown as PgConnection,
    runGet(runId: string): RunRecord | undefined {
      const row = db.runs.get(runId);
      if (row === undefined) return undefined;
      const body = JSON.parse(String(row.body)) as Record<string, unknown>;
      const snapshot = body.snapshot as { revision?: unknown } | undefined;
      if (body.runId !== String(row.run_id) || snapshot?.revision !== Number(row.revision)) {
        throw new Error('RUN_RECORD_CHANGED');
      }
      // 与 PgPlatformStore.decodeRun（pg-platform-store.ts:514-536）同口径：
      // 只用列 result_body/dispatched_through 投影，不覆盖 body.updatedAt。
      return {
        ...body,
        workId: body.workId ?? (row.work_id ? String(row.work_id) : null),
        ...(body.idempotencyKey === undefined && row.idempotency_key
          ? { idempotencyKey: String(row.idempotency_key) }
          : {}),
        model: body.model ?? null,
        anchor: body.anchor ?? null,
        dispatchedThrough:
          row.dispatched_through === null || row.dispatched_through === undefined
            ? body.dispatchedThrough ?? null
            : Number(row.dispatched_through),
        result:
          row.result_body === null || row.result_body === undefined
            ? body.result ?? null
            : (JSON.parse(String(row.result_body)) as RunRecord['result']),
      } as unknown as RunRecord;
    },
  };
}

const hasCode = (code: string) => (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;

const SCOPE = {
  tenantId: 'tenant-1',
  projectId: 'proj-1',
  preregistrationId: 'prereg-1',
  evaluationSetId: 'set-1',
};
const REGISTERED_AT = '2026-12-22T00:00:00.000Z';
const RUN_CREATED = '2026-12-22T00:30:00.000Z';
const TERMINAL_AT = '2026-12-22T01:30:00.000Z';
const REGISTRANT = 'registrant-1';
const EMPTY_BARRIER = { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false };
const FULL_BARRIER = { inputsSettled: true, descendantsDone: true, artifactsRegistered: true, cleanedUp: true };
const INPUT_1: Record<string, unknown> = { task: 'role-evaluation', case: 'case-1' };
const INPUT_2: Record<string, unknown> = { task: 'role-evaluation', case: 'case-2' };
/** 与生产 runInputDigest（runs.ts:27-42：sha256(canonical(input))，canonical 来自 canonical.ts）同算法。 */
const inputDigestOf = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');
const INPUT_DIGEST_1 = inputDigestOf(INPUT_1);
const INPUT_DIGEST_2 = inputDigestOf(INPUT_2);

function modelOf(tag: string): MemoryRow {
  return {
    selectionId: `sel-${tag}`,
    provider: 'provider-a',
    model: `model-${tag}`,
    adapter: 'adapter-a',
    adapterVersion: '1.0.0',
    catalogId: 'catalog-a',
    catalogDigest: sha256Canonical({ catalog: 'a' }),
    runtimeBundleDigest: sha256Canonical({ runtime: 'a' }),
    verification: 'platform-verified',
    capabilities: { contextWindow: 128000, maxOutputTokens: 8192, modalities: ['text'], toolUse: 'yes', reasoning: 'yes' },
    options: {},
    selectionSource: 'catalog-default',
    selectedAt: REGISTERED_AT,
  };
}
function armConfigOf(tag: string): MemoryRow {
  return {
    model: modelOf(tag),
    role: { id: `role-${tag}`, version: '1' },
    release: {
      appId: `app-${tag}`, appVersion: '1.0.0', releaseDigest: sha256Canonical({ release: tag }),
    },
    knowledge: { snapshotDigest: sha256Canonical({ knowledge: tag }) },
  };
}
type ArmId = 'arm-a' | 'arm-b' | 'arm-c';
function armConfig(armId: ArmId): MemoryRow {
  return armConfigOf(armId.slice(-1));
}

const SAMPLES = [
  { sourceFamilyId: 'fam-1', caseId: 'case-1', inputDigest: INPUT_DIGEST_1, template: 'tpl-1', scenario: 'scn-1' },
  { sourceFamilyId: 'fam-2', caseId: 'case-2', inputDigest: INPUT_DIGEST_2, template: 'tpl-2', scenario: 'scn-2' },
];
const ARM_KINDS: ReadonlyArray<readonly [ArmId, string]> = [
  ['arm-a', 'collaboration'], ['arm-b', 'single-run'], ['arm-c', 'fixed-script'],
];

function sealedPreregistrationContent(): { content: Record<string, unknown>; digest: string } {
  const content: Record<string, unknown> = {
    schemaVersion: 'preregistration/v1',
    preregistrationId: 'prereg-1',
    sealed: true,
    evaluationSet: { setId: 'set-1', cases: SAMPLES.map((sample) => ({ ...sample })) },
    strata: { layers: [{ layer: 'l1', caseIds: ['case-1', 'case-2'] }] },
    arms: ARM_KINDS.map(([armId, kind]) => ({ armId, kind, ...armConfig(armId) })),
    contaminationDeclaration: {
      seenIds: ['hist-1'],
      knownMasterDigests: ['master-1'],
      knownAuthors: ['author-1'],
      noHistory: { seenIds: false, knownMasterDigests: false, knownAuthors: false },
    },
    now: REGISTERED_AT,
  };
  const digest = computePreregistrationDigest(content);
  content.preregistrationDigest = digest;
  return { content, digest };
}

function preregRow(overrides: MemoryRow = {}): MemoryRow {
  const { content, digest } = sealedPreregistrationContent();
  return {
    preregistration_id: 'prereg-1',
    digest,
    set_id: 'set-1',
    role_id: 'dm',
    scenario_id: 'scenario-1',
    content: JSON.stringify(content),
    registered_at: REGISTERED_AT,
    created_by: REGISTRANT,
    tenant_id: 'tenant-1',
    project_id: 'proj-1',
    ...overrides,
  };
}

interface RunOptions {
  runId?: string;
  armId?: ArmId;
  config?: MemoryRow;
  state?: string;
  updatedAt?: string;
  orgId?: string | null;
  workOrgId?: string | null;
  projectId?: string | null;
  launchId?: string;
  fencingToken?: number;
  revision?: number;
  cancelRequested?: boolean;
  barrier?: MemoryRow;
  reason?: string;
  reconciledAt?: string;
  inputDigest?: string;
  input?: unknown;
  recordInput?: unknown;
  inputBody?: string;
  model?: unknown;
  roleSelection?: unknown;
  releaseOverride?: MemoryRow;
  knowledge?: unknown;
}

function runRow(options: RunOptions = {}): { run: MemoryRow; work: MemoryRow } {
  const runId = options.runId ?? 'run-1';
  const workId = 'work-1';
  const state = options.state ?? 'QUEUED';
  const updatedAt = options.updatedAt ?? RUN_CREATED;
  const config = options.config ?? armConfig(options.armId ?? 'arm-a');
  const release = (options.releaseOverride ?? config.release) as MemoryRow;
  const input = 'input' in options ? options.input : INPUT_1;
  const inputBody = options.inputBody ?? canonical(input);
  const inputDigest = options.inputDigest ?? inputDigestOf(input);
  const recordInput = 'recordInput' in options ? options.recordInput : input;
  const model = options.model !== undefined ? options.model : config.model;
  const roleSelection = options.roleSelection !== undefined
    ? options.roleSelection
    : { topics: ['dm'], roles: [config.role as MemoryRow] };
  const knowledge = options.knowledge !== undefined
    ? options.knowledge
    : {
      snapshotDigest: (config.knowledge as MemoryRow).snapshotDigest,
      total: 1, pluginId: 'kn-plugin', boundAt: RUN_CREATED,
    };
  const snapshot: MemoryRow = {
    runId,
    state,
    revision: options.revision ?? 1,
    cancelRequested: options.cancelRequested ?? false,
    fencingToken: options.fencingToken ?? 0,
    barrier: options.barrier ?? { ...EMPTY_BARRIER },
    ...(options.launchId === undefined ? {} : { launchId: options.launchId }),
    ...(options.reason === undefined ? {} : { reason: options.reason }),
  };
  const record: MemoryRow = {
    runId,
    workId,
    appId: release.appId,
    appVersion: release.appVersion,
    releaseDigest: release.releaseDigest,
    planDigest: sha256Canonical({ plan: runId }),
    inputDigest,
    input: recordInput,
    model,
    clinicalRoleSelection: roleSelection,
    knowledge,
    dispatchedThrough: null,
    result: null,
    snapshot,
    createdAt: RUN_CREATED,
    updatedAt,
    ...(options.reconciledAt === undefined ? {} : { reconciledAt: options.reconciledAt }),
  };
  const work: MemoryRow = {
    work_id: workId,
    project_id: options.projectId === undefined ? 'proj-1' : options.projectId,
    org_id: options.workOrgId === undefined ? 'tenant-1' : options.workOrgId,
  };
  const run: MemoryRow = {
    run_id: runId,
    work_id: workId,
    state,
    revision: snapshot.revision,
    created_at: RUN_CREATED,
    updated_at: updatedAt,
    input_digest: inputDigest,
    input_body: inputBody,
    result_body: null,
    dispatched_through: null,
    org_id: options.orgId === undefined ? 'tenant-1' : options.orgId,
    body: JSON.stringify(record),
  };
  return { run, work };
}

function addRun(db: MemoryDb, runId: string, options: RunOptions = {}): void {
  const { run, work } = runRow({ ...options, runId });
  db.runs.set(runId, run);
  db.works.set(String(work.work_id), work);
}

function eventRows(runId: string, specs: Array<{ at: string; event: MemoryRow }>): MemoryRow[] {
  return specs.map((spec, index) => ({
    sequence: index + 1,
    run_id: runId,
    revision: index + 2,
    event: JSON.stringify(spec.event),
    actor: 'worker-supervisor',
    created_at: spec.at,
  }));
}

type TerminalName = 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNKNOWN';
function terminalTrace(terminal: TerminalName, terminalAt: string): Array<{ at: string; event: MemoryRow }> {
  if (terminal === 'CANCELLED') return [{ at: terminalAt, event: { type: 'cancel' } }];
  const base = [
    { at: '2026-12-22T01:05:00.000Z', event: { type: 'dispatch', launchId: 'launch-1', fencingToken: 1 } },
    { at: '2026-12-22T01:06:00.000Z', event: { type: 'started' } },
  ];
  if (terminal === 'SUCCEEDED') {
    return [
      ...base,
      { at: '2026-12-22T01:07:00.000Z', event: { type: 'barrier', barrier: { ...FULL_BARRIER } } },
      { at: terminalAt, event: { type: 'finish', exitProven: true } },
    ];
  }
  if (terminal === 'FAILED') return [...base, { at: terminalAt, event: { type: 'fail', reason: 'worker failed' } }];
  return [...base, { at: terminalAt, event: { type: 'unknown', reason: 'worker lost' } }];
}

function addTerminalRun(db: MemoryDb, runId: string, terminal: TerminalName, terminalAt: string, extra: RunOptions = {}): void {
  const specs = terminalTrace(terminal, terminalAt);
  const cancelOnly = terminal === 'CANCELLED';
  const { run, work } = runRow({
    ...extra,
    runId,
    armId: extra.armId ?? 'arm-a',
    state: terminal,
    revision: specs.length + 1,
    updatedAt: extra.updatedAt ?? terminalAt,
    launchId: cancelOnly ? undefined : 'launch-1',
    fencingToken: cancelOnly ? 0 : 1,
    cancelRequested: cancelOnly,
    barrier: terminal === 'SUCCEEDED' ? { ...FULL_BARRIER } : { ...EMPTY_BARRIER },
    ...(terminal === 'FAILED' ? { reason: 'worker failed' } : {}),
    ...(terminal === 'UNKNOWN' ? { reason: 'worker lost' } : {}),
  });
  db.runs.set(runId, run);
  db.works.set(String(work.work_id), work);
  db.runEvents.set(runId, eventRows(runId, specs));
}

/** 测试侧模拟真实后投影（run-artifacts.ts:291-296 runSetResult、:376-384 runSetDispatchedThrough
 *  只写列与 updated_at，不写 body.updatedAt；:298-314 runMarkReconciled 同写 body+updated_at+revision）。 */
function applyPostProjection(
  db: MemoryDb,
  runId: string,
  at: string,
  options: { reconcile?: boolean } = {},
): void {
  const row = db.runs.get(runId);
  if (row === undefined) throw new Error('applyPostProjection: missing row');
  row.updated_at = at;
  row.result_body = JSON.stringify({ finalResponse: 'done', at });
  row.dispatched_through = 1;
  if (options.reconcile === true) {
    const body = JSON.parse(String(row.body)) as MemoryRow;
    const snapshot = body.snapshot as MemoryRow;
    body.reconciledAt = at;
    body.updatedAt = at;
    snapshot.revision = Number(snapshot.revision) + 1;
    row.revision = snapshot.revision;
    row.body = JSON.stringify(body);
  }
}

const FREEZE_DECLARATION = {
  sources: { seenIds: ['hist-1'], knownMasterDigests: ['master-1'], knownAuthors: ['author-1'] },
  strata: [{ layer: 'l1', caseIds: ['case-1', 'case-2'] }],
  samples: SAMPLES.map((sample) => ({ ...sample })),
  arms: ARM_KINDS.map(([armId, kind]) => ({ armId, kind, config: armConfig(armId) })),
  clusters: [{ clusterId: 'cluster-1', sampleIds: ['case-1', 'case-2'], seenIds: [], masterDigests: [], authors: [] }],
};
const freezeCommand = (): MemoryRow => ({ kind: 'freeze', ...FREEZE_DECLARATION });
const bindCommand = (overrides: MemoryRow = {}): MemoryRow => ({
  kind: 'bind', sampleId: 'case-1', armId: 'arm-a', attempt: 1, runId: 'run-1', ...overrides,
});

function fixture() {
  const db = new MemoryDb();
  db.preregistrations.set('prereg-1', preregRow());
  addRun(db, 'run-1');
  const store = memoryStore(db);
  let clock = '2026-12-22T01:00:00.000Z';
  const runtime = createProductionEvaluationExecution({
    store,
    db: db as unknown as PgConnection,
    now: () => clock,
  });
  return { db, store, runtime, setNow: (value: string) => { clock = value; } };
}

test('W5F 五命令主链路：受控真实 run 配置与事件重放、BIND 持久化、终态取独立事件、批次 SAFETY 空 run', () => {
  const { db, runtime, setNow } = fixture();
  const scope = { ...SCOPE };
  const frozen = runtime.execute(scope, 'actor-freeze', freezeCommand());
  assert.deepEqual(frozen, { kind: 'FREEZE', key: '@', runId: null });
  const bound = runtime.execute(scope, 'actor-bind', bindCommand());
  assert.equal(bound.kind, 'BIND');
  assert.equal(bound.key, JSON.stringify(['case-1', 'arm-a', 1]));
  assert.equal(bound.runId, 'run-1');

  addTerminalRun(db, 'run-1', 'SUCCEEDED', TERMINAL_AT);
  setNow('2026-12-22T02:00:00.000Z');
  const collected = runtime.execute(scope, 'actor-collect', { kind: 'collect', runId: 'run-1' });
  assert.equal(collected.kind, 'TERMINAL');
  setNow('2026-12-22T03:00:00.000Z');
  const scored = runtime.execute(scope, 'actor-score', {
    kind: 'score', runId: 'run-1', score: 0.9, passed: true,
    clinicalDegradation: false, clinicalCriticalError: false,
  });
  assert.equal(scored.kind, 'SCORE');
  setNow('2026-12-22T04:00:00.000Z');
  const safety = runtime.execute(scope, 'actor-safety', {
    kind: 'safety', newCriticalClinicalErrors: 0, oldScenarioDegradation: false,
  });
  assert.equal(safety.kind, 'SAFETY');

  const facts = createEvaluationFactStore(db as unknown as PgConnection).list(scope);
  assert.deepEqual(facts.map((fact) => fact.kind).sort(), ['BIND', 'FREEZE', 'SAFETY', 'SCORE', 'TERMINAL']);
  const bindFact = facts.find((fact) => fact.kind === 'BIND');
  assert.equal(bindFact?.payload.runConfigDigest, sha256Canonical(armConfig('arm-a')));
  assert.equal(bindFact?.payload.preregistrationDigest, sealedPreregistrationContent().digest);
  const terminalFact = facts.find((fact) => fact.kind === 'TERMINAL');
  assert.equal(terminalFact?.payload.terminalAt, TERMINAL_AT);
  const safetyFact = facts.find((fact) => fact.kind === 'SAFETY');
  assert.equal(safetyFact?.runId, null, '批次 SAFETY 必须空 run');
  assert.deepEqual(runtime.ports.actualSafetyGate({
    tenantId: scope.tenantId, projectId: scope.projectId,
    preregistrationId: scope.preregistrationId, evaluationSetId: scope.evaluationSetId,
  }), { newCriticalClinicalErrors: 0, oldScenarioDegradation: false });
  const attempts = runtime.ports.actualAttempts({
    tenantId: scope.tenantId, projectId: scope.projectId,
    preregistrationId: scope.preregistrationId, evaluationSetId: scope.evaluationSetId,
  });
  assert.ok(attempts);
  assert.equal(attempts!.length, 1);
  assert.equal(attempts![0]!.outcome, 'SUCCEEDED');
  assert.equal(attempts![0]!.passed, true);

  assert.ok(db.queries.some((query) => query.sql.includes('FOR UPDATE')));
  assert.ok(db.queries.every((query) => !/FOR UPDATE/i.test(query.sql) || query.inTransaction));
  assert.ok(db.queries.some((query) => query.sql.startsWith('SELECT sequence, revision, event, actor, created_at FROM run_events')
    && query.inTransaction));
});

test('W5F 登记锁：四域/登记人/封存摘要与缺列迁移均 fail-closed', () => {
  const scope = { ...SCOPE };
  {
    const { db, runtime } = fixture();
    db.preregistrations.set('prereg-1', preregRow({ tenant_id: 'tenant-x' }));
    assert.throws(() => runtime.execute(scope, 'actor-freeze', freezeCommand()), hasCode('PREREGISTRATION_MISMATCH'));
  }
  {
    const { db, runtime } = fixture();
    db.preregistrations.set('prereg-1', preregRow({ project_id: null }));
    assert.throws(() => runtime.execute(scope, 'actor-freeze', freezeCommand()), hasCode('PREREGISTRATION_MISMATCH'));
  }
  {
    const { db, runtime } = fixture();
    db.preregistrations.delete('prereg-1');
    assert.throws(() => runtime.execute(scope, 'actor-freeze', freezeCommand()), hasCode('INSUFFICIENT_EVIDENCE'));
  }
  {
    const { db, runtime } = fixture();
    db.preregistrations.set('prereg-1', preregRow({ created_by: '' }));
    assert.throws(() => runtime.execute(scope, 'actor-freeze', freezeCommand()), hasCode('INSUFFICIENT_EVIDENCE'));
  }
  {
    const { db, runtime } = fixture();
    db.preregistrations.set('prereg-1', preregRow({ digest: 'f'.repeat(64) }));
    assert.throws(() => runtime.execute(scope, 'actor-freeze', freezeCommand()), hasCode('PREREGISTRATION_DIGEST_INVALID'));
  }
  {
    const { db, runtime } = fixture();
    db.preregistrations.set('prereg-1', preregRow({ set_id: 'set-x' }));
    assert.throws(() => runtime.execute(scope, 'actor-freeze', freezeCommand()), hasCode('PREREGISTRATION_MISMATCH'));
  }
  {
    const { db, runtime } = fixture();
    const original = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (sql.includes('role_evaluation_preregistrations')) {
        return {
          get: () => { throw new Error('column "tenant_id" does not exist'); },
          run: () => { throw new Error('unused'); },
          all: () => { throw new Error('unused'); },
        };
      }
      return original(sql);
    }) as typeof db.prepare;
    assert.throws(() => runtime.execute(scope, 'actor-freeze', freezeCommand()), hasCode('ROLE_EVALUATION_STORAGE_NOT_MIGRATED'));
  }
});

test('W5F 真实 run 受控配置复原：缺/多义/漂移/伪 input/跨域/坏行一律拒绝', () => {
  const scope = { ...SCOPE };
  const bindWith = (mutate: (db: MemoryDb, runtime: ReturnType<typeof fixture>['runtime']) => void): void => {
    const f = fixture();
    f.runtime.execute(scope, 'actor-freeze', freezeCommand());
    mutate(f.db, f.runtime);
    assert.throws(() => f.runtime.execute(scope, 'actor-bind', bindCommand()), hasCode('PREREGISTRATION_MISMATCH'));
  };
  const rejectBind = (code: string, options: RunOptions): void => {
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    addRun(db, 'run-1', options);
    assert.throws(() => runtime.execute(scope, 'actor-bind', bindCommand()), hasCode(code));
  };

  {
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    db.runs.delete('run-1');
    assert.throws(() => runtime.execute(scope, 'actor-bind', bindCommand()), hasCode('INSUFFICIENT_EVIDENCE'));
  }
  bindWith((db) => addRun(db, 'run-1', { orgId: 'tenant-x' }));
  bindWith((db) => addRun(db, 'run-1', { workOrgId: null }));
  bindWith((db) => addRun(db, 'run-1', { projectId: 'proj-x' }));
  bindWith((db) => addRun(db, 'run-1', { input: INPUT_2 }));
  // 伪 input.evaluation 自报匹配密封样本也不能救真实 inputDigest 不符
  bindWith((db) => addRun(db, 'run-1', {
    input: {
      task: 'role-evaluation', case: 'case-1',
      evaluation: { preregistrationId: 'prereg-1', evaluationSetId: 'set-1', inputDigest: INPUT_DIGEST_1, armId: 'arm-a' },
    },
  }));
  bindWith((db) => addRun(db, 'run-1', { model: modelOf('drift') }));
  bindWith((db) => addRun(db, 'run-1', { roleSelection: { topics: ['dm'], roles: [{ id: 'role-other', version: '1' }] } }));
  bindWith((db) => addRun(db, 'run-1', {
    releaseOverride: { appId: 'app-a', appVersion: '1.0.0', releaseDigest: sha256Canonical({ release: 'drift' }) },
  }));
  bindWith((db) => addRun(db, 'run-1', { knowledge: { snapshotDigest: sha256Canonical({ knowledge: 'drift' }) } }));

  rejectBind('INSUFFICIENT_EVIDENCE', { model: null });
  rejectBind('INSUFFICIENT_EVIDENCE', { roleSelection: { topics: ['dm'], roles: [] } });
  rejectBind('INSUFFICIENT_EVIDENCE', {
    roleSelection: { topics: ['dm'], roles: [{ id: 'role-a', version: '1' }, { id: 'role-b', version: '1' }] },
  });
  rejectBind('INSUFFICIENT_EVIDENCE', { knowledge: null });
  rejectBind('INSUFFICIENT_EVIDENCE', {
    releaseOverride: { appId: 'app-a', appVersion: '1.0.0', releaseDigest: 'not-a-digest' },
  });
  {
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    const row = db.runs.get('run-1');
    if (row === undefined) throw new Error('missing run');
    row.input_digest = null;
    assert.throws(() => runtime.execute(scope, 'actor-bind', bindCommand()), hasCode('ROLE_EVALUATION_RUN_ROW_INVALID'));
  }
  {
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    const row = db.runs.get('run-1');
    if (row === undefined) throw new Error('missing run');
    row.input_digest = INPUT_DIGEST_2;
    assert.throws(() => runtime.execute(scope, 'actor-bind', bindCommand()), hasCode('ROLE_EVALUATION_RUN_ROW_INVALID'));
  }
  {
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    const original = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (sql.includes('FROM runs r JOIN works w')) {
        return {
          get: () => { throw new Error('column "org_id" does not exist'); },
          run: () => { throw new Error('unused'); },
          all: () => { throw new Error('unused'); },
        };
      }
      return original(sql);
    }) as typeof db.prepare;
    assert.throws(() => runtime.execute(scope, 'actor-bind', bindCommand()), hasCode('ROLE_EVALUATION_STORAGE_NOT_MIGRATED'));
  }
});

test('W5F 绑定约束：错臂/复用/已启动/重试伪首次拒绝，真实生产数据绑定成功且不信任 input.evaluation', () => {
  const scope = { ...SCOPE };
  {
    const { runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    assert.throws(() => runtime.execute(scope, 'actor-bind', bindCommand({ armId: 'arm-b' })), hasCode('PREREGISTRATION_MISMATCH'));
  }
  {
    // 真实输入自带 input.evaluation 自报与密封样本一致的摘要/错臂：按真实 input 重算摘要仍不符，拒绝
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    const forgedInput = {
      task: 'role-evaluation', case: 'case-1',
      evaluation: { inputDigest: INPUT_DIGEST_1, armId: 'arm-b', extra: 'x' },
    };
    const row = db.runs.get('run-1');
    if (row === undefined) throw new Error('missing run');
    const body = JSON.parse(String(row.body)) as MemoryRow;
    body.input = forgedInput;
    body.inputDigest = inputDigestOf(forgedInput);
    row.body = JSON.stringify(body);
    row.input_body = canonical(forgedInput);
    row.input_digest = inputDigestOf(forgedInput);
    assert.throws(() => runtime.execute(scope, 'actor-bind', bindCommand()), hasCode('PREREGISTRATION_MISMATCH'));
  }
  {
    const { runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    assert.equal(runtime.execute(scope, 'actor-bind', bindCommand()).kind, 'BIND');
    assert.throws(
      () => runtime.execute(scope, 'actor-bind', bindCommand({ sampleId: 'case-2' })),
      hasCode('PREREGISTRATION_MISMATCH'),
    );
  }
  {
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    const specs = terminalTrace('SUCCEEDED', TERMINAL_AT);
    const { run, work } = runRow({
      runId: 'run-1', state: 'RUNNING', revision: 3, launchId: 'launch-1', fencingToken: 1,
      updatedAt: '2026-12-22T01:06:00.000Z',
    });
    db.runs.set('run-1', run);
    db.works.set('work-1', work);
    db.runEvents.set('run-1', eventRows('run-1', specs.slice(0, 2)));
    assert.throws(() => runtime.execute(scope, 'actor-bind', bindCommand()), hasCode('PREREGISTRATION_MISMATCH'));
  }
  {
    // retry 回到 QUEUED：launchId 已清空但事件历史有 dispatch，禁止伪首次 BIND
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    const specs = [
      { at: '2026-12-22T01:05:00.000Z', event: { type: 'dispatch', launchId: 'launch-1', fencingToken: 1 } },
      { at: '2026-12-22T01:06:00.000Z', event: { type: 'started' } },
      { at: '2026-12-22T01:07:00.000Z', event: { type: 'retry', reason: 'gateway reset' } },
    ];
    const { run, work } = runRow({
      runId: 'run-1', state: 'QUEUED', revision: 4, fencingToken: 1,
      updatedAt: '2026-12-22T01:07:00.000Z',
    });
    db.runs.set('run-1', run);
    db.works.set('work-1', work);
    db.runEvents.set('run-1', eventRows('run-1', specs));
    assert.throws(() => runtime.execute(scope, 'actor-bind', bindCommand()), hasCode('PREREGISTRATION_MISMATCH'));
  }
  {
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    addTerminalRun(db, 'run-1', 'SUCCEEDED', TERMINAL_AT);
    assert.throws(() => runtime.execute(scope, 'actor-bind', bindCommand()), hasCode('PREREGISTRATION_MISMATCH'));
  }
});

test('W5F 终态事件与状态机：缺事件/伪事件/坏状态机拒绝，后投影 updated_at 不改终态时刻', () => {
  const scope = { ...SCOPE };
  const collectWith = (mutate: (db: MemoryDb, runtime: ReturnType<typeof fixture>['runtime']) => void, code: string): void => {
    const f = fixture();
    assert.equal(f.runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    assert.equal(f.runtime.execute(scope, 'actor-bind', bindCommand()).kind, 'BIND');
    mutate(f.db, f.runtime);
    f.setNow('2026-12-22T05:00:00.000Z');
    assert.throws(() => f.runtime.execute(scope, 'actor-collect', { kind: 'collect', runId: 'run-1' }), hasCode(code));
  };
  collectWith((db) => {
    addRun(db, 'run-1', { state: 'SUCCEEDED', updatedAt: TERMINAL_AT });
  }, 'ROLE_EVALUATION_RUN_ROW_INVALID');
  collectWith((db) => {
    const specs = [
      ...terminalTrace('FAILED', TERMINAL_AT).slice(0, 2),
      { at: TERMINAL_AT, event: { type: 'fail', reason: 'worker failed' } },
    ];
    const { run, work } = runRow({
      runId: 'run-1', state: 'SUCCEEDED', revision: specs.length + 1, launchId: 'launch-1',
      fencingToken: 1, updatedAt: TERMINAL_AT, barrier: { ...FULL_BARRIER },
    });
    db.runs.set('run-1', run);
    db.works.set('work-1', work);
    db.runEvents.set('run-1', eventRows('run-1', specs));
  }, 'ROLE_EVALUATION_RUN_ROW_INVALID');
  collectWith((db) => {
    const specs = [
      { at: '2026-12-22T01:05:00.000Z', event: { type: 'dispatch', launchId: 'launch-1', fencingToken: 1 } },
      { at: '2026-12-22T01:06:00.000Z', event: { type: 'started' } },
      { at: TERMINAL_AT, event: { type: 'finish', exitProven: true } },
    ];
    const { run, work } = runRow({
      runId: 'run-1', state: 'SUCCEEDED', revision: specs.length + 1, launchId: 'launch-1',
      fencingToken: 1, updatedAt: TERMINAL_AT, barrier: { ...FULL_BARRIER },
    });
    db.runs.set('run-1', run);
    db.works.set('work-1', work);
    db.runEvents.set('run-1', eventRows('run-1', specs));
  }, 'ROLE_EVALUATION_RUN_ROW_INVALID');
  collectWith((db) => {
    addTerminalRun(db, 'run-1', 'SUCCEEDED', TERMINAL_AT);
    applyPostProjection(db, 'run-1', '2026-12-22T04:00:00.000Z', { reconcile: false });
    const row = db.runs.get('run-1');
    if (row === undefined) throw new Error('missing run');
    const body = JSON.parse(String(row.body)) as MemoryRow;
    const snapshot = body.snapshot as MemoryRow;
    snapshot.revision = Number(snapshot.revision) + 1;
    row.revision = snapshot.revision;
    row.body = JSON.stringify(body);
  }, 'ROLE_EVALUATION_RUN_ROW_INVALID');

  {
    const { db, runtime, setNow } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    assert.equal(runtime.execute(scope, 'actor-bind', bindCommand()).kind, 'BIND');
    addTerminalRun(db, 'run-1', 'SUCCEEDED', TERMINAL_AT);
    applyPostProjection(db, 'run-1', '2026-12-22T04:20:00.000Z', { reconcile: true });
    setNow('2026-12-22T05:00:00.000Z');
    assert.equal(runtime.execute(scope, 'actor-collect', { kind: 'collect', runId: 'run-1' }).kind, 'TERMINAL');
    const terminalFact = createEvaluationFactStore(db as unknown as PgConnection).list(scope)
      .find((fact) => fact.kind === 'TERMINAL');
    assert.equal(terminalFact?.payload.terminalAt, TERMINAL_AT, '终态时刻必须取独立终态事件而非 updated_at');
    assert.equal(terminalFact?.payload.collectedAt, '2026-12-22T05:00:00.000Z');
  }
});

test('W5F collect 重核：配置漂移/输入摘要漂移拒绝，终态前事件缺失拒绝', () => {
  const scope = { ...SCOPE };
  {
    const { db, runtime, setNow } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    assert.equal(runtime.execute(scope, 'actor-bind', bindCommand()).kind, 'BIND');
    addTerminalRun(db, 'run-1', 'SUCCEEDED', TERMINAL_AT, { model: modelOf('drift') });
    setNow('2026-12-22T02:00:00.000Z');
    assert.throws(() => runtime.execute(scope, 'actor-collect', { kind: 'collect', runId: 'run-1' }), hasCode('PREREGISTRATION_MISMATCH'));
  }
  {
    const { db, runtime, setNow } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    assert.equal(runtime.execute(scope, 'actor-bind', bindCommand()).kind, 'BIND');
    addTerminalRun(db, 'run-1', 'SUCCEEDED', TERMINAL_AT, { input: INPUT_2 });
    setNow('2026-12-22T02:00:00.000Z');
    assert.throws(() => runtime.execute(scope, 'actor-collect', { kind: 'collect', runId: 'run-1' }), hasCode('PREREGISTRATION_MISMATCH'));
  }
  {
    const { db, runtime, setNow } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    assert.equal(runtime.execute(scope, 'actor-bind', bindCommand()).kind, 'BIND');
    addTerminalRun(db, 'run-1', 'SUCCEEDED', TERMINAL_AT);
    db.runEvents.delete('run-1');
    setNow('2026-12-22T02:00:00.000Z');
    assert.throws(() => runtime.execute(scope, 'actor-collect', { kind: 'collect', runId: 'run-1' }),
      hasCode('ROLE_EVALUATION_RUN_ROW_INVALID'));
  }
});

test('W5F 终态状态机：FAILED 与 cancel-settled 终态按真实事件取时', () => {
  const scope = { ...SCOPE };
  {
    const { db, runtime, setNow } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    assert.equal(runtime.execute(scope, 'actor-bind', bindCommand()).kind, 'BIND');
    addTerminalRun(db, 'run-1', 'FAILED', TERMINAL_AT);
    setNow('2026-12-22T02:00:00.000Z');
    assert.equal(runtime.execute(scope, 'actor-collect', { kind: 'collect', runId: 'run-1' }).kind, 'TERMINAL');
    const terminalFact = createEvaluationFactStore(db as unknown as PgConnection).list(scope)
      .find((fact) => fact.kind === 'TERMINAL');
    assert.equal(terminalFact?.payload.state, 'FAILED');
    assert.equal(terminalFact?.payload.technicalFailure, true);
    assert.equal(terminalFact?.payload.terminalAt, TERMINAL_AT);
  }
  {
    const { db, runtime, setNow } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    assert.equal(runtime.execute(scope, 'actor-bind', bindCommand()).kind, 'BIND');
    const specs = [
      { at: '2026-12-22T01:05:00.000Z', event: { type: 'dispatch', launchId: 'launch-1', fencingToken: 1 } },
      { at: '2026-12-22T01:06:00.000Z', event: { type: 'started' } },
      { at: '2026-12-22T01:07:00.000Z', event: { type: 'cancel' } },
      { at: TERMINAL_AT, event: { type: 'cancel-settled' } },
    ];
    const { run, work } = runRow({
      runId: 'run-1', state: 'CANCELLED', revision: 5, launchId: 'launch-1', fencingToken: 1,
      cancelRequested: true, updatedAt: TERMINAL_AT,
    });
    db.runs.set('run-1', run);
    db.works.set('work-1', work);
    db.runEvents.set('run-1', eventRows('run-1', specs));
    setNow('2026-12-22T02:00:00.000Z');
    assert.equal(runtime.execute(scope, 'actor-collect', { kind: 'collect', runId: 'run-1' }).kind, 'TERMINAL');
    const terminalFact = createEvaluationFactStore(db as unknown as PgConnection).list(scope)
      .find((fact) => fact.kind === 'TERMINAL');
    assert.equal(terminalFact?.payload.state, 'CANCELLED');
    assert.equal(terminalFact?.payload.technicalFailure, true);
    assert.equal(terminalFact?.payload.terminalAt, TERMINAL_AT);
  }
});

test('W5F 通道与锁：同连接校验、事务外取锁拒绝、失败回滚无残行、run_events 合同同事务', () => {
  const scope = { ...SCOPE };
  {
    const db = new MemoryDb();
    const otherDb = new MemoryDb();
    assert.throws(() => createProductionEvaluationExecution({
      store: memoryStore(db),
      db: otherDb as unknown as PgConnection,
      now: () => '2026-12-22T01:00:00.000Z',
    }), hasCode('ROLE_EVALUATION_RUNTIME_INVALID'));
  }
  {
    const { db, runtime } = fixture();
    const tampered = {
      kind: 'freeze',
      ...FREEZE_DECLARATION,
      sources: { ...FREEZE_DECLARATION.sources, seenIds: ['other'] },
    };
    assert.throws(() => runtime.execute(scope, 'actor-freeze', tampered), hasCode('PREREGISTRATION_MISMATCH'));
    assert.equal(db.facts.length, 0);
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    assert.equal(db.facts.length, 1);
  }
  {
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    const runQueries = db.queries.filter((query) => query.sql.includes('FROM runs r JOIN works w'));
    assert.ok(runQueries.length === 0, '冻结命令不查 run');
    assert.ok(!db.queries.some((query) => query.sql.includes('run_events')), '冻结命令不查 run_events');
    assert.equal(runtime.execute(scope, 'actor-bind', bindCommand()).kind, 'BIND');
    assert.ok(db.queries.some((query) => query.sql.includes('FROM runs r JOIN works w') && query.inTransaction));
    assert.ok(db.queries.some((query) => query.sql.includes('FROM run_events') && query.inTransaction));
  }
});

test('W5F 后投影只改列不改 body：不要求 updatedAt 相等，仍按事件与 revision 核', () => {
  const scope = { ...SCOPE };
  {
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    const row = db.runs.get('run-1');
    if (row === undefined) throw new Error('missing run');
    row.updated_at = '2026-12-22T01:10:00.000Z';
    row.dispatched_through = 1;
    const body = JSON.parse(String(row.body)) as MemoryRow;
    assert.equal(body.updatedAt, RUN_CREATED, '列 updated_at 前进而 body.updatedAt 保持旧值');
    assert.equal(runtime.execute(scope, 'actor-bind', bindCommand()).kind, 'BIND');
  }
  {
    const { db, runtime, setNow } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    assert.equal(runtime.execute(scope, 'actor-bind', bindCommand()).kind, 'BIND');
    addTerminalRun(db, 'run-1', 'SUCCEEDED', TERMINAL_AT);
    applyPostProjection(db, 'run-1', '2026-12-22T04:00:00.000Z', { reconcile: false });
    const row = db.runs.get('run-1');
    if (row === undefined) throw new Error('missing run');
    const body = JSON.parse(String(row.body)) as MemoryRow;
    assert.equal(body.updatedAt, TERMINAL_AT, 'runSetResult/runSetDispatchedThrough 不写 body.updatedAt');
    assert.notEqual(row.updated_at, body.updatedAt);
    setNow('2026-12-22T05:00:00.000Z');
    assert.equal(runtime.execute(scope, 'actor-collect', { kind: 'collect', runId: 'run-1' }).kind, 'TERMINAL');
    const terminalFact = createEvaluationFactStore(db as unknown as PgConnection).list(scope)
      .find((fact) => fact.kind === 'TERMINAL');
    assert.equal(terminalFact?.payload.terminalAt, TERMINAL_AT);
  }
});

test('W5F 输入体与摘要复核：异值同声明摘要/改列/改体/null 语义', () => {
  const scope = { ...SCOPE };
  const rejectBindRow = (options: RunOptions): void => {
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    addRun(db, 'run-1', options);
    assert.throws(() => runtime.execute(scope, 'actor-bind', bindCommand()), hasCode('ROLE_EVALUATION_RUN_ROW_INVALID'));
  };
  rejectBindRow({ inputBody: canonical(INPUT_2) });
  rejectBindRow({ recordInput: INPUT_2 });
  rejectBindRow({ input: INPUT_2, inputDigest: INPUT_DIGEST_1 });
  rejectBindRow({ inputBody: '{ "task": "role-evaluation", "case": "case-1" }' });
  {
    // 真实 null 输入合法：输入体/摘按要求规范与重算，不因 null 误拒；随后仅因与密封样本不符而拒。
    const { db, runtime } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    addRun(db, 'run-1', { input: null });
    assert.throws(() => runtime.execute(scope, 'actor-bind', bindCommand()), hasCode('PREREGISTRATION_MISMATCH'));
  }
  {
    const { db, runtime, setNow } = fixture();
    assert.equal(runtime.execute(scope, 'actor-freeze', freezeCommand()).kind, 'FREEZE');
    assert.equal(runtime.execute(scope, 'actor-bind', bindCommand()).kind, 'BIND');
    addTerminalRun(db, 'run-1', 'SUCCEEDED', TERMINAL_AT);
    applyPostProjection(db, 'run-1', '2026-12-22T04:00:00.000Z', { reconcile: false });
    const row = db.runs.get('run-1');
    if (row === undefined) throw new Error('missing run');
    const body = JSON.parse(String(row.body)) as MemoryRow;
    body.input = INPUT_2;
    row.body = JSON.stringify(body);
    setNow('2026-12-22T05:00:00.000Z');
    assert.throws(() => runtime.execute(scope, 'actor-collect', { kind: 'collect', runId: 'run-1' }),
      hasCode('ROLE_EVALUATION_RUN_ROW_INVALID'));
  }
});

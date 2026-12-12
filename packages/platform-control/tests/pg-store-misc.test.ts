/** PostgreSQL 版 misc-crud 移植函数的合同测试：连真实 PostgreSQL（测试库 ecpgmisc_test），
 *  每个用例前重建库并应用 pg/control-schema.sql，覆盖 28 个函数的正常路径与三条关键断言
 *  （approvalPut 的修订号 CAS、interactionResolve 的单次 CAS、defaultReleaseSet 的期望修订号）。 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgConnection } from '../src/pg/pg-connection.js';
import { PlatformError } from '../src/registry.js';
import {
  approvalGet, approvalList, approvalPut, auditRowsForTarget,
  defaultReleaseGet, defaultReleaseList, defaultReleaseSet,
  interactionGet, interactionInsert, interactionResolve, interactionsForRun,
  modelApprovalGet, modelApprovalList, modelApprovalPut,
  modelHealthGet, modelHealthList, modelHealthPut,
  modelPreferenceGet, modelPreferenceSet,
  projectGet, projectInsert, projectList,
  runAttachIdempotencyKey, runsBoundToRelease, runsForWork,
  workspaceGet, workspaceInsert, workspaceList,
} from '../src/pg/store/misc-crud.js';
import {
  canonical, type InteractionRecord, type ModelApprovalRecord, type ModelHealthRecord,
  type ProjectRecord, type ReleaseApprovalRecord, type WorkspaceRecord,
} from '../src/store.js';

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const TEST_DB = 'ecpgmisc_test';
const NOW = '2026-01-01T00:00:00.000Z';

const connectionString = (database: string): string => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB_URL = connectionString(TEST_DB);

let conn: PgConnection;

const resetDatabase = (): void => {
  const admin = new PgConnection(connectionString('postgres'));
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
    admin.exec(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    admin.close();
  }
  const fresh = new PgConnection(DB_URL);
  try {
    fresh.exec(readFileSync(join(process.cwd(), 'pg/control-schema.sql'), 'utf8'));
  } finally {
    fresh.close();
  }
};

const projectRecord = (projectId: string, createdAt: string): ProjectRecord => ({
  projectId,
  name: `name-${projectId}`,
  code: projectId.toUpperCase(),
  source: 'local',
  createdBy: 'alice',
  createdAt,
});

const workspaceRecord = (workspaceId: string, projectId: string, createdAt: string): WorkspaceRecord => ({
  workspaceId,
  projectId,
  name: `ws-${workspaceId}`,
  directory: `/tmp/${workspaceId}`,
  revision: 1,
  createdBy: 'alice',
  createdAt,
});

const seedRun = (runId: string, workId: string, createdAt: string, releaseId?: string, state = 'QUEUED'): void => {
  const body = {
    runId,
    workId,
    appId: 'app-1',
    appVersion: '1.0.0',
    releaseDigest: 'digest',
    planDigest: 'plan',
    inputDigest: 'input',
    input: { goal: runId },
    model: null,
    dispatchedThrough: null,
    result: null,
    snapshot: { runId, state, revision: 1, cancelRequested: false, fencingToken: 0 },
    createdAt,
    updatedAt: createdAt,
    ...(releaseId ? { knowledge: { release: { releaseId } } } : {}),
  };
  conn
    .prepare(
      `INSERT INTO runs(run_id,work_id,idempotency_key,dispatched_through,result_body,app_id,app_version,release_digest,plan_digest,state,revision,input_digest,input_body,body,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      runId, workId, null, null, null, 'app-1', '1.0.0', 'digest', 'plan', state, 1,
      'input', JSON.stringify({ goal: runId }), JSON.stringify(body), createdAt, createdAt,
    );
};

const interactionRecord = (interactionId: string, runId: string, createdAt: string): InteractionRecord => ({
  interactionId,
  runId,
  sessionId: 'sess-1',
  requestId: `req-${interactionId}`,
  kind: 'user-question',
  body: { question: interactionId },
  state: 'PENDING',
  createdAt,
});

const approvalRecord = (appId: string, appVersion: string, approvedAt: string): ReleaseApprovalRecord => ({
  approvalId: `approval-${appId}-${appVersion}`,
  appId,
  appVersion,
  releaseDigest: `digest-${appVersion}`,
  state: 'ACTIVE',
  approvedBy: 'alice',
  approvedAt,
  revision: 1,
});

before(() => {
  resetDatabase();
  conn = new PgConnection(DB_URL);
});

after(() => {
  conn?.close();
});

// ── 项目 / 工作区 ──────────────────────────────────────────────────────────

test('projectInsert / projectGet / projectList', () => {
  projectInsert(conn, projectRecord('p1', '2026-01-01T00:00:00.000Z'));
  projectInsert(conn, projectRecord('p2', '2026-01-02T00:00:00.000Z'));
  assert.equal(projectGet(conn, 'p1')?.name, 'name-p1');
  assert.equal(projectGet(conn, 'missing'), undefined);
  const list = projectList(conn);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((item) => item.projectId), ['p2', 'p1'], '按 createdAt 倒序');
});

test('workspaceInsert / workspaceGet / workspaceList', () => {
  projectInsert(conn, projectRecord('pw', '2026-01-01T00:00:00.000Z'));
  workspaceInsert(conn, workspaceRecord('w1', 'pw', '2026-01-01T00:00:00.000Z'));
  workspaceInsert(conn, workspaceRecord('w2', 'pw', '2026-01-02T00:00:00.000Z'));
  assert.equal(workspaceGet(conn, 'w1')?.directory, '/tmp/w1');
  assert.equal(workspaceGet(conn, 'missing'), undefined);
  assert.deepEqual(workspaceList(conn, 'pw').map((item) => item.workspaceId), ['w1', 'w2']);
  assert.equal(workspaceList(conn, 'other').length, 0);
});

// ── 审计 ──────────────────────────────────────────────────────────────────

test('auditRowsForTarget 只回该 target 且按 sequence 升序', () => {
  const insert = conn.prepare(
    'INSERT INTO audit_events(actor,action,target,details,created_at) VALUES(?,?,?,?,?)',
  );
  insert.run('alice', 'A', 't1', JSON.stringify({ n: 1 }), NOW);
  insert.run('alice', 'B', 't2', JSON.stringify({ n: 2 }), NOW);
  insert.run('bob', 'C', 't1', JSON.stringify({ n: 3 }), NOW);
  const rows = auditRowsForTarget(conn, 't1');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.action), ['A', 'C']);
  assert.equal(rows[0].details && (rows[0].details as { n: number }).n, 1);
  assert.equal(auditRowsForTarget(conn, 't1', 1).length, 1);
});

// ── 默认发布指针 ──────────────────────────────────────────────────────────

test('defaultReleaseSet / Get / List 的期望修订号语义', () => {
  const created = defaultReleaseSet(conn, 'app-a', '1.0.0', 'd1', 'alice', NOW, null);
  assert.equal(created?.revision, 1);
  assert.equal(defaultReleaseSet(conn, 'app-a', '1.0.1', 'd2', 'bob', NOW, null), null, '已存在时 null 期望失败');
  assert.equal(defaultReleaseSet(conn, 'app-a', '1.0.1', 'd2', 'bob', NOW, 99), null, '修订号不符');
  const bumped = defaultReleaseSet(conn, 'app-a', '1.0.1', 'd2', 'bob', NOW, 1);
  assert.equal(bumped?.revision, 2);
  assert.equal(bumped?.appVersion, '1.0.1');
  assert.equal(defaultReleaseGet(conn, 'app-a')?.updatedBy, 'bob');
  assert.equal(defaultReleaseGet(conn, 'missing'), undefined);
  assert.equal(defaultReleaseList(conn).length, 1);
});

// ── 模型偏好 ──────────────────────────────────────────────────────────────

test('modelPreferenceGet / Set 的 UPSERT', () => {
  assert.equal(modelPreferenceGet(conn, 'actor-1'), undefined);
  modelPreferenceSet(conn, 'actor-1', 'sel-1', NOW);
  assert.deepEqual(modelPreferenceGet(conn, 'actor-1'), { selectionId: 'sel-1', updatedAt: NOW });
  modelPreferenceSet(conn, 'actor-1', 'sel-2', '2026-02-01T00:00:00.000Z');
  assert.equal(modelPreferenceGet(conn, 'actor-1')?.selectionId, 'sel-2');
});

// ── Run 辅助 ──────────────────────────────────────────────────────────────

test('runAttachIdempotencyKey 写列与 body，缺行抛 RUN_NOT_FOUND', () => {
  seedRun('r1', 'work-1', '2026-01-01T00:00:00.000Z');
  runAttachIdempotencyKey(conn, 'r1', 'idem-1');
  const row = conn.prepare('SELECT idempotency_key, body FROM runs WHERE run_id=?').get('r1') as {
    idempotency_key: string;
    body: string;
  };
  assert.equal(row.idempotency_key, 'idem-1');
  assert.equal((JSON.parse(row.body) as { idempotencyKey: string }).idempotencyKey, 'idem-1');
  assert.throws(() => runAttachIdempotencyKey(conn, 'missing', 'x'), /RUN_NOT_FOUND/);
});

test('runsForWork 分页与总数', () => {
  seedRun('r2', 'work-2', '2026-01-02T00:00:00.000Z');
  seedRun('r3', 'work-2b', '2026-01-03T00:00:00.000Z');
  const page = runsForWork(conn, 'work-2b', 0, 1);
  assert.equal(page.total, 1);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].runId, 'r3', '按 created_at 倒序');
  seedRun('r3b', 'work-2b', '2026-01-02T12:00:00.000Z', undefined, 'SUCCEEDED');
  assert.equal(runsForWork(conn, 'work-2b', 1, 10).items.length, 1);
  assert.equal(runsForWork(conn, 'work-2b', 0, 1).total, 2);
  assert.equal(runsForWork(conn, 'work-none', 0, 10).total, 0);
});

test('runsBoundToRelease 读 body 里的 knowledge.release.releaseId', () => {
  seedRun('r4', 'work-4', '2026-01-04T00:00:00.000Z', 'rel-1');
  seedRun('r5', 'work-5', '2026-01-05T00:00:00.000Z', 'rel-2');
  assert.deepEqual(runsBoundToRelease(conn, 'rel-1'), ['r4']);
  assert.deepEqual(runsBoundToRelease(conn, 'rel-none'), []);
});

// ── 交互 ──────────────────────────────────────────────────────────────────

test('interactionInsert / Get / interactionsForRun / Resolve 的 CAS', () => {
  interactionInsert(conn, interactionRecord('i1', 'r1', '2026-01-01T00:00:00.000Z'));
  interactionInsert(conn, interactionRecord('i2', 'r1', '2026-01-02T00:00:00.000Z'));
  const got = interactionGet(conn, 'i1');
  assert.equal(got?.body && (got.body as { question: string }).question, 'i1');
  assert.equal(got?.state, 'PENDING');
  assert.equal(interactionGet(conn, 'missing'), null);
  assert.deepEqual(interactionsForRun(conn, 'r1').map((item) => item.interactionId), ['i1', 'i2']);
  assert.equal(interactionResolve(conn, 'i1', 'ANSWERED', { ok: true }), true);
  assert.equal(interactionResolve(conn, 'i1', 'ANSWERED', { ok: false }), false, '已解决的不再改写');
  const resolved = interactionGet(conn, 'i1');
  assert.equal(resolved?.state, 'ANSWERED');
  assert.deepEqual(resolved?.answer, { ok: true });
  assert.ok(resolved?.resolvedAt);
});

// ── 发布审批 ──────────────────────────────────────────────────────────────

test('approvalPut 的 UPSERT 与修订号 CAS', () => {
  const first = approvalRecord('app-x', '1.0.0', NOW);
  approvalPut(conn, first);
  assert.equal(approvalGet(conn, 'app-x', '1.0.0')?.revision, 1);
  assert.equal(approvalGet(conn, 'app-x', '9.9.9'), undefined);
  assert.equal(approvalList(conn).length, 1);

  approvalPut(conn, { ...first, state: 'REVOKED', revision: 1 }, 1);
  assert.equal(approvalGet(conn, 'app-x', '1.0.0')?.revision, 2);
  assert.equal(approvalGet(conn, 'app-x', '1.0.0')?.state, 'REVOKED');

  assert.throws(
    () => approvalPut(conn, { ...first, revision: 2 }, 1),
    (error: unknown) => error instanceof PlatformError && error.code === 'APP_APPROVAL_REVISION_STALE',
  );
  approvalPut(conn, { ...first, appVersion: '2.0.0', revision: 1 }, null);
  assert.equal(approvalGet(conn, 'app-x', '2.0.0')?.revision, 1);
});

// ── 模型审批 ──────────────────────────────────────────────────────────────

test('modelApprovalPut / Get / List', () => {
  const record: ModelApprovalRecord = {
    approvalId: 'ma-1',
    selectionId: 'sel-1',
    state: 'ACTIVE',
    approvedBy: 'alice',
    approvedAt: NOW,
    revision: 1,
  };
  modelApprovalPut(conn, record);
  assert.equal(modelApprovalGet(conn, 'sel-1')?.approvalId, 'ma-1');
  assert.equal(modelApprovalGet(conn, 'missing'), undefined);
  assert.equal(modelApprovalList(conn).length, 1);
  modelApprovalPut(conn, { ...record, state: 'REVOKED', revision: 2 });
  assert.equal(modelApprovalGet(conn, 'sel-1')?.state, 'REVOKED');
  assert.equal(modelApprovalList(conn).length, 1, '同 selection 只一行');
});

// ── 模型健康 ──────────────────────────────────────────────────────────────

test('modelHealthPut / Get / List', () => {
  const record: ModelHealthRecord = {
    selectionId: 'sel-1',
    state: 'healthy',
    checkedAt: NOW,
    revision: 1,
  };
  modelHealthPut(conn, record);
  assert.equal(modelHealthGet(conn, 'sel-1')?.state, 'healthy');
  assert.equal(modelHealthGet(conn, 'missing'), undefined);
  modelHealthPut(conn, { ...record, state: 'degraded', reason: 'slow', revision: 2 });
  const list = modelHealthList(conn);
  assert.equal(list.length, 1);
  assert.equal(list[0].state, 'degraded');
  assert.equal(list[0].reason, 'slow');
  assert.equal(list[0].revision, 2);
});

// 让 canonical 参与一次，确保导入不被裁剪（seedRun 已用 JSON.stringify，这里显式校验口径）。
test('canonical 口径与插入的 body 一致', () => {
  const project = projectRecord('p-canon', NOW);
  projectInsert(conn, project);
  const row = conn.prepare('SELECT body FROM projects WHERE project_id=?').get('p-canon') as { body: string };
  assert.equal(row.body, canonical(project));
});

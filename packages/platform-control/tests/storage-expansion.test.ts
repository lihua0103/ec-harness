/** 控制面存储底座扩容：决定包查询委托、角色评测集与工作评论进第 7 级、Work 修订号与负责人、
 *  outbox 按失败原因重新武装、恢复栅栏委托与新写入行的代次标注。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformError, releaseDigestOf, releaseOf } from '../src/registry.js';
import { resolveExecutionPlan } from '@ec-clinical/platform-runtime';
import {
  CONTROL_SCHEMA_VERSION,
  PlatformStore,
  workRevisionOf,
  type DeliveryPackageRecord,
  type WorkRecord,
} from '../src/store.js';
import {
  decisionPackageCompareAndSave,
  decisionPackageDueOpen,
  type DecisionPackageRecord,
} from '../src/decision-package-store.js';
import { draft } from './helpers.js';
import type { RoleEvaluationRunRecord, RoleEvaluationSetRecord } from '../src/training/role-evaluation-store.js';

const T0 = '2026-01-01T00:00:10.000Z';
const T1 = '2026-01-01T00:00:20.000Z';
const T2 = '2026-01-01T00:00:30.000Z';

const readonly = (path: string): DatabaseSync => new DatabaseSync(path, { readOnly: true, allowExtension: false });
const tableExists = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 AS one FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;

/** 临时控制面库：store 建到最新级；需要裸连接的用例自己开一个并负责关闭。 */
function freshStore(): { dir: string; path: string; store: PlatformStore } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-storage-expansion-'));
  const path = join(dir, 'control.sqlite');
  return { dir, path, store: new PlatformStore(path) };
}

const packageRecord = (packageId: string, document: string, status: DecisionPackageRecord['status'] = 'PENDING'): DecisionPackageRecord => ({
  packageId,
  runId: 'run-1',
  workId: 'work-1',
  scenarioId: 'scenario.a',
  subject: '放行确认',
  status,
  level: 2,
  validUntil: null,
  document,
  createdAt: T0,
  updatedAt: T0,
});

const routingDocument = (assignees: string[]): string => JSON.stringify({ routing: { assignees } });

const setRecord = (setId: string): RoleEvaluationSetRecord => ({
  setId,
  roleId: 'role-reviewer',
  scenarioId: 'scenario-s1',
  revision: 1,
  state: 'DRAFT',
  lockedAt: null,
  entries: { cases: [], holdoutCaseIds: [] },
  masterDigest: 'digest-master',
  minPassRate: 0.8,
  minSamples: 20,
  createdBy: 'qc-lead',
  createdAt: T0,
  updatedAt: T0,
});

const runRecord = (runId: string, setId: string): RoleEvaluationRunRecord => ({
  runId,
  setId,
  setRevision: 1,
  roleId: 'role-reviewer',
  scenarioId: 'scenario-s1',
  samples: 20,
  passRate: 0.9,
  verdict: '{"verdict":"PASS"}',
  actor: 'qc-lead',
  createdAt: T0,
});

const workRecord = (workId: string, patch: Partial<WorkRecord> = {}): WorkRecord => ({
  workId,
  projectId: 'SYN-001',
  appId: 'listing',
  appVersion: '1.0.0',
  title: workId,
  createdBy: 'operator',
  state: 'ACTIVE',
  createdAt: T0,
  updatedAt: T0,
  ...patch,
});

test('第 7 级建出角色评测集与工作评论两类表', () => {
  const { dir, path, store } = freshStore();
  store.close();
  const ro = readonly(path);
  try {
    for (const table of ['role_evaluation_sets', 'role_evaluation_runs', 'work_comments']) {
      assert.equal(tableExists(ro, table), true, `第 7 级缺 ${table}`);
    }
    assert.equal(Number((ro.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), CONTROL_SCHEMA_VERSION);
  } finally {
    ro.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 第 7 级新增的三批表：发现项回答、交付四轴事实、抽检样本与误判挂起。 */
const LEVEL7_EXPANSION_TABLES = [
  'finding_answers',
  'delivery_facts',
  'delivery_fact_records',
  'spot_checks',
  'spot_check_holds',
];

test('第 7 级建出发现项回答、交付四轴事实、抽检样本五张表', () => {
  const { dir, path, store } = freshStore();
  store.close();
  const ro = readonly(path);
  try {
    for (const table of LEVEL7_EXPANSION_TABLES) {
      assert.equal(tableExists(ro, table), true, `第 7 级缺 ${table}`);
    }
  } finally {
    ro.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('版本已是 7 但缺这五张表的旧库，重新打开时补建', () => {
  const { dir, path, store } = freshStore();
  store.close();
  const rw = new DatabaseSync(path, { allowExtension: false });
  try {
    for (const table of LEVEL7_EXPANSION_TABLES) rw.exec(`DROP TABLE IF EXISTS ${table}`);
    assert.equal(Number((rw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), CONTROL_SCHEMA_VERSION);
  } finally {
    rw.close();
  }
  const reopened = new PlatformStore(path);
  reopened.close();
  const ro = readonly(path);
  try {
    for (const table of LEVEL7_EXPANSION_TABLES) {
      assert.equal(tableExists(ro, table), true, `旧库补建缺 ${table}`);
    }
  } finally {
    ro.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('决定包查询与按候选人待办委托原样透传模块查询', () => {
  const { dir, store } = freshStore();
  try {
    store.decisionPackageInsert(packageRecord('pkg-1', routingDocument(['rita'])));
    store.decisionPackageInsert(packageRecord('pkg-2', routingDocument(['po1'])));
    store.decisionPackageInsert(packageRecord('pkg-3', routingDocument(['rita']), 'DECIDED'));
    const page = store.decisionPackageQuery({ status: 'OPEN', limit: 10, offset: 0 });
    assert.equal(page.total, 2);
    assert.deepEqual(page.items.map((item) => item.packageId).sort(), ['pkg-1', 'pkg-2']);
    const mine = store.decisionPackageListForAssignee('rita', 10, 0);
    assert.equal(mine.total, 1);
    assert.deepEqual(mine.items.map((item) => item.packageId), ['pkg-1']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('角色评测集委托：插入、按角色场景读回、更新返回新修订号、冻结、列运行记录', () => {
  const { dir, store } = freshStore();
  try {
    store.roleEvaluationSetInsert(setRecord('set-1'));
    assert.deepEqual(store.roleEvaluationSetGetById('set-1'), setRecord('set-1'));
    assert.equal(store.roleEvaluationSetGetByRoleScenario('role-reviewer', 'scenario-s1')?.setId, 'set-1');
    assert.equal(store.roleEvaluationSetGetById('set-missing'), undefined);
    assert.equal(store.roleEvaluationSetUpdate({ ...setRecord('set-1'), minSamples: 30 }, 1), 2);
    assert.equal(store.roleEvaluationSetGetById('set-1')?.revision, 2);
    assert.equal(store.roleEvaluationSetGetById('set-1')?.minSamples, 30);
    assert.equal(store.roleEvaluationSetList({ roleId: 'role-reviewer' }).length, 1);
    store.roleEvaluationSetMarkLocked({ ...setRecord('set-1'), state: 'LOCKED', lockedAt: T1, revision: 2 }, 2);
    assert.equal(store.roleEvaluationSetGetById('set-1')?.state, 'LOCKED');
    assert.equal(store.roleEvaluationSetGetById('set-1')?.revision, 2);
    store.roleEvaluationRunInsert(runRecord('run-1', 'set-1'));
    store.roleEvaluationRunInsert(runRecord('run-2', 'set-1'));
    assert.deepEqual(store.roleEvaluationRunListFor('set-1').map((row) => row.runId), ['run-1', 'run-2']);
    assert.throws(
      () => store.roleEvaluationSetUpdate({ ...setRecord('set-1'), minSamples: 40 }, 1),
      (error: unknown) => error instanceof PlatformError && error.code === 'ROLE_EVALUATION_REVISION_STALE',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('工作评论委托：插入返回工作内序号，列表按序号升序分页', () => {
  const { dir, store } = freshStore();
  try {
    const first = store.workCommentInsert({
      commentId: 'c-1', workId: 'work-1', author: 'reviewer-a', body: '请补充依据。', createdAt: T0,
    });
    const second = store.workCommentInsert({
      commentId: 'c-2', workId: 'work-1', author: 'reviewer-b', body: '已补充。', createdAt: T1,
    });
    assert.deepEqual([first.seq, second.seq], [1, 2]);
    const page = store.workCommentsForWork('work-1');
    assert.equal(page.total, 2);
    assert.deepEqual(page.items.map((item) => item.commentId), ['c-1', 'c-2']);
    assert.deepEqual(store.workCommentsForWork('work-1', 1, 1).items.map((item) => item.commentId), ['c-2']);
    assert.deepEqual(store.workCommentsForWork('work-missing'), { items: [], total: 0 });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workRevisionOf 缺省按 1；workUpdate 带 expectedRevision 时比对、加一、不符零写入', () => {
  const { dir, store } = freshStore();
  try {
    store.workInsert(workRecord('work-1'));
    assert.equal(workRevisionOf(store.workGet('work-1') as WorkRecord), 1);
    store.workUpdate({ ...workRecord('work-1'), title: '改标题', updatedAt: T1 }, 1);
    const updated = store.workGet('work-1') as WorkRecord;
    assert.equal(updated.title, '改标题');
    assert.equal(workRevisionOf(updated), 2);
    assert.throws(
      () => store.workUpdate({ ...workRecord('work-1'), title: '过期写', updatedAt: T2 }, 1),
      (error: unknown) => error instanceof PlatformError && error.code === 'WORK_REVISION_STALE',
    );
    const afterStale = store.workGet('work-1') as WorkRecord;
    assert.equal(afterStale.title, '改标题');
    assert.equal(workRevisionOf(afterStale), 2);
    // 不传 expectedRevision：不比对，但成功更新同样推进修订号，既有调用方无需传修订号。
    store.workUpdate({ ...workRecord('work-1'), title: '不比对', updatedAt: T2 });
    const plain = store.workGet('work-1') as WorkRecord;
    assert.equal(plain.title, '不比对');
    assert.equal(workRevisionOf(plain), 3);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkFilter.assignee 在 workQuery 与 workList 上按负责人过滤，null 命中未指派', () => {
  const { dir, store } = freshStore();
  try {
    store.workInsert(workRecord('work-a', { assignee: 'rita' }));
    store.workInsert(workRecord('work-b', { assignee: 'po1' }));
    store.workInsert(workRecord('work-c'));
    const query = (assignee: string | null): string[] =>
      store.workQuery({ assignee }, null, 10).items.map((item) => item.workId).sort();
    assert.deepEqual(query('rita'), ['work-a']);
    assert.deepEqual(query('po1'), ['work-b']);
    assert.deepEqual(query(null), ['work-c']);
    const listed = store.workList(undefined, 0, 10, undefined, { assignee: 'rita' });
    assert.equal(listed.total, 1);
    assert.deepEqual(listed.items.map((item) => item.workId), ['work-a']);
    assert.equal(store.workList(undefined, 0, 10, undefined, {}).total, 3);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outboxRearmByLastError 只复位同因死信，按入队顺序、保留尝试次数、返回行数', () => {
  const { dir, store } = freshStore();
  try {
    for (const runId of ['run-1', 'run-2', 'run-3']) store.outboxEnqueue(runId, T0);
    store.outboxDeadLetter('dispatch-run-1', 'WORKER_TEMPORARY');
    store.outboxDeadLetter('dispatch-run-2', 'ARTIFACT_MISSING');
    store.outboxDeadLetter('dispatch-run-3', 'WORKER_TEMPORARY');
    assert.equal(store.outboxRearmByLastError('WORKER_TEMPORARY'), 2);
    assert.deepEqual(
      ['dispatch-run-1', 'dispatch-run-2', 'dispatch-run-3'].map((id) => store.outboxGet(id)?.state),
      ['PENDING', 'DEAD', 'PENDING'],
    );
    assert.deepEqual(
      ['dispatch-run-1', 'dispatch-run-2', 'dispatch-run-3'].map((id) => store.outboxGet(id)?.attempts),
      [0, 0, 0],
    );
    assert.equal(store.outboxGet('dispatch-run-2')?.lastError, 'ARTIFACT_MISSING');
    assert.equal(store.outboxRearmByLastError('WORKER_TEMPORARY'), 0);
    // 只按入队顺序取前 limit 条，其余死信保持原状。
    store.outboxDeadLetter('dispatch-run-1', 'WORKER_TEMPORARY');
    store.outboxDeadLetter('dispatch-run-3', 'WORKER_TEMPORARY');
    assert.equal(store.outboxRearmByLastError('WORKER_TEMPORARY', 1), 1);
    assert.equal(store.outboxGet('dispatch-run-3')?.state, 'DEAD');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('恢复栅栏委托：读、取代次、安装；装栅栏后的新 outbox 与 attempt 行带当时代次', () => {
  const { dir, path, store } = freshStore();
  try {
    assert.equal(store.recoveryFenceRead(), undefined);
    assert.equal(store.recoveryEpochCurrent(), 0);
    const report = store.recoveryFenceInstall({ authorityEpoch: 3, actor: 'user:op', now: T0, reason: 'first-adoption' });
    assert.equal(report.toEpoch, 3);
    assert.equal(store.recoveryEpochCurrent(), 3);
    assert.equal(store.recoveryFenceRead()?.installedEpoch, 3);
    store.outboxEnqueue('run-9', T1);
    store.attemptInsert({ launchId: 'launch-9', runId: 'run-9', fencingToken: 7, state: 'STARTING', startedAt: T1 });
  } finally {
    store.close();
  }
  const ro = readonly(path);
  try {
    const outboxRow = ro.prepare('SELECT recovery_epoch FROM outbox_messages WHERE message_id=?')
      .get('dispatch-run-9') as { recovery_epoch: number };
    const launchRow = ro.prepare('SELECT recovery_epoch FROM launch_attempts WHERE launch_id=?')
      .get('launch-9') as { recovery_epoch: number };
    assert.equal(Number(outboxRow.recovery_epoch), 3);
    assert.equal(Number(launchRow.recovery_epoch), 3);
  } finally {
    ro.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const deliveryRecord = (
  packageId: string, state: DeliveryPackageRecord['state'], createdAt: string,
  patch: Partial<DeliveryPackageRecord> = {},
): DeliveryPackageRecord => ({
  packageId,
  workId: 'work-1',
  runId: 'run-1',
  appId: 'listing',
  state,
  manifest: {
    runId: 'run-1',
    appId: 'listing',
    appVersion: '1.0.0',
    artifacts: [{ name: 'listing.xlsx', digest: 'a'.repeat(64), bytes: 12 }],
    review: null,
  },
  packageDigest: 'd'.repeat(64),
  sealedBy: 'operator',
  revision: 1,
  createdAt,
  updatedAt: createdAt,
  ...patch,
});

test('交付包可选字段：manifest.references 与 recipients/receivedBy/version 写入后读回不变', () => {
  const { dir, store } = freshStore();
  try {
    const references = { programRef: 'prog-7', ruleRefs: ['rule-a', 'rule-b'], environmentVersion: 'env-3' };
    const record = deliveryRecord('pkg-ref', 'RECEIVED', T0, {
      recipients: ['rita', 'po1'],
      receivedBy: 'rita',
      version: 4,
    });
    record.manifest = { ...record.manifest, references };
    store.packageInsert(record);
    const read = store.packageGet('pkg-ref') as DeliveryPackageRecord;
    assert.deepEqual(read.manifest.references, references);
    assert.deepEqual(read.recipients, ['rita', 'po1']);
    assert.equal(read.receivedBy, 'rita');
    assert.equal(read.version, 4);
    // 未带可选字段的记录读回仍缺省这些键，不凭空补默认值。
    store.packageInsert(deliveryRecord('pkg-plain', 'SEALED', T1));
    const plain = store.packageGet('pkg-plain') as DeliveryPackageRecord;
    assert.equal(plain.manifest.references, undefined);
    assert.equal(plain.recipients, undefined);
    assert.equal(plain.receivedBy, undefined);
    assert.equal(plain.version, undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('packagesByStates 取多状态、按 created_at 升序、offset/limit 分页，空集合返回空数组', () => {
  const { dir, store } = freshStore();
  try {
    store.packageInsert(deliveryRecord('pkg-1', 'SEALED', T0));
    store.packageInsert(deliveryRecord('pkg-2', 'DELIVERED', T1));
    store.packageInsert(deliveryRecord('pkg-3', 'RECEIVED', T2));
    store.packageInsert(deliveryRecord('pkg-4', 'SEALED', '2026-01-01T00:00:40.000Z'));
    store.packageInsert(deliveryRecord('pkg-5', 'WITHDRAWN', '2026-01-01T00:00:50.000Z'));
    const all = store.packagesByStates(['SEALED', 'DELIVERED', 'RECEIVED']);
    assert.deepEqual(all.map((row) => row.packageId), ['pkg-1', 'pkg-2', 'pkg-3', 'pkg-4']);
    // 与 packagesByState 的排序口径一致：单状态查询两者同序。
    assert.deepEqual(
      store.packagesByStates(['SEALED']).map((row) => row.packageId),
      store.packagesByState('SEALED').map((row) => row.packageId),
    );
    assert.deepEqual(
      store.packagesByStates(['SEALED', 'DELIVERED', 'RECEIVED'], 1, 2).map((row) => row.packageId),
      ['pkg-2', 'pkg-3'],
    );
    assert.deepEqual(store.packagesByStates(['SEALED', 'DELIVERED', 'RECEIVED'], 10, 2), []);
    assert.deepEqual(store.packagesByStates([]), []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('outboxPark 只改 PENDING 行：写 last_error 与下次尝试时间、不动 attempts；其他状态返回 false', () => {
  const { dir, store } = freshStore();
  try {
    for (const runId of ['run-1', 'run-2', 'run-3']) store.outboxEnqueue(runId, T0);
    assert.equal(store.outboxPark('dispatch-run-1', 'WAITING_APPROVAL', T2), true);
    const parked = store.outboxGet('dispatch-run-1');
    assert.equal(parked?.state, 'PENDING');
    assert.equal(parked?.lastError, 'WAITING_APPROVAL');
    assert.equal(parked?.nextAttemptAt, T2);
    assert.equal(parked?.attempts, 0);
    // 已认领的行不动。
    store.outboxClaim('worker-a', T0, 5, 60_000);
    assert.equal(store.outboxGet('dispatch-run-2')?.state, 'CLAIMED');
    assert.equal(store.outboxPark('dispatch-run-2', 'WAITING_APPROVAL', T2), false);
    assert.equal(store.outboxGet('dispatch-run-2')?.state, 'CLAIMED');
    assert.equal(store.outboxGet('dispatch-run-2')?.lastError, undefined);
    // 终态行不动。
    store.outboxComplete('dispatch-run-2');
    store.outboxDeadLetter('dispatch-run-3', 'WORKER_TEMPORARY');
    assert.equal(store.outboxPark('dispatch-run-2', 'WAITING_APPROVAL', T2), false);
    assert.equal(store.outboxPark('dispatch-run-3', 'WAITING_APPROVAL', T2), false);
    assert.equal(store.outboxGet('dispatch-run-3')?.state, 'DEAD');
    assert.equal(store.outboxGet('dispatch-run-3')?.lastError, 'WORKER_TEMPORARY');
    assert.equal(store.outboxPark('dispatch-missing', 'WAITING_APPROVAL', T2), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('决定包比对保存与到期分页委托结果与直接调模块函数一致', () => {
  const { dir, path, store } = freshStore();
  try {
    store.decisionPackageInsert(packageRecord('pkg-1', routingDocument(['rita'])));
    store.decisionPackageInsert(packageRecord('pkg-2', routingDocument(['po1'])));
    store.decisionPackageInsert(packageRecord('pkg-3', routingDocument(['po1'])));
    const expected = { status: 'PENDING' as const, level: 2 };
    const next = { ...packageRecord('pkg-1', routingDocument(['rita'])), level: 3, updatedAt: T1 };
    assert.equal(store.decisionPackageCompareAndSave(next, expected), 'SAVED');
    assert.equal(store.decisionPackageGet('pkg-1')?.level, 3);
    // 同一份 record/expected 交给模块函数与委托，返回与库内结果一致。
    const raw = new DatabaseSync(path, { allowExtension: false });
    try {
      const moduleRecord = { ...packageRecord('pkg-2', routingDocument(['po1'])), level: 3, updatedAt: T2 };
      assert.equal(decisionPackageCompareAndSave(raw, moduleRecord, expected), 'SAVED');
      assert.equal(store.decisionPackageGet('pkg-2')?.level, 3);
      const delegateRecord = { ...packageRecord('pkg-3', routingDocument(['po1'])), level: 3, updatedAt: T2 };
      assert.equal(store.decisionPackageCompareAndSave(delegateRecord, expected), 'SAVED');
      assert.equal(store.decisionPackageGet('pkg-3')?.level, 3);
      // 过期 expected 时两者抛同一个错误码。
      assert.throws(
        () => store.decisionPackageCompareAndSave(delegateRecord, expected),
        (error: unknown) => error instanceof PlatformError && error.code === 'DECISION_PACKAGE_CHANGED',
      );
      assert.throws(
        () => decisionPackageCompareAndSave(raw, moduleRecord, expected),
        (error: unknown) => error instanceof PlatformError && error.code === 'DECISION_PACKAGE_CHANGED',
      );
    } finally {
      raw.close();
    }
    // 到期分页：after 为 null 与键集翻页都与模块函数逐行一致。
    const staleBefore = T2;
    const rawPage = new DatabaseSync(path, { allowExtension: false });
    try {
      assert.deepEqual(
        store.decisionPackageDueOpen(staleBefore, null, 10).map((row) => row.packageId),
        decisionPackageDueOpen(rawPage, staleBefore, null, 10).map((row) => row.packageId),
      );
    } finally {
      rawPage.close();
    }
    const pageOne = store.decisionPackageDueOpen(staleBefore, null, 1);
    assert.equal(pageOne.length, 1);
    const cursor = { updatedAt: pageOne[0].updatedAt, packageId: pageOne[0].packageId };
    const pageTwo = store.decisionPackageDueOpen(staleBefore, cursor, 10);
    const rawCursor = new DatabaseSync(path, { allowExtension: false });
    try {
      assert.deepEqual(
        pageTwo.map((row) => row.packageId),
        decisionPackageDueOpen(rawCursor, staleBefore, cursor, 10).map((row) => row.packageId),
      );
    } finally {
      rawCursor.close();
    }
    assert.equal(pageTwo.some((row) => row.packageId === pageOne[0].packageId), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppReleaseDraft 的问题业务键与分类映射随发布记录往返', () => {
  const { dir, store } = freshStore();
  try {
    const base = draft();
    const declared = {
      ...base,
      descriptor: {
        ...base.descriptor,
        issueBusinessKeys: ['AE-1', 'AE-2'],
        issueCategories: { 'AE-1': 'ADVERSE_EVENT', 'AE-2': 'ADVERSE_EVENT' },
      },
    };
    const plan = resolveExecutionPlan(releaseOf(declared, '3'));
    store.appInsert({
      draft: declared,
      plan,
      releaseDigest: releaseDigestOf(declared, plan.planDigest),
      appId: 'listing',
      appVersion: '1.0.0',
      state: 'ACTIVE',
      createdAt: T0,
    });
    const read = store.appGet('listing', '1.0.0');
    assert.deepEqual(read?.draft.descriptor.issueBusinessKeys, ['AE-1', 'AE-2']);
    assert.deepEqual(read?.draft.descriptor.issueCategories, {
      'AE-1': 'ADVERSE_EVENT', 'AE-2': 'ADVERSE_EVENT',
    });
    // 未声明的记录读回不带这两个键。
    const plain = draft('dvp', '2.0.0');
    const plainPlan = resolveExecutionPlan(releaseOf(plain, '3'));
    store.appInsert({
      draft: plain,
      plan: plainPlan,
      releaseDigest: releaseDigestOf(plain, plainPlan.planDigest),
      appId: 'dvp',
      appVersion: '2.0.0',
      state: 'ACTIVE',
      createdAt: T1,
    });
    const plainRead = store.appGet('dvp', '2.0.0');
    assert.equal(plainRead?.draft.descriptor.issueBusinessKeys, undefined);
    assert.equal(plainRead?.draft.descriptor.issueCategories, undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

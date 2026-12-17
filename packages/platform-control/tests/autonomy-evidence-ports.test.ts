// UNKNOWN 对账的证据端口与动作端口：用回滚式 PG 夹具（withRollbackPlatformStore）真实读写
// 六项判据的 true / false / null 三态，动作端口用真实 RunRepository 与真实已对账标记，
// 判定本身仍由 runtime 内核负责。exitEvidenceSummaryOf 为纯函数校验，不经 store，保留无库直测。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { RunRecord } from '../src/store.js';
import { RunRepository } from '../src/runs.js';
import type { PgPlatformStore } from '../src/pg/pg-platform-store.js';
import type { UnknownRunForReconcile } from '../src/autonomy/unknown-reconcile.js';
import {
  createReconcileActionPorts,
  createReconcileEvidencePorts,
  EXIT_EVIDENCE_SUMMARY_SCHEMA,
  exitEvidenceSummaryOf,
  readAllInputs,
  type EvidencePortsDeps,
} from '../src/autonomy/evidence-ports.js';
import { withRollbackPlatformStore } from './rollback-platform-store.js';

const T0 = '2026-01-01T00:00:00.000Z';

const BARRIER = { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false };

/** 最小 Run 记录：满足 runs 行约束即可。 */
const runRecord = (runId: string, launchId?: string): RunRecord => ({
  runId,
  workId: null,
  appId: 'app-evidence',
  appVersion: '1.0.0',
  releaseDigest: 'digest-evidence',
  planDigest: 'plan-evidence',
  inputDigest: 'input-evidence',
  input: {},
  model: null,
  dispatchedThrough: null,
  result: null,
  snapshot: { runId, state: 'QUEUED', revision: 1, cancelRequested: false, fencingToken: 0, barrier: BARRIER, ...(launchId ? { launchId } : {}) },
  createdAt: T0,
  updatedAt: T0,
});

/** 退出证据摘要的 evidence_ref 原文。 */
const summaryRef = (patch: Record<string, unknown> = {}): string =>
  JSON.stringify({ schema: EXIT_EVIDENCE_SUMMARY_SCHEMA, activitiesCount: 0, descendantsDone: true, ...patch });

/** 端口依赖组装：store 由回滚夹具给出，launchIdOf 由测试显式给出归属表。 */
const harness = (store: PgPlatformStore, launchIds: Record<string, string> = {}) => {
  const deps: EvidencePortsDeps = {
    store,
    allInputs: (runId) => readAllInputs(store, runId),
    launchIdOf: (runId) => launchIds[runId],
  };
  return { deps, ports: createReconcileEvidencePorts(deps) };
};

test('exitEvidence：有记录映射成内核形状，无记录为 null', () => {
  withRollbackPlatformStore((store) => {
    const { ports } = harness(store);
    assert.equal(ports.exitEvidence('launch-missing'), null);
    store.launchExitEvidencePut({
      launchId: 'launch-1', runId: 'run-1', exitScope: 'process-tree', processTreeExited: true,
      evidenceRef: 'pid-tree:4212', observedAt: T0,
    });
    assert.deepEqual(ports.exitEvidence('launch-1'), { kind: 'process-tree', reference: 'pid-tree:4212', observedAt: T0 });
    store.launchExitEvidencePut({
      launchId: 'launch-2', runId: 'run-1', exitScope: 'process-tree', processTreeExited: null,
      evidenceRef: null, observedAt: T0,
    });
    assert.equal(ports.exitEvidence('launch-2')?.reference, '');
  });
});

test('processTreeExited：exit_proven 的 1 / 0 / 空 三态', () => {
  withRollbackPlatformStore((store) => {
    const { ports } = harness(store);
    store.attemptInsert({ launchId: 'launch-true', runId: 'run-1', fencingToken: 1, state: 'RUNNING', startedAt: T0 });
    store.attemptSetExitProven('launch-true', true);
    store.attemptInsert({ launchId: 'launch-false', runId: 'run-1', fencingToken: 2, state: 'RUNNING', startedAt: T0 });
    store.attemptSetExitProven('launch-false', false);
    store.attemptInsert({ launchId: 'launch-null', runId: 'run-1', fencingToken: 3, state: 'RUNNING', startedAt: T0 });
    assert.equal(ports.processTreeExited('launch-true'), true);
    assert.equal(ports.processTreeExited('launch-false'), false);
    assert.equal(ports.processTreeExited('launch-null'), null);
    assert.equal(ports.processTreeExited('launch-missing'), null);
  });
});

test('eventsPersisted：摘要计数与 run_events 行数相等为 true，不等为 false，缺摘要为 null', () => {
  withRollbackPlatformStore((store) => {
    const { ports } = harness(store, { 'run-1': 'launch-1' });
    store.runInsert(runRecord('run-1', 'launch-1'));
    new RunRepository(store).apply('run-1', { type: 'cancel' }, 1, 'test');

    store.launchExitEvidencePut({
      launchId: 'launch-1', runId: 'run-1', exitScope: 'process-tree', processTreeExited: true,
      evidenceRef: summaryRef({ activitiesCount: 1 }), observedAt: T0,
    });
    assert.equal(ports.eventsPersisted('run-1'), true);

    store.launchExitEvidencePut({
      launchId: 'launch-1', runId: 'run-1', exitScope: 'process-tree', processTreeExited: true,
      evidenceRef: summaryRef({ activitiesCount: 2 }), observedAt: T0,
    });
    assert.equal(ports.eventsPersisted('run-1'), false);

    store.launchExitEvidencePut({
      launchId: 'launch-1', runId: 'run-1', exitScope: 'process-tree', processTreeExited: true,
      evidenceRef: 'not-json', observedAt: T0,
    });
    assert.equal(ports.eventsPersisted('run-1'), null);
    assert.equal(ports.eventsPersisted('run-without-launch'), null);
  });
});

test('eventsPersisted：摘要缺 activitiesCount 为 null', () => {
  withRollbackPlatformStore((store) => {
    const { ports } = harness(store, { 'run-1': 'launch-1' });
    store.runInsert(runRecord('run-1', 'launch-1'));
    store.launchExitEvidencePut({
      launchId: 'launch-1', runId: 'run-1', exitScope: 'process-tree', processTreeExited: true,
      evidenceRef: JSON.stringify({ schema: EXIT_EVIDENCE_SUMMARY_SCHEMA, descendantsDone: true }), observedAt: T0,
    });
    assert.equal(ports.eventsPersisted('run-1'), null);
  });
});

test('eventsPersisted：activitiesCount 不是非负整数为 null', () => {
  withRollbackPlatformStore((store) => {
    const { ports } = harness(store, { 'run-1': 'launch-1' });
    store.runInsert(runRecord('run-1', 'launch-1'));
    for (const activitiesCount of ['1', null, -1, 1.5]) {
      store.launchExitEvidencePut({
        launchId: 'launch-1', runId: 'run-1', exitScope: 'process-tree', processTreeExited: true,
        evidenceRef: summaryRef({ activitiesCount }), observedAt: T0,
      });
      assert.equal(ports.eventsPersisted('run-1'), null, `activitiesCount=${String(activitiesCount)}`);
    }
  });
});

test('eventsPersisted：摘要齐全时与事件总数比对，零事件相等为 true、不等为 false', () => {
  withRollbackPlatformStore((store) => {
    const { ports } = harness(store, { 'run-empty': 'launch-empty' });
    store.runInsert(runRecord('run-empty', 'launch-empty'));
    store.launchExitEvidencePut({
      launchId: 'launch-empty', runId: 'run-empty', exitScope: 'process-tree', processTreeExited: true,
      evidenceRef: summaryRef({ activitiesCount: 0 }), observedAt: T0,
    });
    assert.equal(ports.eventsPersisted('run-empty'), true);

    store.launchExitEvidencePut({
      launchId: 'launch-empty', runId: 'run-empty', exitScope: 'process-tree', processTreeExited: true,
      evidenceRef: summaryRef({ activitiesCount: 1 }), observedAt: T0,
    });
    assert.equal(ports.eventsPersisted('run-empty'), false);
  });
});

test('artifactManifest：无工件为 null，有工件给出排序后 sha256 摘要', () => {
  withRollbackPlatformStore((store) => {
    const { ports } = harness(store);
    assert.equal(ports.artifactManifest('run-1'), null);
    store.artifactInsert('run-1', { name: 'b.txt', digest: 'sha-b', bytes: 2, createdAt: T0 });
    store.artifactInsert('run-1', { name: 'a.txt', digest: 'sha-a', bytes: 1, createdAt: T0 });
    const manifest = ports.artifactManifest('run-1');
    assert.equal(manifest?.recomputable, true);
    assert.equal(manifest?.artifactCount, 2);
    assert.equal(
      manifest?.digest,
      createHash('sha256').update(['a.txt:sha-a', 'b.txt:sha-b'].sort().join('\n')).digest('hex'),
    );
    assert.equal(manifest?.digest, '29a574dc3363963dc5a4796b1c8dfa89762ab76243ef094ef0b7fb87db113a79');
  });
});

test('inputsConsumed：无输入为 null，全消费为 true，未消费为 false，UNKNOWN 为 null', () => {
  withRollbackPlatformStore((store) => {
    const { ports } = harness(store);
    const input = (sequence: number, state: 'PENDING' | 'CONSUMED' | 'UNKNOWN' | 'NOT_SENT' | 'DEFERRED') =>
      store.inputInsert({
        commitId: `commit-${sequence}`, runId: 'run-1', sequence, contentDigest: `digest-${sequence}`,
        body: { sequence }, state, createdAt: T0,
      });
    assert.equal(ports.inputsConsumed('run-1'), null);
    input(1, 'CONSUMED');
    assert.equal(ports.inputsConsumed('run-1'), true);
    input(2, 'PENDING');
    assert.equal(ports.inputsConsumed('run-1'), false);
    store.inputMark('run-1', 'commit-2', 'UNKNOWN');
    assert.equal(ports.inputsConsumed('run-1'), null);
    store.inputMark('run-1', 'commit-2', 'NOT_SENT');
    assert.equal(ports.inputsConsumed('run-1'), false);
    store.inputMark('run-1', 'commit-2', 'DEFERRED');
    assert.equal(ports.inputsConsumed('run-1'), false);
  });
});

test('subtasksSettled：缺摘要为 null，descendantsDone 为 false 是 false，有他人未结许可为 null', () => {
  withRollbackPlatformStore((store) => {
    const { ports } = harness(store, { 'run-1': 'launch-1', 'run-2': 'launch-2' });
    assert.equal(ports.subtasksSettled('run-1'), null);
    store.launchExitEvidencePut({
      launchId: 'launch-1', runId: 'run-1', exitScope: 'process-tree', processTreeExited: true,
      evidenceRef: summaryRef({ descendantsDone: false }), observedAt: T0,
    });
    assert.equal(ports.subtasksSettled('run-1'), false);

    store.launchExitEvidencePut({
      launchId: 'launch-1', runId: 'run-1', exitScope: 'process-tree', processTreeExited: true,
      evidenceRef: summaryRef({ descendantsDone: true }), observedAt: T0,
    });
    assert.equal(ports.subtasksSettled('run-1'), true);

    store.spawnPermitGrant({ permitId: 'permit-2', runId: 'run-2', launchId: 'launch-2', fencingToken: 2, grantedAt: T0 });
    assert.equal(ports.subtasksSettled('run-1'), null);
    store.spawnPermitRevoke('launch-2', T0, 'test');
    assert.equal(ports.subtasksSettled('run-1'), true);
  });
});

test('readAllInputs：按页循环读回全量输入（120 条）', () => {
  withRollbackPlatformStore((store) => {
    for (let sequence = 1; sequence <= 120; sequence += 1) {
      store.inputInsert({
        commitId: `commit-${sequence}`, runId: 'run-1', sequence, contentDigest: `digest-${sequence}`,
        body: { sequence }, state: 'CONSUMED', createdAt: T0,
      });
    }
    const inputs = readAllInputs(store, 'run-1', 50);
    assert.equal(inputs.length, 120);
    assert.deepEqual(inputs.map((input) => input.sequence), Array.from({ length: 120 }, (_, index) => index + 1));
    assert.equal(readAllInputs(store, 'run-1').length, 120);
    assert.deepEqual(readAllInputs(store, 'run-missing'), []);
  });
});

test('exitEvidenceSummaryOf：只认带 schema 标记的对象', () => {
  assert.equal(exitEvidenceSummaryOf(null), undefined);
  assert.equal(exitEvidenceSummaryOf(''), undefined);
  assert.equal(exitEvidenceSummaryOf('[]'), undefined);
  assert.equal(exitEvidenceSummaryOf('{"schema":"other/1"}'), undefined);
  assert.deepEqual(exitEvidenceSummaryOf(summaryRef({ activitiesCount: 3 }))?.activitiesCount, 3);
});

test('动作端口：settle 经合法出口记已对账并写结清审计', () => {
  withRollbackPlatformStore((store) => {
    store.runInsert({ ...runRecord('run-1', 'launch-1'), snapshot: { ...runRecord('run-1').snapshot, state: 'UNKNOWN', revision: 4 } });
    const repo = new RunRepository(store);
    const audits: unknown[] = [];
    const ports = createReconcileActionPorts({
      runs: repo,
      markReconciled: (runId, at) => store.runMarkReconciled(runId, at),
      audit: (event) => audits.push(event),
    });
    const run: UnknownRunForReconcile = {
      runId: 'run-1', launchId: 'launch-1', cancelRequested: false, since: T0, expectedRevision: 4,
    };

    assert.equal(
      ports.settle(run, { settle: 'FAILED', automatic: true, auditCode: 'RUN_EXPIRED_LAUNCH_RECONCILED', redispatch: 'none', missing: [] }),
      'SETTLED',
    );
    const settled = store.runGet('run-1');
    assert.ok(settled?.reconciledAt, 'settle 必须在 Run 上留下已对账时间');
    assert.equal(settled?.snapshot.state, 'UNKNOWN');
    assert.equal(audits.length, 1);
    assert.deepEqual(audits[0], {
      type: 'RUN_RECONCILED',
      runId: 'run-1',
      launchId: 'launch-1',
      settle: 'FAILED',
      automatic: true,
      auditCode: 'RUN_EXPIRED_LAUNCH_RECONCILED',
      missing: [],
      redispatch: 'none',
      since: T0,
    });

    assert.equal(
      ports.settle(run, { settle: 'CANCELLED', automatic: true, auditCode: 'RUN_EXPIRED_LAUNCH_RECONCILED', redispatch: 'none', missing: [] }),
      'SETTLED',
    );
    assert.equal((audits[1] as { settle?: string })?.settle, 'CANCELLED');
  });
});

test('动作端口：settle 用注入的时间记已对账，currentRevision 读当前快照修订号', () => {
  withRollbackPlatformStore((store) => {
    store.runInsert({ ...runRecord('run-1', 'launch-1'), snapshot: { ...runRecord('run-1').snapshot, state: 'UNKNOWN', revision: 4 } });
    const repo = new RunRepository(store);
    const marks: string[] = [];
    const ports = createReconcileActionPorts({
      runs: repo,
      markReconciled: (runId, at) => {
        marks.push(at);
        store.runMarkReconciled(runId, at);
      },
      audit: () => {},
      now: () => '2026-02-02T00:00:00.000Z',
    });
    const run: UnknownRunForReconcile = {
      runId: 'run-1', launchId: 'launch-1', cancelRequested: false, since: T0, expectedRevision: 4,
    };

    assert.equal(ports.currentRevision('run-1'), 4);
    assert.equal(ports.currentRevision('run-missing'), null);
    assert.equal(
      ports.settle(run, { settle: 'FAILED', automatic: true, auditCode: 'RUN_EXPIRED_LAUNCH_RECONCILED', redispatch: 'none', missing: [] }),
      'SETTLED',
    );
    assert.deepEqual(marks, ['2026-02-02T00:00:00.000Z']);
    assert.equal(store.runGet('run-1')?.reconciledAt, '2026-02-02T00:00:00.000Z');
  });
});

test('动作端口：迁移被拒时 settle 返回 REFUSED 且不写已结清审计', () => {
  withRollbackPlatformStore((store) => {
    store.runInsert({ ...runRecord('run-1', 'launch-1'), snapshot: { ...runRecord('run-1').snapshot, state: 'UNKNOWN', revision: 4 } });
    const repo = new RunRepository(store);
    const audits: unknown[] = [];
    const ports = createReconcileActionPorts({
      runs: repo,
      markReconciled: () => { throw new Error('mark refused'); },
      audit: (event) => audits.push(event),
    });
    const run: UnknownRunForReconcile = {
      runId: 'run-1', launchId: 'launch-1', cancelRequested: false, since: T0, expectedRevision: 4,
    };

    assert.equal(
      ports.settle(run, { settle: 'FAILED', automatic: true, auditCode: 'RUN_EXPIRED_LAUNCH_RECONCILED', redispatch: 'none', missing: [] }),
      'REFUSED',
    );
    assert.deepEqual(audits, []);
    assert.equal(store.runGet('run-1')?.reconciledAt, undefined);
  });
});

test('动作端口：非 UNKNOWN 拒绝 settle；noteGaps 与 audit 原样转发', () => {
  withRollbackPlatformStore((store) => {
    store.runInsert(runRecord('run-queued'));
    const repo = new RunRepository(store);
    const audits: unknown[] = [];
    const ports = createReconcileActionPorts({
      runs: repo,
      markReconciled: (runId, at) => store.runMarkReconciled(runId, at),
      audit: (event) => audits.push(event),
    });
    const run: UnknownRunForReconcile = {
      runId: 'run-queued', launchId: 'launch-1', cancelRequested: false, since: T0, expectedRevision: 1,
    };

    assert.throws(
      () => ports.settle(run, { settle: 'FAILED', automatic: true, auditCode: 'RUN_EXPIRED_LAUNCH_RECONCILED', redispatch: 'none', missing: [] }),
      (error: unknown) => (error as { code?: string }).code === 'RECONCILE_NOT_UNKNOWN',
    );

    const gaps = ['EXIT_EVIDENCE_MISSING', 'INPUTS_NOT_CONSUMED'] as const;
    ports.noteGaps(run, gaps);
    assert.deepEqual(audits, [{
      type: 'RUN_RECONCILE_UNKNOWN',
      runId: 'run-queued',
      launchId: 'launch-1',
      settle: 'UNKNOWN',
      automatic: false,
      missing: [...gaps],
      redispatch: 'none',
      since: T0,
    }]);

    const event = { type: 'RUN_RECONCILED', runId: 'run-queued' };
    ports.audit(event);
    assert.equal(audits[1], event);
  });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createKnowledgeCurationJob,
  type CurationCaseRef,
  type CurationRestoredRun,
  type KnowledgeCurationJobConfig,
} from '../src/learning/knowledge-curation-job.js';

type RS = 'QUEUED' | 'STARTING' | 'RUNNING' | 'UNKNOWN' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';

const refOf = (caseId: string, orgId = 'org-1'): CurationCaseRef => ({
  caseId,
  pluginId: 'plugin-1',
  orgId,
  projectId: 'proj-1',
});

interface JobOptions {
  restoredMap?: Map<string, CurationRestoredRun>;
  restoredRun?: (launchId: string) => CurationRestoredRun | undefined;
  noRestoredPort?: boolean;
  noRunStatePort?: boolean;
  states?: Map<string, RS>;
  statuses?: Map<string, string>;
  pending?: () => CurationCaseRef[];
  now?: { value: number };
  config?: Omit<Partial<KnowledgeCurationJobConfig>, 'enabled'>;
}

const makeJob = (o: JobOptions = {}) => {
  const dispatched: string[] = [];
  const states = o.states ?? new Map<string, RS>();
  const statuses = o.statuses ?? new Map<string, string>();
  const lookups: string[] = [];
  const clock = o.now ?? { value: 0 };
  const restoredMap = o.restoredMap ?? new Map<string, CurationRestoredRun>();
  const job = createKnowledgeCurationJob({
    access: { pendingCases: async () => (o.pending === undefined ? [] : o.pending()) },
    dispatchRun: async (req) => {
      dispatched.push(req.launchId);
      return { runId: 'new-' + req.launchId };
    },
    ...(o.noRunStatePort === true ? {} : { runState: (runId: string) => states.get(runId) }),
    caseStatus: async (caseId: string) => statuses.get(caseId),
    ...(o.noRestoredPort === true ? {} : {
      restoredRun: (launchId: string) => {
        lookups.push(launchId);
        return o.restoredRun !== undefined ? o.restoredRun(launchId) : restoredMap.get(launchId);
      },
    }),
    now: () => clock.value,
    config: {
      enabled: true,
      retryBaseMs: 100,
      maxAttemptsPerCase: 3,
      restoreRelinkIntervalMs: 0,
      restoreRelinkLimitPerPoll: 5,
      ...o.config,
    },
  });
  return { job, dispatched, states, statuses, lookups, clock, restoredMap };
};

test('A01-K-REC：首次恢复查不到进入安全等待，迟到关联后交 settleRestored 结算终态', async () => {
  const restoredMap = new Map<string, CurationRestoredRun>();
  const states = new Map<string, RS>();
  const h = makeJob({ restoredMap, states, statuses: new Map([['case-1', 'PROPOSED']]) });
  h.job.restoreLaunches(['kcurate:case-1:2']);
  assert.equal(h.job.stats().restored, 1);
  assert.equal(h.job.stats().restore_unlinked, 1);
  assert.equal(h.job.stats().restore_backlog, 1);
  await h.job.poll();
  assert.deepEqual(h.dispatched, []);
  assert.equal(h.job.stats().restore_relink_pending, 1);
  assert.equal(h.job.stats().restore_backlog, 1);
  restoredMap.set('kcurate:case-1:2', { runId: 'run-1', caseRef: refOf('case-1') });
  states.set('run-1', 'RUNNING');
  await h.job.poll();
  assert.equal(h.job.stats().restore_relinked, 1);
  assert.deepEqual(h.dispatched, []);
  assert.equal(h.job.stats().restore_backlog, 1);
  states.set('run-1', 'SUCCEEDED');
  await h.job.poll();
  assert.equal(h.job.stats().restore_completed, 1);
  assert.equal(h.job.stats().restore_backlog, 0);
  assert.deepEqual(h.dispatched, []);
});

test('A01-K-REC：恢复端口抛错/缺端口不中止整批恢复，也不派发', async () => {
  const h = makeJob({
    restoredRun: (launchId) => {
      if (launchId === 'kcurate:case-bad:1') throw new Error('boom');
      if (launchId === 'kcurate:case-ok:3') return { runId: 'run-ok', caseRef: refOf('case-ok') };
      return undefined;
    },
    states: new Map<string, RS>([['run-ok', 'UNKNOWN']]),
  });
  assert.doesNotThrow(() => h.job.restoreLaunches(['kcurate:case-bad:1', 'kcurate:case-ok:3', 'kcurate:case-miss:1']));
  assert.equal(h.job.stats().restored, 3);
  assert.equal(h.job.stats().restore_unlinked, 2);
  assert.equal(h.job.stats().restore_backlog, 3);
  await h.job.poll();
  assert.equal(h.job.stats().restore_relink_failed, 1);
  assert.equal(h.job.stats().restore_relink_pending, 1);
  assert.deepEqual(h.dispatched, []);
  const missing = makeJob({ noRestoredPort: true });
  missing.job.restoreLaunches(['kcurate:case-p:1']);
  await missing.job.poll();
  assert.equal(missing.job.stats().restore_unlinked, 1);
  assert.equal(missing.job.stats().restore_backlog, 1);
  assert.deepEqual(missing.dispatched, []);
  const noState = makeJob({
    restoredMap: new Map([['kcurate:case-s:1', { runId: 'run-s', caseRef: refOf('case-s') }]]),
    noRunStatePort: true,
  });
  noState.job.restoreLaunches(['kcurate:case-s:1']);
  await noState.job.poll();
  assert.equal(noState.job.stats().restore_unlinked, 1);
  assert.equal(noState.job.stats().restore_backlog, 1);
  assert.deepEqual(noState.dispatched, []);
});

test('A01-K-REC：按最高 attempt 恢复，真实失败沿原上限重试且不回退 attempt', async () => {
  const restoredMap = new Map<string, CurationRestoredRun>([
    ['kcurate:case-x:3', { runId: 'run-x', caseRef: refOf('case-x') }],
  ]);
  const h = makeJob({
    restoredMap,
    states: new Map<string, RS>([['run-x', 'FAILED']]),
    statuses: new Map([['case-x', 'PENDING']]),
    config: { maxAttemptsPerCase: 4, retryBaseMs: 100 },
  });
  h.job.restoreLaunches(['kcurate:case-x:1', 'kcurate:case-x:3', 'kcurate:case-x:2']);
  assert.deepEqual(h.lookups, ['kcurate:case-x:3']);
  await h.job.poll();
  assert.equal(h.job.stats().restore_retry_scheduled, 1);
  assert.deepEqual(h.dispatched, []);
  h.clock.value = 399;
  await h.job.poll();
  assert.deepEqual(h.dispatched, []);
  h.clock.value = 400;
  await h.job.poll();
  assert.deepEqual(h.dispatched, ['kcurate:case-x:4']);
  const capped = makeJob({
    restoredMap,
    states: new Map<string, RS>([['run-x', 'FAILED']]),
    statuses: new Map([['case-x', 'PENDING']]),
    config: { maxAttemptsPerCase: 3 },
  });
  capped.job.restoreLaunches(['kcurate:case-x:3']);
  await capped.job.poll();
  assert.equal(capped.job.stats().restore_dead_lettered, 1);
  capped.clock.value = 100000;
  await capped.job.poll();
  assert.deepEqual(capped.dispatched, []);
});

test('A01-K-REC：恢复的 active/UNKNOWN 不重派且不耗派发次数', async () => {
  const restoredMap = new Map<string, CurationRestoredRun>([
    ['kcurate:case-u:2', { runId: 'run-u', caseRef: refOf('case-u') }],
  ]);
  const h = makeJob({ restoredMap, states: new Map<string, RS>([['run-u', 'UNKNOWN']]), config: { maxAttemptsPerCase: 2 } });
  h.job.restoreLaunches(['kcurate:case-u:2']);
  await h.job.poll();
  h.states.set('run-u', 'RUNNING');
  await h.job.poll();
  h.states.set('run-u', 'QUEUED');
  await h.job.poll();
  assert.deepEqual(h.dispatched, []);
  assert.equal(h.job.stats().restore_backlog, 1);
  assert.equal(h.job.stats().restore_dead_lettered ?? 0, 0);
});

test('A01-K-REC：无可用 caseRef 不构造新派发，等待项不占组织派发位', async () => {
  const noRef = makeJob({
    restoredMap: new Map([['kcurate:case-n:1', { runId: 'run-n' }]]),
    states: new Map<string, RS>([['run-n', 'RUNNING']]),
  });
  noRef.job.restoreLaunches(['kcurate:case-n:1']);
  assert.equal(noRef.job.stats().restore_unlinked, 1);
  await noRef.job.poll();
  assert.deepEqual(noRef.dispatched, []);
  const h = makeJob({
    restoredMap: new Map([['kcurate:case-w:1', { runId: 'run-w', caseRef: refOf('case-w', 'org-1') }]]),
    states: new Map<string, RS>([['run-w', 'RUNNING']]),
    pending: () => [refOf('case-new', 'org-1')],
    config: { maxConcurrentPerOrg: 1 },
  });
  h.job.restoreLaunches(['kcurate:case-w:1']);
  await h.job.poll();
  assert.deepEqual(h.dispatched, ['kcurate:case-new:1']);
});

test('A01-K-REC：迟到关联登记递归来源，来源为 curation run 的新个案被拦截', async () => {
  const restoredMap = new Map<string, CurationRestoredRun>();
  const h = makeJob({
    restoredMap,
    states: new Map<string, RS>([['run-cur', 'RUNNING']]),
    pending: () => [{ ...refOf('case-child'), sourceEvent: { eventId: 'e1', kind: 'run.failed', runId: 'run-cur' } }],
  });
  h.job.restoreLaunches(['kcurate:case-root:1']);
  restoredMap.set('kcurate:case-root:1', { runId: 'run-cur', caseRef: refOf('case-root') });
  await h.job.poll();
  assert.equal(h.job.stats().restore_relinked, 1);
  assert.equal(h.job.stats().recursion_blocked, 1);
  assert.deepEqual(h.dispatched, []);
});

test('A01-K-REC：每拍有限重查并限频，首拍即重查', async () => {
  const h = makeJob({
    noRestoredPort: true,
    config: { restoreRelinkLimitPerPoll: 1, restoreRelinkIntervalMs: 1000 },
  });
  h.job.restoreLaunches(['kcurate:case-a:1', 'kcurate:case-b:1']);
  await h.job.poll();
  assert.equal(h.job.stats().restore_relink_pending, 1);
  assert.equal(h.job.stats().restore_relink_deferred, 1);
  await h.job.poll();
  assert.equal(h.job.stats().restore_relink_throttled, 1);
  assert.equal(h.job.stats().restore_relink_pending, 2);
  h.clock.value = 1000;
  await h.job.poll();
  assert.equal(h.job.stats().restore_relink_pending, 3);
  assert.equal(h.job.stats().restore_relink_deferred, 2);
  assert.equal(h.job.stats().restore_backlog, 2);
  assert.deepEqual(h.dispatched, []);
});

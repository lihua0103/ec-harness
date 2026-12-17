/** STG-05：写切换前排空在途 Run 并暂停调度器；回退窗口的 30 天默认值与关闭判据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { drainAndPause } from '../src/bootstrap.js';
import type { StartupFenceRun } from '../src/recovery/startup-fence.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  closeRollbackWindow,
  openRollbackWindow,
  rollbackWindowOf,
} from '../src/cutover/rollback-window.js';

test('drainAndPause stops the scheduler and marks the remaining in-flight run UNKNOWN via the existing disposal', async (t) => {
  // 1 条 RUNNING + 1 条 SUCCEEDED（终态）：只有在途的 RUNNING 参与排空，终态 Run 不计数。
  const runs: StartupFenceRun[] = [
    { runId: 'run-running', state: 'RUNNING', revision: 2 },
    { runId: 'run-succeeded', state: 'SUCCEEDED', revision: 3 },
  ];
  const inFlight = () => runs.filter((run) => run.state === 'STARTING' || run.state === 'RUNNING');
  let stopped = 0;
  let reconciled = 0;
  const report = await drainAndPause({
    inFlightRuns: () => inFlight(),
    reconcileOrphans: () => {
      for (const run of inFlight()) run.state = 'UNKNOWN';
      reconciled++;
      return 1;
    },
    stopScheduler: () => {
      stopped++;
    },
  }, { timeoutMs: 0, pollMs: 1 });
  assert.equal(stopped, 1, '排空必须先停调度器');
  assert.equal(reconciled, 1, '超时后走既有 UNKNOWN 处置一次');
  assert.deepEqual(report, { paused: true, drained: 1, markedUnknown: 1 });
  assert.equal(runs[0].state, 'UNKNOWN');
  assert.equal(runs[1].state, 'SUCCEEDED', '已到终态的 Run 不被改写');
});

test('rollback window: 30-day default, closing refused until due and criteria met, then closes', (t) => {
  const db = openFixtureDb(t);
  try {
    const openedAt = '2026-01-01T00:00:00.000Z';
    const window = openRollbackWindow(db, openedAt);
    assert.equal(window.openedAt, openedAt);
    assert.equal(window.closesAt, '2026-01-31T00:00:00.000Z', '默认 30 天回退窗口');
    assert.equal(window.closedAt, null);
    assert.equal(window.rollbackTriggered, false);
    assert.equal(window.restoreDrillPassed, false);

    const notDue = closeRollbackWindow(db, '2026-01-30T00:00:00.000Z', {
      rollbackTriggered: false,
      restoreDrillPassed: true,
    });
    assert.equal(notDue.closed, false);
    assert.equal(notDue.reason, 'ROLLBACK_WINDOW_NOT_DUE');

    const triggered = closeRollbackWindow(db, '2026-01-31T00:00:00.000Z', {
      rollbackTriggered: true,
      restoreDrillPassed: true,
    });
    assert.equal(triggered.closed, false);
    assert.equal(triggered.reason, 'ROLLBACK_WINDOW_ROLLBACK_TRIGGERED');

    const drillMissing = closeRollbackWindow(db, '2026-01-31T00:00:00.000Z', {
      rollbackTriggered: false,
      restoreDrillPassed: false,
    });
    assert.equal(drillMissing.closed, false);
    assert.equal(drillMissing.reason, 'ROLLBACK_WINDOW_DRILL_NOT_PASSED');

    const closed = closeRollbackWindow(db, '2026-02-01T00:00:00.000Z', {
      rollbackTriggered: false,
      restoreDrillPassed: true,
    });
    assert.equal(closed.closed, true);
    assert.equal(closed.window?.closedAt, '2026-02-01T00:00:00.000Z');
    assert.equal(closed.window?.restoreDrillPassed, true);
    assert.equal(rollbackWindowOf(db)?.closedAt, '2026-02-01T00:00:00.000Z');

    // 已开启的窗口幂等：再次 open 不移动 opened_at/closes_at。
    assert.equal(openRollbackWindow(db, '2026-03-01T00:00:00.000Z').openedAt, openedAt);
  } finally {
    closeFixtureDb(db);
  }
});

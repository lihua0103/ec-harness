/** OPS-03：写切换放行闸——新环境必须有一条「演练步数全通过」的登记才允许切写；
 *  无记录、或最近一条未全通过，一律失败关闭（不再只靠回退窗口关闭时的人工勾选）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  latestRestoreDrill,
  recordRestoreDrill,
  requireRestoreDrillPassed,
} from '../src/cutover/restore-drill.js';

const isCode = (wanted: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === wanted;

const drill = (patch: Partial<Parameters<typeof recordRestoreDrill>[1]> = {}) => ({
  drillId: 'drill-1',
  environment: 'target',
  executedAt: '2026-12-12T00:00:00.000Z',
  steps: 20,
  passed: 20,
  evidenceRef: 'evidence/ops/restore-drill-1.md',
  ...patch,
});

test('OPS-03：没有演练登记时写切换被拒', (t) => {
  const db = openFixtureDb(t);
  try {
    assert.throws(() => requireRestoreDrillPassed(db), isCode('CUTOVER_RESTORE_DRILL_REQUIRED'));
    assert.throws(() => requireRestoreDrillPassed(db, 'target'), isCode('CUTOVER_RESTORE_DRILL_REQUIRED'));
  } finally {
    closeFixtureDb(db);
  }
});

test('OPS-03：最近一条演练未步数全通过时写切换被拒', (t) => {
  const db = openFixtureDb(t);
  try {
    recordRestoreDrill(db, drill({ drillId: 'drill-old', passed: 20 }));
    recordRestoreDrill(db, drill({ drillId: 'drill-new', executedAt: '2026-12-12T01:00:00.000Z', passed: 18 }));
    assert.throws(() => requireRestoreDrillPassed(db, 'target'), isCode('CUTOVER_RESTORE_DRILL_REQUIRED'));
    // 其它环境没有登记，同样被拒（不拿别的环境的演练顶替）。
    assert.throws(() => requireRestoreDrillPassed(db, 'other-env'), isCode('CUTOVER_RESTORE_DRILL_REQUIRED'));
  } finally {
    closeFixtureDb(db);
  }
});

test('OPS-03：演练全通过后放行，并返回可核对的登记', (t) => {
  const db = openFixtureDb(t);
  try {
    const recorded = recordRestoreDrill(db, drill());
    assert.deepEqual(latestRestoreDrill(db, 'target'), recorded);
    assert.deepEqual(requireRestoreDrillPassed(db, 'target'), recorded);
    assert.equal(latestRestoreDrill(db, 'unknown-env'), undefined);
  } finally {
    closeFixtureDb(db);
  }
});

test('OPS-03：演练登记形状不合法时零写入拒绝', (t) => {
  const db = openFixtureDb(t);
  try {
    assert.throws(() => recordRestoreDrill(db, drill({ steps: 0 })), isCode('RESTORE_DRILL_INVALID'));
    assert.throws(() => recordRestoreDrill(db, drill({ passed: 21 })), isCode('RESTORE_DRILL_INVALID'));
    assert.throws(() => recordRestoreDrill(db, drill({ evidenceRef: '  ' })), isCode('RESTORE_DRILL_INVALID'));
    assert.throws(() => recordRestoreDrill(db, drill({ executedAt: 'not-a-time' })), isCode('RESTORE_DRILL_INVALID'));
    assert.equal(latestRestoreDrill(db), undefined, '拒绝时不留半条记录');
  } finally {
    closeFixtureDb(db);
  }
});

/** 就绪视图的完整性判定用例：在内存库上装真实就绪服务，核对分母已知时的百分比与 complete、
 *  部分收到时的两位小数、无来源信息时不产出百分比、未覆盖原因按键归集，以及既有字段与接线前一致。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  createReadinessService,
  type ReadinessService,
} from '../src/delivery/readiness-service.js';

const principal: Principal = { actorId: 'op-delivery', kind: 'operator' };

/** 一套内存库 + 一个合成应用与一个 Work + 服务；now 每次调用前进一秒。 */
const openService = (t: TestContext): { service: ReadinessService; db: PgConnection; close(): void } => {
  const db = openFixtureDb(t);
  const works = new Map([['work-1', 'app-1']]);
  let tick = 0;
  const service = createReadinessService({
    db,
    workAppOf: (workId) => {
      const appId = works.get(workId);
      // QA-01 口径：项目归属取自 Work 行；夹具的 Work 落在固定项目上。
      return appId === undefined ? null : { appId, projectId: 'PRJ-COMPLETE' };
    },
    // DEV-01：应用级动作按应用的项目归属逐域判权；本夹具授权不判资源域，给固定项目即可。
    appProjectsOf: () => ['PRJ-COMPLETE'],
    authorize: (actor, action) => {
      if (actor.actorId === 'blocked') throw new PlatformError('WORK_NOT_AUTHORIZED', action);
    },
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
  });
  return { service, db, close: () => closeFixtureDb(db) };
};

test('分母已知且全部收到并查过时为 100% 且 complete', (t) => {
  const opened = openService(t);
  try {
    opened.service.registerCondition('app-1', { required: ['a', 'b'] }, principal);
    opened.service.recordObservation('work-1', { item: 'a', state: 'CHECKED' }, principal);
    opened.service.recordObservation('work-1', { item: 'b', state: 'CHECKED' }, principal);
    const view = opened.service.readinessOf('work-1', principal);
    assert.equal(view.completeness?.source, 'target-and-source-contract');
    assert.equal(view.completeness?.percent, 100);
    assert.equal(view.completeness?.complete, true);
    assert.equal(view.completeness?.denominator, 2);
    assert.equal(view.completeness?.uncoveredTotal, 0);
  } finally {
    opened.close();
  }
});

test('部分收到时百分比为两位小数且小于 100，complete 为否', (t) => {
  const opened = openService(t);
  try {
    opened.service.registerCondition('app-1', { required: ['a', 'b', 'c'] }, principal);
    opened.service.recordObservation('work-1', { item: 'a', state: 'RECEIVED' }, principal);
    const view = opened.service.readinessOf('work-1', principal);
    const percent = view.completeness?.percent;
    assert.equal(percent, 33.33);
    assert.equal(typeof percent === 'number' && percent < 100, true);
    assert.equal(view.completeness?.complete, false);
    assert.equal(view.completeness?.denominator, 3);
  } finally {
    opened.close();
  }
});

test('条件行没有来源信息时来源为 unknown，百分比为 null 且不是 0 或 100', (t) => {
  const opened = openService(t);
  try {
    // 旧条件行只带必需条目、没有登记人与登记时刻，模拟缺来源的历史数据。
    opened.db.prepare(
      `INSERT INTO ready_conditions(app_id,version,required_json,exceptions_json,registered_by,registered_at)
       VALUES(?,?,?,?,?,?)`,
    ).run('app-1', 1, JSON.stringify(['a', 'b']), JSON.stringify([]), '', '');
    opened.service.recordObservation('work-1', { item: 'a', state: 'RECEIVED' }, principal);
    const view = opened.service.readinessOf('work-1', principal);
    assert.equal(view.completeness?.source, 'unknown');
    assert.equal(view.completeness?.percent, null);
    assert.equal(view.completeness?.denominator, null);
    assert.notEqual(view.completeness?.percent, 0);
    assert.notEqual(view.completeness?.percent, 100);
    assert.equal(view.completeness?.complete, false);
  } finally {
    opened.close();
  }
});

test('未覆盖原因按原因分组、从未收到的必需项归到 not-received，合计等于各值之和', (t) => {
  const opened = openService(t);
  try {
    opened.service.registerCondition('app-1', { required: ['a', 'b', 'c', 'd'] }, principal);
    opened.service.recordObservation('work-1', { item: 'a', state: 'UNCOVERED', reason: 'MISSING_PAGE' }, principal);
    opened.service.recordObservation('work-1', { item: 'b', state: 'UNCOVERED', reason: 'MISSING_PAGE' }, principal);
    opened.service.recordObservation('work-1', { item: 'c', state: 'UNCOVERED', reason: 'LOW_QUALITY' }, principal);
    const view = opened.service.readinessOf('work-1', principal);
    assert.deepEqual(view.uncovered, [
      { item: 'a', reason: 'MISSING_PAGE' },
      { item: 'b', reason: 'MISSING_PAGE' },
      { item: 'c', reason: 'LOW_QUALITY' },
    ]);
    assert.deepEqual(view.notReceived, ['d']);
    assert.equal(view.completeness?.uncoveredTotal, 4);
  } finally {
    opened.close();
  }
});

test('既有字段与接线前的字面值一致', (t) => {
  const opened = openService(t);
  try {
    opened.service.registerCondition('app-1', { required: ['a', 'b'] }, principal);
    opened.service.recordObservation('work-1', { item: 'a', state: 'CHECKED' }, principal);
    opened.service.recordObservation('work-1', { item: 'b', state: 'RECEIVED' }, principal);
    const view = opened.service.readinessOf('work-1', principal);
    assert.equal(view.workId, 'work-1');
    assert.equal(view.condition?.appId, 'app-1');
    assert.equal(view.condition?.version, 1);
    assert.deepEqual(view.condition?.required, ['a', 'b']);
    assert.deepEqual(view.condition?.approvedExceptions, []);
    assert.equal(view.expected, 2);
    assert.equal(view.received, 2);
    assert.equal(view.checked, 1);
    assert.deepEqual(view.uncovered, []);
    assert.deepEqual(view.notReceived, []);
    assert.equal(view.denominatorKnown, true);
    assert.equal(view.showPercentage, true);
    assert.equal(view.expectedRate, 1);
    assert.equal(view.checkedRate, 0.5);
    assert.deepEqual(view.unmet, []);
    assert.equal(view.ready, true);
  } finally {
    opened.close();
  }
});

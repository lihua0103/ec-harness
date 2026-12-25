/** 完整性分母与就绪条件（DLV-07）用例：内存库上验证带版本条件的登记与回溯、按条目只追加观察、
 *  分母只来自已登记条件、未登记不出百分比、从未观察的必需项进 notReceived 与 unmet、获准例外
 *  使该项不进 unmet，以及四条路由的状态码与未授权抛错。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { AuthorizationError, type Principal, type ResourceScope } from '../src/policy.js';
import { openReadinessStore } from '../src/delivery/readiness-store.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  createReadinessService,
  type ReadinessService,
} from '../src/delivery/readiness-service.js';
import {
  handleReadinessRequest,
  matchReadinessRoute,
  type ReadinessRouteRequest,
  type ReadinessRouteResult,
} from '../src/delivery/readiness-routes.js';

const principal: Principal = { actorId: 'op-delivery', kind: 'operator' };
const blocked: Principal = { actorId: 'blocked', kind: 'operator' };

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 一套内存库 + 两个合成应用与两个 Work + 服务；now 每次调用前进一秒，鉴权记下被请求的
 *  动作与资源域。C-03 修复后的鉴权口径：Work 归属带 projectId（Work 行反查），受限主体
 *  （allowedProjectsByActor 有记录）按资源域判域，越域按 PLATFORM_PROJECT_ACCESS_DENIED 拒。 */
const openService = (t: TestContext): {
  service: ReadinessService;
  db: PgConnection;
  actions: string[];
  scopes: Array<ResourceScope | undefined>;
  close(): void;
} => {
  const db = openFixtureDb(t);
  const works = new Map([
    ['work-1', { appId: 'app-1', projectId: 'PRJ-1' }],
    ['work-2', { appId: 'app-2', projectId: 'PRJ-2' }],
    // QA-01：work-no-project 存在但项目反查不到（projectId 为 NULL），须显式拒绝不放行。
    ['work-no-project', { appId: 'app-np' }],
  ]);
  const allowedProjectsByActor = new Map<string, string[]>([['scoped-prj1', ['PRJ-1']]]);
  const actions: string[] = [];
  const scopes: Array<ResourceScope | undefined> = [];
  let tick = 0;
  const service = createReadinessService({
    db,
    workAppOf: (workId) => {
      const work = works.get(workId);
      return work === undefined ? null : { appId: work.appId, projectId: work.projectId };
    },
    // DEV-01：应用级登记/读条件按 Work 行反查的项目归属逐域判权；app-np 无项目反查即拒。
    appProjectsOf: (appId) =>
      appId === 'app-1' ? ['PRJ-1'] : appId === 'app-2' ? ['PRJ-2'] : [],
    authorize: (actor, action, resource) => {
      if (actor.actorId === 'blocked') throw new PlatformError('WORK_NOT_AUTHORIZED', action);
      actions.push(action);
      scopes.push(resource);
      const allowed = allowedProjectsByActor.get(actor.actorId);
      if (allowed !== undefined && resource?.projectId !== undefined && !allowed.includes(resource.projectId)) {
        throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', resource.projectId);
      }
    },
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
  });
  return { service, db, actions, scopes, close: () => closeFixtureDb(db) };
};

test('未登记条件时不输出百分比，条件与分母都为未知', (t) => {
  const opened = openService(t);
  try {
    const view = opened.service.readinessOf('work-1', principal);
    assert.equal(view.condition, null);
    assert.equal(view.expected, null);
    assert.equal(view.denominatorKnown, false);
    assert.equal(view.showPercentage, false);
    assert.equal(view.expectedRate, null);
    assert.equal(view.checkedRate, null);
    assert.equal(view.ready, false);
    assert.deepEqual(view.unmet, []);
  } finally {
    opened.close();
  }
});

test('两次登记得到版本 1 与 2，按 version 能取回旧版本且旧版本原样保留', (t) => {
  const opened = openService(t);
  try {
    const first = opened.service.registerCondition('app-1', { required: ['a', 'b'] }, principal);
    const second = opened.service.registerCondition('app-1', { required: ['a', 'b', 'c'] }, principal);
    assert.equal(first.version, 1);
    assert.equal(second.version, 2);
    assert.deepEqual(opened.service.conditionOf('app-1', principal, 1)?.required, ['a', 'b']);
    assert.deepEqual(opened.service.conditionOf('app-1', principal, 2)?.required, ['a', 'b', 'c']);
    assert.deepEqual(opened.service.conditionOf('app-1', principal)?.required, ['a', 'b', 'c']);
    assert.equal(opened.service.conditionOf('app-2', principal), null);
    // 另一应用从版本 1 起算，不与应用 1 共享版本号。
    assert.equal(opened.service.registerCondition('app-2', { required: ['x'] }, principal).version, 1);
    // 鉴权动作：写走 work.delivery，读走 delivery.read；C-03 按动作与应用域各判一次，
    // DEV-01 再按应用全部项目逐项目判一次：登记与读取各 3 次 authorize。
    assert.deepEqual(opened.actions, [
      'work.delivery', 'work.delivery', 'work.delivery',
      'work.delivery', 'work.delivery', 'work.delivery',
      'delivery.read', 'delivery.read', 'delivery.read',
      'delivery.read', 'delivery.read', 'delivery.read',
      'delivery.read', 'delivery.read', 'delivery.read',
      'delivery.read', 'delivery.read', 'delivery.read',
      'work.delivery', 'work.delivery', 'work.delivery',
    ]);
  } finally {
    opened.close();
  }
});

test('同一条目先 RECEIVED 再 CHECKED，按最新一条算已查', (t) => {
  const opened = openService(t);
  try {
    opened.service.registerCondition('app-1', { required: ['a', 'b'] }, principal);
    opened.service.recordObservation('work-1', { item: 'a', state: 'RECEIVED' }, principal);
    const first = opened.service.readinessOf('work-1', principal);
    assert.equal(first.received, 1);
    assert.equal(first.checked, 0);

    opened.service.recordObservation('work-1', { item: 'a', state: 'CHECKED' }, principal);
    opened.service.recordObservation('work-1', { item: 'b', state: 'RECEIVED' }, principal);
    const second = opened.service.readinessOf('work-1', principal);
    assert.equal(second.expected, 2);
    assert.equal(second.received, 2);
    assert.equal(second.checked, 1);
    assert.deepEqual(second.notReceived, []);
    assert.equal(second.denominatorKnown, true);
    assert.equal(second.showPercentage, true);
    assert.equal(second.expectedRate, 1);
    assert.equal(second.checkedRate, 0.5);
    assert.equal(second.ready, true);
  } finally {
    opened.close();
  }
});

test('UNCOVERED 缺原因抛 READINESS_REASON_REQUIRED 且零写入', (t) => {
  const opened = openService(t);
  try {
    assert.throws(
      () => opened.service.recordObservation('work-1', { item: 'a', state: 'UNCOVERED' }, principal),
      isPlatformError('READINESS_REASON_REQUIRED'),
    );
    assert.throws(
      () => opened.service.recordObservation('work-1', { item: 'a', state: 'UNCOVERED', reason: '  ' }, principal),
      isPlatformError('READINESS_REASON_REQUIRED'),
    );
    assert.deepEqual(openReadinessStore(opened.db).observationsFor('work-1'), []);
    // 带原因的 UNCOVERED 记下后，该条目进 uncovered 而不是 notReceived。
    opened.service.registerCondition('app-1', { required: ['a'] }, principal);
    opened.service.recordObservation('work-1', { item: 'a', state: 'UNCOVERED', reason: 'MISSING_PAGE' }, principal);
    const view = opened.service.readinessOf('work-1', principal);
    assert.deepEqual(view.uncovered, [{ item: 'a', reason: 'MISSING_PAGE' }]);
    assert.deepEqual(view.notReceived, []);
    assert.deepEqual(view.unmet, [{ item: 'a', reason: 'MISSING_PAGE' }]);
    assert.equal(view.ready, false);
  } finally {
    opened.close();
  }
});

test('必需项从无观察：进 notReceived 与 unmet，就绪为 false', (t) => {
  const opened = openService(t);
  try {
    opened.service.registerCondition('app-1', { required: ['a', 'b'] }, principal);
    opened.service.recordObservation('work-1', { item: 'a', state: 'CHECKED' }, principal);
    const view = opened.service.readinessOf('work-1', principal);
    assert.deepEqual(view.notReceived, ['b']);
    assert.deepEqual(view.unmet, [{ item: 'b', reason: 'NOT_RECEIVED' }]);
    assert.equal(view.ready, false);
    assert.equal(view.received, 1);
    assert.equal(view.expectedRate, 0.5);
    // 未观察的条目也计入分母，不因缺观察而缩小分母。
    assert.equal(view.expected, 2);
  } finally {
    opened.close();
  }
});

test('获准例外使该项不进 unmet，其余必需项仍照常判定', (t) => {
  const opened = openService(t);
  try {
    opened.service.registerCondition(
      'app-1',
      { required: ['a', 'b'], approvedExceptions: [{ item: 'b', reason: '客户书面豁免', approvedBy: 'qa-lead' }] },
      principal,
    );
    opened.service.recordObservation('work-1', { item: 'a', state: 'CHECKED' }, principal);
    const view = opened.service.readinessOf('work-1', principal);
    assert.deepEqual(view.condition?.approvedExceptions, ['b']);
    assert.deepEqual(view.notReceived, ['b']);
    assert.deepEqual(view.unmet, []);
    assert.equal(view.ready, true);
    // 例外不影响分母：expected 仍是两条。
    assert.equal(view.expected, 2);
  } finally {
    opened.close();
  }
});

test('非法 required 抛 READY_CONDITION_REQUIRED_INVALID 且不落库', (t) => {
  const opened = openService(t);
  try {
    for (const bad of [[], ['a', 'a'], ['a', ''], ['a', '  '], [1], 'a', undefined]) {
      assert.throws(
        () => opened.service.registerCondition('app-1', { required: bad }, principal),
        isPlatformError('READY_CONDITION_REQUIRED_INVALID'),
        `required=${JSON.stringify(bad)} 应被拒`,
      );
    }
    assert.throws(
      () => opened.service.registerCondition('app-1', { required: ['a'], approvedExceptions: [{ item: 'a' }] }, principal),
      isPlatformError('READY_CONDITION_EXCEPTION_INVALID'),
    );
    assert.equal(openReadinessStore(opened.db).latestCondition('app-1'), null);
    // 被拒后再登记仍是版本 1。
    assert.equal(opened.service.registerCondition('app-1', { required: ['a'] }, principal).version, 1);
  } finally {
    opened.close();
  }
});

test('观察条目或状态非法抛 READINESS_OBSERVATION_INVALID；Work 不存在抛 READY_WORK_NOT_FOUND', (t) => {
  const opened = openService(t);
  try {
    assert.throws(
      () => opened.service.recordObservation('work-1', { item: '', state: 'RECEIVED' }, principal),
      isPlatformError('READINESS_OBSERVATION_INVALID'),
    );
    assert.throws(
      () => opened.service.recordObservation('work-1', { item: 'a', state: 'DONE' }, principal),
      isPlatformError('READINESS_OBSERVATION_INVALID'),
    );
    assert.throws(
      () => opened.service.readinessOf('work-missing', principal),
      isPlatformError('READY_WORK_NOT_FOUND'),
    );
    assert.deepEqual(openReadinessStore(opened.db).observationsFor('work-1'), []);
  } finally {
    opened.close();
  }
});

/** 最小请求描述：路径按 `/` 切段，体直接给对象。 */
const requestOf = (
  method: string,
  path: string,
  body?: unknown,
  actor: Principal = principal,
  query: Record<string, string> = {},
): ReadinessRouteRequest => ({
  method,
  segments: path.split('/').filter(Boolean),
  query: new URLSearchParams(query),
  readJsonBody: async () => body,
  principal: actor,
});

/** 调路由并断言命中；未命中直接失败。 */
const call = async (
  service: ReadinessService,
  method: string,
  path: string,
  body?: unknown,
  actor: Principal = principal,
  query: Record<string, string> = {},
): Promise<ReadinessRouteResult> => {
  const result = await handleReadinessRequest(service, requestOf(method, path, body, actor, query));
  assert.notEqual(result, null);
  return result as ReadinessRouteResult;
};

test('matchReadinessRoute：方法与路径分段决定 op，非本路由返回 null', (t) => {
  assert.deepEqual(
    matchReadinessRoute('POST', ['api', 'apps', 'app-1', 'ready-conditions']),
    { op: 'condition.register', params: { appId: 'app-1' } },
  );
  assert.deepEqual(
    matchReadinessRoute('GET', ['api', 'apps', 'app-1', 'ready-conditions']),
    { op: 'condition.get', params: { appId: 'app-1' } },
  );
  assert.deepEqual(
    matchReadinessRoute('GET', ['api', 'works', 'work-1', 'readiness']),
    { op: 'readiness.get', params: { workId: 'work-1' } },
  );
  assert.deepEqual(
    matchReadinessRoute('POST', ['api', 'works', 'work-1', 'readiness', 'observations']),
    { op: 'readiness.observe', params: { workId: 'work-1' } },
  );
  assert.equal(matchReadinessRoute('PUT', ['api', 'apps', 'app-1', 'ready-conditions']), null);
  assert.equal(matchReadinessRoute('POST', ['api', 'works', 'work-1', 'readiness']), null);
  assert.equal(matchReadinessRoute('GET', ['api', 'works', 'work-1', 'readiness', 'observations']), null);
  assert.equal(matchReadinessRoute('GET', ['api', 'works', 'work-1']), null);
  assert.equal(matchReadinessRoute('GET', ['api', 'delivery-facts']), null);
});

test('四条路由：状态码与响应形状，未授权与非法入参原样抛错', async (t) => {
  const opened = openService(t);
  try {
    const registered = await call(opened.service, 'POST', '/api/apps/app-1/ready-conditions', {
      required: ['a', 'b'],
    });
    assert.equal(registered.status, 201);
    assert.deepEqual(registered.body, {
      condition: { appId: 'app-1', version: 1, required: ['a', 'b'], approvedExceptions: [] },
    });

    await call(opened.service, 'POST', '/api/apps/app-1/ready-conditions', { required: ['a'] });
    const latest = await call(opened.service, 'GET', '/api/apps/app-1/ready-conditions');
    assert.equal(latest.status, 200);
    assert.equal((latest.body as { condition: { version: number } }).condition.version, 2);
    const old = await call(opened.service, 'GET', '/api/apps/app-1/ready-conditions', undefined, principal, {
      version: '1',
    });
    assert.deepEqual((old.body as { condition: { required: string[] } }).condition.required, ['a', 'b']);

    const observed = await call(opened.service, 'POST', '/api/works/work-1/readiness/observations', {
      item: 'a',
      state: 'CHECKED',
    });
    assert.equal(observed.status, 201);

    const readiness = await call(opened.service, 'GET', '/api/works/work-1/readiness', undefined, principal, {
      version: '1',
    });
    assert.equal(readiness.status, 200);
    assert.deepEqual((readiness.body as { notReceived: string[] }).notReceived, ['b']);
    assert.equal((readiness.body as { expected: number }).expected, 2);

    // 未授权：写与读都在服务层抛错，路由不吞。
    await assert.rejects(
      () => call(opened.service, 'POST', '/api/apps/app-1/ready-conditions', { required: ['a'] }, blocked),
      isPlatformError('WORK_NOT_AUTHORIZED'),
    );
    await assert.rejects(
      () => call(opened.service, 'GET', '/api/works/work-1/readiness', undefined, blocked),
      isPlatformError('WORK_NOT_AUTHORIZED'),
    );
    // 非法入参与非法版本号原样抛。
    await assert.rejects(
      () => call(opened.service, 'POST', '/api/apps/app-1/ready-conditions', { required: [] }),
      isPlatformError('READY_CONDITION_REQUIRED_INVALID'),
    );
    await assert.rejects(
      () => call(opened.service, 'GET', '/api/works/work-1/readiness', undefined, principal, { version: 'x' }),
      isPlatformError('READY_INPUT_INVALID'),
    );
    await assert.rejects(
      () => call(opened.service, 'GET', '/api/works/work-missing/readiness'),
      isPlatformError('READY_WORK_NOT_FOUND'),
    );
  } finally {
    opened.close();
  }
});

test('被拒主体发非法请求体或非法查询参数，得到的是授权错误而不是入参错误', async (t) => {
  const opened = openService(t);
  try {
    // 请求体是数组：读体前就该被拒，错误必须是授权错误。
    await assert.rejects(
      () => call(opened.service, 'POST', '/api/apps/app-1/ready-conditions', [], blocked),
      isPlatformError('WORK_NOT_AUTHORIZED'),
    );
    await assert.rejects(
      () => call(opened.service, 'POST', '/api/works/work-1/readiness/observations', 'not-an-object', blocked),
      isPlatformError('WORK_NOT_AUTHORIZED'),
    );
    // 非法 version 同样排在鉴权之后。
    await assert.rejects(
      () => call(opened.service, 'GET', '/api/apps/app-1/ready-conditions', undefined, blocked, { version: 'x' }),
      isPlatformError('WORK_NOT_AUTHORIZED'),
    );
    await assert.rejects(
      () => call(opened.service, 'GET', '/api/works/work-1/readiness', undefined, blocked, { version: 'x' }),
      isPlatformError('WORK_NOT_AUTHORIZED'),
    );
    assert.deepEqual(opened.actions, []);
  } finally {
    opened.close();
  }
});

test('显式指定不存在的版本抛 READY_CONDITION_VERSION_NOT_FOUND；不给版本仍按最新', async (t) => {
  const opened = openService(t);
  try {
    opened.service.registerCondition('app-1', { required: ['a'] }, principal);
    assert.throws(
      () => opened.service.conditionOf('app-1', principal, 99),
      isPlatformError('READY_CONDITION_VERSION_NOT_FOUND'),
    );
    assert.throws(
      () => opened.service.readinessOf('work-1', principal, 99),
      isPlatformError('READY_CONDITION_VERSION_NOT_FOUND'),
    );
    await assert.rejects(
      () => call(opened.service, 'GET', '/api/apps/app-1/ready-conditions', undefined, principal, { version: '99' }),
      isPlatformError('READY_CONDITION_VERSION_NOT_FOUND'),
    );
    await assert.rejects(
      () => call(opened.service, 'GET', '/api/works/work-1/readiness', undefined, principal, { version: '99' }),
      isPlatformError('READY_CONDITION_VERSION_NOT_FOUND'),
    );
    // 没给版本：取最新，正常出条件。
    assert.equal(opened.service.conditionOf('app-1', principal)?.version, 1);
  } finally {
    opened.close();
  }
});

test('store 层拒收缺原因的 UNCOVERED，零写入', (t) => {
  const opened = openService(t);
  try {
    const store = openReadinessStore(opened.db);
    assert.throws(
      () => store.appendObservation({
        workId: 'work-1', item: 'a', state: 'UNCOVERED', reason: null, actor: 'op', recordedAt: 'T1',
      }),
      isPlatformError('READINESS_REASON_REQUIRED'),
    );
    assert.throws(
      () => store.appendObservation({
        workId: 'work-1', item: 'a', state: 'UNCOVERED', reason: '   ', actor: 'op', recordedAt: 'T1',
      }),
      isPlatformError('READINESS_REASON_REQUIRED'),
    );
    assert.deepEqual(store.observationsFor('work-1'), []);
  } finally {
    opened.close();
  }
});

test("条目名先 trim：' a' 与 'a' 同时出现算重复，条目按 trim 后的名字落库", (t) => {
  const opened = openService(t);
  try {
    assert.throws(
      () => opened.service.registerCondition('app-1', { required: [' a', 'a'] }, principal),
      isPlatformError('READY_CONDITION_REQUIRED_INVALID'),
    );
    const view = opened.service.registerCondition('app-1', { required: [' a ', 'b'] }, principal);
    assert.deepEqual(view.required, ['a', 'b']);
    // 观察条目同样 trim 后落库与匹配。
    opened.service.recordObservation('work-1', { item: ' a ', state: 'CHECKED' }, principal);
    const readiness = opened.service.readinessOf('work-1', principal);
    assert.deepEqual(readiness.notReceived, ['b']);
    assert.equal(readiness.checked, 1);
    assert.deepEqual(openReadinessStore(opened.db).observationsFor('work-1').map((row) => row.item), ['a']);
  } finally {
    opened.close();
  }
});

test('记观察先校验 Work：不存在的 Work 抛 READY_WORK_NOT_FOUND 且零写入', (t) => {
  const opened = openService(t);
  try {
    assert.throws(
      () => opened.service.recordObservation('work-missing', { item: 'a', state: 'RECEIVED' }, principal),
      isPlatformError('READY_WORK_NOT_FOUND'),
    );
    assert.deepEqual(openReadinessStore(opened.db).observationsFor('work-missing'), []);
  } finally {
    opened.close();
  }
});

test('获准例外的条目必须出现在 required 里，否则抛 READY_CONDITION_EXCEPTION_INVALID', (t) => {
  const opened = openService(t);
  try {
    assert.throws(
      () => opened.service.registerCondition(
        'app-1',
        { required: ['a'], approvedExceptions: [{ item: 'b', reason: 'R' }] },
        principal,
      ),
      isPlatformError('READY_CONDITION_EXCEPTION_INVALID'),
    );
    // 带空白也不认：trim 后不在 required 里同样拒绝。
    assert.throws(
      () => opened.service.registerCondition(
        'app-1',
        { required: ['a'], approvedExceptions: [{ item: ' b ', reason: 'R' }] },
        principal,
      ),
      isPlatformError('READY_CONDITION_EXCEPTION_INVALID'),
    );
    assert.equal(openReadinessStore(opened.db).latestCondition('app-1'), null);
    assert.deepEqual(
      opened.service.registerCondition(
        'app-1',
        { required: ['a'], approvedExceptions: [{ item: ' a ', reason: 'R' }] },
        principal,
      ).approvedExceptions,
      ['a'],
    );
  } finally {
    opened.close();
  }
});

test('C-03: 跨项目读取就绪与追加观察按 Work 域资源拒绝，项目归属取自 Work 行', (t) => {
  const opened = openService(t);
  try {
    // scoped-prj1 只能看 PRJ-1：work-2（PRJ-2）的就绪读取与观察追加都按资源域拒绝。
    const scoped: Principal = { actorId: 'scoped-prj1', kind: 'operator' };
    assert.throws(
      () => opened.service.readinessOf('work-2', scoped),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
    );
    assert.throws(
      () => opened.service.recordObservation('work-2', { item: 'a', state: 'RECEIVED' }, scoped),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
    );
    // PRJ-1 内照常可用：登记条件、记观察、评估一条龙；Work 域资源带 appId + Work 行反查的
    // projectId + workId。
    opened.service.registerCondition('app-1', { required: ['a'] }, scoped);
    opened.service.recordObservation('work-1', { item: 'a', state: 'RECEIVED' }, scoped);
    assert.equal(opened.service.readinessOf('work-1', scoped).received, 1);
    assert.deepEqual(opened.scopes.at(-1), { appId: 'app-1', projectId: 'PRJ-1', workId: 'work-1' });
  } finally {
    opened.close();
  }
});

test('C-03: 应用域条件登记与读取带 appId 资源域，鉴权先于任何读写', (t) => {
  const opened = openService(t);
  try {
    opened.service.registerCondition('app-1', { required: ['a'] }, principal);
    assert.equal(opened.service.conditionOf('app-1', principal)?.version, 1);
    // 动作级、应用域资源级与逐项目域各一次：登记三次 authorize（work.delivery），读取三次
    // （delivery.read）；资源域依次为无资源、{ appId }、{ appId, projectId }。
    assert.deepEqual(opened.actions.slice(-6), [
      'work.delivery', 'work.delivery', 'work.delivery',
      'delivery.read', 'delivery.read', 'delivery.read',
    ]);
    assert.deepEqual(opened.scopes.slice(-6), [
      undefined, { appId: 'app-1' }, { appId: 'app-1', projectId: 'PRJ-1' },
      undefined, { appId: 'app-1' }, { appId: 'app-1', projectId: 'PRJ-1' },
    ]);
  } finally {
    opened.close();
  }
});

test('QA-01: Work 项目归属反查不到时显式拒绝 READINESS_SCOPE_UNKNOWN，不按无域放行', (t) => {
  const opened = openService(t);
  try {
    // DEV-01：app-np 应用反查不到任何项目，登记条件在逐项目判域处显式拒绝，不留版本。
    assert.throws(
      () => opened.service.registerCondition('app-np', { required: ['a'] }, principal),
      isPlatformError('READINESS_SCOPE_UNKNOWN'),
    );
    // Work 行存在但 projectId 反查不到：读与写都在归属判域处显式拒绝，不省略字段放行。
    assert.throws(
      () => opened.service.readinessOf('work-no-project', principal),
      isPlatformError('READINESS_SCOPE_UNKNOWN'),
    );
    assert.deepEqual(opened.actions.at(-1), 'delivery.read');
    assert.equal(opened.scopes.at(-1), undefined);
    assert.throws(
      () => opened.service.recordObservation('work-no-project', { item: 'a', state: 'RECEIVED' }, principal),
      isPlatformError('READINESS_SCOPE_UNKNOWN'),
    );
    // 写入同样拒绝且零写入：观察从未落库，评估也没有把 Work 域资源传给策略。
    assert.deepEqual(opened.actions.at(-1), 'work.delivery');
    assert.equal(opened.scopes.at(-1), undefined);
  } finally {
    opened.close();
  }
});

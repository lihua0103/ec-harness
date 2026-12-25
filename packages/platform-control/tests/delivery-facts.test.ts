/** 交付四轴事实（DLV-03）用例：内存库上验证四轴分开存储、分轴录入、分别查询、互不推导。
 *  覆盖：四轴各自录入后分别查询；只录一轴时其余三轴缺省且逐轴完备性只对已录轴为 true；
 *  「QC/UAT 通过、临床批准未提交、受众发布未录」这个组合能表示且视图无总体结论字段；
 *  非法取值被拒且零写入；写一轴不动其他轴；历史逐条追加；包不存在；路由匹配与透传
 *  （最小 node:http 适配层，只做协议转换）。 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PlatformError } from '../src/registry.js';
import { AuthorizationError, type Principal } from '../src/policy.js';
import type { DeliveryPackageState } from '../src/store.js';
import { typedErrorCodeStatus } from '../src/http-error-status.js';
import { applyDeliveryFactsSchema } from '../src/delivery/delivery-facts-schema.js';
import { deliveryFactHistory, deliveryFactsOf } from '../src/delivery/delivery-facts-store.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  createDeliveryFactsService,
  type DeliveryFactsService,
} from '../src/delivery/delivery-facts-service.js';
import {
  handleDeliveryFactsRequest,
  matchDeliveryFactsRoute,
} from '../src/delivery/delivery-facts-routes.js';

const principal: Principal = { actorId: 'op-delivery', kind: 'operator' };

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

/** 一套内存库 + 两个合成交付包 + 服务；now 每次调用前进一秒，鉴权记下被请求的动作与资源域。
 *  states 覆盖各包状态（缺省 SEALED），终态包用来验证写入门禁。
 *  C-02 修复后的鉴权口径：两个包各带归属（appId/workId/projectId），visibleProjectIds 缺省
 *  null（部署策略明确全域读取），allowedProjects 给定时跨项目按 PLATFORM_PROJECT_ACCESS_DENIED 拒。 */
const openService = (t: TestContext, states: Record<string, DeliveryPackageState> = {}, options: {
  allowedProjects?: string[];
} = {}): {
  service: DeliveryFactsService;
  db: PgConnection;
  actions: string[];
  resources: Array<{ appId?: string; projectId?: string; workId?: string } | undefined>;
  setState(packageId: string, state: DeliveryPackageState): void;
  setScope(projects: string[] | undefined): void;
  close(): void;
} => {
  const db = openFixtureDb(t);
  applyDeliveryFactsSchema(db);
  const packages = new Map<string, DeliveryPackageState>([
    ['pkg-1', states['pkg-1'] ?? 'SEALED'],
    ['pkg-2', states['pkg-2'] ?? 'SEALED'],
    // QA-01：pkg-no-project 存在但项目反查不到（projectId 为 NULL），单包读写须显式拒绝。
    ['pkg-no-project', states['pkg-no-project'] ?? 'SEALED'],
  ]);
  const projectOf = (packageId: string): string | undefined =>
    packageId === 'pkg-1' ? 'PRJ-1' : packageId === 'pkg-2' ? 'PRJ-2' : undefined;
  const actions: string[] = [];
  const resources: Array<{ appId?: string; projectId?: string; workId?: string } | undefined> = [];
  let allowed: string[] | undefined = options.allowedProjects;
  let tick = 0;
  const service = createDeliveryFactsService({
    db,
    packageOf: (packageId) => {
      const state = packages.get(packageId);
      return state === undefined ? undefined : {
        packageId,
        state,
        appId: `app-${packageId}`,
        workId: `work-${packageId}`,
        projectId: projectOf(packageId),
      };
    },
    authorize: (_principal, action, resource) => {
      actions.push(action);
      resources.push(resource);
      if (allowed !== undefined && resource?.projectId !== undefined && !allowed.includes(resource.projectId)) {
        throw new AuthorizationError('PLATFORM_PROJECT_ACCESS_DENIED', resource.projectId);
      }
    },
    visibleProjectIds: () => allowed ?? null,
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
  });
  return {
    service,
    db,
    actions,
    resources,
    setState: (packageId, state) => packages.set(packageId, state),
    setScope: (projects) => {
      allowed = projects;
    },
    close: () => closeFixtureDb(db),
  };
};

test('四轴各自录入后分别查询，四轴各是各的值', (t) => {
  const opened = openService(t);
  try {
    opened.service.record('pkg-1', 'knowledgeState', { state: 'ACTIVE' }, principal);
    opened.service.record('pkg-1', 'audienceRelease', { released: true, revision: 3 }, principal);
    opened.service.record('pkg-1', 'qcUat', { state: 'PASSED' }, principal);
    opened.service.record('pkg-1', 'clinicalApproval', { state: 'APPROVED' }, principal);

    const view = opened.service.factsOf('pkg-1', principal);
    assert.deepEqual(view.facts, {
      knowledgeState: 'ACTIVE',
      audienceRelease: { released: true, revision: 3 },
      qcUat: 'PASSED',
      clinicalApproval: 'APPROVED',
    });
    assert.deepEqual(view.completeness, {
      knowledgeState: true,
      audienceRelease: true,
      qcUat: true,
      clinicalApproval: true,
    });
    // 鉴权动作：每次写入与读取都先按动作、拿到包归属后再按资源域各过一次 authorize（C-02）。
    assert.deepEqual(opened.actions, Array(8).fill('delivery.facts.record').concat(Array(2).fill('delivery.facts.read')));
    // 第一次写入的资源域序列：先动作级（undefined），拿到归属后再带 { appId, projectId, workId }。
    assert.deepEqual(opened.resources.slice(0, 2), [
      undefined,
      { appId: 'app-pkg-1', projectId: 'PRJ-1', workId: 'work-pkg-1' },
    ]);
  } finally {
    opened.close();
  }
});

test('只录一轴时其余三轴缺省，完备性只对已录轴为 true', (t) => {
  const opened = openService(t);
  try {
    opened.service.record('pkg-1', 'qcUat', { state: 'PASSED' }, principal);
    const view = opened.service.factsOf('pkg-1', principal);
    assert.deepEqual(view.facts, { qcUat: 'PASSED' });
    assert.deepEqual(view.completeness, {
      knowledgeState: false,
      audienceRelease: false,
      qcUat: true,
      clinicalApproval: false,
    });
    assert.equal('knowledgeState' in view.facts, false);
    assert.equal('audienceRelease' in view.facts, false);
    assert.equal('clinicalApproval' in view.facts, false);
  } finally {
    opened.close();
  }
});

test('QC/UAT 通过、临床批准未提交、受众发布未录可表示，且视图没有总体结论字段', (t) => {
  const opened = openService(t);
  try {
    opened.service.record('pkg-1', 'qcUat', { state: 'PASSED', evidenceRef: 'qa:run-1' }, principal);
    opened.service.record('pkg-1', 'clinicalApproval', { state: 'NOT_SUBMITTED' }, principal);

    const view = opened.service.factsOf('pkg-1', principal);
    assert.deepEqual(view.facts, { qcUat: 'PASSED', clinicalApproval: 'NOT_SUBMITTED' });
    assert.equal(view.completeness.audienceRelease, false);
    // 视图只有包 id、四轴值、逐轴完备性与逐条历史，没有任何总体放行/结论字段。
    assert.deepEqual(Object.keys(view), ['packageId', 'facts', 'completeness', 'records']);
    for (const forbidden of ['overall', 'conclusion', 'verdict', 'releasable', 'green']) {
      assert.equal(forbidden in view, false, `视图不得带 ${forbidden}`);
      assert.equal(forbidden in view.facts, false, `四轴事实不得带 ${forbidden}`);
    }
    assert.deepEqual(Object.keys(view.records[0] ?? {}), ['axis', 'state', 'detail', 'recordedBy', 'recordedAt']);
  } finally {
    opened.close();
  }
});

test('非法取值被拒且零写入', (t) => {
  const opened = openService(t);
  try {
    assert.throws(
      () => opened.service.record('pkg-1', 'qcUat', { state: 'MAYBE' }, principal),
      isPlatformError('DELIVERY_FACT_INVALID'),
    );
    assert.throws(
      () => opened.service.record('pkg-1', 'knowledgeState', { state: 'PASSED' }, principal),
      isPlatformError('DELIVERY_FACT_INVALID'),
    );
    assert.throws(
      () => opened.service.record('pkg-1', 'clinicalApproval', {}, principal),
      isPlatformError('DELIVERY_FACT_INVALID'),
    );
    assert.throws(
      () => opened.service.record('pkg-1', 'audienceRelease', { released: 'yes' }, principal),
      isPlatformError('DELIVERY_FACT_INVALID'),
    );
    assert.throws(
      () => opened.service.record('pkg-1', 'audienceRelease', { released: true, revision: 1.5 }, principal),
      isPlatformError('DELIVERY_FACT_INVALID'),
    );
    assert.throws(
      () => opened.service.record('pkg-1', 'overall', { state: 'PASSED' }, principal),
      isPlatformError('DELIVERY_FACT_INVALID'),
    );
    assert.deepEqual(deliveryFactsOf(opened.db, 'pkg-1'), []);
    assert.deepEqual(opened.service.factsOf('pkg-1', principal).facts, {});
  } finally {
    opened.close();
  }
});

test('写一个轴不读取也不改动其他轴', (t) => {
  const opened = openService(t);
  try {
    opened.service.record('pkg-1', 'knowledgeState', { state: 'ACTIVE' }, principal);
    opened.service.record('pkg-1', 'qcUat', { state: 'FAILED' }, principal);
    const afterBoth = opened.service.factsOf('pkg-1', principal);
    assert.deepEqual(afterBoth.facts, { knowledgeState: 'ACTIVE', qcUat: 'FAILED' });

    // 再改 QC/UAT：知识状态轴的值与历史都停在原处。
    opened.service.record('pkg-1', 'qcUat', { state: 'PASSED' }, principal);
    const afterThird = opened.service.factsOf('pkg-1', principal);
    assert.deepEqual(afterThird.facts, { knowledgeState: 'ACTIVE', qcUat: 'PASSED' });
    assert.deepEqual(
      afterThird.records.map((record) => [record.axis, record.state]),
      [['knowledgeState', 'ACTIVE'], ['qcUat', 'FAILED'], ['qcUat', 'PASSED']],
    );
  } finally {
    opened.close();
  }
});

test('历史逐条追加，序号在同一包同一轴内从 1 递增', (t) => {
  const opened = openService(t);
  try {
    const first = opened.service.record('pkg-1', 'knowledgeState', { state: 'CANDIDATE' }, principal);
    const second = opened.service.record('pkg-1', 'knowledgeState', { state: 'ACTIVE', note: '放行' }, principal);
    const third = opened.service.record('pkg-1', 'knowledgeState', { state: 'REVOKED' }, principal);
    assert.equal(first.records.length, 1);
    assert.equal(second.records.length, 2);
    assert.equal(third.records.length, 3);
    assert.deepEqual(
      third.records.map((record) => record.state),
      ['CANDIDATE', 'ACTIVE', 'REVOKED'],
    );
    // 另一根轴的历史从 1 重新开始，不共享序号。
    opened.service.record('pkg-1', 'qcUat', { state: 'NOT_RUN' }, principal);
    assert.deepEqual(
      deliveryFactHistory(opened.db, 'pkg-1', 'knowledgeState').map((record) => record.sequence),
      [1, 2, 3],
    );
    assert.deepEqual(
      deliveryFactHistory(opened.db, 'pkg-1', 'qcUat').map((record) => record.sequence),
      [1],
    );
    assert.equal(third.facts.knowledgeState, 'REVOKED');
  } finally {
    opened.close();
  }
});

test('包不存在：读与写都抛 DELIVERY_PACKAGE_NOT_FOUND 且零写入', (t) => {
  const opened = openService(t);
  try {
    assert.throws(
      () => opened.service.factsOf('pkg-missing', principal),
      isPlatformError('DELIVERY_PACKAGE_NOT_FOUND'),
    );
    assert.throws(
      () => opened.service.record('pkg-missing', 'qcUat', { state: 'PASSED' }, principal),
      isPlatformError('DELIVERY_PACKAGE_NOT_FOUND'),
    );
    assert.deepEqual(deliveryFactsOf(opened.db, 'pkg-missing'), []);
    assert.deepEqual(deliveryFactHistory(opened.db, 'pkg-missing', 'qcUat'), []);
  } finally {
    opened.close();
  }
});

test('按轴与状态列包：只列该轴该状态的包，分页总数是窗口前命中数', (t) => {
  const opened = openService(t);
  try {
    opened.service.record('pkg-1', 'qcUat', { state: 'PASSED' }, principal);
    opened.service.record('pkg-2', 'qcUat', { state: 'PASSED' }, principal);
    opened.service.record('pkg-2', 'knowledgeState', { state: 'ACTIVE' }, principal);

    const passed = opened.service.byAxis('qcUat', 'PASSED', principal);
    assert.equal(passed.total, 2);
    assert.deepEqual(passed.items.map((item) => item.packageId), ['pkg-1', 'pkg-2']);
    const page = opened.service.byAxis('qcUat', 'PASSED', principal, { limit: 1, offset: 1 });
    assert.equal(page.total, 2);
    assert.deepEqual(page.items.map((item) => item.packageId), ['pkg-2']);
    assert.deepEqual(opened.service.byAxis('qcUat', 'FAILED', principal).items, []);
    // 受众发布轴按状态文本列包。
    opened.service.record('pkg-1', 'audienceRelease', { released: false }, principal);
    assert.deepEqual(
      opened.service.byAxis('audienceRelease', 'NOT_RELEASED', principal).items.map((item) => item.packageId),
      ['pkg-1'],
    );
    assert.throws(
      () => opened.service.byAxis('qcUat', 'PASSED', principal, { limit: 0 }),
      isPlatformError('DELIVERY_FACT_QUERY_INVALID'),
    );
  } finally {
    opened.close();
  }
});

test('撤回或已替代的包拒绝写入四轴事实，读取照常', (t) => {
  for (const state of ['WITHDRAWN', 'SUPERSEDED'] as const) {
    const opened = openService(t, { 'pkg-1': state });
    try {
      // 终态包写任何一轴都被拒，且零写入。
      assert.throws(
        () => opened.service.record('pkg-1', 'qcUat', { state: 'PASSED' }, principal),
        isPlatformError('DELIVERY_FACT_PACKAGE_NOT_ACTIVE'),
      );
      assert.throws(
        () => opened.service.record('pkg-1', 'audienceRelease', { released: true }, principal),
        isPlatformError('DELIVERY_FACT_PACKAGE_NOT_ACTIVE'),
      );
      assert.deepEqual(deliveryFactsOf(opened.db, 'pkg-1'), []);
      // 读不受影响：视图与按轴列包都照常返回。
      assert.deepEqual(opened.service.factsOf('pkg-1', principal).facts, {});
      assert.deepEqual(opened.service.byAxis('qcUat', 'PASSED', principal).items, []);
    } finally {
      opened.close();
    }
  }
});

test('终态包的历史事实仍可读，只是不能再写', (t) => {
  const opened = openService(t);
  try {
    opened.service.record('pkg-1', 'knowledgeState', { state: 'ACTIVE' }, principal);
    // 包被撤回后，已录的轴仍可读；再写才被拒。
    opened.setState('pkg-1', 'WITHDRAWN');
    const view = opened.service.factsOf('pkg-1', principal);
    assert.deepEqual(view.facts, { knowledgeState: 'ACTIVE' });
    assert.equal(view.records.length, 1);
    assert.throws(
      () => opened.service.record('pkg-1', 'qcUat', { state: 'PASSED' }, principal),
      isPlatformError('DELIVERY_FACT_PACKAGE_NOT_ACTIVE'),
    );
  } finally {
    opened.close();
  }
});

test('byAxis 的状态按该轴枚举校验，非法状态报 DELIVERY_FACT_INVALID', (t) => {
  const opened = openService(t);
  try {
    assert.throws(
      () => opened.service.byAxis('qcUat', 'ACTIVE', principal),
      isPlatformError('DELIVERY_FACT_INVALID'),
    );
    assert.throws(
      () => opened.service.byAxis('knowledgeState', 'PASSED', principal),
      isPlatformError('DELIVERY_FACT_INVALID'),
    );
    assert.throws(
      () => opened.service.byAxis('clinicalApproval', '', principal),
      isPlatformError('DELIVERY_FACT_INVALID'),
    );
    assert.throws(
      () => opened.service.byAxis('audienceRelease', 'PASSED', principal),
      isPlatformError('DELIVERY_FACT_INVALID'),
    );
    // 合法取值仍返回分页结果。
    assert.deepEqual(opened.service.byAxis('qcUat', 'PASSED', principal), { items: [], total: 0 });
    assert.deepEqual(opened.service.byAxis('audienceRelease', 'RELEASED', principal), { items: [], total: 0 });
  } finally {
    opened.close();
  }
});

test('matchDeliveryFactsRoute：方法与路径分段决定 op，非本路由返回 null', (t) => {
  assert.deepEqual(
    matchDeliveryFactsRoute('GET', ['api', 'delivery-packages', 'pkg-1', 'facts']),
    { op: 'facts.get', params: { packageId: 'pkg-1' } },
  );
  assert.deepEqual(
    matchDeliveryFactsRoute('PUT', ['api', 'delivery-packages', 'pkg-1', 'facts', 'qcUat']),
    { op: 'facts.record', params: { packageId: 'pkg-1', axis: 'qcUat' } },
  );
  assert.deepEqual(matchDeliveryFactsRoute('GET', ['api', 'delivery-facts']), { op: 'facts.byAxis', params: {} });
  // 方法不符或路径不完整都不匹配。
  assert.equal(matchDeliveryFactsRoute('PUT', ['api', 'delivery-packages', 'pkg-1', 'facts']), null);
  assert.equal(matchDeliveryFactsRoute('GET', ['api', 'delivery-packages', 'pkg-1', 'facts', 'qcUat']), null);
  assert.equal(matchDeliveryFactsRoute('POST', ['api', 'delivery-facts']), null);
  assert.equal(matchDeliveryFactsRoute('GET', ['api', 'delivery-packages', 'pkg-1']), null);
  assert.equal(matchDeliveryFactsRoute('GET', ['api', 'training', 'projects']), null);
});

/** 读请求体：空体给 undefined，非 JSON 由适配层按 REQUEST_JSON_INVALID 拒绝（与本路由无关）。 */
const readJsonBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

const writeJson = (res: ServerResponse, status: number, body: unknown): void => {
  const text = JSON.stringify(body ?? null);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
};

/** 最小适配层：只做协议转换；路由未命中给 404，错误按例外表映射状态码。 */
const startAdapter = async (service: DeliveryFactsService) => {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const segments = url.pathname.split('/').filter(Boolean);
    try {
      const result = await handleDeliveryFactsRequest(service, {
        method: req.method ?? 'GET',
        segments,
        query: url.searchParams,
        readJsonBody: () => readJsonBody(req),
        principal,
      });
      if (result === null) {
        writeJson(res, 404, { ok: false, code: 'ROUTE_NOT_MATCHED' });
        return;
      }
      writeJson(res, result.status, result.body);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const text = typeof code === 'string' ? code : 'PLATFORM_OPERATION_FAILED';
      writeJson(res, typedErrorCodeStatus(text), { ok: false, code: text, detail: (error as Error).message });
    }
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
};

const call = async (api: { url: string }, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

test('路由透传：PUT 分轴录入、GET 四轴视图、GET 按轴列包，错误按例外表映射', async (t) => {
  const opened = openService(t);
  const api = await startAdapter(opened.service);
  t.after(async () => {
    await api.close();
    opened.close();
  });

  const put = await call(api, 'PUT', '/api/delivery-packages/pkg-1/facts/qcUat', { state: 'PASSED' });
  assert.equal(put.status, 200);
  assert.deepEqual(put.body.facts, { qcUat: 'PASSED' });

  const audience = await call(api, 'PUT', '/api/delivery-packages/pkg-1/facts/audienceRelease', {
    released: true, revision: 2, evidenceRef: 'release:2',
  });
  assert.equal(audience.status, 200);
  assert.deepEqual(audience.body.facts.audienceRelease, { released: true, revision: 2 });

  const view = await call(api, 'GET', '/api/delivery-packages/pkg-1/facts');
  assert.equal(view.status, 200);
  assert.equal(view.body.packageId, 'pkg-1');
  assert.deepEqual(view.body.facts, { qcUat: 'PASSED', audienceRelease: { released: true, revision: 2 } });
  assert.equal(view.body.records.length, 2);

  const listed = await call(api, 'GET', '/api/delivery-facts?axis=qcUat&state=PASSED&limit=10&offset=0');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.total, 1);
  assert.deepEqual(listed.body.items.map((item: { packageId: string }) => item.packageId), ['pkg-1']);

  // 非法取值 400、包不存在 404、缺 state 400，都按 http-error-status 的例外表映射。
  const badState = await call(api, 'PUT', '/api/delivery-packages/pkg-1/facts/qcUat', { state: 'MAYBE' });
  assert.equal(badState.status, 400);
  assert.equal(badState.body.code, 'DELIVERY_FACT_INVALID');
  const missing = await call(api, 'GET', '/api/delivery-packages/pkg-missing/facts');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'DELIVERY_PACKAGE_NOT_FOUND');
  const noState = await call(api, 'GET', '/api/delivery-facts?axis=qcUat');
  assert.equal(noState.status, 400);
  assert.equal(noState.body.code, 'DELIVERY_FACT_QUERY_INVALID');
  const unmatched = await call(api, 'GET', '/api/delivery-packages/pkg-1');
  assert.equal(unmatched.status, 404);
  assert.equal(unmatched.body.code, 'ROUTE_NOT_MATCHED');
});

test('C-02: 跨项目读取与写入按包归属资源域拒绝，合法项目照常放行', (t) => {
  // 只允许 PRJ-1：pkg-2（PRJ-2）的读写都被拒；pkg-1（PRJ-1）照常。
  const opened = openService(t, {}, { allowedProjects: ['PRJ-1'] });
  try {
    assert.throws(
      () => opened.service.factsOf('pkg-2', principal),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
    );
    assert.throws(
      () => opened.service.record('pkg-2', 'qcUat', { state: 'PASSED' }, principal),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_PROJECT_ACCESS_DENIED',
    );
    // 被拒的写入零落库。
    assert.deepEqual(deliveryFactHistory(opened.db, 'pkg-2', 'qcUat'), []);
    opened.service.record('pkg-1', 'qcUat', { state: 'PASSED' }, principal);
    assert.equal(opened.service.factsOf('pkg-1', principal).facts.qcUat, 'PASSED');
  } finally {
    opened.close();
  }
});

test('C-02: 受限项目范围下 byAxis 只列可见项目的包，窗口与总数按可见行重算', (t) => {
  const opened = openService(t);
  try {
    opened.service.record('pkg-1', 'qcUat', { state: 'PASSED' }, principal);
    opened.service.record('pkg-2', 'qcUat', { state: 'PASSED' }, principal);
    // 全域读取（visibleProjectIds → null）：两个包都出现，总数与既有口径一致。
    assert.deepEqual(
      opened.service.byAxis('qcUat', 'PASSED', principal).items.map((item) => item.packageId),
      ['pkg-1', 'pkg-2'],
    );
    // 收紧到 PRJ-1：只列 pkg-1，总数按可见行重算；窗口在可见行上重切。
    opened.setScope(['PRJ-1']);
    assert.deepEqual(
      opened.service.byAxis('qcUat', 'PASSED', principal).items.map((item) => item.packageId),
      ['pkg-1'],
    );
    assert.equal(opened.service.byAxis('qcUat', 'PASSED', principal).total, 1);
    // 空可见集合：一行都不出现，也不抛错（fail-closed 而非报 5xx）。
    opened.setScope([]);
    assert.deepEqual(opened.service.byAxis('qcUat', 'PASSED', principal), { items: [], total: 0 });
  } finally {
    opened.close();
  }
});

test('QA-01: 包归属反查不到 projectId 时显式拒绝 DELIVERY_PACKAGE_SCOPE_UNKNOWN，不按无域放行', (t) => {
  const opened = openService(t);
  try {
    // pkg-no-project 存在（SEALED）但项目反查不到：读与写都不放行，受限主体拿不到无域口子。
    assert.throws(
      () => opened.service.factsOf('pkg-no-project', principal),
      isPlatformError('DELIVERY_PACKAGE_SCOPE_UNKNOWN'),
    );
    // 读取：动作级 authorize 已过，带归属资源域的第二次 authorize 未发出。
    assert.deepEqual(opened.actions.at(-1), 'delivery.facts.read');
    assert.equal(opened.resources.at(-1), undefined);
    assert.throws(
      () => opened.service.record('pkg-no-project', 'qcUat', { state: 'PASSED' }, principal),
      isPlatformError('DELIVERY_PACKAGE_SCOPE_UNKNOWN'),
    );
    // 写入同样拒绝且零写入：qcUat=PASSED 的列表里没有 pkg-no-project。
    assert.deepEqual(opened.actions.at(-1), 'delivery.facts.record');
    assert.equal(opened.resources.at(-1), undefined);
    assert.equal(
      opened.service.byAxis('qcUat', 'PASSED', principal).items.some((item) => item.packageId === 'pkg-no-project'),
      false,
    );
  } finally {
    opened.close();
  }
});

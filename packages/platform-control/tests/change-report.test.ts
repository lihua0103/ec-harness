/** 差异报告用例（DLV-06）：用合成 Run 记录覆盖六类变化各一例、某一侧取不到事实时的不可比较标注、
 *  版本不同照常出报告、hashEqualButNotEquivalent 与内核同口径，以及路由的成功、缺 against、比自己、
 *  未授权四条路径。不落库、不起服务：全部走注入的 runOf/authorize 端口。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyChange, type ChangeFacts } from '@ec-clinical/platform-runtime';
import { changeFactsOf, INCOMPARABLE_REASON, type ChangeFactsRun } from '../src/delivery/change-facts.js';
import { createChangeReportService, type ChangeReportServiceDeps } from '../src/delivery/change-report-service.js';
import { handleChangeReportRequest, matchChangeReportRoute } from '../src/delivery/change-report-routes.js';
import { AuthorizationError, type Principal } from '../src/policy.js';
import { PlatformError } from '../src/registry.js';

const operator: Principal = { actorId: 'op-1', kind: 'operator' };

/** 合成 Run：只带取数用到的字段，其余按类型断言补齐；findings 是发现项投影，不属于 RunRecord。 */
const runRecord = (overrides: Partial<ChangeFactsRun> = {}): ChangeFactsRun =>
  ({
    runId: 'run-1',
    workId: null,
    appId: 'app-1',
    appVersion: '1',
    releaseDigest: 'release-1',
    planDigest: 'plan-1',
    inputDigest: 'input-1',
    input: {},
    knowledge: {
      snapshotDigest: 'snap-1',
      total: 1,
      pluginId: 'plugin-1',
      boundAt: '2026-12-10T00:00:00.000Z',
      release: { releaseId: 'kr-1', version: 1, manifestDigest: 'manifest-1' },
    },
    model: null,
    dispatchedThrough: null,
    result: null,
    snapshot: { state: 'SUCCEEDED', revision: 1 },
    findings: [],
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  }) as unknown as ChangeFactsRun;

/** 两侧事实对：每条 Run 各自携带自己的六类事实，结构/环境类随 Run 一起给。 */
const factsPair = (before: ChangeFactsRun, after: ChangeFactsRun): [ChangeFacts, ChangeFacts] => [
  changeFactsOf(before),
  changeFactsOf(after),
];

const serviceOf = (runs: Record<string, ChangeFactsRun>, overrides: Partial<ChangeReportServiceDeps> = {}) =>
  createChangeReportService({
    runOf: (runId) => {
      const run = runs[runId];
      if (run === undefined) throw new PlatformError('RUN_NOT_FOUND', runId);
      return run;
    },
    authorize: () => undefined,
    now: () => '2026-12-10T00:00:00.000Z',
    ...overrides,
  });

test('六类变化各一例：只变一类的记录对，报告只归到该类', () => {
  const base = runRecord();
  const cases: Array<[string, ChangeFactsRun]> = [
    ['input', runRecord({ inputDigest: 'input-2' })],
    ['rule', runRecord({ knowledge: { ...base.knowledge!, release: { releaseId: 'kr-2', version: 2, manifestDigest: 'manifest-2' } } })],
    ['code', runRecord({ releaseDigest: 'release-2' })],
    ['result', runRecord({ findings: [{ key: 'finding-1', kind: 'risk' }] })],
  ];
  for (const [name, after] of cases) {
    const [beforeFacts, afterFacts] = factsPair(base, after);
    assert.deepEqual(classifyChange(beforeFacts, afterFacts).classes, [name], `${name} 类只归该类`);
  }
  // 结构与环境随 Run 各自携带，两侧各带一份即可比出变化。
  const structureBefore = changeFactsOf(runRecord({ structure: 'structure-1' }));
  const structureAfter = changeFactsOf(runRecord({ structure: 'structure-2' }));
  assert.deepEqual(classifyChange(structureBefore, structureAfter).classes, ['structure']);
  const environmentBefore = changeFactsOf(runRecord({ environment: 'environment-1' }));
  const environmentAfter = changeFactsOf(runRecord({ environment: 'environment-2' }));
  assert.deepEqual(classifyChange(environmentBefore, environmentAfter).classes, ['environment']);
});

test('changeFactsOf：各类取数来源固定，缺事实如实为 null', () => {
  const full = changeFactsOf(runRecord({ structure: 'structure-1', environment: 'environment-1' }));
  assert.deepEqual(full, {
    input: 'input-1',
    structure: 'structure-1',
    rule: 'manifest-1',
    code: 'release-1',
    result: full.result,
    environment: 'environment-1',
  });
  assert.match(full.result ?? '', /^[a-f0-9]{64}$/, '发现项取规范 JSON 的 sha256');

  const bare = changeFactsOf(runRecord({ knowledge: undefined, findings: undefined }));
  assert.equal(bare.rule, null, '没有知识发布即规则类未知');
  assert.equal(bare.result, null, '未带发现项即结果类未知');
  assert.equal(bare.structure, null);
  assert.equal(bare.environment, null);
});

test('changeFactsOf：appId 与 appVersion 都缺时 code 为 null，只有一个缺时照常拼', () => {
  assert.equal(changeFactsOf(runRecord({ releaseDigest: undefined, appId: '', appVersion: '' })).code, null);
  assert.equal(
    changeFactsOf(runRecord({ releaseDigest: undefined, appId: undefined, appVersion: '2' })).code,
    'undefined@2',
  );
  assert.equal(
    changeFactsOf(runRecord({ releaseDigest: undefined, appId: 'app-1', appVersion: undefined })).code,
    'app-1@undefined',
  );
});

test('某一侧取不到事实：该类标为不可比较，incomparable 带类名与原因', () => {
  const service = serviceOf({
    'run-1': runRecord({ knowledge: undefined, structure: 'structure-1', environment: 'environment-1' }),
    'run-2': runRecord({ runId: 'run-2', structure: 'structure-1', environment: 'environment-1' }),
  });
  // 结构与环境两侧都给了事实，唯一取不到的是 run-1 的规则类。
  const view = service.report('run-1', 'run-2', operator);
  assert.deepEqual(view.report.incomparable.map((entry) => entry.class), ['rule']);
  assert.deepEqual(view.incomparable, [{ class: 'rule', reason: INCOMPARABLE_REASON.beforeUnknown }]);
  assert.deepEqual(view.report.classes, [], '未知类不冒充变化');
});

test('结构与环境随 Run 各自携带：两侧不同各进 classes，一侧缺失进 incomparable', () => {
  const both = serviceOf({
    'run-1': runRecord({ structure: 'structure-1', environment: 'environment-1' }),
    'run-2': runRecord({ runId: 'run-2', structure: 'structure-2', environment: 'environment-2' }),
  }).report('run-1', 'run-2', operator);
  assert.deepEqual(both.report.classes, ['structure', 'environment']);
  assert.deepEqual(both.report.incomparable, []);

  const missing = serviceOf({
    'run-1': runRecord({ structure: 'structure-1' }),
    'run-2': runRecord({ runId: 'run-2', structure: 'structure-2', environment: 'environment-2' }),
  }).report('run-1', 'run-2', operator);
  assert.deepEqual(missing.report.classes, ['structure']);
  assert.deepEqual(missing.incomparable, [{ class: 'environment', reason: INCOMPARABLE_REASON.beforeUnknown }]);
});

test('应用版本不同：报告照常给出，code 类记为变化，不整体拒绝', () => {
  const service = serviceOf({
    'run-1': runRecord({ appVersion: '1', releaseDigest: 'release-1', structure: 'structure-1', environment: 'environment-1' }),
    'run-2': runRecord({
      runId: 'run-2',
      appVersion: '2',
      releaseDigest: 'release-2',
      structure: 'structure-1',
      environment: 'environment-1',
    }),
  });
  // 结构与环境给同一份事实，避免它们进入不可比较项干扰本条断言。
  const view = service.report('run-1', 'run-2', operator);
  assert.deepEqual(view.report.classes, ['code']);
  assert.deepEqual(view.report.incomparable, []);
  assert.equal(view.fromRunId, 'run-1');
  assert.equal(view.toRunId, 'run-2');
});

test('hashEqualButNotEquivalent：已知事实全等但存在不可比较项时为真，与内核一致', () => {
  const service = serviceOf({
    'run-1': runRecord(),
    'run-2': runRecord({ runId: 'run-2' }),
  });
  // 结构与环境两侧都未知：已知四类全等，故哈希相同不等于业务等价。
  const view = service.report('run-1', 'run-2', operator);
  assert.equal(view.report.hashEqualButNotEquivalent, true);
  assert.deepEqual(view.incomparable.map((entry) => entry.class), ['structure', 'environment']);
  const [beforeFacts, afterFacts] = factsPair(runRecord(), runRecord({ runId: 'run-2' }));
  assert.equal(classifyChange(beforeFacts, afterFacts).hashEqualButNotEquivalent, true, '与内核同口径');

  const changed = serviceOf({
    'run-1': runRecord(),
    'run-2': runRecord({ runId: 'run-2', inputDigest: 'input-2' }),
  }).report('run-1', 'run-2', operator);
  assert.equal(changed.report.hashEqualButNotEquivalent, false, '有确知变化即不为真');
});

test('matchChangeReportRoute：只认 GET /api/runs/:runId/change-report', () => {
  assert.deepEqual(matchChangeReportRoute('GET', ['api', 'runs', 'run-1', 'change-report']), { params: { runId: 'run-1' } });
  assert.deepEqual(matchChangeReportRoute('GET', ['runs', 'run-1', 'change-report']), { params: { runId: 'run-1' } });
  assert.equal(matchChangeReportRoute('POST', ['api', 'runs', 'run-1', 'change-report']), null);
  assert.equal(matchChangeReportRoute('GET', ['api', 'runs', 'run-1', 'findings']), null);
  assert.equal(matchChangeReportRoute('GET', ['api', 'runs', 'run-1']), null);
  assert.equal(matchChangeReportRoute('GET', ['api', 'works', 'run-1', 'change-report']), null);
});

/** 路由请求：query 由 URLSearchParams 构造，GET 不读请求体。 */
const requestOf = (segments: string[], query = '', principal: Principal = operator) => ({
  method: 'GET',
  segments,
  query: new URLSearchParams(query),
  readJsonBody: async () => undefined,
  principal,
});

test('路由成功路径：200 报告，fromRunId/toRunId 与 against 对齐', async () => {
  const service = serviceOf({
    'run-1': runRecord(),
    'run-2': runRecord({ runId: 'run-2', inputDigest: 'input-2' }),
  });
  const result = await handleChangeReportRequest(
    { service, authorize: () => undefined },
    requestOf(['api', 'runs', 'run-1', 'change-report'], 'against=run-2'),
  );
  assert.equal(result?.status, 200);
  const body = result?.body as { fromRunId: string; toRunId: string; report: { classes: string[] } };
  assert.equal(body.fromRunId, 'run-1');
  assert.equal(body.toRunId, 'run-2');
  assert.deepEqual(body.report.classes, ['input']);
});

test('路由缺 against 或 against 为空：CHANGE_REPORT_TARGET_REQUIRED', async () => {
  const service = serviceOf({ 'run-1': runRecord(), 'run-2': runRecord({ runId: 'run-2' }) });
  for (const query of ['', 'against=']) {
    await assert.rejects(
      () => handleChangeReportRequest({ service, authorize: () => undefined }, requestOf(['api', 'runs', 'run-1', 'change-report'], query)),
      (error: unknown) => error instanceof PlatformError && error.code === 'CHANGE_REPORT_TARGET_REQUIRED',
    );
  }
});

test('路由自己和自己比：CHANGE_REPORT_TARGET_INVALID', async () => {
  const service = serviceOf({ 'run-1': runRecord() });
  await assert.rejects(
    () => handleChangeReportRequest(
      { service, authorize: () => undefined },
      requestOf(['api', 'runs', 'run-1', 'change-report'], 'against=run-1'),
    ),
    (error: unknown) => error instanceof PlatformError && error.code === 'CHANGE_REPORT_TARGET_INVALID',
  );
});

test('路由未授权：鉴权先于读 Run，错误原样抛出', async () => {
  const read: string[] = [];
  const service = serviceOf(
    { 'run-1': runRecord(), 'run-2': runRecord({ runId: 'run-2' }) },
    { runOf: (runId) => { read.push(runId); return runRecord({ runId }); } },
  );
  const authorize = (principal: Principal) => {
    if (principal.actorId !== 'op-1') throw new AuthorizationError('PLATFORM_AUTHORIZATION_DENIED', 'run.read');
  };
  await assert.rejects(
    () => handleChangeReportRequest(
      { service, authorize },
      requestOf(['api', 'runs', 'run-1', 'change-report'], 'against=run-2', { actorId: 'stranger', kind: 'operator' }),
    ),
    (error: unknown) => (error as { code?: string }).code === 'PLATFORM_AUTHORIZATION_DENIED',
  );
  assert.deepEqual(read, [], '未授权时一条 Run 都不读');
});

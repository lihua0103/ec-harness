// 抽检路由：用假依赖覆盖匹配、四条路由的成功路径、入参归一与鉴权拒绝，再用内存库 + 真实处置服务
// 跑通 recordVerdict → apply → affected 一条链。先建决策审计、自治审计与三张抽检表。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { applyDecisionSchema } from '../src/decision-schema.js';
import { applyAutonomySchema } from '../src/autonomy-schema.js';
import { applySpotCheckSchema } from '../src/autonomy/spot-check-schema.js';
import { decisionAuditAppend } from '../src/decision-store.js';
import { autonomyAuditAppend, type AutonomyAuditRecord } from '../src/autonomy-audit-store.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import type { AutonomyAuditPorts } from '../src/autonomy/audit-recorder.js';
import { createAutonomyAuditPorts } from '../src/autonomy/control-ports.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import {
  spotCheckGet,
  spotCheckInsert,
  spotCheckList,
  type SpotCheckListFilter,
  type SpotCheckRecord,
} from '../src/autonomy/spot-check-store.js';
import {
  createSpotCheckMisjudgmentService,
  type AffectedScope,
  type SpotCheckMisjudgmentDeps,
} from '../src/autonomy/spot-check-misjudgment.js';
import {
  handleSpotCheckRequest,
  matchSpotCheckRoute,
  type SpotCheckRouteDeps,
  type SpotCheckRouteRequest,
  type SpotCheckView,
} from '../src/autonomy/spot-check-routes.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const principal: Principal = { actorId: 'qc.lead', kind: 'operator' };

/** 建内存库：决策审计、自治审计与三张抽检表；调用方负责 close。 */
const memoryDb = (t: TestContext): PgConnection => {
  const db = openFixtureDb(t);
  applyDecisionSchema(db);
  applyAutonomySchema(db);
  applySpotCheckSchema(db);
  return db;
};

/** 一条待裁决样本；默认决策审计来源、A2 档位、带 run/action 与角色场景。 */
const sampleRecord = (patch: Partial<SpotCheckRecord> = {}): SpotCheckRecord => ({
  sampleId: 'spot:DECISION_AUDIT:1',
  sourceKind: 'DECISION_AUDIT',
  sourceRef: '1',
  runId: 'run-1',
  workId: 'work-1',
  action: 'run.create',
  level: 'A2',
  roleId: 'clinical.dm',
  scenarioId: 'scenario.a',
  subject: 'run.create',
  reason: 'RANDOM',
  sampledAt: at(0),
  status: 'PENDING',
  verdictBy: null,
  verdictAt: null,
  verdictNote: null,
  planJson: null,
  appliedAt: null,
  ...patch,
});

/** 追加一条放行依据，供回滚定位。 */
const appendValidBasis = (db: PgConnection, runId = 'run-1', action = 'run.create'): void => {
  decisionAuditAppend(db, {
    runId,
    workId: 'work-1',
    action,
    scenarioId: 'scenario.a',
    roleId: 'clinical.dm',
    autonomyLevel: 'A2',
    rejected: false,
    basis: JSON.stringify(['HUMAN_APPROVED']),
    createdAt: at(0),
  });
};

/** 假处置依赖：开包、两类审计、学习个案与受影响范围读口。 */
const fakeMisjudgmentDeps = (
  db: PgConnection,
  options: { deny?: string } = {},
): SpotCheckMisjudgmentDeps => {
  const auditPorts: AutonomyAuditPorts = createAutonomyAuditPorts({
    autonomyAuditAppend: (record: AutonomyAuditRecord) => autonomyAuditAppend(db, record),
  });
  return {
    db,
    authorize(_principal, action) {
      if (options.deny === action) throw new PlatformError('SPOT_CHECK_NOT_AUTHORIZED', action);
    },
    async openA1Package() { return { packageId: 'pkg-1' }; },
    autonomyAudit: auditPorts,
    audit() { /* 审计内容不在本用例断言范围 */ },
    runsOf: (runIds) => runIds.map((runId) => ({ runId, workId: 'work-1', state: 'RUNNING' })),
    packagesOf: (workIds) => workIds.map((workId) => ({ packageId: `pkg-${workId}`, workId, state: 'PENDING' })),
    now: () => at(600),
  };
};

/** 路由依赖：真实处置服务 + store 列表读口，鉴权可配置为拒绝。 */
const routeDeps = (db: PgConnection, options: { deny?: string } = {}): SpotCheckRouteDeps => {
  const service = createSpotCheckMisjudgmentService(fakeMisjudgmentDeps(db, options));
  return {
    authorize: (who, action) => { if (options.deny === action) throw new PlatformError('SPOT_CHECK_NOT_AUTHORIZED', action); },
    recordVerdict: (sampleId, request, who) => service.recordVerdict(sampleId, request, who),
    apply: (sampleId, who) => service.apply(sampleId, who),
    affected: (sampleId, who) => service.affected(sampleId, who),
    listSamples: (filter: SpotCheckListFilter) => spotCheckList(db, filter),
  };
};

/** 组一个请求描述；体与 query 按需给。 */
const requestOf = (
  method: string,
  segments: string[],
  options: { query?: Record<string, string>; body?: unknown } = {},
): SpotCheckRouteRequest => ({
  method,
  segments,
  query: new URLSearchParams(options.query ?? {}),
  readJsonBody: async () => options.body,
  principal,
});

const codeOf = (error: unknown): string => (error instanceof PlatformError ? error.code : '');

test('matchSpotCheckRoute：方法与路径分段决定 op，非抽检路径返回 null', (t) => {
  assert.deepEqual(matchSpotCheckRoute('GET', ['api', 'spot-checks']), { op: 'sample.list', params: {} });
  assert.deepEqual(
    matchSpotCheckRoute('POST', ['api', 'spot-checks', 'spot-1', 'verdict']),
    { op: 'sample.verdict', params: { sampleId: 'spot-1' } },
  );
  assert.deepEqual(
    matchSpotCheckRoute('POST', ['api', 'spot-checks', 'spot-1', 'apply']),
    { op: 'sample.apply', params: { sampleId: 'spot-1' } },
  );
  assert.deepEqual(
    matchSpotCheckRoute('GET', ['api', 'spot-checks', 'spot-1', 'affected']),
    { op: 'sample.affected', params: { sampleId: 'spot-1' } },
  );
  // 带不带 api 前缀都认。
  assert.deepEqual(matchSpotCheckRoute('GET', ['spot-checks']), { op: 'sample.list', params: {} });
  // 路径段与方法不符一律不匹配。
  assert.equal(matchSpotCheckRoute('POST', ['api', 'spot-checks']), null);
  assert.equal(matchSpotCheckRoute('GET', ['api', 'spot-checks', 'spot-1', 'verdict']), null);
  assert.equal(matchSpotCheckRoute('GET', ['api', 'spot-checks', 'spot-1', 'apply']), null);
  assert.equal(matchSpotCheckRoute('POST', ['api', 'spot-checks', 'spot-1', 'affected']), null);
  assert.equal(matchSpotCheckRoute('GET', ['api', 'spot-checks', 'spot-1', 'unknown']), null);
  assert.equal(matchSpotCheckRoute('GET', ['api', 'spot-checks', 'spot-1']), null);
  assert.equal(matchSpotCheckRoute('GET', ['api', 'works']), null);
});

test('handleSpotCheckRequest：非抽检路径返回 null，不调依赖', async (t) => {
  let called = 0;
  const deps = routeDeps(memoryDb(t));
  const guarded: SpotCheckRouteDeps = {
    ...deps,
    authorize: () => { called += 1; },
    listSamples: () => { called += 1; return { items: [], total: 0 }; },
  };
  const result = await handleSpotCheckRequest(guarded, requestOf('GET', ['api', 'works']));
  assert.equal(result, null);
  assert.equal(called, 0);
});

test('样本列表：缺省窗口 50、上限截到 200、过滤条件透传', async (t) => {
  const seen: SpotCheckListFilter[] = [];
  const deps: SpotCheckRouteDeps = {
    ...routeDeps(memoryDb(t)),
    listSamples: (filter) => { seen.push(filter); return { items: [], total: 0 }; },
  };

  const listed = await handleSpotCheckRequest(deps, requestOf('GET', ['api', 'spot-checks']));
  assert.equal(listed?.status, 200);
  assert.deepEqual(listed?.body, { items: [], total: 0 });
  assert.deepEqual(seen[0], { limit: 50, offset: 0 });

  await handleSpotCheckRequest(deps, requestOf('GET', ['api', 'spot-checks'], { query: { limit: '500', offset: '10' } }));
  assert.deepEqual(seen[1], { limit: 200, offset: 10 });

  await handleSpotCheckRequest(
    deps,
    requestOf('GET', ['api', 'spot-checks'], { query: { state: 'MISJUDGED', sourceKind: 'DECISION_PACKAGE', limit: '5' } }),
  );
  assert.deepEqual(seen[2], { status: 'MISJUDGED', sourceKind: 'DECISION_PACKAGE', limit: 5, offset: 0 });

  await assert.rejects(
    () => handleSpotCheckRequest(deps, requestOf('GET', ['api', 'spot-checks'], { query: { state: 'UNKNOWN' } })),
    (error: unknown) => codeOf(error) === 'SPOT_CHECK_INPUT_INVALID',
  );
  await assert.rejects(
    () => handleSpotCheckRequest(deps, requestOf('GET', ['api', 'spot-checks'], { query: { limit: '0' } })),
    (error: unknown) => codeOf(error) === 'SPOT_CHECK_INPUT_INVALID',
  );
  // offset 无上界会把越界值交给 SQL：超出上界或非整数一律按入参非法拒绝。
  await assert.rejects(
    () => handleSpotCheckRequest(deps, requestOf('GET', ['api', 'spot-checks'], { query: { offset: '1000001' } })),
    (error: unknown) => codeOf(error) === 'SPOT_CHECK_INPUT_INVALID',
  );
  await assert.rejects(
    () => handleSpotCheckRequest(deps, requestOf('GET', ['api', 'spot-checks'], { query: { offset: '1e21' } })),
    (error: unknown) => codeOf(error) === 'SPOT_CHECK_INPUT_INVALID',
  );
  await assert.rejects(
    () => handleSpotCheckRequest(deps, requestOf('GET', ['api', 'spot-checks'], { query: { offset: '1.5' } })),
    (error: unknown) => codeOf(error) === 'SPOT_CHECK_INPUT_INVALID',
  );
});

test('裁决路由：成功返回样本与处置汇总；缺必填字段按入参非法拒绝', async (t) => {
  const db = memoryDb(t);
  try {
    spotCheckInsert(db, sampleRecord());
    const deps = routeDeps(db);
    const judged = await handleSpotCheckRequest(deps, requestOf('POST', ['api', 'spot-checks', 'spot:DECISION_AUDIT:1', 'verdict'], {
      body: { verdict: 'CORRECT', note: '处置正确' },
    }));
    assert.equal(judged?.status, 200);
    const body = judged?.body as { sample: SpotCheckView; applied: unknown };
    assert.equal(body.sample.status, 'CORRECT');
    assert.equal(body.sample.verdictNote, '处置正确');
    assert.equal(body.applied, null);
    // 响应只给概要字段：计划、证据引用、根因与决定号不外发。
    assert.deepEqual(Object.keys(body.sample).sort(), [
      'appliedAt', 'level', 'reason', 'sampleId', 'sampledAt', 'sourceKind', 'sourceRef',
      'status', 'subject', 'verdictAt', 'verdictBy', 'verdictNote',
    ]);
  } finally {
    closeFixtureDb(db);
  }

  const missing = routeDeps(memoryDb(t));
  await assert.rejects(
    () => handleSpotCheckRequest(missing, requestOf('POST', ['api', 'spot-checks', 'spot-1', 'verdict'], { body: { note: '无结论' } })),
    (error: unknown) => codeOf(error) === 'SPOT_CHECK_INPUT_INVALID',
  );
  await assert.rejects(
    () => handleSpotCheckRequest(missing, requestOf('POST', ['api', 'spot-checks', 'spot-1', 'verdict'], { body: [1, 2] })),
    (error: unknown) => codeOf(error) === 'SPOT_CHECK_INPUT_INVALID',
  );
  // note / rootCause 传对象：落库之前就按入参非法拒绝。
  for (const body of [{ verdict: 'MISJUDGED', note: { text: 'x' } }, { verdict: 'MISJUDGED', rootCause: ['x'] }]) {
    await assert.rejects(
      () => handleSpotCheckRequest(missing, requestOf('POST', ['api', 'spot-checks', 'spot-1', 'verdict'], { body })),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_INPUT_INVALID',
    );
  }
  // 超长文本同样拒绝。
  await assert.rejects(
    () => handleSpotCheckRequest(missing, requestOf('POST', ['api', 'spot-checks', 'spot-1', 'verdict'], {
      body: { verdict: 'MISJUDGED', note: 'x'.repeat(2001) },
    })),
    (error: unknown) => codeOf(error) === 'SPOT_CHECK_INPUT_INVALID',
  );
});

test('非法 note 类型在落库之前被拒：样本状态与处置都不动', async (t) => {
  const db = memoryDb(t);
  try {
    appendValidBasis(db);
    spotCheckInsert(db, sampleRecord());
    const deps = routeDeps(db);
    await assert.rejects(
      () => handleSpotCheckRequest(deps, requestOf('POST', ['api', 'spot-checks', 'spot:DECISION_AUDIT:1', 'verdict'], {
        body: { verdict: 'MISJUDGED', rootCause: { text: '对象不是字符串' } },
      })),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_INPUT_INVALID',
    );
    const untouched = spotCheckGet(db, 'spot:DECISION_AUDIT:1');
    assert.equal(untouched?.status, 'PENDING');
    assert.equal(untouched?.planJson, null);
    assert.equal(untouched?.appliedAt, null);
  } finally {
    closeFixtureDb(db);
  }
});

test('路径 id 解码：编码后的样本号还原成库内 id，解不开按入参非法拒绝', async (t) => {
  const db = memoryDb(t);
  try {
    spotCheckInsert(db, sampleRecord());
    const deps = routeDeps(db);
    const encoded = encodeURIComponent('spot:DECISION_AUDIT:1');
    const judged = await handleSpotCheckRequest(
      deps,
      requestOf('POST', ['api', 'spot-checks', encoded, 'verdict'], { body: { verdict: 'CORRECT' } }),
    );
    assert.equal(judged?.status, 200);
    assert.equal((judged?.body as { sample: SpotCheckView }).sample.sampleId, 'spot:DECISION_AUDIT:1');
    assert.equal(spotCheckGet(db, 'spot:DECISION_AUDIT:1')?.status, 'CORRECT');

    // 匹配阶段就解码，编码串不再原样进服务。
    assert.deepEqual(matchSpotCheckRoute('GET', ['api', 'spot-checks', encoded, 'affected']), {
      op: 'sample.affected',
      params: { sampleId: 'spot:DECISION_AUDIT:1' },
    });
    assert.throws(
      () => matchSpotCheckRoute('GET', ['api', 'spot-checks', '%E0%A4%A', 'affected']),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_INPUT_INVALID',
    );
  } finally {
    closeFixtureDb(db);
  }
});

test('apply 与 affected 路由：成功路径各返回服务结果', async (t) => {
  const db = memoryDb(t);
  try {
    appendValidBasis(db);
    spotCheckInsert(db, sampleRecord());
    const deps = routeDeps(db);
    await handleSpotCheckRequest(deps, requestOf('POST', ['api', 'spot-checks', 'spot:DECISION_AUDIT:1', 'verdict'], {
      body: { verdict: 'MISJUDGED', rootCause: 'root', evidenceRefs: ['artifact:abc'] },
    }));

    const applied = await handleSpotCheckRequest(deps, requestOf('POST', ['api', 'spot-checks', 'spot:DECISION_AUDIT:1', 'apply']));
    assert.equal(applied?.status, 200);
    const summary = applied?.body as { sampleId: string; reused: boolean; packageId: string };
    assert.equal(summary.sampleId, 'spot:DECISION_AUDIT:1');
    assert.equal(summary.reused, true);
    assert.equal(summary.packageId, 'pkg-1');

    const affected = await handleSpotCheckRequest(deps, requestOf('GET', ['api', 'spot-checks', 'spot:DECISION_AUDIT:1', 'affected']));
    assert.equal(affected?.status, 200);
    const scope = affected?.body as AffectedScope;
    assert.deepEqual(scope.runs.map((run) => run.runId), ['run-1']);
    assert.deepEqual(scope.packages.map((pkg) => pkg.packageId), ['pkg-work-1']);
  } finally {
    closeFixtureDb(db);
  }
});

test('鉴权拒绝时四条路由都原样抛出', async (t) => {
  const db = memoryDb(t);
  try {
    const denied = routeDeps(db, { deny: 'spot-check.read' });
    await assert.rejects(
      () => handleSpotCheckRequest(denied, requestOf('GET', ['api', 'spot-checks'])),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_NOT_AUTHORIZED',
    );
    await assert.rejects(
      () => handleSpotCheckRequest(denied, requestOf('GET', ['api', 'spot-checks', 'spot-1', 'affected'])),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_NOT_AUTHORIZED',
    );
    const deniedWrite = routeDeps(db, { deny: 'spot-check.verdict' });
    await assert.rejects(
      () => handleSpotCheckRequest(deniedWrite, requestOf('POST', ['api', 'spot-checks', 'spot-1', 'verdict'], { body: { verdict: 'CORRECT' } })),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_NOT_AUTHORIZED',
    );
    await assert.rejects(
      () => handleSpotCheckRequest(deniedWrite, requestOf('POST', ['api', 'spot-checks', 'spot-1', 'apply'])),
      (error: unknown) => codeOf(error) === 'SPOT_CHECK_NOT_AUTHORIZED',
    );
  } finally {
    closeFixtureDb(db);
  }
});

test('真实服务链路：recordVerdict → apply → affected 串起来，列表按状态过滤', async (t) => {
  const db = memoryDb(t);
  try {
    appendValidBasis(db);
    spotCheckInsert(db, sampleRecord());
    spotCheckInsert(db, sampleRecord({ sampleId: 'spot:DECISION_PACKAGE:pkg-2', sourceKind: 'DECISION_PACKAGE', sourceRef: 'pkg-2' }));
    const deps = routeDeps(db);

    const judged = await handleSpotCheckRequest(deps, requestOf('POST', ['api', 'spot-checks', 'spot:DECISION_AUDIT:1', 'verdict'], {
      body: { verdict: 'MISJUDGED', rootCause: '证据不足', downstreamObjectIds: ['run-2'], evidenceRefs: ['artifact:abc'] },
    }));
    assert.equal(judged?.status, 200);
    const verdictBody = judged?.body as { sample: SpotCheckRecord; applied: { steps: Array<{ step: string; status: string }> } };
    assert.equal(verdictBody.sample.status, 'MISJUDGED');
    assert.equal(verdictBody.sample.appliedAt, at(600));
    assert.deepEqual(verdictBody.applied.steps.map((step) => `${step.step}:${step.status}`), [
      'A1_PACKAGE:DONE',
      'SUSPEND_DOWNSTREAM:DONE',
      'ROLLBACK:DONE',
      'DOWNGRADE:DONE',
      'LEARNING_CASE:SKIPPED',
    ]);

    const applied = await handleSpotCheckRequest(deps, requestOf('POST', ['api', 'spot-checks', 'spot:DECISION_AUDIT:1', 'apply']));
    assert.equal((applied?.body as { reused: boolean }).reused, true);

    const affected = await handleSpotCheckRequest(deps, requestOf('GET', ['api', 'spot-checks', 'spot:DECISION_AUDIT:1', 'affected']));
    const scope = affected?.body as AffectedScope;
    assert.deepEqual(scope.runs.map((run) => run.runId).sort(), ['run-1', 'run-2']);

    const misjudged = await handleSpotCheckRequest(deps, requestOf('GET', ['api', 'spot-checks'], { query: { state: 'MISJUDGED' } }));
    const page = misjudged?.body as { items: SpotCheckRecord[]; total: number };
    assert.equal(page.total, 1);
    assert.deepEqual(page.items.map((item) => item.sampleId), ['spot:DECISION_AUDIT:1']);
    const all = await handleSpotCheckRequest(deps, requestOf('GET', ['api', 'spot-checks']));
    assert.equal((all?.body as { total: number }).total, 2);
  } finally {
    closeFixtureDb(db);
  }
});

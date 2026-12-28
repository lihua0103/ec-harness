// 统一知识库 M1 验收（V2.1 实施计划 §4 A01–A04、A08）：
// A01 多条件分支仍可找回且参数取自当前方案；A02 确证算法错误停用但不误删方法；
// A03 候选验证失败不影响有效旧版、验证器异常不伪造通过；A04 跨授权零泄漏、合成禁入标记不落库；
// A08 在途冻结、撤回/到期实时生效、重新发布不复活失效条目。全部为合成数据，经隔离 PostgreSQL 运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';

const tenant = { orgId: 'org-uk-m1', region: 'cn' };
const openService = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'uk-m1-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  t.after(() => { try { service.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true }); });
  return service;
};
const runtimeFor = (service, options = {}) => service.unifiedRuntime({ tenant, ...options });

const POINT = {
  id: 'dvp.produce.check-logic-design', scenario: 'dvp.produce', stage: '检查逻辑设计',
  retrievalRequirement: 'REQUIRED', topics: ['check-trigger-conditions'], failurePolicy: 'DRAFT_FOR_HUMAN',
};
const experience = (overrides = {}) => ({
  trigger: 'ZERO_HIT',
  originPluginId: 'dm-dvp',
  knowledgeType: 'METHOD',
  scopeCategory: 'GENERAL',
  topics: ['check-trigger-conditions'],
  applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] },
  fiveElements: {
    conclusion: '访视窗核查须先识别访视类型、时间锚点与例外',
    reason: '锚点选择错误会导致窗口比较失真',
    method: '按当前获批方案识别锚点后再比较窗口；锚点缺失时列为待核实，不继承其他方案参数',
    applicability: ['方案明确给出访视锚点时'],
    counterexample: ['不得把首次给药锚点套用到随机化锚点方案'],
  },
  source: { type: 'AUTO_INGEST', pointer: 'task:run-m1#dp-1', registeredBy: 'harness' },
  ...overrides,
});
const ingest = (runtime, overrides = {}) => {
  const result = runtime.ingestExperience(experience(overrides));
  assert.equal(result.status, 'INGESTED', JSON.stringify(result));
  return result.entry;
};
const start = (runtime, runId) => runtime.startDecisionPoint({
  runId, pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: POINT.id, declaration: POINT,
});
const ids = (outcome) => outcome.usage.hits.map((hit) => hit.knowledgeId).sort();

test('A01 三个旧方案不采用首次给药锚点，第四个方案明确适用：方法及适用分支仍可找回，参数取自第四个方案', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  ingest(runtime, {
    knowledgeId: 'uk.a01.method',
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'], analysisApproaches: ['any'] },
  });
  ingest(runtime, {
    knowledgeId: 'uk.a01.scheme.firstdose',
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'], analysisApproaches: ['first-dose-anchor'] },
    fiveElements: {
      conclusion: '方案甲：访视窗按首次给药日期计算',
      reason: '方案甲以首次给药为时间锚点',
      method: '锚点=首次给药日期；窗口边界按方案甲参数',
      applicability: ['仅适用于明确声明首次给药锚点的方案'],
      counterexample: ['不适用于随机化锚点方案'],
    },
  });
  ingest(runtime, {
    knowledgeId: 'uk.a01.scheme.visit',
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'], analysisApproaches: ['visit-anchor'] },
    fiveElements: {
      conclusion: '方案乙：访视窗按访视日期计算',
      reason: '方案乙以访视日期为时间锚点',
      method: '锚点=访视日期；窗口边界按方案乙参数',
      applicability: ['仅适用于明确声明访视锚点的方案'],
      counterexample: ['不适用于随机化锚点方案'],
    },
  });
  ingest(runtime, {
    knowledgeId: 'uk.a01.scheme.calendar',
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'], analysisApproaches: ['calendar-anchor'] },
    fiveElements: {
      conclusion: '方案丙：访视窗按日历日计算',
      reason: '方案丙以日历日为时间锚点',
      method: '锚点=日历日；窗口边界按方案丙参数',
      applicability: ['仅适用于明确声明日历日锚点的方案'],
      counterexample: ['不适用于随机化锚点方案'],
    },
  });
  ingest(runtime, {
    knowledgeId: 'uk.a01.scheme.randomization',
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'], analysisApproaches: ['randomization-anchor'] },
    fiveElements: {
      conclusion: '方案丁：访视窗按随机化日期计算，首次给药不作为锚点',
      reason: '方案丁以随机化日期为时间锚点',
      method: '锚点=随机化日期；窗口边界按方案丁参数',
      applicability: ['仅适用于明确声明随机化锚点的方案'],
      counterexample: ['不适用于首次给药锚点方案'],
    },
  });

  runtime.bindTask({ runId: 'run-a01', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  start(runtime, 'run-a01');
  const got = runtime.retrieve({
    runId: 'run-a01', decisionPointId: POINT.id, queryIntent: '访视窗 锚点 窗口',
    targetEdc: 'rave', applicability: { analysisApproaches: ['randomization-anchor'] },
  });
  assert.ok(got.usage.hits.some((hit) => hit.knowledgeId === 'uk.a01.method'), '锚点选择方法仍可找回');
  assert.ok(got.usage.hits.some((hit) => hit.knowledgeId === 'uk.a01.scheme.randomization'), '第四个方案的分支与参数被召回');
  for (const oldScheme of ['uk.a01.scheme.firstdose', 'uk.a01.scheme.visit', 'uk.a01.scheme.calendar']) {
    assert.equal(got.usage.hits.some((hit) => hit.knowledgeId === oldScheme), false, `${oldScheme} 条件不匹配不得作为命中`);
  }
  const methodHit = got.usage.hits.find((hit) => hit.knowledgeId === 'uk.a01.method');
  assert.ok(methodHit.content.counterexample.some((item) => item.includes('首次给药锚点')), '反例分支保留');
  const paramHit = got.usage.hits.find((hit) => hit.knowledgeId === 'uk.a01.scheme.randomization');
  assert.ok(paramHit.content.method.includes('随机化日期'), '参数取自第四个方案');
});

test('A02 一次确证边界日算法错误：停用该算法并定位影响，不删除时间锚点选择方法', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const anchor = ingest(runtime, { knowledgeId: 'uk.a02.anchor-method' });
  const algorithm = ingest(runtime, {
    knowledgeId: 'uk.a02.boundary-algorithm',
    fiveElements: {
      conclusion: '窗口结束日当天按超窗质疑',
      reason: '边界日按小于等于判断',
      method: '比较结束日时把边界日判为超窗',
      applicability: ['窗口结束日存在质疑规则时'],
      counterexample: ['不适用于允许边界日当天给药的方案'],
    },
  });
  runtime.bindTask({ runId: 'run-a02', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  start(runtime, 'run-a02');
  const before = runtime.retrieve({ runId: 'run-a02', decisionPointId: POINT.id, queryIntent: '访视窗 边界日 锚点', targetEdc: 'rave' });
  assert.ok(before.usage.hits.some((hit) => hit.knowledgeId === algorithm.knowledgeId));
  const corrected = runtime.recordUserCorrection({
    knowledgeId: algorithm.knowledgeId, revision: algorithm.revision, runId: 'run-a02',
    reason: 'DISPROVEN', detail: '边界日当天不应判为超窗（确证错误）',
  });
  assert.equal(corrected.revoked, true, '单次确证错误立即停用');
  assert.equal(runtime.getEntry(algorithm.knowledgeId, algorithm.revision).status, 'REVOKED');
  assert.ok(runtime.store.revocationLedger(0, tenant).some((row) => row.knowledgeId === algorithm.knowledgeId && row.action === 'REVOKED'));
  runtime.bindTask({ runId: 'run-a02-after', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  start(runtime, 'run-a02-after');
  const after = runtime.retrieve({ runId: 'run-a02-after', decisionPointId: POINT.id, queryIntent: '访视窗 边界日 锚点', targetEdc: 'rave' });
  assert.ok(after.usage.hits.some((hit) => hit.knowledgeId === anchor.knowledgeId), '时间锚点选择方法仍可找回');
  assert.equal(after.usage.hits.some((hit) => hit.knowledgeId === algorithm.knowledgeId), false, '停用算法不再命中');
  assert.equal(after.usage.referenceOnly.some((hit) => hit.knowledgeId === algorithm.knowledgeId), false);
});

test('A03 候选验证失败或验证器异常：完整旧快照仍可用、不出现混合版本、不伪造通过', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const v1 = ingest(runtime, { knowledgeId: 'uk.a03.item' });
  runtime.publishRelease();
  const releaseBefore = runtime.store.currentReleaseVersion(tenant);
  runtime.bindTask({ runId: 'run-a03-old', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  start(runtime, 'run-a03-old');
  const oldGot = runtime.retrieve({ runId: 'run-a03-old', decisionPointId: POINT.id, queryIntent: '访视窗 锚点 窗口', targetEdc: 'rave' });
  assert.ok(oldGot.usage.hits.some((hit) => hit.knowledgeId === v1.knowledgeId && hit.revision === 1));

  const candidate = runtime.ingestExperience(experience({
    knowledgeId: 'uk.a03.item', trigger: 'USER_CORRECTION',
    supersedes: { knowledgeId: v1.knowledgeId, revision: v1.revision },
    fiveElements: { ...experience().fiveElements, conclusion: '更正后：锚点缺失时列待核实并由人工确认，不自动质疑' },
  }));
  assert.equal(candidate.entry.status, 'CANDIDATE');
  const failed = runtime.applyValidationResult({
    knowledgeId: 'uk.a03.item', revision: 2, suiteId: 'suite-a03', suiteVersion: '1',
    cases: [
      { id: 'p', group: 'positive', passed: true },
      { id: 'n', group: 'negative', passed: false },
      { id: 'b', group: 'boundary', passed: true },
    ],
    exitCode: 1, exitEvidence: 'exit:1', actor: { actorId: 'svc', kind: 'service' },
  });
  assert.equal(failed.outcome, 'FAILED');
  assert.equal(runtime.getEntry('uk.a03.item', 1).status, 'ACTIVE', '旧版保持有效');
  assert.equal(runtime.getEntry('uk.a03.item', 2).status, 'CANDIDATE', '失败候选不得生效');
  assert.equal(runtime.store.currentReleaseVersion(tenant), releaseBefore, '未出现发布版本漂移');
  runtime.bindTask({ runId: 'run-a03-new', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  start(runtime, 'run-a03-new');
  const newGot = runtime.retrieve({ runId: 'run-a03-new', decisionPointId: POINT.id, queryIntent: '访视窗 锚点 窗口', targetEdc: 'rave' });
  assert.deepEqual(ids(newGot), [v1.knowledgeId], '新任务只看到完整旧快照，没有混合版本');
  assert.equal(newGot.usage.hits[0].revision, 1);

  // 验证器抛异常：不得伪造通过，条目保持 UNVERIFIED 且无验证记录。
  const throwing = runtimeFor(service, { validator: () => { throw new Error('VALIDATOR_BOOM'); } });
  const threw = throwing.ingestExperience(experience({ knowledgeId: 'uk.a03.validator-throws' }));
  assert.equal(threw.status, 'INGESTED');
  assert.equal(threw.entry.confirmationState, 'UNVERIFIED', '验证器异常不得记为通过');
  assert.equal(throwing.store.listValidations('uk.a03.validator-throws', 1, tenant).length, 0);
});

test('A04 跨授权范围读取、缓存与直接引用零泄漏；合成禁入标记不进入索引/记忆/审计摘要', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  ingest(runtime, { knowledgeId: 'uk.a04.project', scope: 'project', projectId: 'proj-a' });
  ingest(runtime, { knowledgeId: 'uk.a04.shared' });

  // 授权任务可见并缓存。
  runtime.bindTask({ runId: 'run-a04-granted', pluginId: 'dm-dvp', scenario: 'dvp.produce', authorizedProjectIds: ['proj-a'] });
  start(runtime, 'run-a04-granted');
  const granted = runtime.retrieve({ runId: 'run-a04-granted', decisionPointId: POINT.id, queryIntent: '访视窗 锚点 窗口', targetEdc: 'rave' });
  assert.deepEqual(ids(granted), ['uk.a04.project', 'uk.a04.shared']);
  const projectHit = granted.usage.hits.find((hit) => hit.knowledgeId === 'uk.a04.project');
  runtime.recordAdoptions({
    runId: 'run-a04-granted', decisionPointId: POINT.id,
    adoptions: granted.usage.hits.map((hit) => ({ knowledgeId: hit.knowledgeId, revision: hit.revision, adopted: true, reason: '合成验收' })),
  });
  assert.equal(runtime.citeForDecision({
    runId: 'run-a04-granted', decisionPointId: POINT.id, knowledgeId: projectHit.knowledgeId, revision: projectHit.revision,
  }).ok, true);

  // 未授权任务：缓存不泄漏、检索零返回、直接引用被拒。
  runtime.bindTask({ runId: 'run-a04-unauth', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  start(runtime, 'run-a04-unauth');
  const unauth = runtime.retrieve({ runId: 'run-a04-unauth', decisionPointId: POINT.id, queryIntent: '访视窗 锚点 窗口', targetEdc: 'rave' });
  assert.deepEqual(ids(unauth), ['uk.a04.shared'], '未授权项目条目零返回，缓存不泄漏');
  assert.equal(unauth.usage.hits.some((hit) => hit.knowledgeId === 'uk.a04.project'), false);
  const directCite = runtime.citeForDecision({
    runId: 'run-a04-unauth', decisionPointId: POINT.id, knowledgeId: projectHit.knowledgeId, revision: projectHit.revision,
  });
  assert.equal(directCite.ok, false, '未授权条目不得被直接引用');

  // 合成禁入标记：含项目编号的经验被卫生闸拒绝，且不进入条目/拒绝摘要/缺口/纠正记录。
  const marker = 'ABC-1234';
  const rejected = runtime.ingestExperience(experience({
    knowledgeId: 'uk.a04.forbidden',
    fiveElements: { ...experience().fiveElements, method: `按项目编号：${marker} 生成质疑逻辑` },
    finalAttempt: true,
  }));
  assert.equal(rejected.status, 'REJECTED');
  const conn = service.store.getConnection();
  for (const table of ['knowledge_unified_entries', 'knowledge_unified_rejections', 'knowledge_unified_gaps', 'knowledge_unified_corrections']) {
    const rows = conn.query(`SELECT COUNT(*) AS n FROM ${table} WHERE row_to_json(${table})::text LIKE ?`, [`%${marker}%`]);
    assert.equal(Number(rows[0].n), 0, `${table} 不得出现合成禁入标记`);
  }
  assert.equal(runtime.listGaps().length, 1, '连续拒绝记录缺口但不回显原文');
});

test('A08 任务中途发布、撤回、到期与重新发布：在途冻结、失效即时生效、失效条目不复活', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const base = ingest(runtime, { knowledgeId: 'uk.a08.base' });
  runtime.publishRelease();
  runtime.bindTask({ runId: 'run-a08-old', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  start(runtime, 'run-a08-old');

  // 任务中途发布新条目：在途任务范围不变，新任务可见。
  const added = ingest(runtime, { knowledgeId: 'uk.a08.added' });
  runtime.publishRelease();
  const oldGot = runtime.retrieve({ runId: 'run-a08-old', decisionPointId: POINT.id, queryIntent: '访视窗 锚点 窗口', targetEdc: 'rave' });
  assert.deepEqual(ids(oldGot), [base.knowledgeId], '在途任务不因中途发布扩大范围');
  runtime.bindTask({ runId: 'run-a08-new', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  start(runtime, 'run-a08-new');
  const newGot = runtime.retrieve({ runId: 'run-a08-new', decisionPointId: POINT.id, queryIntent: '访视窗 锚点 窗口', targetEdc: 'rave' });
  assert.deepEqual(ids(newGot), ['uk.a08.added', 'uk.a08.base']);

  // 在途任务中途撤回：立即阻断引用，新增任务不再包含。
  runtime.recordAdoptions({
    runId: 'run-a08-old', decisionPointId: POINT.id,
    adoptions: [{ knowledgeId: base.knowledgeId, revision: base.revision, adopted: true, reason: '合成验收' }],
  });
  assert.equal(runtime.citeForDecision({
    runId: 'run-a08-old', decisionPointId: POINT.id, knowledgeId: base.knowledgeId, revision: base.revision,
  }).ok, true);
  const revoked = runtime.revokeEntry({ knowledgeId: base.knowledgeId, revision: base.revision, reason: 'A08_TEST', code: 'MANUAL' });
  assert.equal(revoked.changed, true);
  const citeAfter = runtime.citeForDecision({
    runId: 'run-a08-old', decisionPointId: POINT.id, knowledgeId: base.knowledgeId, revision: base.revision,
  });
  assert.equal(citeAfter.ok, false);
  assert.equal(citeAfter.code, 'UNIFIED_ENTRY_INVALIDATED');
  assert.ok(runtime.checkChanges('run-a08-old', { force: true }).changes.some((c) => c.kind === 'REVOKED' && c.knowledgeId === base.knowledgeId));

  // 到期条目实时否决；重新发布不复活已撤回条目。
  ingest(runtime, { knowledgeId: 'uk.a08.expired', validity: { validUntil: '2020-01-01T00:00:00.000Z' } });
  runtime.publishRelease();
  runtime.bindTask({ runId: 'run-a08-final', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  start(runtime, 'run-a08-final');
  const finalGot = runtime.retrieve({ runId: 'run-a08-final', decisionPointId: POINT.id, queryIntent: '访视窗 锚点 窗口', targetEdc: 'rave' });
  assert.deepEqual(ids(finalGot), [added.knowledgeId], '重新发布后失效条目不复活，到期条目不注入');
  assert.equal(finalGot.usage.hits.some((hit) => hit.knowledgeId === 'uk.a08.expired'), false);
  assert.equal(finalGot.usage.referenceOnly.some((hit) => hit.knowledgeId === 'uk.a08.expired'), false);
  assert.equal(finalGot.usage.hits.some((hit) => hit.knowledgeId === base.knowledgeId), false);
});

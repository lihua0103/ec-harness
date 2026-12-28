// 统一知识库 P1 统一核心验收（AC-19/21/22/28/31 + D-02/D-05/D-06）：
// 作用域隔离、风险分层、反馈按原因分流、有效期实时否决、中文 2-gram 词法召回、截断不记零命中、镜像 best-effort。
// 全部为合成数据，经隔离 PostgreSQL 运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KnowledgeService,
  applyRiskTier,
  initialRiskTier,
  tokenizeKnowledgeQuery,
} from '../lib/index.js';

const tenant = { orgId: 'org-uk-p1', region: 'cn' };
const openService = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'uk-p1-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  t.after(() => { try { service.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true }); });
  return service;
};
const runtimeFor = (service, options = {}) => service.unifiedRuntime({ tenant, ...options });

const REQUIRED_POINT = {
  id: 'dvp.produce.check-logic-design', scenario: 'dvp.produce', stage: '检查逻辑设计',
  retrievalRequirement: 'REQUIRED', topics: ['check-trigger-conditions'], failurePolicy: 'DRAFT_FOR_HUMAN',
};
const CROSS_TOPIC_POINT = {
  id: 'dvp.produce.cross-topic', scenario: 'dvp.produce', stage: '跨主题验证',
  retrievalRequirement: 'REQUIRED', topics: ['check-cases-and-boundaries'], failurePolicy: 'DRAFT_FOR_HUMAN',
};
const cleanExperience = (overrides = {}) => ({
  trigger: 'ZERO_HIT',
  originPluginId: 'dm-dvp',
  knowledgeType: 'METHOD',
  scopeCategory: 'GENERAL',
  topics: ['check-trigger-conditions'],
  applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] },
  fiveElements: {
    conclusion: '必填字段在确认值为空时应触发质疑并交由人工复核',
    reason: '保证关键字段完整可追溯',
    method: '按字段定义动态生成质疑逻辑并在交付前核对覆盖',
    applicability: ['字段可空性由方案参数配置时'],
    counterexample: ['不适用于派生字段的计算校验'],
  },
  source: { type: 'AUTO_INGEST', pointer: 'task:run-p1#dp-1', registeredBy: 'harness' },
  ...overrides,
});
const ingestOne = (runtime, overrides = {}) => {
  const result = runtime.ingestExperience(cleanExperience(overrides));
  assert.equal(result.status, 'INGESTED', JSON.stringify(result));
  return result.entry;
};
const startPoint = (runtime, runId, point = REQUIRED_POINT) => runtime.startDecisionPoint({
  runId, pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: point.id, declaration: point,
});
const hitIds = (outcome) => outcome.usage.hits.map((hit) => hit.knowledgeId).sort();

test('AC-19 作用域隔离：项目条目仅授权项目可见；shared 全可见；请求只能收窄不能扩大', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const projectEntry = ingestOne(runtime, { knowledgeId: 'uk.project.a', scope: 'project', projectId: 'proj-a' });
  assert.equal(projectEntry.scope, 'project');
  assert.equal(projectEntry.projectId, 'proj-a');
  assert.throws(
    () => runtime.ingestExperience(cleanExperience({ knowledgeId: 'uk.project.none', scope: 'project' })),
    /UNIFIED_SCOPE_PROJECT_REQUIRED/,
  );
  const sharedEntry = ingestOne(runtime, { knowledgeId: 'uk.shared.item' });
  assert.equal(sharedEntry.scope, 'shared');

  // 未授权任何项目：只能看到 shared。
  runtime.bindTask({ runId: 'run-scope-none', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  startPoint(runtime, 'run-scope-none');
  const none = runtime.retrieve({ runId: 'run-scope-none', decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑' });
  assert.deepEqual(hitIds(none), ['uk.shared.item']);
  assert.equal(none.usage.hits.every((hit) => hit.scope === 'shared'), true);

  // 授权 proj-a：shared + proj-a。
  runtime.bindTask({ runId: 'run-scope-a', pluginId: 'dm-dvp', scenario: 'dvp.produce', authorizedProjectIds: ['proj-a'] });
  startPoint(runtime, 'run-scope-a');
  const granted = runtime.retrieve({ runId: 'run-scope-a', decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑' });
  assert.deepEqual(hitIds(granted), ['uk.project.a', 'uk.shared.item']);
  const projectHit = granted.usage.hits.find((hit) => hit.knowledgeId === 'uk.project.a');
  assert.equal(projectHit.scope, 'project');
  assert.equal(projectHit.projectId, 'proj-a');

  // 授权 proj-b（跨项目负测）：看不到 proj-a 条目。
  runtime.bindTask({ runId: 'run-scope-b', pluginId: 'dm-dvp', scenario: 'dvp.produce', authorizedProjectIds: ['proj-b'] });
  startPoint(runtime, 'run-scope-b');
  const other = runtime.retrieve({ runId: 'run-scope-b', decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑' });
  assert.deepEqual(hitIds(other), ['uk.shared.item']);

  // 任务授权 proj-a，请求另传 proj-b：交集为空，只能收窄到 shared。
  runtime.bindTask({ runId: 'run-scope-narrow', pluginId: 'dm-dvp', scenario: 'dvp.produce', authorizedProjectIds: ['proj-a'] });
  startPoint(runtime, 'run-scope-narrow');
  const narrowed = runtime.retrieve({
    runId: 'run-scope-narrow', decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', authorizedProjectIds: ['proj-b'],
  });
  assert.deepEqual(hitIds(narrowed), ['uk.shared.item']);
  // 请求试图扩大到 proj-b 也不能越过任务授权上限。
  runtime.bindTask({ runId: 'run-scope-narrow2', pluginId: 'dm-dvp', scenario: 'dvp.produce', authorizedProjectIds: ['proj-a'] });
  startPoint(runtime, 'run-scope-narrow2');
  const noExpand = runtime.retrieve({
    runId: 'run-scope-narrow2', decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', authorizedProjectIds: ['proj-a', 'proj-b'],
  });
  assert.deepEqual(hitIds(noExpand), ['uk.project.a', 'uk.shared.item']);
  assert.equal(noExpand.usage.hits.some((hit) => hit.projectId === 'proj-b'), false);
});

test('D-06/AC-21 风险分层：缺省 CLINICAL_JUDGMENT，模型/自动不能降档，validator 通过可降 LOW', (t) => {
  assert.equal(initialRiskTier(undefined), 'CLINICAL_JUDGMENT');
  assert.equal(initialRiskTier('LOW'), 'CLINICAL_JUDGMENT', '调用方自报 LOW 不被自动采纳');
  assert.equal(initialRiskTier('HIGH'), 'HIGH');
  assert.equal(applyRiskTier('CLINICAL_JUDGMENT', { next: 'LOW', channel: 'model' }), 'CLINICAL_JUDGMENT');
  assert.equal(applyRiskTier('CLINICAL_JUDGMENT', { next: 'LOW', channel: 'auto' }), 'CLINICAL_JUDGMENT');
  assert.equal(applyRiskTier('CLINICAL_JUDGMENT', { next: 'LOW', channel: 'operator' }), 'CLINICAL_JUDGMENT');
  assert.equal(applyRiskTier('CLINICAL_JUDGMENT', { next: 'LOW', channel: 'operator', basis: '纯格式规则' }), 'LOW');
  assert.equal(applyRiskTier('LOW', { next: 'HIGH', channel: 'model' }), 'HIGH', '升级总允许');

  const service = openService(t);
  const runtime = runtimeFor(service);
  const defaultEntry = ingestOne(runtime, { knowledgeId: 'uk.risk.default' });
  assert.equal(defaultEntry.riskTier, 'CLINICAL_JUDGMENT');
  const highEntry = ingestOne(runtime, { knowledgeId: 'uk.risk.high', riskTier: 'HIGH' });
  assert.equal(highEntry.riskTier, 'HIGH');
  const lowAttempt = ingestOne(runtime, { knowledgeId: 'uk.risk.low', riskTier: 'LOW' });
  assert.equal(lowAttempt.riskTier, 'CLINICAL_JUDGMENT');

  runtime.bindTask({ runId: 'run-risk', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  startPoint(runtime, 'run-risk');
  const got = runtime.retrieve({ runId: 'run-risk', decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑' });
  const highRef = got.usage.referenceOnly.find((hit) => hit.knowledgeId === 'uk.risk.high');
  assert.ok(highRef, '高风险未确认结论只能作为待核实参考，不得作为可注入结论');
  assert.equal(highRef.referenceReason, 'HIGH_RISK_UNCONFIRMED');
  assert.equal(highRef.riskTier, 'HIGH');
  assert.ok(highRef.annotations.includes('高风险结论尚无当前批准依据，待专业责任人确认'));
  assert.equal(got.usage.hits.find((hit) => hit.knowledgeId === 'uk.risk.high'), undefined);
  assert.equal(got.usage.hits.find((hit) => hit.knowledgeId === 'uk.risk.default').riskTier, 'CLINICAL_JUDGMENT');

  // validator 三组用例全通过 → 风险降为 LOW（仅验证通道）。
  const passed = runtime.applyValidationResult({
    knowledgeId: 'uk.risk.default', revision: 1, suiteId: 'suite-p1', suiteVersion: '1',
    cases: [
      { id: 'p', group: 'positive', passed: true },
      { id: 'n', group: 'negative', passed: true },
      { id: 'b', group: 'boundary', passed: true },
    ],
    exitCode: 0, exitEvidence: 'exit:0', actor: { actorId: 'svc', kind: 'service' },
  });
  assert.equal(passed.outcome, 'PASSED');
  assert.equal(runtime.getEntry('uk.risk.default', 1).riskTier, 'LOW');
  assert.equal(runtime.getEntry('uk.risk.default', 1).confirmationState, 'VERIFIED');
});

test('AC-21 反馈按原因分流：NOT_APPLICABLE 三次不撤回仍可召回；DISPROVEN 单次确证即停用', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const entry = ingestOne(runtime, { knowledgeId: 'uk.feedback.item' });
  for (let i = 0; i < 3; i += 1) {
    const corrected = runtime.recordUserCorrection({
      knowledgeId: entry.knowledgeId, revision: entry.revision, runId: 'run-fb', detail: '本次条件不适用', reason: 'NOT_APPLICABLE',
    });
    assert.equal(corrected.reason, 'NOT_APPLICABLE');
    assert.equal(corrected.revoked, false, '不适用只记录分支，不按次数全局撤回');
    assert.equal(corrected.corrections, i + 1);
  }
  assert.equal(runtime.getEntry(entry.knowledgeId, entry.revision).status, 'ACTIVE');
  assert.throws(
    () => runtime.recordUserCorrection({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'NOT_A_REASON' }),
    /UNIFIED_FEEDBACK_REASON_INVALID/,
  );
  const runAfter = 'run-fb-after';
  runtime.bindTask({ runId: runAfter, pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  startPoint(runtime, runAfter);
  const still = runtime.retrieve({ runId: runAfter, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑' });
  assert.equal(still.usage.hits.some((hit) => hit.knowledgeId === entry.knowledgeId), true, '未撤回条目仍可召回');

  // 其余原因同样只记录：CONDITION_DIFFERENT / INSUFFICIENT_EVIDENCE / CONTRADICTION_SAME_CONDITION。
  for (const reason of ['CONDITION_DIFFERENT', 'INSUFFICIENT_EVIDENCE', 'CONTRADICTION_SAME_CONDITION']) {
    const outcome = runtime.recordUserCorrection({ knowledgeId: entry.knowledgeId, revision: entry.revision, runId: runAfter, reason });
    assert.equal(outcome.revoked, false);
    assert.equal(outcome.reason, reason);
  }
  const feedback = runtime.store.listFeedback(entry.knowledgeId, entry.revision, tenant);
  assert.deepEqual(
    feedback.map((item) => item.reason).sort(),
    ['CONDITION_DIFFERENT', 'CONTRADICTION_SAME_CONDITION', 'INSUFFICIENT_EVIDENCE', 'NOT_APPLICABLE', 'NOT_APPLICABLE', 'NOT_APPLICABLE'],
  );
  // 已证伪：单次确证严重错误立即停用。
  const disproven = runtime.recordUserCorrection({
    knowledgeId: entry.knowledgeId, revision: entry.revision, runId: runAfter, reason: 'DISPROVEN', detail: '复核证伪',
  });
  assert.equal(disproven.revoked, true);
  assert.equal(runtime.getEntry(entry.knowledgeId, entry.revision).status, 'REVOKED');
});

test('AC-22 有效期：到期条目实时否决（不注入也不作参考）；非法有效期拒绝写入', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  assert.throws(
    () => runtime.ingestExperience(cleanExperience({
      knowledgeId: 'uk.validity.bad', validity: { validFrom: '2027-01-01T00:00:00.000Z', validUntil: '2026-01-01T00:00:00.000Z' },
    })),
    /UNIFIED_VALIDITY_INVALID/,
  );
  assert.throws(
    () => runtime.ingestExperience(cleanExperience({ knowledgeId: 'uk.validity.bad2', validity: { validUntil: 'not-a-date' } })),
    /UNIFIED_VALIDITY_INVALID/,
  );
  const expired = ingestOne(runtime, {
    knowledgeId: 'uk.validity.expired', validity: { validUntil: '2020-01-01T00:00:00.000Z' },
  });
  assert.equal(expired.validity.validUntil, '2020-01-01T00:00:00.000Z');
  const future = ingestOne(runtime, {
    knowledgeId: 'uk.validity.future', validity: { validFrom: '2020-01-01T00:00:00.000Z', validUntil: '2099-01-01T00:00:00.000Z' },
  });
  assert.ok(future.validity.validFrom);

  runtime.bindTask({ runId: 'run-validity', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  startPoint(runtime, 'run-validity');
  const got = runtime.retrieve({ runId: 'run-validity', decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑' });
  assert.deepEqual(hitIds(got), ['uk.validity.future']);
  assert.equal(got.usage.hits.some((hit) => hit.knowledgeId === 'uk.validity.expired'), false);
  assert.equal(got.usage.referenceOnly.some((hit) => hit.knowledgeId === 'uk.validity.expired'), false);
  assert.equal(got.usage.hits[0].validity.validUntil, '2099-01-01T00:00:00.000Z');
});

test('D-05/AC-28 主题非硬边界 + 中文 2-gram 词法召回：不同主题决策点也能召回', (t) => {
  const tokens = tokenizeKnowledgeQuery('必填字段 质疑逻辑');
  assert.ok(tokens.includes('必填') && tokens.includes('字段'), '中文按 2-gram 切分');
  const service = openService(t);
  const runtime = runtimeFor(service);
  const entry = ingestOne(runtime, { knowledgeId: 'uk.lexical.item' });
  runtime.bindTask({ runId: 'run-cross-topic', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  startPoint(runtime, 'run-cross-topic', CROSS_TOPIC_POINT);
  const got = runtime.retrieve({ runId: 'run-cross-topic', decisionPointId: CROSS_TOPIC_POINT.id, queryIntent: '必填字段 质疑逻辑' });
  assert.equal(got.usage.hits.length, 1, '主题不同但正文命中中文词元，应召回而非零命中');
  assert.equal(got.usage.hits[0].knowledgeId, entry.knowledgeId);
  assert.equal(got.usage.hits[0].topics.includes('check-trigger-conditions'), true);
  assert.equal(got.zeroHit, false);
});

test('AC-31 候选超过上限：截断标记置位且不得记为零命中；D04 统一写入不镜像旧库', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const now = new Date().toISOString();
  const base = {
    orgId: tenant.orgId, region: tenant.region, originPluginId: 'dm-dvp', knowledgeType: 'METHOD',
    scopeCategory: 'GENERAL', scope: 'shared', riskTier: 'CLINICAL_JUDGMENT',
    topics: ['check-trigger-conditions'], applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] },
    applicabilityDeclared: true,
    content: cleanExperience().fiveElements,
    source: { type: 'LEGACY_MIGRATION', pointer: 'bulk', registeredBy: 'test', registeredAt: now },
    trigger: 'LEGACY_MIGRATION', confirmationState: 'UNVERIFIED', confirmationDetail: {}, status: 'ACTIVE',
    conflictWith: [], contentDigest: '0'.repeat(64), createdAt: now, updatedAt: now,
  };
  for (let i = 0; i < 501; i += 1) {
    runtime.store.insertEntry({ ...base, knowledgeId: `uk.bulk.${String(i).padStart(3, '0')}`, revision: 1 });
  }
  runtime.publishRelease();
  runtime.bindTask({ runId: 'run-truncated', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  startPoint(runtime, 'run-truncated');
  const got = runtime.retrieve({ runId: 'run-truncated', decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑' });
  assert.equal(got.truncated, true, '候选超过上限应置截断标记');
  assert.ok(got.annotations.some((item) => item.includes('检索结果已截断')));
  assert.equal(got.zeroHit, false, '截断不得记为零命中');
  assert.equal(got.usage.zeroHit, false);
  assert.ok(got.usage.hits.length >= 500, `截断后仍应返回上限内候选，实际 ${got.usage.hits.length}`);

  // D04 反向回归：旧镜像入口已删除；统一写入不向旧 knowledge_revisions 写任何行。
  const store = runtime.store;
  assert.equal(typeof store.mirrorBestEffort, 'undefined', 'mirrorBestEffort 必须已删除');
  assert.equal(typeof store.mirrorFailureCount, 'undefined', 'mirrorFailureCount 必须已删除');
  const entry = store.insertEntry({
    ...base, revision: 1, trigger: 'AUTO_INGEST',
    source: { type: 'AUTO_INGEST', pointer: 'no-mirror-test', registeredBy: 'test', registeredAt: now },
    knowledgeId: 'uk.no.mirror',
  });
  assert.equal(entry.knowledgeId, 'uk.no.mirror');
  assert.equal(store.getEntry('uk.no.mirror', 1).status, 'ACTIVE');
  const legacyRows = store.conn.query('SELECT 1 AS present FROM knowledge_revisions WHERE id=?', ['uk.no.mirror']);
  assert.equal(legacyRows.length, 0, '统一写入不得镜像到旧库');
});

// 统一知识库 M3/M5 合成验收（V2.1 实施计划 §4 A05–A10、§4.3–4.5）：
// A05 别名/非计划访视/锚点缺失/窗口边界例外与缺依据待核实；A06 无经验但业务证据完整 vs 已检索但依据缺失只出草稿；
// A07 截断明示不记零命中；A09 旧库断开/故障无旧调用；A10 术语改变/低频分支/岗位镜头不丢关键分支与反例；
// 另覆盖 D04 插件统一适配（DVP/Listing 同一授权与同一快照引用）、RoleLens/Practice Brief、有效期/再验证/
// 补盲队列/去项目化泛化 Job。全部为合成数据，经隔离 PostgreSQL 运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KnowledgeService,
  buildPracticeBrief,
  createPracticeBriefCache,
  evaluateArtifactDelivery,
  parseArtifactSpec,
  resolveUnifiedTopic,
  UnifiedPluginAdapterError,
  searchUnifiedForPlugin,
} from '../lib/index.js';

const tenant = { orgId: 'org-uk-m3', region: 'cn' };
const openService = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'uk-m3-'));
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
  source: { type: 'AUTO_INGEST', pointer: 'task:run-m3#dp-1', registeredBy: 'harness' },
  ...overrides,
});
const ingest = (runtime, overrides = {}) => {
  const result = runtime.ingestExperience(experience(overrides));
  assert.equal(result.status, 'INGESTED', JSON.stringify(result));
  return result.entry;
};
const start = (runtime, runId, point = POINT) => runtime.startDecisionPoint({
  runId, pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: point.id, declaration: point,
});
const passedOutcome = (entry) => ({
  knowledgeId: entry.knowledgeId, revision: entry.revision, suiteId: 'suite-m3', suiteVersion: '1',
  cases: [
    { id: 'p', group: 'positive', passed: true },
    { id: 'n', group: 'negative', passed: true },
    { id: 'b', group: 'boundary', passed: true },
  ],
  exitCode: 0, exitEvidence: 'exit:0', actor: { actorId: 'svc:validator', kind: 'service' },
});
const verifyEntry = (runtime, entry) => {
  const result = runtime.applyValidationResult(passedOutcome(entry));
  assert.equal(result.outcome, 'PASSED', JSON.stringify(result));
  assert.equal(runtime.getEntry(entry.knowledgeId, entry.revision).confirmationState, 'VERIFIED');
};

test('A05 换用别名、非计划访视、锚点缺失与窗口边界：找回例外；缺依据时只作待核实参考', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  // 主题别名：manifest 主题 'boundary' 与规范主题 'check-cases-and-boundaries' 等价。
  assert.equal(resolveUnifiedTopic('boundary', 'dm-dvp'), 'check-cases-and-boundaries');
  assert.equal(resolveUnifiedTopic('check-cases-and-boundaries', 'dm-dvp'), 'check-cases-and-boundaries');
  assert.equal(resolveUnifiedTopic('cases', 'dm-dvp'), 'check-cases-and-boundaries');

  ingest(runtime, {
    knowledgeId: 'uk.a05.exceptions',
    topics: ['boundary'],
    fiveElements: {
      conclusion: '访视窗核查必须区分计划访视、非计划访视与窗口边界，锚点缺失时列为待核实',
      reason: '非计划访视另有规定，窗口边界日与锚点来源不能套用默认规则',
      method: '先判访视类型；非计划访视按方案例外处置；边界日按包含边界判定；锚点缺失时输出待核实问题，不自动发出超窗质疑',
      applicability: ['方案声明了访视窗口与非计划访视规则时'],
      counterexample: ['方案未声明锚点时不得继承其他方案锚点，也不得直接判定超窗'],
    },
  });
  // 未声明适用条件的方法：只作参考（待核实），不进入可注入命中。
  ingest(runtime, {
    knowledgeId: 'uk.a05.undeclared',
    applicability: {},
    fiveElements: {
      conclusion: '锚点缺失时先向业务确认，不自动发出质疑',
      reason: '缺少方案依据时只能提示核实',
      method: '列出待核实问题',
      applicability: ['依据齐备时'],
      counterexample: ['不得把缺少锚点的行直接判为超窗'],
    },
  });
  runtime.bindTask({ runId: 'run-a05', pluginId: 'dm-dvp', scenario: 'dvp.produce', targetEdc: 'rave' });
  const point = { ...POINT, topics: ['cases'] };
  runtime.startDecisionPoint({
    runId: 'run-a05', pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: point.id, declaration: point,
  });
  const got = runtime.retrieve({
    runId: 'run-a05', decisionPointId: point.id,
    queryIntent: '非计划访视 窗口 边界 锚点缺失 待核实', targetEdc: 'rave',
  });
  assert.equal(got.usage.hits.some((hit) => hit.knowledgeId === 'uk.a05.exceptions'), true, '别名主题下仍能找回例外经验');
  assert.equal(got.usage.referenceOnly.some((hit) => hit.knowledgeId === 'uk.a05.undeclared'), true, '缺依据只作待核实参考');
  assert.match(got.usage.referenceOnly.find((hit) => hit.knowledgeId === 'uk.a05.undeclared').referenceReason, /APPLICABILITY_UNDECLARED/);
  const hit = got.usage.hits.find((item) => item.knowledgeId === 'uk.a05.exceptions');
  assert.ok(hit.content.method.includes('非计划访视') && hit.content.method.includes('边界日') && hit.content.method.includes('锚点缺失'));
  assert.ok(hit.content.counterexample.some((item) => item.includes('不得直接判定超窗')), '反例分支保留');
});

test('A06 无经验但业务证据完整可通过业务校验；已检索但必要依据缺失只可生成草稿', (t) => {
  const spec = parseArtifactSpec({
    specId: 'synthetic.dvp.delivery',
    version: '1.0.0',
    requirements: [
      { id: 'rule-table', description: '规则页清单', key: true, kind: 'content' },
      { id: 'visit-matrix', description: '访视矩阵', required: true, kind: 'content' },
      { id: 'counterexample-notes', description: '反例说明', required: false },
    ],
    validatorRefs: [{ id: 'deterministic.rule-coverage', version: '1', kind: 'deterministic' }],
  });
  const service = openService(t);
  const runtime = runtimeFor(service);
  const emptyPoint = { ...POINT, id: 'dvp.produce.empty-check', topics: ['protocol-rule-extraction'] };
  runtime.bindTask({ runId: 'run-a06', pluginId: 'dm-dvp', scenario: 'dvp.produce', targetEdc: 'rave' });
  start(runtime, 'run-a06', emptyPoint);
  const zero = runtime.retrieve({
    runId: 'run-a06', decisionPointId: emptyPoint.id, queryIntent: '不存在的合成主题词', targetEdc: 'rave',
  });
  assert.equal(zero.zeroHit, true, '无经验时检索零命中是合法事实');
  assert.equal(zero.degraded, false);
  // 业务证据完整 + 校验器通过：即使知识零命中也可通过业务校验。
  const qualified = evaluateArtifactDelivery(spec, {
    artifact: { presentRequirements: ['rule-table', 'visit-matrix'] },
    validatorResults: [{ id: 'deterministic.rule-coverage', version: '1', passed: true }],
    businessEvidenceComplete: true,
  });
  assert.equal(qualified.status, 'QUALIFIED');
  assert.equal(qualified.releaseAllowed, true);
  assert.deepEqual(qualified.missingKeyRequirements, []);

  // 反向：已检索到知识，但关键要求缺失/业务证据不完整 → 只可草稿。
  ingest(runtime, { knowledgeId: 'uk.a06.method', topics: ['protocol-rule-extraction'] });
  runtime.bindTask({ runId: 'run-a06b', pluginId: 'dm-dvp', scenario: 'dvp.produce', targetEdc: 'rave' });
  start(runtime, 'run-a06b', emptyPoint);
  const found = runtime.retrieve({
    runId: 'run-a06b', decisionPointId: emptyPoint.id, queryIntent: '访视窗 锚点 窗口', targetEdc: 'rave',
  });
  assert.ok(found.usage.hits.length > 0, '知识检索命中');
  const missingKey = evaluateArtifactDelivery(spec, {
    artifact: { presentRequirements: ['visit-matrix'] },
    validatorResults: [{ id: 'deterministic.rule-coverage', version: '1', passed: true }],
    businessEvidenceComplete: true,
  });
  assert.equal(missingKey.status, 'DRAFT_ONLY', '关键要求缺失即使检索成功也只可生成草稿');
  assert.deepEqual(missingKey.missingKeyRequirements, ['rule-table']);
  assert.equal(missingKey.releaseAllowed, false);
  const missingEvidence = evaluateArtifactDelivery(spec, {
    artifact: { presentRequirements: ['rule-table', 'visit-matrix'] },
    validatorResults: [{ id: 'deterministic.rule-coverage', version: '1', passed: true }],
    businessEvidenceComplete: false,
  });
  assert.equal(missingEvidence.status, 'DRAFT_ONLY', '业务证据不完整只可草稿');
  assert.ok(missingEvidence.reasons.some((reason) => reason.includes('业务证据不完整')));
  const validatorFailed = evaluateArtifactDelivery(spec, {
    artifact: { presentRequirements: ['rule-table', 'visit-matrix'] },
    validatorResults: [{ id: 'deterministic.rule-coverage', version: '1', passed: false }],
    businessEvidenceComplete: true,
  });
  assert.equal(validatorFailed.status, 'DRAFT_ONLY');
  assert.ok(validatorFailed.failedValidators.includes('deterministic.rule-coverage'));
  assert.throws(() => parseArtifactSpec({ specId: 'x', version: '1', requirements: [], validatorRefs: [] }), /ARTIFACT_SPEC_INVALID/);
});

test('A07 关键候选超过截断上限：明示未覆盖且不记零命中，可补查/转复核', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const now = new Date().toISOString();
  const base = {
    orgId: tenant.orgId, region: tenant.region, originPluginId: 'dm-dvp', knowledgeType: 'METHOD',
    scopeCategory: 'GENERAL', scope: 'shared', riskTier: 'CLINICAL_JUDGMENT',
    topics: ['check-trigger-conditions'], applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] },
    applicabilityDeclared: true,
    content: experience().fiveElements,
    source: { type: 'LEGACY_MIGRATION', pointer: 'bulk-a07', registeredBy: 'test', registeredAt: now },
    trigger: 'LEGACY_MIGRATION', confirmationState: 'UNVERIFIED', confirmationDetail: {}, status: 'ACTIVE',
    conflictWith: [], contentDigest: '0'.repeat(64), createdAt: now, updatedAt: now,
  };
  for (let i = 0; i < 501; i += 1) {
    runtime.store.insertEntry({ ...base, knowledgeId: `uk.a07.bulk.${String(i).padStart(3, '0')}`, revision: 1 });
  }
  runtime.publishRelease();
  runtime.bindTask({ runId: 'run-a07', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  start(runtime, 'run-a07');
  const got = runtime.retrieve({ runId: 'run-a07', decisionPointId: POINT.id, queryIntent: '访视窗 锚点 窗口' });
  assert.equal(got.truncated, true, '超过上限必须明示截断');
  assert.equal(got.zeroHit, false, '截断不得记为零命中');
  assert.equal(got.usage.model.facts.truncated, true);
  assert.ok(got.annotations.some((item) => item.includes('已截断')), '截断标注必须可读');
});

test('A09 旧库断开/检索增强故障：统一词法可用、显式降级，无旧库调用', (t) => {
  const service = openService(t);
  const runtime = service.sharedUnifiedRuntime(tenant);
  const entry = ingest(runtime, { knowledgeId: 'uk.a09.lexical' });
  runtime.publishRelease();
  runtime.bindTask({ runId: 'run-a09', pluginId: 'dm-dvp', scenario: 'dvp.produce', authorizedProjectIds: ['P-a09'] });
  // 旧库断开：清空旧库行并让旧检索入口抛错，证明适配层不调用旧库。
  runtime.store.conn.execute('DELETE FROM knowledge_revisions');
  service.searchPinnedForRun = () => { throw new Error('LEGACY_SEARCH_CALLED'); };
  const page = service.unifiedPluginSearch(
    { pluginId: 'dm-dvp', projectId: 'P-a09', orgId: tenant.orgId, region: tenant.region },
    'run-a09',
    { topics: ['check-trigger-conditions'], limit: 10 },
  );
  assert.equal(page.adapter, 'unified');
  assert.ok(page.items.some((item) => item.knowledgeId === entry.knowledgeId), '断开旧库后统一词法检索仍可用');
  // 检索增强（可选）故障：既有 availability 降级显式记录“知识不可用”，不伪装零命中。
  const degradedRuntime = runtimeFor(service, { availability: () => false });
  degradedRuntime.bindTask({ runId: 'run-a09-degraded', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  start(degradedRuntime, 'run-a09-degraded');
  const degraded = degradedRuntime.retrieve({ runId: 'run-a09-degraded', decisionPointId: POINT.id, queryIntent: '访视窗 锚点' });
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.zeroHit, false, '故障不得伪装零命中');
  assert.ok(degraded.annotations.includes('知识不可用'));
});

test('A10 术语改变与低频/少见面：适用关系与排除理由分别核对，岗位镜头不硬过滤、不丢反例', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  ingest(runtime, {
    knowledgeId: 'uk.a10.regimen-adjust',
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'], businessRoles: ['clinical.dm-programmer'] },
    fiveElements: {
      conclusion: '给药调整核查须同时关联安全性事件、实验室指标与随访记录',
      reason: '剂量调整的临床依据分散在安全性与实验室数据，随访决定后续处理',
      method: '先识别剂量调整记录；关联同期安全性事件与实验室结果；核对随访是否记录调整后处置；少见情形（盲态下剂量调整）单独保留分支',
      applicability: ['方案允许剂量调整且存在安全性/实验室关联数据时'],
      counterexample: ['不得仅凭实验室异常判定为剂量调整；盲态下不得依据未揭盲信息推定剂量'],
    },
  });
  ingest(runtime, {
    knowledgeId: 'uk.a10.stats-branch',
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'], businessRoles: ['clinical.stats'] },
    fiveElements: {
      conclusion: '剂次调整后的暴露计算按随机化分组分别统计',
      reason: '统计口径以随机化分组为准',
      method: '按分组计算实际暴露',
      applicability: ['统计汇总时'],
      counterexample: ['不得把随机化前给药计入方案剂量'],
    },
  });
  runtime.bindTask({ runId: 'run-a10', pluginId: 'dm-dvp', scenario: 'dvp.produce', targetEdc: 'rave' });
  start(runtime, 'run-a10');
  const got = runtime.retrieve({
    runId: 'run-a10', decisionPointId: POINT.id,
    queryIntent: '剂量 调整 安全性 实验室 随访 盲态', targetEdc: 'rave',
    caller: { actorId: 'model', principalKind: 'agent', businessRole: 'clinical.dm-programmer' },
  });
  assert.ok(got.usage.hits.some((hit) => hit.knowledgeId === 'uk.a10.regimen-adjust'), '不同术语下关键分支仍被召回');
  assert.ok(got.usage.hits.some((hit) => hit.knowledgeId === 'uk.a10.stats-branch'), '其他岗位条目仍可见（岗位只加权不硬过滤）');
  const main = got.usage.hits.find((hit) => hit.knowledgeId === 'uk.a10.regimen-adjust');
  assert.ok(main.content.counterexample.some((item) => item.includes('盲态下不得依据未揭盲信息推定剂量')), '少见反例分支不因低频被丢弃');
  assert.ok(main.annotations.some((item) => item.includes('岗位镜头匹配')), '本岗位条目获得镜头加权标注');
  assert.ok(main.score > got.usage.hits.find((hit) => hit.knowledgeId === 'uk.a10.stats-branch').score, '岗位匹配条目排序靠前');
});

test('D04 DVP/Listing 统一适配：同一授权与同一快照引用，项目隔离，撤回实时生效，无旧库回退', (t) => {
  const service = openService(t);
  const runtime = service.sharedUnifiedRuntime(tenant);
  const dvpEntry = ingest(runtime, { knowledgeId: 'uk.adapter.dvp.method', topics: ['check-trigger-conditions'] });
  const listingEntry = ingest(runtime, {
    knowledgeId: 'uk.adapter.listing.method',
    originPluginId: 'dm-listing',
    topics: ['manual'],
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['listing.produce'] },
    fiveElements: {
      conclusion: 'Manual Listing 行筛选逻辑按当前需求逐条追溯',
      reason: '行条件与输出列分别解释',
      method: '按当前 spec 解释范围、行逻辑与输出列',
      applicability: ['Manual/Medical 批次交付时'],
      counterexample: ['不得照抄旧项目 Subject/Visit 列'],
    },
  });
  const projectEntry = ingest(runtime, {
    knowledgeId: 'uk.adapter.project.only',
    scope: 'project', projectId: 'P-1', topics: ['check-trigger-conditions'],
  });
  const otherProject = ingest(runtime, {
    knowledgeId: 'uk.adapter.project.other',
    scope: 'project', projectId: 'P-2', topics: ['check-trigger-conditions'],
  });
  runtime.publishRelease();
  runtime.bindTask({ runId: 'run-dvp', pluginId: 'dm-dvp', scenario: 'dvp.produce', authorizedProjectIds: ['P-1'] });
  runtime.bindTask({ runId: 'run-listing', pluginId: 'dm-listing', scenario: 'listing.produce', authorizedProjectIds: ['P-1'] });
  // 旧检索入口一旦被调用即失败：适配层不得回退旧库/活库。
  service.searchPinnedForRun = () => { throw new Error('LEGACY_SEARCH_CALLED'); };
  const dvpPage = service.unifiedPluginSearch(
    { pluginId: 'dm-dvp', projectId: 'P-1', orgId: tenant.orgId, region: tenant.region },
    'run-dvp',
    { topics: ['check-trigger-conditions'], limit: 100 },
  );
  const listingPage = service.unifiedPluginSearch(
    { pluginId: 'dm-listing', projectId: 'P-1', orgId: tenant.orgId, region: tenant.region },
    'run-listing',
    { topics: ['manual'], limit: 100 },
  );
  assert.equal(dvpPage.source, 'unified');
  assert.equal(listingPage.source, 'unified');
  assert.equal(dvpPage.searchMode, 'UNIFIED_SNAPSHOT');
  assert.equal(dvpPage.releaseVersion, listingPage.releaseVersion, '两插件读到同一发布版本');
  assert.equal(dvpPage.snapshotDigest, listingPage.snapshotDigest, '同一授权与发布下快照引用一致');
  assert.ok(dvpPage.items.some((item) => item.knowledgeId === dvpEntry.knowledgeId));
  assert.ok(listingPage.items.some((item) => item.knowledgeId === listingEntry.knowledgeId && item.revision === listingEntry.revision));
  assert.ok(dvpPage.items.some((item) => item.knowledgeId === projectEntry.knowledgeId), '授权项目条目可见');
  assert.equal(dvpPage.items.some((item) => item.knowledgeId === otherProject.knowledgeId), false, '未授权项目条目不可见');
  // 请求只能收窄授权项目，不得扩大。
  const narrowed = service.unifiedPluginSearch(
    { pluginId: 'dm-dvp', projectId: 'P-1', orgId: tenant.orgId, region: tenant.region },
    'run-dvp',
    { topics: ['check-trigger-conditions'], authorizedProjectIds: ['P-2'], limit: 100 },
  );
  assert.equal(narrowed.items.some((item) => item.knowledgeId === projectEntry.knowledgeId), false, '收窄授权不得看到 P-1 项目条目');
  // 撤回实时生效：同一绑定下再次检索不再返回撤回条目。
  runtime.revokeEntry({ knowledgeId: dvpEntry.knowledgeId, revision: dvpEntry.revision, reason: 'A09_REVOKE' });
  const afterRevoke = service.unifiedPluginSearch(
    { pluginId: 'dm-dvp', projectId: 'P-1', orgId: tenant.orgId, region: tenant.region },
    'run-dvp',
    { topics: ['check-trigger-conditions'], limit: 100 },
  );
  assert.equal(afterRevoke.items.some((item) => item.knowledgeId === dvpEntry.knowledgeId), false, '撤回后不再返回');
  // 未绑定任务失败关闭；插件不匹配拒绝；候选状态恒空。
  assert.throws(() => service.unifiedPluginSearch(
    { pluginId: 'dm-dvp', orgId: tenant.orgId, region: tenant.region }, 'run-missing', {},
  ), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  assert.throws(() => searchUnifiedForPlugin(runtime, { runId: 'run-dvp', pluginId: 'dm-listing' }),
    (error) => error instanceof UnifiedPluginAdapterError && error.code === 'KNOWLEDGE_BIND_PLUGIN_MISMATCH');
  assert.throws(() => searchUnifiedForPlugin(runtime, { runId: 'run-dvp', pluginId: 'dm-dvp', options: { states: ['CANDIDATE'] } }),
    (error) => error instanceof UnifiedPluginAdapterError && error.code === 'KNOWLEDGE_STATE_UNSUPPORTED');
  const direct = searchUnifiedForPlugin(runtime, { runId: 'run-dvp', pluginId: 'dm-dvp' });
  assert.ok(direct.items.every((item) => item.state === 'ACTIVE'));
});

test('RoleLens 与实践简报：按岗位/确认态/有效期合成，缓存随发布与撤回水位失效', (t) => {
  const service = openService(t);
  const now = '2026-06-01T00:00:00.000Z';
  const runtime = runtimeFor(service, { clock: () => now });
  const cache = createPracticeBriefCache();
  const roleEntry = ingest(runtime, {
    knowledgeId: 'uk.brief.role-dm',
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'], businessRoles: ['clinical.dm-programmer'] },
  });
  const sharedEntry = ingest(runtime, {
    knowledgeId: 'uk.brief.shared',
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] },
  });
  const otherRole = ingest(runtime, {
    knowledgeId: 'uk.brief.role-stats',
    applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'], businessRoles: ['clinical.stats'] },
  });
  const expired = ingest(runtime, {
    knowledgeId: 'uk.brief.expired',
    validity: { validUntil: '2026-05-01T00:00:00.000Z' },
  });
  const unconfirmed = ingest(runtime, { knowledgeId: 'uk.brief.unconfirmed' });
  for (const entry of [roleEntry, sharedEntry, otherRole, expired]) verifyEntry(runtime, entry);
  const brief = buildPracticeBrief(runtime, { roleId: 'clinical.dm-programmer', now, cache });
  const ids = brief.entries.map((entry) => entry.knowledgeId).sort();
  assert.deepEqual(ids, ['uk.brief.role-dm', 'uk.brief.shared'], '只含已确认且适用本岗位/通配条目');
  assert.ok(brief.entries.every((entry) => entry.ref === `${entry.knowledgeId}@${entry.revision}`));
  assert.ok(brief.entries[0].invalidations.length > 0, '带失效条件');
  assert.ok(brief.withheld.unconfirmed.includes('uk.brief.unconfirmed@1'));
  assert.ok(brief.withheld.expired.includes('uk.brief.expired@1'));
  assert.ok(brief.withheld.otherRole.includes('uk.brief.role-stats@1'));
  // 缓存命中（同发布/同水位/同日）；撤回后水位变化使缓存失效。
  const cachedAgain = buildPracticeBrief(runtime, { roleId: 'clinical.dm-programmer', now, cache });
  assert.equal(cachedAgain.briefId, brief.briefId);
  runtime.revokeEntry({ knowledgeId: sharedEntry.knowledgeId, revision: sharedEntry.revision, reason: 'BRIEF_REVOKE' });
  const afterRevoke = buildPracticeBrief(runtime, { roleId: 'clinical.dm-programmer', now, cache });
  assert.notEqual(afterRevoke.briefId, brief.briefId);
  assert.deepEqual(afterRevoke.entries.map((entry) => entry.knowledgeId), ['uk.brief.role-dm']);
  assert.equal(afterRevoke.revocationWatermark > brief.revocationWatermark, true);
});

test('有效期/再验证/续期：到期与负反馈进队列，未确认不得续期，确认后续期恢复可注入', (t) => {
  const service = openService(t);
  let now = '2026-06-01T00:00:00.000Z';
  const runtime = runtimeFor(service, { clock: () => now });
  const entry = ingest(runtime, {
    knowledgeId: 'uk.reval.entry',
    validity: {
      validUntil: '2026-12-01T00:00:00.000Z',
      revalidateWhen: { standardVersions: ['std-v1'], negativeFeedbackThreshold: 2 },
    },
  });
  runtime.recordUserCorrection({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'CONTRADICTION_SAME_CONDITION', detail: '合成负反馈一' });
  runtime.recordUserCorrection({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'CONTRADICTION_SAME_CONDITION', detail: '合成负反馈二' });
  let queue = runtime.revalidationQueue({ now, currentStandardVersion: 'std-v2' });
  const reasons = queue.find((item) => item.knowledgeId === entry.knowledgeId).reasons.map((item) => item.type).sort();
  assert.deepEqual(reasons, ['NEGATIVE_FEEDBACK', 'STANDARD_VERSION'], '负反馈阈值与标准版本变更触发再验证');
  // 未确认条目不得续期。
  assert.throws(() => runtime.renewValidity({
    knowledgeId: entry.knowledgeId, revision: entry.revision, validUntil: '2027-06-01T00:00:00.000Z',
    renewalBasis: 'VALIDATION', actor: { actorId: 'svc', kind: 'service' },
  }), /UNIFIED_REVALIDATION_REQUIRES_CONFIRMATION/);
  verifyEntry(runtime, entry);
  const renewed = runtime.renewValidity({
    knowledgeId: entry.knowledgeId, revision: entry.revision, validUntil: '2027-06-01T00:00:00.000Z',
    renewalBasis: 'VALIDATION', actor: { actorId: 'svc', kind: 'service' },
    revalidateWhen: { standardVersions: ['std-v2'], negativeFeedbackThreshold: 3 },
  });
  assert.equal(renewed.validity.validUntil, '2027-06-01T00:00:00.000Z');
  queue = runtime.revalidationQueue({ now, currentStandardVersion: 'std-v2' });
  assert.equal(queue.some((item) => item.knowledgeId === entry.knowledgeId), false, '续期后退出再验证队列');
  // 到期实时否决并可进队列。
  now = '2027-07-01T00:00:00.000Z';
  const expiredQueue = runtime.revalidationQueue({ now });
  assert.ok(expiredQueue.find((item) => item.knowledgeId === entry.knowledgeId).reasons.some((item) => item.type === 'EXPIRED'));
  runtime.bindTask({ runId: 'run-expired', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  start(runtime, 'run-expired');
  const got = runtime.retrieve({ runId: 'run-expired', decisionPointId: POINT.id, queryIntent: '访视窗 锚点 窗口' });
  assert.equal(got.usage.hits.some((hit) => hit.knowledgeId === entry.knowledgeId), false, '到期条目不再注入');
  assert.equal(got.usage.referenceOnly.some((hit) => hit.knowledgeId === entry.knowledgeId), false, '到期条目也不作参考');
});

test('补盲队列与去项目化泛化 Job：按后果排序、关闭需独立验证、原项目条目不变且血缘可查', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const low = runtime.reportGap({ eventId: 'evt-low', trigger: 'ZERO_HIT', consequence: 'LOW', owner: 'owner-low' });
  const critical = runtime.reportGap({ eventId: 'evt-critical', trigger: 'ZERO_HIT', consequence: 'CRITICAL', owner: 'owner-dm', attempts: 3 });
  runtime.reportGap({ eventId: 'evt-critical', trigger: 'ZERO_HIT', consequence: 'CRITICAL', owner: 'owner-dm', attempts: 3 });
  assert.equal(runtime.priorityGapQueue()[0].gapId, critical.gapId, '业务后果 CRITICAL 优先且重复出现累加');
  assert.equal(runtime.priorityGapQueue().at(-1).gapId, low.gapId);
  assert.equal(runtime.priorityGapQueue()[0].owner, 'owner-dm');
  // 关闭缺口 RESOLVED 必须关联已确认的新经验（独立样例验证通过）。
  assert.throws(() => runtime.resolveGap({
    gapId: critical.gapId, outcome: 'RESOLVED', resolution: '合成新增方法',
  }), /UNIFIED_GAP_VERIFICATION_REQUIRED/);
  const verified = ingest(runtime, { knowledgeId: 'uk.gap.verified-method' });
  verifyEntry(runtime, verified);
  const resolved = runtime.resolveGap({
    gapId: critical.gapId, outcome: 'RESOLVED', resolution: '已沉淀经验并通过验证',
    verifiedBy: { knowledgeId: verified.knowledgeId, revision: verified.revision },
  });
  assert.equal(resolved.status, 'RESOLVED');
  assert.equal(runtime.priorityGapQueue().some((item) => item.gapId === critical.gapId), false, '已关闭缺口退出队列');
  // DISMISSED（确认不适用）必须给出依据。
  assert.throws(() => runtime.resolveGap({
    gapId: low.gapId, outcome: 'DISMISSED', resolution: '   ',
  }), /UNIFIED_GAP_RESOLUTION_REQUIRED/);
  const dismissed = runtime.resolveGap({ gapId: low.gapId, outcome: 'DISMISSED', resolution: '该场景无业务判断，确认不适用' });
  assert.equal(dismissed.status, 'DISMISSED');
  assert.equal(runtime.resolveGap({ gapId: low.gapId, outcome: 'DISMISSED', resolution: '重复处置' }).duplicate, true);

  // 去项目化泛化：项目条目 → 参数化共享新条目，血缘可查；原项目条目原地不变。
  const projectEntry = ingest(runtime, {
    knowledgeId: 'uk.deproj.project-method',
    scope: 'project', projectId: 'P-1',
    topics: ['check-trigger-conditions'],
  });
  const generalized = runtime.deprojectizeEntry({
    knowledgeId: projectEntry.knowledgeId, revision: projectEntry.revision,
    newKnowledgeId: 'uk.deproj.shared-method',
    fiveElements: {
      conclusion: '参数化访视窗核查方法：按当前方案参数识别锚点与例外',
      reason: '方法可迁移；参数必须来自当前获批方案',
      method: '先识别访视类型与时间锚点，再从当前方案读取窗口参数；缺参列为待核实',
      applicability: ['当前方案声明了访视窗口参数时'],
      counterexample: ['不得沿用历史项目参数值'],
    },
    source: { pointer: 'review:deprojectize-case-1', registeredBy: 'reviewer-1' },
  });
  assert.equal(generalized.status, 'INGESTED', JSON.stringify(generalized));
  const shared = runtime.getEntry('uk.deproj.shared-method', 1);
  assert.equal(shared.scope, 'shared');
  assert.deepEqual(shared.lineage.deprojectizedFrom, { knowledgeId: projectEntry.knowledgeId, revision: projectEntry.revision });
  const originalAfter = runtime.getEntry(projectEntry.knowledgeId, projectEntry.revision);
  assert.equal(originalAfter.scope, 'project');
  assert.equal(originalAfter.projectId, 'P-1');
  assert.equal(originalAfter.knowledgeId, projectEntry.knowledgeId, '原项目条目不原地提级');
  // 去项目化内容若仍带项目标识，被卫生闸拒绝（不落库）。
  const dirty = runtime.deprojectizeEntry({
    knowledgeId: projectEntry.knowledgeId, revision: projectEntry.revision,
    newKnowledgeId: 'uk.deproj.dirty',
    fiveElements: {
      conclusion: '按项目编号：ABC-1234 的参数生成质疑逻辑',
      reason: '沿用了旧项目编号',
      method: '按项目编号：ABC-1234 生成',
      applicability: ['项目 ABC-1234 适用'],
      counterexample: ['不适用于其他项目'],
    },
    source: { pointer: 'review:deprojectize-case-2', registeredBy: 'reviewer-1' },
  });
  assert.equal(dirty.status, 'REJECTED');
  assert.equal(runtime.getEntry('uk.deproj.dirty'), undefined, '含项目标识的去项目化内容不得落库');
});

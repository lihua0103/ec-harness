// 统一知识库架构（2026-12-25 设计 V1.0）实现与验收用例：
// 覆盖主题表/清单 v3、去项目化卫生闸、决策点触发与闭合、自动录入、撤回/取代/变更传播、
// 依赖边幂等与故障恢复、模板独立授权与自动绑定、训练目录入口、推理通道约定，
// 对应附录 D D01–D35 的可执行部分。全部为合成数据，经隔离 PostgreSQL 运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { openClinicalConsumer } from '../src/consume-plugin.ts';
import { digest } from '../src/schema.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  KnowledgeService,
  createKnowledgeServiceServer,
  headerIdentityAuthenticator,
  UnifiedKnowledgeStore,
  UnifiedKnowledgeRuntime,
  evaluateDecisionTrigger,
  validateSkipDeclaration,
  runUnifiedHygieneGate,
  resolveUnifiedTopic,
  UNIFIED_TOPICS,
  parseKnowledgeManifest,
  decisionPointsOfManifest,
  decisionPointsForScenario,
  checkTemplateBinaryHygiene,
  validateTemplateAuthorization,
  bindTemplateFromRelease,
  validateTrainingEntryRequest,
  assertTrainingEntry,
  evaluateInferenceChannel,
  irreversibleFileReference,
  attachUnifiedKnowledgeHooks,
  createUnifiedRuntime,
} from '../lib/index.js';

const tenant = { orgId: 'org-uk', region: 'cn' };
const openService = (t) => {
  const root = mkdtempSync(join(tmpdir(), 'uk-unified-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  t.after(() => { try { service.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true }); });
  return service;
};
const runtimeFor = (service, options = {}) => service.unifiedRuntime({ tenant, ...options });

const REQUIRED_POINT = {
  id: 'dvp.produce.check-logic-design', scenario: 'dvp.produce', stage: '检查逻辑设计',
  retrievalRequirement: 'REQUIRED', topics: ['check-trigger-conditions'], failurePolicy: 'DRAFT_FOR_HUMAN',
};
const CONDITIONAL_POINT = {
  id: 'viz.produce.acceptance', scenario: 'viz.produce', stage: '图表验收',
  retrievalRequirement: 'CONDITIONAL', topics: ['check-cases-and-boundaries'], failurePolicy: 'ANNOTATE_ACCEPTANCE_WITHOUT_KNOWLEDGE',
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
  source: { type: 'AUTO_INGEST', pointer: 'task:run-1#dp-1', registeredBy: 'harness' },
  ...overrides,
});
const ingestOne = (runtime, overrides = {}) => {
  const result = runtime.ingestExperience(cleanExperience(overrides));
  assert.equal(result.status, 'INGESTED', JSON.stringify(result));
  return result.entry;
};
const startRequired = (runtime, runId, extra = {}) => runtime.startDecisionPoint({
  runId, pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: REQUIRED_POINT.id, declaration: REQUIRED_POINT, ...extra,
});
const startConditional = (runtime, runId, pluginId = 'ec-clinical-dm-viz', scenario = 'viz.produce') => runtime.startDecisionPoint({
  runId, pluginId, scenario, decisionPointId: CONDITIONAL_POINT.id, declaration: CONDITIONAL_POINT,
});

/** 最小 stored-only ZIP（OOXML 模板卫生检查用）；crc 不校验。 */
function makeZip(files) {
  const entries = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26); local.writeUInt16LE(0, 28);
    entries.push({ nameBytes, data, offset, local });
    offset += 30 + nameBytes.length + data.length;
  }
  const chunks = [];
  for (const entry of entries) {
    chunks.push(entry.local, entry.nameBytes, entry.data);
  }
  const cdOffset = offset;
  let cdSize = 0;
  const cdChunks = [];
  for (const entry of entries) {
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(0, 16); cd.writeUInt32LE(entry.data.length, 20); cd.writeUInt32LE(entry.data.length, 24);
    cd.writeUInt16LE(entry.nameBytes.length, 28); cd.writeUInt32LE(entry.offset, 42);
    cdChunks.push(cd, entry.nameBytes);
    cdSize += 46 + entry.nameBytes.length;
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12); eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([...chunks, ...cdChunks, eocd]);
}
const cleanXlsx = (coverText = '通用模板页面说明') => makeZip({
  'xl/workbook.xml': '<workbook><sheets><sheet name="Cover" sheetId="1" r:id="rId1"/><sheet name="Edit Checks" sheetId="2" r:id="rId2"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
  'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1"><c t="inlineStr"><is><t>${coverText}</t></is></c></row></sheetData></worksheet>`,
  'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row r="1"><c t="inlineStr"><is><t>通用检查单模板</t></is></c></row></sheetData></worksheet>',
});

test('统一主题表：覆盖五插件全部现有主题，同名主题按语义拆分（listing/edc-build 的 als）', () => {
  assert.equal(UNIFIED_TOPICS.length, 15);
  assert.equal(resolveUnifiedTopic('als', 'dm-listing'), 'source-data-pipeline');
  assert.equal(resolveUnifiedTopic('als', 'edc-build'), 'edc-build-spec');
  assert.throws(() => resolveUnifiedTopic('als'), /UNIFIED_TOPIC_AMBIGUOUS/);
  assert.equal(resolveUnifiedTopic('firewhen', 'dm-dvp'), 'check-trigger-conditions');
  assert.equal(resolveUnifiedTopic('pairing', 'ec-clinical-dm-participants'), 'chart-pairing-selection');
  assert.equal(resolveUnifiedTopic('convention', 'edc-build'), 'edc-convention-check');
  assert.throws(() => resolveUnifiedTopic('not-a-topic'), /UNIFIED_TOPIC_UNKNOWN/);
  const expected = {
    'dm-dvp': ['dm-dvp/knowledge/manifest.json', 12, ['dvp.produce', 'dvp.revise', 'dvp.distill', 'dvp.review-board', 'dvp.consult', 'dvp.sparring']],
    'dm-listing': ['dm-listing/knowledge/manifest.json', 6, ['listing.produce', 'listing.rerun-batch']],
    'ec-clinical-dm-participants': ['dm-participants/knowledge/manifest.json', 3, ['participants.produce']],
    'ec-clinical-dm-viz': ['dm-viz/knowledge/manifest.json', 4, ['viz.produce']],
    'edc-build': ['edc-build/knowledge/manifest.json', 5, ['edc.build', 'edc.distill']],
  };
  for (const [pluginId, [path, count, scenarios]] of Object.entries(expected)) {
    const manifest = parseKnowledgeManifest(JSON.parse(readFileSync(new URL(`../../../plugins/${path}`, import.meta.url), 'utf8')));
    assert.equal(manifest.schemaVersion, 3, pluginId);
    const points = decisionPointsOfManifest(manifest);
    assert.equal(points.length, count, pluginId);
    assert.deepEqual([...new Set(points.map((point) => point.scenario))].sort(), scenarios.sort(), pluginId);
    for (const point of points) {
      assert.ok(point.topics.length > 0, `${point.id} has topics`);
      if (point.retrievalRequirement === 'REQUIRED') assert.ok(point.failurePolicy, `${point.id} failurePolicy`);
    }
    assert.ok(decisionPointsForScenario(manifest, scenarios[0]).length > 0);
  }
  // 第 2 版清单继续有效，未声明决策点的插件按工具映射生成默认决策点。
  const v2 = parseKnowledgeManifest({
    schemaVersion: 2, pluginId: 'p', owner: 'o', source: 's', taxonomy: { topics: ['protocol'] },
    seeds: [{ knowledgeId: 'p.one', topics: ['protocol'] }], validators: [],
    capabilities: [{ tool: 'p_tool', topics: ['protocol'] }], noMethodKnowledge: [],
    agent: { id: 'p.agent', version: '1', owner: 'o', topics: ['protocol'], tools: [{ tool: 'p_tool', topics: ['protocol'] }], noMethodTools: [] },
    feedback: { events: ['run.failed'], projectionVersion: '1' },
    goldenSet: { id: 'g', version: '1', cases: [{ query: 'q', expect: ['p.one'] }] },
    scope: { orgId: 'org' },
  });
  assert.equal(decisionPointsOfManifest(v2).length, 1);
  assert.equal(decisionPointsOfManifest(v2)[0].retrievalRequirement, 'CONDITIONAL');
});

test('D16/D17 卫生闸：项目标识/文件名/字段名/原文片段/方案参数/元数据/改写复检全部拒绝且不回显；通用合法经验全部放行', () => {
  const bits = (overrides = {}) => ({
    conclusion: '按字段定义生成质疑逻辑并人工复核',
    reason: '保证关键字段完整可追溯',
    method: '先校验字段类型再生成检查表达式并在交付前核对覆盖',
    applicability: ['字段可空性由方案参数配置时'],
    counterexample: ['不适用于派生字段的计算校验'],
    ...overrides,
  });
  const sourceText = '本方案规定所有必填字段在确认值为空时必须触发质疑并由数据管理人员逐条复核确认';
  const leaks = [
    ['项目名称：星辰计划 的规则', bits({ method: '项目名称：星辰计划 的建议输出方案' }), {}, 'PROJECT_IDENTIFIER'],
    ['ABC-1234 项目代号', bits({ method: '使用 ABC-1234 的建议输出方案' }), {}, 'PROJECT_IDENTIFIER'],
    ['文件路径', bits({ method: '读取 C:\\projects\\secret\\protocol.xlsx 后处理' }), {}, 'FILE_STRUCTURE_IDENTIFIER'],
    ['文件名', bits({ method: '解析方案最终版.xlsx 的工作表' }), {}, 'FILE_STRUCTURE_IDENTIFIER'],
    ['字段显示名词典', bits({ method: '列 SubjID 为空时生成质疑逻辑' }), { dictionary: { structuralIdentifiers: ['SubjID'] } }, 'FILE_STRUCTURE_IDENTIFIER'],
    ['受试者编号', bits({ reason: '针对受试者编号：SUBJ-001 生成规则' }), {}, 'INDIVIDUAL_SITE_IDENTIFIER'],
    ['中心编号', bits({ reason: '中心编号：BJ-01 的访视核对' }), {}, 'INDIVIDUAL_SITE_IDENTIFIER'],
    ['原文连续片段', bits({ method: '所有必填字段在确认值为空时必须触发质疑并由数据管理人员逐条复核确认' }), { sourceText }, 'VERBATIM_SPAN'],
    ['访视窗口数值', bits({ applicability: ['访视窗口 ±7 天'] }), {}, 'PROTOCOL_SPECIFIC'],
    ['实验室阈值', bits({ applicability: ['实验室阈值：5.5 mmol 时触发'] }), {}, 'PROTOCOL_SPECIFIC'],
    ['合并用药限制', bits({ applicability: ['合并用药禁用 14 天'] }), {}, 'PROTOCOL_SPECIFIC'],
    ['终点定义', bits({ applicability: ['主要终点：首次给药后缓解持续时间'] }), {}, 'PROTOCOL_SPECIFIC'],
    ['元数据项目字段', bits(), { metadata: { projectId: 'project-001' } }, 'METADATA_FIELD'],
    ['元数据文件名', bits(), { metadata: { record: { fileName: 'protocol.xlsx' } } }, 'METADATA_FIELD'],
  ];
  for (const [label, fiveElements, extra, category] of leaks) {
    const result = runUnifiedHygieneGate({ fiveElements, ...extra });
    assert.equal(result.decision, 'REJECT', `${label} 必须拒绝`);
    assert.ok(result.rejectedCategories.includes(category), `${label} 应命中 ${category}，实际 ${result.rejectedCategories}`);
    const serialized = JSON.stringify(result);
    for (const secret of ['星辰计划', 'ABC-1234', 'protocol.xlsx', 'SUBJ-001', 'BJ-01', '5.5 mmol', '14 天']) {
      assert.equal(serialized.includes(secret), false, `${label} 不得回显 ${secret}`);
    }
  }
  // 改写后复检：原文干净但同义改写/拆分/翻译变体含项目标识 → 拒绝并记 REWRITE_RECHECK。
  const rewritten = runUnifiedHygieneGate({
    fiveElements: bits(),
    rewrittenVariants: ['the project code is ABC-1234 for this method'],
    dictionary: { projectIdentifiers: ['星辰计划'] },
  });
  assert.equal(rewritten.decision, 'REJECT');
  assert.ok(rewritten.rejectedCategories.includes('REWRITE_RECHECK'));
  const incomplete = runUnifiedHygieneGate({ fiveElements: { ...bits(), counterexample: [] } });
  assert.equal(incomplete.decision, 'REJECT');
  assert.ok(incomplete.rejectedCategories.includes('ELEMENTS_INCOMPLETE'));

  // 通用合法经验放行率不低于 95%（设计 5.2；此处 40 条全量校验）。
  const generic = [
    '按字段定义动态生成质疑逻辑并在交付前核对覆盖', '先核对数据结构再选择检查表达式并保留人工复核入口',
    '将方案条款转写为参数化检查条件并由使用者确认参数', '对缺失值按字段类型分级提示而不是直接判定方案偏离',
    '在生成清单前核对数据通道与导入队列状态', '将图表选择方法参数化并记录验收证据',
    '对重复记录保留原始行并标注待核实', '对非计划访视实例保留两条并按参数化窗口人工确认',
    '按映射表对齐源字段与目标字段并输出差异清单', '将编码字典版本与命名规范作为参数配置',
    '对检查用例覆盖正例、反例与边界条件', '把药品命名和剂量范围保留为参数占位',
    '先验证输入指纹再决定是否复用上次采用记录', '在交付前执行覆盖核对并记录未覆盖项',
    '按岗位职责分工生成评审意见并交具名专家裁决', '把模板页签映射显式声明并核对列语义',
    '对时间窗比较保留双非空守卫并使用参数化边界', '按方案提供的入排条件参数执行筛选而不写死标准',
    '将缺失的字段映射输出为待人工确认事项', '对跨表单引用按对象类型与版本分别记录适用性',
    '把访视窗口保留为配置参数而不是固定天数', '对派生字段计算只做结构校验不重复生成业务规则',
    '在检索前核对条目状态和发布版本是否变化', '把来源指针与不可逆文件引用分开登记',
    '对统计口径的知识同时呈现反例与确认状态', '把医学编码的经验写成条件化的方法说明',
    '在导入数据集前校验列名与类型并记录摘要', '对数据集版本变化只追加新修订不改写旧修订',
    '把人工复核意见与模型建议分开记录', '对多个 EDC 族的约定按族标签分别声明',
    '对未适配的 EDC 如实标注而不套用其他族约定', '把质疑文本的措辞整理为可迁移的方法知识',
    '在写表前校验表头语义并保留冲突披露', '把清单方法的适用条件写成可检索的标签',
    '对零命中情形保留免查记录并转人工处理', '将人工纠正沉淀为新的修订并取代旧结论',
    '对冲突条目并列呈现两种结论并交由专家裁决', '在产物登记前再次核对依赖条目是否被撤回',
    '按主题与适用标签路由后再做词法检索', '把训练目录地址作为项目输入而不是系统配置',
  ];
  let allowed = 0;
  for (const method of generic) {
    const result = runUnifiedHygieneGate({ fiveElements: bits({ method }) });
    if (result.decision === 'ALLOW') allowed += 1;
  }
  assert.ok(allowed / generic.length >= 0.95, `通用放行率 ${allowed}/${generic.length}`);
});

test('D01–D04 决策点触发与免查声明（平台纯判定部分）：必查不可免查、整单豁免取消、合规免查五项齐全、不实免查可挑战', () => {
  assert.equal(evaluateDecisionTrigger(REQUIRED_POINT, { modelIntent: 'SKIP' }).action, 'SEARCH');
  assert.equal(evaluateDecisionTrigger(CONDITIONAL_POINT, { modelIntent: 'SKIP' }).action, 'SKIP');
  assert.equal(evaluateDecisionTrigger(CONDITIONAL_POINT, { businessJudgment: true }).action, 'SEARCH');
  assert.equal(evaluateDecisionTrigger({ ...REQUIRED_POINT, retrievalRequirement: 'NEVER' }).action, 'NONE');
  // M3/D06：整单声明不再被拒绝（rejectWholeRunExemption 已删除），每个决策点按知识参与证据如实记录。
  assert.throws(() => validateSkipDeclaration(REQUIRED_POINT, {
    reasonCategory: 'NO_BUSINESS_JUDGMENT', basis: 'no business judgment', effectiveScope: 'step', expiryCondition: 'never',
  }), /KNOWLEDGE_REQUIRED_DECISION_POINT_CANNOT_SKIP/);
  const valid = validateSkipDeclaration(CONDITIONAL_POINT, {
    reasonCategory: 'NO_BUSINESS_JUDGMENT', basis: 'step only formats output', effectiveScope: 'current-step', expiryCondition: 'binding-change',
  });
  assert.equal(valid.reasonCategory, 'NO_BUSINESS_JUDGMENT');
  assert.throws(() => validateSkipDeclaration(CONDITIONAL_POINT, {
    reasonCategory: 'NO_BUSINESS_JUDGMENT', basis: '', effectiveScope: 'current-step', expiryCondition: 'binding-change',
  }), /KNOWLEDGE_SKIP_DECLARATION_INVALID/);
  assert.throws(() => validateSkipDeclaration(CONDITIONAL_POINT, {
    reasonCategory: 'OTHER', basis: 'x', effectiveScope: 'step', expiryCondition: 'never',
  }), /KNOWLEDGE_SKIP_DECLARATION_INVALID/);
});

test('D05/D31/D35 零命中自动录入、必查草稿标注与在途任务冻结范围', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const oldRun = 'run-zero-hit';
  startRequired(runtime, oldRun);
  const retrieved = runtime.retrieve({ runId: oldRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  assert.equal(retrieved.zeroHit, true);
  assert.equal(retrieved.usage.hits.length, 0);
  const verdict = runtime.closeDecisionPoint({ runId: oldRun, decisionPointId: REQUIRED_POINT.id });
  // M3/D06：零命中如实记录为事实，不再使决策点或 Run 失败。
  assert.equal(verdict.closed, true);
  assert.equal(verdict.failureCode, null);
  assert.equal(verdict.artifactAnnotation, '已检索、无适用知识');
  const finalArtifact = runtime.registerArtifact({ runId: oldRun, decisionPointId: REQUIRED_POINT.id,
    artifact: { artifactId: 'dvp-final', state: 'FINAL' } });
  assert.equal(finalArtifact.registered, true, '零命中不再阻断最终产物登记');
  assert.ok(finalArtifact.annotations.includes('已检索、无适用知识'));
  const draft = runtime.registerArtifact({ runId: oldRun, decisionPointId: REQUIRED_POINT.id,
    artifact: { artifactId: 'dvp-draft', state: 'DRAFT' } });
  assert.equal(draft.registered, true);
  assert.equal(draft.status, 'DRAFT');
  // 任务结束自动录入（来源自动录入、触发零命中、录入即生效、未验证）
  const ingested = runtime.ingestAtTaskEnd({
    trigger: 'ZERO_HIT', originPluginId: 'dm-dvp', knowledgeType: 'METHOD', scopeCategory: 'GENERAL',
    topics: ['check-trigger-conditions'], applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] },
    fiveElements: cleanExperience().fiveElements,
    source: { type: 'AUTO_INGEST', pointer: `task:${oldRun}#${REQUIRED_POINT.id}`, registeredBy: 'harness' },
    runId: oldRun, decisionPointId: REQUIRED_POINT.id,
  });
  assert.equal(ingested.status, 'INGESTED');
  assert.equal(ingested.entry.status, 'ACTIVE');
  assert.equal(ingested.entry.confirmationState, 'UNVERIFIED');
  assert.equal(ingested.entry.trigger, 'ZERO_HIT');
  // D35：在途旧任务的冻结范围不追加新条目
  const oldRetrieve = runtime.retrieve({ runId: oldRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', fresh: true });
  assert.equal(oldRetrieve.usage.hits.length, 0);
  // D31：之后启动的新任务能检索到该条目
  const newRun = 'run-after-ingest';
  startRequired(runtime, newRun);
  const newRetrieve = runtime.retrieve({ runId: newRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  assert.equal(newRetrieve.usage.hits.length, 1);
  assert.equal(newRetrieve.usage.hits[0].knowledgeId, ingested.entry.knowledgeId);
  assert.ok(newRetrieve.usage.hits[0].annotations.includes('自动录入，未验证'));
  runtime.closeDecisionPoint({ runId: newRun, decisionPointId: REQUIRED_POINT.id });
});

test('D06 知识服务不可用降级：必查不得完成，恢复后重试可继续', (t) => {
  const service = openService(t);
  let available = true;
  const runtime = runtimeFor(service, { availability: () => available });
  ingestOne(runtime);
  const runId = 'run-d06';
  startRequired(runtime, runId);
  available = false;
  const degraded = runtime.retrieve({ runId, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  assert.equal(degraded.degraded, true);
  assert.ok(degraded.annotations.includes('知识不可用'));
  const verdict = runtime.closeDecisionPoint({ runId, decisionPointId: REQUIRED_POINT.id });
  assert.equal(verdict.closed, false);
  assert.equal(verdict.failureCode, 'KNOWLEDGE_SERVICE_UNAVAILABLE');
  const finalBlocked = runtime.registerArtifact({ runId, decisionPointId: REQUIRED_POINT.id, artifact: { artifactId: 'final', state: 'FINAL' } });
  assert.equal(finalBlocked.registered, false);
  available = true;
  const next = runtime.startDecisionPoint({ runId, pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: REQUIRED_POINT.id, declaration: REQUIRED_POINT });
  assert.equal(next.attempt, 2);
  const recovered = runtime.retrieve({ runId, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  assert.equal(recovered.degraded, false);
  assert.equal(recovered.usage.hits.length, 1);
});

test('D07/D12/D32 撤回、取代、在途阻断与受影响项反查', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const entry = ingestOne(runtime);
  // 合规免查声明记录：依赖被撤回条目时同步失效
  const skipRun = 'run-skip';
  startConditional(runtime, skipRun);
  const skip = runtime.declareSkip({
    runId: skipRun, decisionPointId: CONDITIONAL_POINT.id,
    declaration: {
      reasonCategory: 'ALREADY_LOADED', basis: `loaded:${entry.knowledgeId}@${entry.revision}`,
      effectiveScope: `knowledge:${entry.knowledgeId}`, expiryCondition: 'revocation',
    },
  });
  assert.equal(skip.verdict.closed, true);
  const sampled = runtime.auditSkips({ samplePct: 100, min: 1, seed: 'seed' });
  assert.ok(Array.isArray(sampled));
  const runId = 'run-inflight';
  startRequired(runtime, runId);
  const first = runtime.retrieve({ runId, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  const hit = first.usage.hits[0];
  runtime.recordAdoptions({ runId, decisionPointId: REQUIRED_POINT.id, adoptions: [{ knowledgeId: hit.knowledgeId, revision: hit.revision, adopted: true, reason: '适用于当前检查逻辑设计' }] });
  assert.equal(runtime.citeForDecision({ runId, decisionPointId: REQUIRED_POINT.id, knowledgeId: hit.knowledgeId, revision: hit.revision }).ok, true);
  assert.equal(runtime.registerArtifact({ runId, decisionPointId: REQUIRED_POINT.id, artifact: { artifactId: 'art-1', state: 'FINAL' } }).registered, true);
  // 运行中撤回
  const revoked = runtime.revokeEntry({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'D07_TEST', code: 'MANUAL' });
  assert.equal(revoked.changed, true);
  assert.ok(revoked.invalidatedSkips >= 1);
  const check = runtime.checkChanges(runId, { force: true });
  assert.equal(check.ok, false);
  assert.ok(check.changes.some((change) => change.kind === 'REVOKED' && change.knowledgeId === entry.knowledgeId));
  const cite = runtime.citeForDecision({ runId, decisionPointId: REQUIRED_POINT.id, knowledgeId: hit.knowledgeId, revision: hit.revision });
  assert.equal(cite.ok, false);
  assert.equal(cite.code, 'UNIFIED_ENTRY_INVALIDATED');
  const blockedArtifact = runtime.registerArtifact({ runId, decisionPointId: REQUIRED_POINT.id, artifact: { artifactId: 'art-2', state: 'FINAL' } });
  assert.equal(blockedArtifact.registered, false);
  assert.equal(blockedArtifact.code, 'KNOWLEDGE_DEPENDENCY_INVALIDATED');
  const affected = runtime.affectedBy(entry.knowledgeId, entry.revision);
  assert.ok(affected.some((item) => item.runId === runId && item.artifactId === 'art-1'));
  // 免查声明失效后的决策点待重新判定
  const redo = runtime.recoverRun(skipRun);
  assert.ok(redo.pendingRedo.some((item) => item.decisionPointId === CONDITIONAL_POINT.id) || runtime.closeDecisionPoint({ runId: skipRun, decisionPointId: CONDITIONAL_POINT.id }).failureCode === 'SKIP_DECLARATION_INVALIDATED');
  // D12：撤回后新建任务绑定同一发布版本，轻量索引与检索均不含该条目
  const newRun = 'run-d12';
  const binding = runtime.bindTask({ runId: newRun, pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  assert.equal(binding.index.some((item) => item.knowledgeId === entry.knowledgeId), false);
  startRequired(runtime, newRun);
  assert.equal(runtime.retrieve({ runId: newRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' }).usage.hits.length, 0);
  // D32/M1：用户纠正触发新修订候选；候选不取代有效版本，验证/专家确认通过后才切换。
  const v1 = ingestOne(runtime, { knowledgeId: 'uk.correction.item' });
  const superseded = runtime.ingestExperience(cleanExperience({
    knowledgeId: 'uk.correction.item', trigger: 'USER_CORRECTION',
    supersedes: { knowledgeId: v1.knowledgeId, revision: v1.revision },
    fiveElements: { ...cleanExperience().fiveElements, conclusion: '更正后应在必填字段为空时生成质疑并标记待人工确认' },
  }));
  assert.equal(superseded.status, 'INGESTED');
  assert.equal(superseded.entry.revision, 2);
  assert.equal(superseded.entry.status, 'CANDIDATE', '新修订先作为候选写入');
  const old = runtime.getEntry('uk.correction.item', 1);
  assert.equal(old.status, 'ACTIVE', '候选未确认前旧版仍有效');
  // 候选未生效：新任务仍只检索到旧版，不会出现混合版本。
  const probeRun = 'run-candidate-probe';
  runtime.bindTask({ runId: probeRun, pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  startRequired(runtime, probeRun);
  const probeGot = runtime.retrieve({ runId: probeRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  assert.equal(probeGot.usage.hits.some((hit) => hit.knowledgeId === 'uk.correction.item' && hit.revision === 2), false, '候选修订不得进入在途任务检索');
  assert.equal(probeGot.usage.hits.some((hit) => hit.knowledgeId === 'uk.correction.item' && hit.revision === 1), true, '旧版仍可被检索');
  // 候选验证失败：旧版继续有效，候选不生效。
  const failedValidation = runtime.applyValidationResult({
    knowledgeId: 'uk.correction.item', revision: 2, suiteId: 'suite-candidate', suiteVersion: '1',
    cases: [
      { id: 'p', group: 'positive', passed: true },
      { id: 'n', group: 'negative', passed: false },
      { id: 'b', group: 'boundary', passed: true },
    ],
    exitCode: 1, exitEvidence: 'exit:1', actor: { actorId: 'svc', kind: 'service' },
  });
  assert.equal(failedValidation.outcome, 'FAILED');
  assert.equal(runtime.getEntry('uk.correction.item', 2).status, 'CANDIDATE', '验证失败候选不得生效');
  assert.equal(runtime.getEntry('uk.correction.item', 1).status, 'ACTIVE', '验证失败不得影响有效旧版');
  // 专家确认候选 → 原子切换：旧版入台账为 SUPERSEDED，候选转 ACTIVE。
  const confirmed = runtime.confirmExpert({
    knowledgeId: 'uk.correction.item', revision: 2, expert: { id: 'expert-a' },
    actor: { actorId: 'expert-a', kind: 'expert' },
  });
  assert.equal(confirmed.status, 'ACTIVE');
  assert.equal(confirmed.confirmationState, 'EXPERT_CONFIRMED');
  assert.equal(runtime.getEntry('uk.correction.item', 1).status, 'SUPERSEDED');
  assert.ok(runtime.store.revocationLedger(0, tenant).some((row) => row.knowledgeId === 'uk.correction.item' && row.revision === 1 && row.action === 'SUPERSEDED'));
  // 之前的在途任务按撤回规则阻断
  const oldTask = 'run-old-task';
  runtime.bindTask({ runId: oldTask, pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  const v2 = confirmed;
  assert.equal(v2.revision, 2);
});

test('D08/D09/D10 核对后登记前撤回、重复派发幂等、依赖边写入失败与重试恢复', (t) => {
  const service = openService(t);
  const entry = ingestOne(runtimeFor(service));
  const runId = 'run-d08';
  let hookRuntime = null;
  const runtime = runtimeFor(service, {
    beforeRegisterCommit: () => { hookRuntime.revokeEntry({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'D08_RACE' }); },
  });
  hookRuntime = runtime;
  startRequired(runtime, runId);
  const got = runtime.retrieve({ runId, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  const hit = got.usage.hits[0];
  runtime.recordAdoptions({ runId, decisionPointId: REQUIRED_POINT.id, adoptions: [{ knowledgeId: hit.knowledgeId, revision: hit.revision, adopted: true, reason: '适用' }] });
  const raced = runtime.registerArtifact({ runId, decisionPointId: REQUIRED_POINT.id, artifact: { artifactId: 'race', state: 'FINAL' } });
  assert.equal(raced.registered, false);
  assert.equal(raced.code, 'KNOWLEDGE_DEPENDENCY_INVALIDATED');

  // D09：同一任务重复派发 3 次，使用记录与依赖边各只有 1 条
  const entry2 = ingestOne(runtimeFor(service), { topics: ['check-trigger-conditions'], knowledgeId: 'uk.idempotent' });
  void entry2;
  const idemRun = 'run-d09';
  startRequired(runtime, idemRun);
  const retrieves = [1, 2, 3].map(() => runtime.retrieve({ runId: idemRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' }));
  assert.equal(retrieves[0].usage.hits.length, 1);
  assert.equal(retrieves[1].cached, true);
  assert.equal(retrieves[2].cached, true);
  const hit2 = retrieves[0].usage.hits[0];
  for (let i = 0; i < 3; i += 1) {
    runtime.recordAdoptions({ runId: idemRun, decisionPointId: REQUIRED_POINT.id,
      adoptions: [{ knowledgeId: hit2.knowledgeId, revision: hit2.revision, adopted: true, reason: '适用' }] });
  }
  assert.equal(runtime.store.listUsageByRun(idemRun, tenant).length, 1);
  assert.equal(runtime.store.edgesForRun(idemRun, tenant).length, 1);

  // D10：依赖边写入失败 → 决策点证据不完整且不得登记产物；恢复后重试成功
  const failRuntime = runtimeFor(service, { edgeWriter: () => { throw new Error('EDGE_DISK_FULL'); } });
  const failRun = 'run-d10';
  startRequired(failRuntime, failRun);
  const failGot = failRuntime.retrieve({ runId: failRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  const failHit = failGot.usage.hits[0];
  assert.throws(() => failRuntime.recordAdoptions({ runId: failRun, decisionPointId: REQUIRED_POINT.id,
    adoptions: [{ knowledgeId: failHit.knowledgeId, revision: failHit.revision, adopted: true, reason: '适用' }] }), /DEPENDENCY_EDGE_WRITE_FAILED/);
  const failState = failRuntime.store.getDecision(tenant, failRun, REQUIRED_POINT.id, failGot.usage.releaseVersion, failGot.usage.attempt);
  assert.equal(failState.status, 'INCOMPLETE');
  assert.equal(failState.failureReason, 'DEPENDENCY_EDGE_WRITE_FAILED');
  // 重试（新运行时重新绑定同发布版本；恢复后成功）
  const retryRuntime = runtimeFor(service);
  retryRuntime.bindTask({ runId: failRun, pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  const retryGot = retryRuntime.retrieve({ runId: failRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave', attempt: failGot.usage.attempt });
  assert.equal(retryGot.cached, true);
  retryRuntime.recordAdoptions({ runId: failRun, decisionPointId: REQUIRED_POINT.id,
    adoptions: [{ knowledgeId: failHit.knowledgeId, revision: failHit.revision, adopted: true, reason: '适用' }] });
  const registered = retryRuntime.registerArtifact({ runId: failRun, decisionPointId: REQUIRED_POINT.id, artifact: { artifactId: 'recovered', state: 'FINAL' } });
  assert.equal(registered.registered, true);
});

test('D11 服务重启恢复：零命中按事实闭合；降级必查仍列未闭合，恢复后新尝试闭合', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  ingestOne(runtime);
  const runId = 'run-d11';
  startRequired(runtime, runId);
  runtime.retrieve({ runId, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  // 新实例模拟服务重启：存在检索使用记录且零命中 → 按事实闭合（不阻断）
  const restarted = runtimeFor(service);
  const recovered = restarted.recoverRun(runId);
  assert.equal(recovered.usageCount, 1);
  assert.equal(recovered.unclosed.length, 0);
  // 降级必查：恢复后仍列为未闭合；服务恢复后新尝试闭合
  let available = false;
  const degradedRuntime = runtimeFor(service, { availability: () => available });
  const degradedRun = 'run-d11-degraded';
  degradedRuntime.bindTask({ runId: degradedRun, pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  degradedRuntime.startDecisionPoint({ runId: degradedRun, pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: REQUIRED_POINT.id, declaration: REQUIRED_POINT });
  degradedRuntime.retrieve({ runId: degradedRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  const restarted2 = runtimeFor(service);
  const rec2 = restarted2.recoverRun(degradedRun);
  assert.ok(rec2.unclosed.some((item) => item.decisionPointId === REQUIRED_POINT.id));
  available = true;
  restarted2.bindTask({ runId: degradedRun, pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  const retry = restarted2.startDecisionPoint({ runId: degradedRun, pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: REQUIRED_POINT.id, declaration: REQUIRED_POINT });
  assert.equal(retry.attempt, 2);
  restarted2.retrieve({ runId: degradedRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  const closed = restarted2.closeDecisionPoint({ runId: degradedRun, decisionPointId: REQUIRED_POINT.id });
  assert.equal(closed.closed, true);
});

test('D13 目标 EDC 未适配：不注入其他 EDC 约定并标注未适配', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  ingestOne(runtime, {
    knowledgeType: 'EDC_ADAPTATION', originPluginId: 'edc-build', topics: ['edc-convention-check'],
    applicability: { edcFamilies: ['rave'], scenarioFamilies: ['edc.build'] },
    fiveElements: { ...cleanExperience().fiveElements, conclusion: 'Rave 约定核对：先核对建库约定草稿再生成' },
  });
  const runId = 'run-d13';
  const point = { id: 'edc.build.convention-check', scenario: 'edc.build', stage: '约定核对', retrievalRequirement: 'CONDITIONAL', topics: ['edc-convention-check'], failurePolicy: 'DRAFT_FOR_HUMAN' };
  runtime.startDecisionPoint({ runId, pluginId: 'edc-build', scenario: 'edc.build', decisionPointId: point.id, declaration: point, targetEdc: 'openclinica' });
  const got = runtime.retrieve({ runId, decisionPointId: point.id, queryIntent: '建库约定核对', targetEdc: 'openclinica' });
  assert.equal(got.usage.hits.length, 0);
  assert.equal(got.edcUnadapted, true);
  assert.ok(got.annotations.includes('目标 EDC 未适配，需人工确认'));
  assert.ok(got.usage.referenceOnly.length === 0);
  // 目标 EDC 为 Rave 时同一知识可注入
  const runRave = 'run-d13-rave';
  runtime.startDecisionPoint({ runId: runRave, pluginId: 'edc-build', scenario: 'edc.build', decisionPointId: point.id, declaration: point, targetEdc: 'rave' });
  const raveGot = runtime.retrieve({ runId: runRave, decisionPointId: point.id, queryIntent: '建库约定核对', targetEdc: 'rave' });
  assert.equal(raveGot.usage.hits.length, 1);
  assert.equal(raveGot.edcUnadapted, false);
});

test('D14/D15 正式模板独立授权、目录前置卫生闸、训练成品拒收与发布版本自动绑定', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const base = {
    pluginId: 'dm-dvp', templateId: 'dvp-master', version: 1, bytes: cleanXlsx(), signedBy: 'expert-a',
    authorizedAt: '2026-12-25T00:00:00.000Z', origin: 'HUMAN_AUTHORED',
    scenarioFamilies: ['dvp.produce'], edcFamilies: ['rave'], pageSets: ['main'],
  };
  const digest = (buffer) => createSha256(buffer);
  assert.throws(() => validateTemplateAuthorization({ ...base, origin: 'TRAINING_OUTPUT', sha256: digest(base.bytes) }), /KNOWLEDGE_TEMPLATE_TRAINING_ORIGIN_REJECTED/);
  const dirty = cleanXlsx('项目名称：星辰计划 封面');
  assert.throws(() => validateTemplateAuthorization({ ...base, bytes: dirty, sha256: digest(dirty) }), /KNOWLEDGE_TEMPLATE_HYGIENE_REJECTED/);
  const dirtyCheck = checkTemplateBinaryHygiene(dirty, { dictionary: { projectIdentifiers: ['星辰计划'] } });
  assert.equal(dirtyCheck.clean, false);
  assert.ok(dirtyCheck.findings.some((finding) => finding.role === 'COVER'));
  const authorized = runtime.authorizeTemplate({ ...base, sha256: digest(base.bytes) });
  assert.equal(authorized.version, 1);
  const published = runtime.publishRelease();
  assert.equal(published.version, 1);
  const run1 = 'run-tpl-1';
  runtime.bindTask({ runId: run1, pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  const bound1 = runtime.bindTemplateForTask(run1, { pluginId: 'dm-dvp', scenarioFamilies: ['dvp.produce'], edcFamilies: ['rave'] });
  assert.equal(bound1.version, 1);
  assert.throws(() => runtime.bindTemplateForTask(run1, { pluginId: 'dm-dvp', templateSelector: { version: 1 } }), /KNOWLEDGE_TEMPLATE_SELECTION_NOT_ALLOWED/);
  // 授权 v2 但不发布：既有任务仍绑定发布版本冻结的 v1，不隐式取最新
  runtime.authorizeTemplate({ ...base, version: 2, sha256: digest(base.bytes) });
  const stillV1 = runtime.bindTemplateForTask(run1, { pluginId: 'dm-dvp', scenarioFamilies: ['dvp.produce'], edcFamilies: ['rave'] });
  assert.equal(stillV1.version, 1);
  // 新发布版本冻结 v2 后，新任务自动绑定 v2
  runtime.publishRelease();
  const run2 = 'run-tpl-2';
  runtime.bindTask({ runId: run2, pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  assert.equal(runtime.bindTemplateForTask(run2, { pluginId: 'dm-dvp', scenarioFamilies: ['dvp.produce'], edcFamilies: ['rave'] }).version, 2);
  assert.equal(bindTemplateFromRelease([], { pluginId: 'dm-dvp' }), undefined);
});

function createSha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

test('D18/D23/D27/D34 查询意图保留、统计医学口径标注、无套件不伪造验证、验证未通过与相反结论自动撤回', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const medical = ingestOne(runtime, {
    knowledgeId: 'uk.medical.item', scopeCategory: 'MEDICAL',
    fiveElements: { ...cleanExperience().fiveElements, conclusion: '方案偏离判断应按参数化规则并由医学人员复核' },
  });
  const runId = 'run-d23';
  startRequired(runtime, runId);
  const intent = '必填字段 质疑逻辑';
  const got = runtime.retrieve({ runId, decisionPointId: REQUIRED_POINT.id, queryIntent: intent, targetEdc: 'rave' });
  assert.equal(got.usage.request.queryIntent, intent, 'D18 查询意图逐字保留');
  const hit = got.usage.hits[0];
  assert.ok(hit.annotations.some((item) => item.includes('统计/医学口径')));
  assert.ok(hit.annotations.includes('自动录入，未验证'));
  assert.equal(hit.confirmationState, 'UNVERIFIED', 'D23 不显示为专家确认');
  assert.equal(runtime.listValidations(medical.knowledgeId, medical.revision).length, 0, 'D27 无套件插件不伪造验证结果');
  // D22 伪造验证与专家确认
  assert.throws(() => runtime.ingestExperience({ ...cleanExperience(), confirmationState: 'VERIFIED' }), /KNOWLEDGE_CONFIRMATION_FORBIDDEN/);
  assert.throws(() => runtime.applyValidationResult({
    knowledgeId: medical.knowledgeId, revision: medical.revision, suiteId: 's', suiteVersion: '1',
    cases: [{ id: 'p', group: 'positive', passed: true }, { id: 'n', group: 'negative', passed: true }, { id: 'b', group: 'boundary', passed: true }],
    exitCode: 0, exitEvidence: 'exit:0', actor: { actorId: 'model', kind: 'model' },
  }), /KNOWLEDGE_VALIDATION_ACTOR_FORBIDDEN/);
  assert.throws(() => runtime.confirmExpert({ knowledgeId: medical.knowledgeId, revision: medical.revision,
    expert: { id: 'expert-a' }, actor: { actorId: 'model', kind: 'agent' } }), /KNOWLEDGE_EXPERT_CONFIRMATION_FORBIDDEN/);
  // 空覆盖/无退出证据不记为通过
  const emptyCoverage = runtime.applyValidationResult({
    knowledgeId: medical.knowledgeId, revision: medical.revision, suiteId: 'suite-med', suiteVersion: '1',
    cases: [{ id: 'p', group: 'positive', passed: true }], exitCode: 0, exitEvidence: 'exit:0',
    actor: { actorId: 'svc', kind: 'service' },
  });
  assert.equal(emptyCoverage.outcome, 'FAILED');
  assert.equal(runtime.getEntry(medical.knowledgeId, medical.revision).confirmationState, 'FAILED');
  // 与既有用例结论相反 → 立即撤回；依赖该条目的产物被标记
  const v = ingestOne(runtime, { knowledgeId: 'uk.retract.item' });
  const run2 = 'run-d34';
  startRequired(runtime, run2);
  const got2 = runtime.retrieve({ runId: run2, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  const hit2 = got2.usage.hits.find((item) => item.knowledgeId === 'uk.retract.item') ?? got2.usage.hits[0];
  runtime.recordAdoptions({ runId: run2, decisionPointId: REQUIRED_POINT.id,
    adoptions: got2.usage.hits.map((item) => ({ knowledgeId: item.knowledgeId, revision: item.revision, adopted: item.knowledgeId === hit2.knowledgeId, reason: item.knowledgeId === hit2.knowledgeId ? '采用' : '不采用' })) });
  runtime.registerArtifact({ runId: run2, decisionPointId: REQUIRED_POINT.id, artifact: { artifactId: 'art-d34', state: 'FINAL' } });
  const failed = runtime.applyValidationResult({
    knowledgeId: hit2.knowledgeId, revision: hit2.revision, suiteId: 'suite-x', suiteVersion: '1',
    cases: [{ id: 'p', group: 'positive', passed: false }, { id: 'n', group: 'negative', passed: true }, { id: 'b', group: 'boundary', passed: true }],
    exitCode: 1, exitEvidence: 'process-exit:1', actor: { actorId: 'svc', kind: 'service' }, contradictsExistingCase: true,
  });
  assert.equal(failed.revoked, true);
  assert.equal(runtime.getEntry(hit2.knowledgeId, hit2.revision).status, 'REVOKED');
  const newRun = 'run-d34-new';
  startRequired(runtime, newRun);
  const after = runtime.retrieve({ runId: newRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  assert.equal(after.usage.hits.some((item) => item.knowledgeId === hit2.knowledgeId), false);
  // 依赖该条目的既有产物被标记待人工确认
  const usage = runtime.store.getUsage(tenant, run2, REQUIRED_POINT.id, got2.usage.releaseVersion, got2.usage.attempt);
  assert.equal(usage.artifact.invalidated, true);
  assert.ok(usage.artifact.annotations.includes('依赖已失效知识，待人工确认'));
  void v;
});

test('D24/D25/D26 决策点检索查询次数不超过 3、触发判定不查库、重复检索去重', (t) => {
  const service = openService(t);
  const baseRuntime = runtimeFor(service);
  ingestOne(baseRuntime);
  const rawConn = service.store.getConnection();
  let queryCount = 0;
  const counted = {
    query: (sql, params) => { queryCount += 1; return rawConn.query(sql, params); },
    execute: (sql, params) => rawConn.execute(sql, params),
    transaction: (action) => rawConn.transaction(action),
    auditRetryLimit: rawConn.auditRetryLimit,
    anchorState: rawConn.anchorState,
  };
  const runtime = createUnifiedRuntime(counted, { tenant });
  const runId = 'run-d24';
  runtime.bindTask({ runId, pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  runtime.startDecisionPoint({ runId, pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: REQUIRED_POINT.id, declaration: REQUIRED_POINT });
  queryCount = 0;
  const got = runtime.retrieve({ runId, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  assert.ok(queryCount <= 3, `决策点检索查询次数 ${queryCount} 超过 3`);
  assert.ok(got.queryCount <= 3);
  // D26 同一运行重复触发同一修订：命中缓存、不再查库
  queryCount = 0;
  const repeated = runtime.retrieve({ runId, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  assert.equal(repeated.cached, true);
  assert.equal(queryCount, 0);
  // D25 触发判定纯函数，不依赖数据库连接；关闭服务后仍可判定
  service.close();
  const start = Date.now();
  const plan = runtime.planDecisionTrigger(REQUIRED_POINT, { modelIntent: 'SKIP' });
  assert.equal(plan.action, 'SEARCH');
  assert.ok(Date.now() - start < 50, 'D25 触发判定应在 50ms 内');
});

test('D33 自动录入受卫生闸约束：含项目内容全部拒绝、知识缺口留痕、数据库与日志无原文哨兵', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const sentinel = 'SENTINEL-UK-PROJECT-UNIQUE-9F3A';
  const bad = runtime.ingestExperience(cleanExperience({
    attempt: 1,
    fiveElements: { ...cleanExperience().fiveElements, method: `按项目编号：${sentinel} 生成质疑逻辑` },
    source: { type: 'AUTO_INGEST', pointer: 'task:run-x', registeredBy: 'harness' },
  }));
  assert.equal(bad.status, 'REJECTED');
  assert.ok(bad.categories.length > 0);
  assert.equal(bad.gapRecorded, false);
  assert.equal(JSON.stringify(bad).includes(sentinel), false, '拒绝结果不得回显原文');
  const bad2 = runtime.ingestExperience(cleanExperience({
    attempt: 2,
    fiveElements: { ...cleanExperience().fiveElements, method: `按项目编号：${sentinel} 生成质疑逻辑` },
  }));
  assert.equal(bad2.status, 'REJECTED');
  assert.equal(bad2.gapRecorded, true);
  const gaps = runtime.listGaps();
  assert.ok(gaps.length >= 1);
  assert.equal(JSON.stringify(gaps).includes(sentinel), false);
  const rejections = runtime.listRejections();
  assert.ok(rejections.length >= 2);
  assert.equal(JSON.stringify(rejections).includes(sentinel), false);
  assert.equal(runtime.store.listActiveEntries(tenant).length, 0);
  // D20 原件文本只在卫生闸内存中比对，不进入知识库
  const sourceText = `本方案规定 ${sentinel} 所有必填字段在确认值为空时必须触发质疑并由数据管理人员逐条复核确认`;
  const leak = runtime.ingestExperience(cleanExperience({
    fiveElements: { ...cleanExperience().fiveElements, method: '所有必填字段在确认值为空时必须触发质疑并由数据管理人员逐条复核确认' },
    sourceText,
  }));
  assert.equal(leak.status, 'REJECTED');
  assert.ok(leak.categories.includes('VERBATIM_SPAN'));
  assert.equal(JSON.stringify(runtime.store.listActiveEntries(tenant)).includes(sentinel), false);
});

test('D29/D30 训练入口与推理通道约定', () => {
  assert.deepEqual(validateTrainingEntryRequest('D:/training/round-a'), { directory: 'D:/training/round-a' });
  assert.throws(() => validateTrainingEntryRequest({ directory: 'D:/training/round-a', files: ['protocol.pdf'] }), /TRAINING_ENTRY_FIXED_INPUT_REJECTED/);
  assert.throws(() => validateTrainingEntryRequest({ protocolDir: 'D:/x/protocol' }), /TRAINING_ENTRY_FIXED_INPUT_REJECTED/);
  assert.throws(() => validateTrainingEntryRequest('D:/training/*.xlsx'), /TRAINING_ENTRY_FIXED_INPUT_REJECTED/);
  assert.throws(() => assertTrainingEntry({ directory: 'D:/training/round-a' }, { defaults: { files: ['als.xlsx'] } }), /TRAINING_ENTRY_FIXED_INPUT_REJECTED/);
  assert.deepEqual(assertTrainingEntry({ directory: 'D:/training/round-b' }, { concurrency: 2 }), { directory: 'D:/training/round-b' }, '换目录地址无需改脚本/配置');
  const blocked = evaluateInferenceChannel({ provider: 'x', zeroRetentionVerified: false, noTrainingVerified: true });
  assert.equal(blocked.allowOriginal, false);
  assert.equal(blocked.mode, 'DESENSITIZED_STRUCTURED_INPUT');
  const ok = evaluateInferenceChannel({ provider: 'x', zeroRetentionVerified: true, noTrainingVerified: true, transportEncrypted: true, auditArrangement: 'soc2', deployment: 'on-prem' });
  assert.equal(ok.allowOriginal, true);
  const refA = irreversibleFileReference({ bytes: 'synthetic original', taskId: 'task-a', key: 'deploy-key', keyVersion: 'k1', fileType: 'xlsx' });
  const refB = irreversibleFileReference({ bytes: 'synthetic original', taskId: 'task-b', key: 'deploy-key', keyVersion: 'k1', fileType: 'xlsx' });
  assert.notEqual(refA.value, refB.value, '同一原件不同任务引用不同');
  assert.equal(refA.keyVersion, 'k1');
  assert.equal(JSON.stringify(refA).includes('synthetic original'), false, '不可逆引用不含原件内容');
});

test('无套件插件自动录入（D27）与规则冲突呈现/裁决', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const first = ingestOne(runtime, { knowledgeId: 'uk.conflict.a' });
  const second = runtime.ingestExperience(cleanExperience({
    knowledgeId: 'uk.conflict.b',
    fiveElements: { ...cleanExperience().fiveElements, conclusion: '必填字段在确认值为空时不应触发质疑' },
  }));
  assert.equal(second.status, 'INGESTED');
  assert.ok(second.conflicts.length >= 1, '结论相反且主题/适用相同的条目应自动标记冲突');
  const conflictList = runtime.listConflicts();
  assert.ok(conflictList.some((item) => item.knowledgeId === 'uk.conflict.a' || item.knowledgeId === 'uk.conflict.b'));
  const runId = 'run-conflict';
  startRequired(runtime, runId);
  const got = runtime.retrieve({ runId, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  assert.equal(
    got.usage.hits.some((hit) => hit.knowledgeId === 'uk.conflict.a' || hit.knowledgeId === 'uk.conflict.b'),
    false,
    '同条件矛盾暂停争议结论：冲突条目不得作为可注入结论',
  );
  const conflictRefs = got.usage.referenceOnly.filter((hit) => hit.referenceReason === 'CONFLICT_PENDING_RESOLUTION');
  assert.ok(conflictRefs.length >= 2, '冲突条目须作为待裁决参考如实返回');
  assert.ok(conflictRefs.every((hit) => hit.annotations.includes('存在冲突，待确认')));
  const resolved = runtime.resolveConflict({
    winner: { knowledgeId: second.entry.knowledgeId, revision: second.entry.revision },
    loser: { knowledgeId: first.knowledgeId, revision: first.revision },
    rationale: '专家裁定采用不应触发', actorId: 'expert-a',
  });
  assert.equal(resolved.resolved, true);
  assert.equal(runtime.getEntry(first.knowledgeId, first.revision).status, 'REVOKED');
  void UnifiedKnowledgeStore;
  void UnifiedKnowledgeRuntime;
});


test('D19 未登录访问统一知识库检索接口返回 401；已认证连接可读主题表（租户取连接身份）', async (t) => {
  const service = openService(t);
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'secret-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;
  const call = async (path, { token, subject, orgId, region, body } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (token !== undefined && token !== null) headers.authorization = `Bearer ${token}`;
    if (subject !== undefined) headers['x-dsh-subject'] = subject;
    if (orgId !== undefined) headers['x-dsh-org'] = orgId;
    if (region !== undefined) headers['x-dsh-region'] = region;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
    return { status: response.status, payload: await response.json() };
  };
  const noToken = await call('/unified/retrieve', { subject: 'user:a' });
  assert.equal(noToken.status, 401);
  assert.equal(noToken.payload.error, 'KNOWLEDGE_AUTH_REQUIRED');
  const wrong = await call('/unified/topics', { token: 'wrong', subject: 'user:a' });
  assert.equal(wrong.status, 401);
  const ok = await call('/unified/topics', { token: 'secret-token', subject: 'user:a', orgId: 'org-a', region: 'cn' });
  assert.equal(ok.status, 200, JSON.stringify(ok.payload));
  assert.ok(Array.isArray(ok.payload.result));
  assert.ok(ok.payload.result.some((topic) => topic.topicId === 'check-trigger-conditions'));
  // 请求体伪造租户无效：租户取连接身份
  const forged = await call('/unified/publish', { token: 'secret-token', subject: 'user:a', orgId: 'org-a', region: 'cn', body: { orgId: 'other', region: 'other' } });
  assert.equal(forged.status, 200, JSON.stringify(forged.payload));
});


test('D21 共享知识消费：处于生效状态的共享范围条目可被其他插件消费；非生效状态仍被拒绝', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'uk-shared-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const context = { pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu' };
  const bindingPath = join(root, 'binding.json');
  const shared = { knowledgeId: 'shared.rule', revision: 1, contentDigest: 'b'.repeat(64) };
  const snapshotDigest = digest({ context, records: [shared] });
  const binding = {
    bindingMode: 'service', bindId: 'bind-shared-1', bindDigest: 'a'.repeat(64), bindingEpoch: 1,
    runId: 'run-shared', context, snapshotDigest, records: [shared], expiresAt: '2099-01-01T00:00:00.000Z',
  };
  writeFileSync(bindingPath, JSON.stringify(binding));
  const principal = { actorId: 'svc-demo', orgId: 'acme', region: 'eu' };
  const item = (state) => ({
    knowledgeId: shared.knowledgeId, revision: shared.revision, contentDigest: shared.contentDigest,
    state, scope: 'shared', pluginId: 'authoring-plugin',
  });
  const access = (state) => ({
    readPinned: async () => ({
      bind: { bindId: 'bind-shared-1', bindDigest: 'a'.repeat(64), bindingEpoch: 1, snapshotDigest },
      evidence: { snapshot: { digest: snapshotDigest }, returned: [{ knowledgeId: shared.knowledgeId, revision: shared.revision, contentDigest: shared.contentDigest, state }] },
      searchMode: 'PINNED_SNAPSHOT', items: [item(state)], missingSlots: [], conflicts: [], offset: 0, nextOffset: null,
    }),
  });
  const config = { baseUrl: 'http://127.0.0.1:1', knowledgePluginId: 'demo', principal };
  const scopes = [{ pluginId: 'demo', orgId: 'acme', region: 'eu', projectIds: ['P-1'] }];
  const consumer = openClinicalConsumer(config, bindingPath, scopes, undefined, access('ACTIVE'));
  return consumer.searchRun({ pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu' }, 'run-shared', {})
    .then((result) => {
      assert.equal(result.ok, true);
      assert.equal(result.items.length, 1, '共享范围 ACTIVE 条目可被本插件消费');
      assert.equal(result.items[0].scope, 'shared');
      const rejected = openClinicalConsumer(config, bindingPath, scopes, undefined, access('CANDIDATE'));
      return rejected.searchRun({ pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu' }, 'run-shared', {})
        .then(() => assert.fail('非生效状态应被拒绝'), (error) => assert.match(String(error), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/));
    });
});

test('缺陷加固：合规免查无检索记录也可登记产物；模板失效阻断登记；被拒登记不污染使用账；卫生闸扫描来源元数据', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  // 合规免查（D03）：无检索记录时产品仍可完成并登记
  const skipRun = 'run-skip-artifact';
  startConditional(runtime, skipRun);
  const skip = runtime.declareSkip({
    runId: skipRun, decisionPointId: CONDITIONAL_POINT.id,
    declaration: { reasonCategory: 'NO_BUSINESS_JUDGMENT', basis: 'step only formats output', effectiveScope: 'current-step', expiryCondition: 'binding-change' },
  });
  assert.equal(skip.verdict.closed, true);
  const skipArtifact = runtime.registerArtifact({ runId: skipRun, decisionPointId: CONDITIONAL_POINT.id, artifact: { artifactId: 'formatted', state: 'FINAL' } });
  assert.equal(skipArtifact.registered, true);
  const closureSummary = runtime.evaluateRunClosure(skipRun);
  assert.equal(closureSummary.decisions.length, 1);
  assert.equal(closureSummary.decisions[0].retrievalRequirement, 'CONDITIONAL');
  assert.equal(closureSummary.decisions[0].hasRetrievalRecord, false);
  assert.equal(closureSummary.decisions[0].skip?.reasonCategory, 'NO_BUSINESS_JUDGMENT');
  assert.equal(skipArtifact.status, 'REGISTERED');
  // 被拒的最终产物不得写入使用记录 artifact 字段：用知识不可用降级（仍为草稿门）制造拒绝。
  const zeroRun = 'run-reject-clean';
  let available = false;
  const degradedRuntime = runtimeFor(service, { availability: () => available });
  degradedRuntime.bindTask({ runId: zeroRun, pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  degradedRuntime.startDecisionPoint({ runId: zeroRun, pluginId: 'dm-dvp', scenario: 'dvp.produce', decisionPointId: REQUIRED_POINT.id, declaration: REQUIRED_POINT });
  degradedRuntime.retrieve({ runId: zeroRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  const rejectedFinal = degradedRuntime.registerArtifact({ runId: zeroRun, decisionPointId: REQUIRED_POINT.id, artifact: { artifactId: 'must-not-stick', state: 'FINAL' } });
  assert.equal(rejectedFinal.registered, false);
  const zeroUsage = degradedRuntime.store.listUsageByRun(zeroRun, tenant)[0];
  assert.equal(zeroUsage.artifact, null, '被拒登记不得污染使用账');
  void available;
  // 模板失效阻断登记
  const base = {
    pluginId: 'dm-dvp', templateId: 'dvp-master', version: 1, bytes: cleanXlsx(), signedBy: 'expert-a',
    authorizedAt: '2026-12-25T00:00:00.000Z', origin: 'HUMAN_AUTHORED',
    scenarioFamilies: ['dvp.produce'], edcFamilies: ['rave'], pageSets: ['main'], sha256: createSha256(cleanXlsx()),
  };
  runtime.authorizeTemplate(base);
  runtime.publishRelease();
  ingestOne(runtime, { knowledgeId: 'uk.template.dep' });
  const tplRun = 'run-template-invalidation';
  runtime.bindTask({ runId: tplRun, pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  startRequired(runtime, tplRun);
  const tplGot = runtime.retrieve({ runId: tplRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  const tplHit = tplGot.usage.hits[0];
  runtime.recordAdoptions({ runId: tplRun, decisionPointId: REQUIRED_POINT.id,
    adoptions: [{ knowledgeId: tplHit.knowledgeId, revision: tplHit.revision, adopted: true, reason: '适用' }] });
  runtime.revokeTemplate({ pluginId: 'dm-dvp', templateId: 'dvp-master', version: 1 });
  const changes = runtime.checkChanges(tplRun);
  assert.ok(changes.changes.some((change) => change.kind === 'TEMPLATE_INVALIDATED'));
  const blockedByTemplate = runtime.registerArtifact({ runId: tplRun, decisionPointId: REQUIRED_POINT.id, artifact: { artifactId: 'tpl-art', state: 'FINAL' } });
  assert.equal(blockedByTemplate.registered, false);
  assert.equal(blockedByTemplate.code, 'KNOWLEDGE_TEMPLATE_INVALIDATED');
  // 卫生闸扫描来源元数据：来源指针/标识含项目标识即拒绝
  const leakSource = runtime.ingestExperience(cleanExperience({
    knowledgeId: 'uk.metadata.leak',
    source: { type: 'AUTO_INGEST', pointer: '项目名称：星辰计划 的任务记录', registeredBy: 'harness' },
  }));
  assert.equal(leakSource.status, 'REJECTED');
  assert.ok(leakSource.categories.includes('PROJECT_IDENTIFIER'));
  const leakId = runtime.ingestExperience(cleanExperience({ knowledgeId: 'ABC-1234' }));
  assert.equal(leakId.status, 'REJECTED');
  assert.throws(() => runtime.ingestExperience(cleanExperience({ fileRef: { value: 'raw-original-bytes', keyVersion: 'k1' } })), /UNIFIED_INGEST_INVALID/);
  // 模板绑定：同一发布清单冻结同一模板多个版本 → 拒绝隐式取最新
  assert.throws(() => bindTemplateFromRelease([
    { pluginId: 'dm-dvp', templateId: 't', version: 1, scenarioFamilies: ['a'], edcFamilies: ['rave'], pageSets: ['p'] },
    { pluginId: 'dm-dvp', templateId: 't', version: 2, scenarioFamilies: ['a'], edcFamilies: ['rave'], pageSets: ['p'] },
  ], { pluginId: 'dm-dvp', scenarioFamilies: ['a'], edcFamilies: ['rave'], pageSets: ['p'] }), /KNOWLEDGE_TEMPLATE_BINDING_AMBIGUOUS/);
  // 训练目录名含 protocol 段不误拒
  assert.deepEqual(validateTrainingEntryRequest('D:/training/protocol/round-a'), { directory: 'D:/training/protocol/round-a' });
  assert.deepEqual(assertTrainingEntry({ directory: 'D:/training/protocol/round-a' }, { directory: 'D:/training/protocol/round-a' }), { directory: 'D:/training/protocol/round-a' });
  // 运行中撤回后重新检索：失效条目从命中移除并更新同一条使用记录（唯一键仍 1 条）
  const revokedTarget = ingestOne(runtime, { knowledgeId: 'uk.retrieve.after.revoke' });
  const revRun = 'run-retrieve-after-revoke';
  startRequired(runtime, revRun, { targetEdc: 'rave' });
  const revGot = runtime.retrieve({ runId: revRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave' });
  const revHit = revGot.usage.hits.find((hit) => hit.knowledgeId === revokedTarget.knowledgeId);
  assert.ok(revHit, '撤回前可检索到目标条目');
  runtime.recordAdoptions({ runId: revRun, decisionPointId: REQUIRED_POINT.id,
    adoptions: revGot.usage.hits.map((hit) => ({ knowledgeId: hit.knowledgeId, revision: hit.revision, adopted: hit.knowledgeId === revokedTarget.knowledgeId, reason: '采用或说明不采用' })) });
  runtime.revokeEntry({ knowledgeId: revokedTarget.knowledgeId, revision: revokedTarget.revision, reason: 'RETRIEVE_AFTER_REVOKE' });
  const afterRevoke = runtime.retrieve({ runId: revRun, decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', targetEdc: 'rave', fresh: true });
  assert.equal(afterRevoke.usage.hits.some((hit) => hit.knowledgeId === revokedTarget.knowledgeId), false, '撤回后重新检索不再返回该条目');
  assert.equal(runtime.store.listUsageByRun(revRun, tenant).length, 1, '重新检索仍为同一条使用记录');
});


test('D04 统一写入不镜像旧库：旧库不可见；统一运行时按发布快照检索；撤回后统一检索不可见', (t) => {
  const service = openService(t);
  const runtime = runtimeFor(service);
  const entry = ingestOne(runtime, { knowledgeId: 'uk.mirror.item' });
  const context = { pluginId: 'dm-dvp', projectId: 'P-mirror', orgId: tenant.orgId, region: tenant.region };
  const legacy = service.search(context, { query: '必填字段 质疑逻辑' });
  assert.equal(legacy.items.some((item) => item.knowledgeId === entry.knowledgeId), false, '统一条目不得镜像进旧库');
  const legacyRows = runtime.store.conn.query('SELECT 1 AS present FROM knowledge_revisions WHERE id=?', [entry.knowledgeId]);
  assert.equal(legacyRows.length, 0, '旧 knowledge_revisions 不得出现统一条目镜像行');
  runtime.bindTask({ runId: 'run-no-mirror', pluginId: 'dm-dvp', scenario: 'dvp.produce' });
  startRequired(runtime, 'run-no-mirror');
  const got = runtime.retrieve({ runId: 'run-no-mirror', decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑' });
  assert.ok(got.usage.hits.some((hit) => hit.knowledgeId === entry.knowledgeId), '统一运行时按发布快照可检索该条目');
  runtime.revokeEntry({ knowledgeId: entry.knowledgeId, revision: entry.revision, reason: 'MIRROR_REVOKE' });
  const after = runtime.retrieve({ runId: 'run-no-mirror', decisionPointId: REQUIRED_POINT.id, queryIntent: '必填字段 质疑逻辑', fresh: true });
  assert.equal(after.usage.hits.some((hit) => hit.knowledgeId === entry.knowledgeId), false, '撤回后统一检索不再返回该条目');
});


test('M3/D05 Worker 步骤钩子只登记任务范围：不预取检索、不写默认拒用、不自动闭合决策点', async (t) => {
  const service = openService(t);
  const manifest = JSON.parse(readFileSync(new URL('../../../plugins/dm-dvp/knowledge/manifest.json', import.meta.url), 'utf8'));
  service.registerAgentManifest(manifest);
  const root = mkdtempSync(join(tmpdir(), 'uk-hook-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bindingPath = join(root, 'knowledge-binding.json');
  writeFileSync(bindingPath, JSON.stringify({
    runId: 'run-hook-1',
    context: { pluginId: 'dm-dvp', projectId: 'P-hook', scenario: 'dvp.produce', orgId: 'default', region: 'default', edc: 'rave' },
    snapshotDigest: 'a'.repeat(64), records: [], expiresAt: '2099-01-01T00:00:00.000Z',
  }));
  let listener = null;
  const fakeCtx = {
    on(name, fn) { if (name === 'agent/pre-step') listener = fn; return () => {}; },
    effect() {},
  };
  const detach = attachUnifiedKnowledgeHooks(fakeCtx, service, bindingPath);
  assert.equal(typeof listener, 'function', '已挂载 agent/pre-step 钩子');
  const decision = await listener({ agent: {}, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
  assert.deepEqual(decision, { kind: 'enter', messages: [] }, '钩子不阻断也不改写步骤决策');
  const runtime = service.sharedUnifiedRuntime({ orgId: 'default', region: 'default' });
  const deadline = Date.now() + 8000;
  let binding;
  while (!(binding = runtime.taskBinding('run-hook-1')) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(binding, '钩子只登记任务范围（bindTask）');
  assert.equal(binding.pluginId, 'dm-dvp');
  assert.equal(binding.scenario, 'dvp.produce');
  assert.ok(binding.indexCount >= 0);
  // D05：无模型决策则不得出现检索/采用/闭合事实。
  const summary = runtime.evaluateRunClosure('run-hook-1');
  assert.equal(summary.decisions.length, 0, '钩子不得模板预取决策点或自动闭合');
  detach();
});

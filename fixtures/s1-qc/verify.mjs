#!/usr/bin/env node
// fixtures/s1-qc/verify.mjs — D19 评分模板完整性校验（node 内置模块，无外部依赖）
//  1) 重算 MANIFEST.json 中每个文件的 sha256 与字节数，检测未登记文件。
//  2) DVP 评分模板结构不变量：条目与 D13 黄金集一致、关键标记可推导、结论/评阅人/阈值/汇总留空、三态声明正确。
//  3) Listing 评分模板结构不变量：八维覆盖、A/B 组齐、不继承 T1–T6、结论/汇总留空。
//  4) 与 D13 冻结夹具的摘要绑定：被引用文件必须存在且摘要与 fixtures/s1-pilot/MANIFEST.json 一致。
// 全绿输出末行 `RESULT: PASS` 且退出码 0；任何失败非零退出。

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PILOT = join(ROOT, '..', 's1-pilot');
const MANIFEST_PATH = join(ROOT, 'MANIFEST.json');

const failures = [];
const passes = [];
const ok = (m) => passes.push(m);
const bad = (m) => failures.push(m);
const toPosix = (p) => p.split(sep).join('/');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const readJson = (abs) => JSON.parse(readFileSync(abs, 'utf8'));
const triDomain = ['PASS', 'N/A', 'UNKNOWN', 'NOT_RUN'];
const TH_PATTERN = /^TH-\d{2}$/;
const isNullish = (v) => v === null;

function walk(dir) {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(full));
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function collectKeys(value, out = new Set()) {
  if (Array.isArray(value)) { for (const v of value) collectKeys(v, out); return out; }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) { out.add(k); collectKeys(v, out); }
  }
  return out;
}

// ---------- 1) 摘要与文件集校验 ----------
function verifyDigests() {
  if (!existsSync(MANIFEST_PATH)) { bad('MANIFEST.json 不存在'); return; }
  let manifest;
  try { manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')); }
  catch (e) { bad(`MANIFEST.json 解析失败: ${e.message}`); return; }

  for (const key of ['fixtureSet', 'version', 'frozenDate', 'files', 'boundary']) {
    if (!(key in manifest)) bad(`MANIFEST.json 缺字段: ${key}`);
  }
  if (manifest.fixtureSet !== 's1-qc') bad(`manifest.fixtureSet 应为 s1-qc，实际 ${manifest.fixtureSet}`);
  else ok('manifest.fixtureSet = s1-qc');
  if (manifest.ticket !== 'D19') bad(`manifest.ticket 应为 D19，实际 ${manifest.ticket}`);
  else ok('manifest.ticket = D19');
  if (manifest.boundary?.generationAgentAccess !== 'denied') bad('manifest.boundary.generationAgentAccess 应为 denied');
  else ok('manifest.boundary.generationAgentAccess = denied（评阅侧资产隔离）');
  if (manifest.boundary?.containsRealPatientData !== false || manifest.boundary?.containsRealClinicalBodyText !== false) {
    bad('manifest.boundary 应声明不含真实患者数据与临床正文');
  } else ok('manifest.boundary 声明合成边界（无真实患者数据/正文）');
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) { bad('MANIFEST.json files 为空或非数组'); return; }
  if (!manifest.frozenDate || !/^\d{4}-\d{2}-\d{2}$/.test(manifest.frozenDate)) bad(`frozenDate 非 YYYY-MM-DD: ${manifest.frozenDate}`);

  const declared = new Map();
  for (const f of manifest.files) {
    if (!f.path || !f.sha256) { bad(`MANIFEST 条目缺 path/sha256: ${JSON.stringify(f)}`); continue; }
    if (declared.has(f.path)) bad(`MANIFEST 重复条目: ${f.path}`);
    declared.set(f.path, f);
  }

  const actual = walk(ROOT).map((full) => toPosix(relative(ROOT, full))).filter((rel) => rel !== 'MANIFEST.json');

  for (const [rel, f] of declared) {
    const full = join(ROOT, rel);
    if (!existsSync(full) || !statSync(full).isFile()) { bad(`声明文件缺失: ${rel}`); continue; }
    const buf = readFileSync(full);
    const digest = sha256(buf);
    if (digest !== f.sha256) bad(`摘要不符: ${rel}\n    期望 ${f.sha256}\n    实际 ${digest}`);
    else if (typeof f.bytes === 'number' && f.bytes !== buf.length) bad(`字节数不符: ${rel} 期望 ${f.bytes} 实际 ${buf.length}`);
    else ok(`摘要一致: ${rel}`);
  }

  for (const rel of actual) if (!declared.has(rel)) bad(`未登记文件（受控外新增）: ${rel}`);
  ok(`文件集核对: 声明 ${declared.size} 个 / 实际 ${actual.length} 个`);
}

// ---------- 2) DVP 评分模板 ----------
function verifyDvpTemplate() {
  const p = join(ROOT, 'templates', 'dvp-scoring-template.json');
  if (!existsSync(p)) { bad('缺 templates/dvp-scoring-template.json'); return; }
  let t;
  try { t = readJson(p); } catch (e) { bad(`DVP 模板解析失败: ${e.message}`); return; }

  const label = 'DVP 模板';
  if (t.status !== 'TEMPLATE-UNFILLED') bad(`${label} status 应为 TEMPLATE-UNFILLED: ${t.status}`);
  else ok(`${label} status = TEMPLATE-UNFILLED`);
  if (t.fixtureId !== 'qc.dvp-scoring-template') bad(`${label} fixtureId 不符: ${t.fixtureId}`);
  else ok(`${label} fixtureId = qc.dvp-scoring-template`);

  // 三态声明
  const legend = t.triStateLegend ?? {};
  const missingExcluded = ['N/A', 'UNKNOWN', 'NOT_RUN'].filter((x) => !(legend.excludedFromPass ?? []).includes(x));
  if (missingExcluded.length) bad(`${label} excludedFromPass 缺: ${missingExcluded.join(', ')}`);
  else ok(`${label} 声明 UNKNOWN/N/A/NOT_RUN 不计入通过`);
  if (JSON.stringify(legend.countsAsPass) !== JSON.stringify(['PASS'])) bad(`${label} countsAsPass 应只含 PASS: ${JSON.stringify(legend.countsAsPass)}`);
  else ok(`${label} countsAsPass = [PASS]`);

  // 隔离与声明
  if (t.visibility?.generationAgentAccess !== 'denied') bad(`${label} visibility.generationAgentAccess 应为 denied`);
  else ok(`${label} 对生成 Agent 声明 denied`);
  if (t.declaration?.containsConclusion !== false) bad(`${label} declaration.containsConclusion 应为 false`);
  else ok(`${label} 声明不含结论`);
  if (!t.declaration?.boundToFixture) bad(`${label} 缺 declaration.boundToFixture`);
  else ok(`${label} 声明绑定 D13 黄金集`);

  // 与 D13 黄金集的结构一致
  const goldenPath = join(PILOT, 'dvp', 'rule-expectations.json');
  if (!existsSync(goldenPath)) { bad('D13 dvp/rule-expectations.json 不存在，无法核对条目'); return; }
  const golden = readJson(goldenPath);
  const goldenRules = golden.rules ?? [];
  const items = t.items ?? [];
  if (items.length !== goldenRules.length) bad(`${label} 条目数 ${items.length} != D13 规则数 ${goldenRules.length}`);
  else ok(`${label} 条目数与 D13 黄金集一致 = ${items.length}`);

  const byId = new Map(goldenRules.map((r) => [r.id, r]));
  const seen = new Set();
  for (const it of items) {
    if (seen.has(it.itemId)) bad(`${label} itemId 重复: ${it.itemId}`);
    seen.add(it.itemId);
    const g = byId.get(it.ruleId);
    if (!g) { bad(`${label} 条目引用未知规则: ${it.ruleId}`); continue; }
    if (g.category !== it.category) bad(`${label} ${it.ruleId} category 不符: 期望 ${g.category} 实际 ${it.category}`);
    if (JSON.stringify(g.cqf) !== JSON.stringify(it.cqf)) bad(`${label} ${it.ruleId} cqf 不符: 期望 ${JSON.stringify(g.cqf)} 实际 ${JSON.stringify(it.cqf)}`);
    const critical = (it.cqf ?? []).some((c) => (t.criticalCqfSet ?? []).includes(c));
    if (it.critical !== critical) bad(`${label} ${it.ruleId} critical 标记与 criticalCqfSet 推导不符: ${it.critical} vs ${critical}`);
    for (const f of ['sourceCoordinate', 'expected', 'measured', 'conclusion', 'evidenceRef', 'note']) {
      if (!isNullish(it[f])) bad(`${label} ${it.itemId}.${f} 应为 null（模板未填写）: ${JSON.stringify(it[f])}`);
    }
    if (it.conclusion !== null && !triDomain.includes(it.conclusion)) bad(`${label} ${it.itemId}.conclusion 非法: ${it.conclusion}`);
  }
  if (!items.some((it) => it.critical)) bad(`${label} 应至少有一个关键项`);
  else ok(`${label} 关键项标记可推导且存在`);
  const stillFilled = items.filter((it) => it.sourceCoordinate !== null || it.expected !== null || it.measured !== null || it.conclusion !== null);
  if (stillFilled.length) bad(`${label} 有 ${stillFilled.length} 条已被填写（模板须保持空白）`);
  else ok(`${label} 全部条目保持空白（来源坐标/预期/实测/结论均为 null）`);

  // 评阅人 / 受评绑定 / 阈值 / 抽样
  for (const f of ['reviewerRole', 'reviewerIndependentFromGenerator', 'conflictOfInterestDeclared', 'reviewDate', 'signatureRef', 'blindAccessLogRef']) {
    if (!isNullish(t.reviewerFields?.[f])) bad(`${label} reviewerFields.${f} 应为 null`);
  }
  ok(`${label} 评阅人字段全部留空`);
  for (const f of ['runId', 'artifactDigest', 'releaseRef', 'modelRoute', 'knowledgeBindingRef']) {
    if (!isNullish(t.artifactUnderReview?.[f])) bad(`${label} artifactUnderReview.${f} 应为 null`);
  }
  for (const f of ['protocol', 'alsStructure', 'template']) {
    if (!isNullish(t.artifactUnderReview?.inputDigests?.[f])) bad(`${label} artifactUnderReview.inputDigests.${f} 应为 null`);
  }
  ok(`${label} 受评绑定字段全部留空`);

  verifyThresholds(t.thresholds, label);
  if (!isNullish(t.sampling?.ratio)) bad(`${label} sampling.ratio 应为 null（TH-10 留空）`);
  else if (t.sampling?.ratioRef !== 'TH-10') bad(`${label} sampling.ratioRef 应为 TH-10: ${t.sampling?.ratioRef}`);
  else ok(`${label} 抽样比例留空并指向 TH-10`);
  if (!isNullish(t.sampling?.denominator)) bad(`${label} sampling.denominator 应为 null`);
  else ok(`${label} 抽样分母留空`);
  if (typeof t.sampling?.seed !== 'number' || !t.sampling?.seedRef) bad(`${label} sampling 应记录 seed 与 seedRef`);
  else ok(`${label} 抽样种子可复现且引用 D13`);

  // 汇总
  if (t.summary?.totalItems !== items.length) bad(`${label} summary.totalItems 不符: ${t.summary?.totalItems}`);
  else ok(`${label} summary.totalItems = ${items.length}`);
  const wantCritical = items.filter((it) => it.critical).length;
  if (t.summary?.criticalItems !== wantCritical) bad(`${label} summary.criticalItems 不符: 期望 ${wantCritical} 实际 ${t.summary?.criticalItems}`);
  else ok(`${label} summary.criticalItems = ${wantCritical}`);
  for (const k of triDomain) {
    if (!isNullish(t.summary?.counts?.[k])) bad(`${label} summary.counts.${k} 应为 null`);
  }
  for (const k of ['passDenominator', 'naDenominator', 'unknownDenominator', 'notRunDenominator']) {
    if (!isNullish(t.summary?.denominators?.[k])) bad(`${label} summary.denominators.${k} 应为 null`);
  }
  if (!isNullish(t.summary?.sampledItems)) bad(`${label} summary.sampledItems 应为 null`);
  if (!isNullish(t.summary?.percent)) bad(`${label} summary.percent 应为 null（不得只报单一百分比）`);
  if (t.summary?.passStrictlyExcludesUnknown !== true) bad(`${label} summary.passStrictlyExcludesUnknown 应为 true`);
  else ok(`${label} 汇总三态计数/分母/百分比全部留空，且未知不折算通过`);
  if (!Array.isArray(t.discrepancyLog) || t.discrepancyLog.length !== 0) bad(`${label} discrepancyLog 冻结时应为空数组`);
  else ok(`${label} discrepancyLog 为空`);

  // 不得复制答案键字段
  const keys = collectKeys(t);
  if (keys.has('expectedConclusion')) bad(`${label} 不得包含 expectedConclusion（答案键字段）`);
  else ok(`${label} 未复制 D13 答案键字段`);
}

// ---------- 3) Listing 评分模板 ----------
const REQ_DIMENSIONS = ['key', 'rows', 'attribution', 'ruleHits', 'necessaryOutputs', 'rerunDiff', 'boundaryCases', 'nonInheritance'];
const PER_BATCH_DIMENSIONS = ['key', 'rows', 'ruleHits', 'necessaryOutputs'];

function verifyListingTemplate() {
  const p = join(ROOT, 'templates', 'listing-scoring-template.json');
  if (!existsSync(p)) { bad('缺 templates/listing-scoring-template.json'); return; }
  let t;
  try { t = readJson(p); } catch (e) { bad(`Listing 模板解析失败: ${e.message}`); return; }
  const label = 'Listing 模板';

  if (t.status !== 'TEMPLATE-UNFILLED') bad(`${label} status 应为 TEMPLATE-UNFILLED: ${t.status}`);
  else ok(`${label} status = TEMPLATE-UNFILLED`);
  if (t.fixtureId !== 'qc.listing-scoring-template') bad(`${label} fixtureId 不符: ${t.fixtureId}`);
  else ok(`${label} fixtureId = qc.listing-scoring-template`);
  if (t.visibility?.generationAgentAccess !== 'denied') bad(`${label} visibility.generationAgentAccess 应为 denied`);
  else ok(`${label} 对生成 Agent 声明 denied`);

  const legend = t.triStateLegend ?? {};
  if (!['N/A', 'UNKNOWN', 'NOT_RUN'].every((x) => (legend.excludedFromPass ?? []).includes(x))) bad(`${label} excludedFromPass 缺项`);
  else ok(`${label} 声明 UNKNOWN/N/A/NOT_RUN 不计入通过`);
  if (JSON.stringify(legend.countsAsPass) !== JSON.stringify(['PASS'])) bad(`${label} countsAsPass 应只含 PASS`);
  else ok(`${label} countsAsPass = [PASS]`);

  // 批次与维度
  if (!t.batches || !t.batches.A || !t.batches.B) bad(`${label} 必须声明批次 A 与 B`);
  else ok(`${label} 声明批次 A / B`);
  const declaredDims = t.dimensions ?? [];
  if (JSON.stringify(declaredDims) !== JSON.stringify(REQ_DIMENSIONS)) bad(`${label} dimensions 与 D07 §2.3 八维不符: ${JSON.stringify(declaredDims)}`);
  else ok(`${label} dimensions 覆盖八维`);
  const checklist = t.checklist ?? [];
  const covered = new Set(checklist.map((c) => c.dimension));
  const missing = REQ_DIMENSIONS.filter((d) => !covered.has(d));
  if (missing.length) bad(`${label} checklist 未覆盖维度: ${missing.join(', ')}`);
  else ok(`${label} checklist 覆盖全部八个维度`);
  for (const batch of ['A', 'B']) {
    for (const d of PER_BATCH_DIMENSIONS) {
      if (!checklist.some((c) => c.batch === batch && c.dimension === d)) bad(`${label} 批次 ${batch} 缺维度 ${d}`);
    }
  }
  ok(`${label} A/B 各自含 键/行数/命中/必要输出`);

  const ids = new Set();
  for (const c of checklist) {
    if (!c.checkId) { bad(`${label} checklist 条目缺 checkId`); continue; }
    if (ids.has(c.checkId)) bad(`${label} checkId 重复: ${c.checkId}`);
    ids.add(c.checkId);
    for (const f of ['expected', 'measured', 'conclusion', 'note']) {
      if (!isNullish(c[f])) bad(`${label} ${c.checkId}.${f} 应为 null: ${JSON.stringify(c[f])}`);
    }
    for (const ref of c.refs ?? []) {
      if (!TH_PATTERN.test(ref) && !/^CQF-LST-\d{2}$/.test(ref)) bad(`${label} ${c.checkId} 引用非法: ${ref}`);
    }
    if (!c.goldenRef) bad(`${label} ${c.checkId} 缺 goldenRef`);
  }
  if (!checklist.some((c) => (c.refs ?? []).some((r) => TH_PATTERN.test(r)))) bad(`${label} checklist 未引用任何 TH-xx`);
  else ok(`${label} 核对项引用 TH-xx/CQF-LST 且全部留空`);

  // 复跑要求与不继承
  const rr = t.rerunRequirements ?? {};
  if (!['独立人员', '独立环境', '独立运行'].every((x) => (rr.independence ?? []).includes(x))) bad(`${label} rerunRequirements.independence 缺独立三要素`);
  else ok(`${label} 独立人员/环境/运行三要素齐全`);
  if (rr.reusedGeneratorResults !== false) bad(`${label} rerunRequirements.reusedGeneratorResults 应为 false`);
  else ok(`${label} 声明不复用生成者运行结果`);
  for (const caseId of ['BC-EMPTY', 'BC-SINGLE', 'BC-MISSING-KEY', 'BC-SWAP']) {
    if (!(rr.scenarioCoverage ?? []).some((x) => x.includes(caseId))) bad(`${label} scenarioCoverage 缺 ${caseId}`);
  }
  ok(`${label} 必覆盖场景 BC-EMPTY/SINGLE/MISSING-KEY/SWAP 齐全`);

  const ni = t.nonInheritance ?? {};
  const triggerIds = (ni.triggers ?? []).map((x) => x.id);
  if (JSON.stringify(triggerIds) !== JSON.stringify(['T1', 'T2', 'T3', 'T4', 'T5', 'T6'])) bad(`${label} nonInheritance.triggers 应为 T1–T6: ${JSON.stringify(triggerIds)}`);
  else ok(`${label} 不继承触发 T1–T6 齐全`);
  if (ni.default !== '不继承') bad(`${label} nonInheritance.default 应为 不继承: ${ni.default}`);
  else ok(`${label} 默认不继承`);
  if (!isNullish(ni.decision)) bad(`${label} nonInheritance.decision 应为 null（待评阅人判定）`);
  else ok(`${label} 不继承判定留空`);

  // 环境 / 差异 / 修订 / 汇总
  for (const f of ['rVersion', 'dependencyDigest', 'programDigest', 'executionRole', 'runStart', 'runEnd']) {
    if (!isNullish(t.environment?.[f])) bad(`${label} environment.${f} 应为 null`);
  }
  if (!Array.isArray(t.environment?.runLogRefs) || t.environment.runLogRefs.length !== 0) bad(`${label} environment.runLogRefs 冻结时应为空数组`);
  else ok(`${label} 环境与运行日志引用留空`);
  if (!Array.isArray(t.diffLog) || t.diffLog.length !== 0) bad(`${label} diffLog 冻结时应为空数组`);
  else ok(`${label} diffLog 为空`);
  if (!isNullish(t.revisionMap?.overwriteDetected)) bad(`${label} revisionMap.overwriteDetected 应为 null`);
  else ok(`${label} revisionMap 待填`);

  verifyThresholds(t.thresholds, label);

  if (t.summary?.totalChecks !== checklist.length) bad(`${label} summary.totalChecks 不符: ${t.summary?.totalChecks}`);
  else ok(`${label} summary.totalChecks = ${checklist.length}`);
  for (const k of triDomain) {
    if (!isNullish(t.summary?.counts?.[k])) bad(`${label} summary.counts.${k} 应为 null`);
  }
  for (const k of ['passDenominator', 'naDenominator', 'unknownDenominator', 'notRunDenominator']) {
    if (!isNullish(t.summary?.denominators?.[k])) bad(`${label} summary.denominators.${k} 应为 null`);
  }
  if (!isNullish(t.summary?.sampledChecks)) bad(`${label} summary.sampledChecks 应为 null`);
  if (!isNullish(t.summary?.percent)) bad(`${label} summary.percent 应为 null`);
  if (t.summary?.passStrictlyExcludesUnknown !== true) bad(`${label} summary.passStrictlyExcludesUnknown 应为 true`);
  else ok(`${label} 汇总三态计数/分母/百分比全部留空，且未知不折算通过`);

  const keys = collectKeys(t);
  if (keys.has('expectedConclusion')) bad(`${label} 不得包含 expectedConclusion（答案键字段）`);
  else ok(`${label} 未复制 D13 答案键字段`);
}

// ---------- 阈值:全部 null 且每个有 TH-xx 引用 ----------
function verifyThresholds(thresholds, label) {
  if (!thresholds || typeof thresholds !== 'object') { bad(`${label} 缺 thresholds 区块`); return; }
  const valueKeys = Object.keys(thresholds).filter((k) => !k.endsWith('Ref') && k !== 'thresholdStatus');
  const refKeys = Object.keys(thresholds).filter((k) => k.endsWith('Ref'));
  let dirty = 0;
  for (const k of valueKeys) {
    if (!isNullish(thresholds[k])) { bad(`${label} thresholds.${k} 应为 null（数值留空待签）：${JSON.stringify(thresholds[k])}`); dirty += 1; }
    const refKey = `${k}Ref`;
    if (!refKeys.includes(refKey)) bad(`${label} thresholds.${k} 缺 ${refKey} 引用`);
    else if (!TH_PATTERN.test(thresholds[refKey])) bad(`${label} thresholds.${refKey} 非 TH-xx: ${thresholds[refKey]}`);
  }
  if (thresholds.thresholdStatus !== '【待签署】') bad(`${label} thresholds.thresholdStatus 应为【待签署】: ${thresholds.thresholdStatus}`);
  if (dirty === 0) ok(`${label} 全部阈值数值留空，引用均为 TH-xx（${valueKeys.length} 项）`);
}

// ---------- 4) 与 D13 的摘要绑定 ----------
const BOUND_FILES = [
  'dvp/rule-expectations.json',
  'listing/scenario-expectations.json',
  'listing/business-keys.json',
  'listing/batch-A.csv',
  'listing/batch-B.csv',
  'blind/blind-answers.json',
  'blind/sampling-plan.json',
];

function verifyPilotBinding() {
  const pilotManifestPath = join(PILOT, 'MANIFEST.json');
  if (!existsSync(pilotManifestPath)) { bad('D13 fixtures/s1-pilot/MANIFEST.json 缺失'); return; }
  const pm = readJson(pilotManifestPath);
  if (pm.fixtureSet !== 's1-pilot') bad(`D13 manifest.fixtureSet 不符: ${pm.fixtureSet}`);
  else ok(`D13 夹具可读（${pm.fixtureSet} ${pm.version} · ${pm.frozenDate}）`);
  const byPath = new Map((pm.files ?? []).map((f) => [f.path, f]));

  for (const rel of BOUND_FILES) {
    const declared = byPath.get(rel);
    if (!declared) { bad(`D13 manifest 未登记被引用文件: ${rel}`); continue; }
    const full = join(PILOT, rel);
    if (!existsSync(full)) { bad(`D13 被引用文件缺失: ${rel}`); continue; }
    const buf = readFileSync(full);
    if (sha256(buf) !== declared.sha256) bad(`D13 被引用文件摘要与自身清单不符（D13 已被改动？）: ${rel}`);
    else ok(`D13 绑定一致: ${rel}`);
  }
}

// ---------- run ----------
console.log(`校验评分模板: ${toPosix(relative(process.cwd(), ROOT)) || ROOT}`);
verifyDigests();
verifyDvpTemplate();
verifyListingTemplate();
verifyPilotBinding();

for (const m of passes) console.log(`  [PASS] ${m}`);
if (failures.length) {
  console.error('\n失败项:');
  for (const m of failures) console.error(`  [FAIL] ${m}`);
  console.error(`\nRESULT: FAIL (${failures.length} 项失败 / ${passes.length} 项通过)`);
  process.exit(1);
}
console.log(`\nRESULT: PASS (${passes.length} 项检查全绿)`);
process.exit(0);
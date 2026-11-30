#!/usr/bin/env node
// fixtures/s1-rehearsal/verify.mjs — D25 程序彩排资产校验（node 内置模块，无外部依赖）
//  1) 重算 MANIFEST.json 中每个文件的 sha256 与字节数，检测未登记文件。
//  2) DVP 已填样例：条目与 D13 黄金集一致、三态填写完整、measuredFacts 由来源复算、汇总闭合、结论与黄金集/答案键一致。
//  3) Listing 已填样例：12 项与模板一致、measuredFacts 由 batch-A/B.csv 重算、归属与差异逐项核对、汇总闭合。
//  4) program-issues.json：编号/字段/类别/计数自洽。
//  5) 与 D13 冻结夹具的摘要绑定；与彩排记录文档的问题号一致性。
// 全绿输出末行 `RESULT: PASS` 且退出码 0；任何失败非零退出。

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PILOT = join(ROOT, '..', 's1-pilot');
const QC = join(ROOT, '..', 's1-qc');
const REPO = join(ROOT, '..', '..');
const DOC = join(REPO, 'docs', 'DEV-D25-REHEARSAL-RECORD.md');
const MANIFEST_PATH = join(ROOT, 'MANIFEST.json');

const failures = [];
const passes = [];
const ok = (m) => passes.push(m);
const bad = (m) => failures.push(m);
const toPosix = (p) => p.split(sep).join('/');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const readJson = (abs, label) => {
  try { return JSON.parse(readFileSync(abs, 'utf8')); }
  catch (e) { bad(`${label} 解析失败: ${e.message}`); return null; }
};
const TRI = ['PASS', 'N/A', 'UNKNOWN', 'NOT_RUN'];
const TH = /^TH-\d{2}$/;
const isNullish = (v) => v === null;
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function walk(dir) {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(full));
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function parseCsvAbs(abs) {
  const text = readFileSync(abs, 'utf8').replace(/^﻿/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = lines[0].split(',').map((c) => c.trim());
  const rows = lines.slice(1).map((line) => {
    const cells = line.split(',');
    const row = {};
    header.forEach((h, i) => { row[h] = (cells[i] ?? '').trim(); });
    return row;
  });
  return { header, rows };
}

// ---------- 1) 摘要与文件集 ----------
function verifyDigests() {
  if (!existsSync(MANIFEST_PATH)) { bad('MANIFEST.json 不存在'); return; }
  const manifest = readJson(MANIFEST_PATH, 'MANIFEST.json');
  if (!manifest) return;

  for (const key of ['fixtureSet', 'ticket', 'version', 'frozenDate', 'files', 'boundary']) {
    if (!(key in manifest)) bad(`MANIFEST.json 缺字段: ${key}`);
  }
  if (manifest.fixtureSet !== 's1-rehearsal') bad(`manifest.fixtureSet 应为 s1-rehearsal: ${manifest.fixtureSet}`);
  else ok('manifest.fixtureSet = s1-rehearsal');
  if (manifest.ticket !== 'D25') bad(`manifest.ticket 应为 D25: ${manifest.ticket}`);
  else ok('manifest.ticket = D25');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(manifest.frozenDate ?? '')) bad(`frozenDate 非 YYYY-MM-DD: ${manifest.frozenDate}`);

  const b = manifest.boundary ?? {};
  if (b.generationAgentAccess !== 'denied') bad('boundary.generationAgentAccess 应为 denied');
  else ok('boundary.generationAgentAccess = denied（评阅侧资产隔离）');
  if (b.containsRealPatientData !== false || b.containsRealClinicalBodyText !== false) bad('boundary 应声明不含真实患者数据与临床正文');
  else ok('boundary 声明合成边界（无真实患者数据/正文）');
  if (b.containsConclusion !== 'rehearsal-only') bad(`boundary.containsConclusion 应为 rehearsal-only: ${b.containsConclusion}`);
  else ok('boundary.containsConclusion = rehearsal-only（结论仅限彩排）');
  if (b.evidenceLevel !== 'REHEARSAL_ONLY') bad(`boundary.evidenceLevel 应为 REHEARSAL_ONLY: ${b.evidenceLevel}`);
  else ok('boundary.evidenceLevel = REHEARSAL_ONLY（不属 D06 任何证据级别）');

  const declared = new Map();
  for (const f of manifest.files ?? []) {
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

// ---------- 公共：阈值区与扩展字段 ----------
function thresholdKeys(obj) {
  return Object.keys(obj ?? {}).filter((k) => !k.endsWith('Ref') && k !== 'thresholdStatus');
}

function verifyThresholdsBlock(t, label) {
  if (!t.thresholds || typeof t.thresholds !== 'object') { bad(`${label} 缺 thresholds 区块`); return; }
  let dirty = 0;
  for (const k of thresholdKeys(t.thresholds)) {
    if (!isNullish(t.thresholds[k])) { bad(`${label} thresholds.${k} 应保持 null（阈值未签）: ${JSON.stringify(t.thresholds[k])}`); dirty += 1; }
    if (!TH.test(t.thresholds[`${k}Ref`] ?? '')) bad(`${label} thresholds.${k}Ref 应为 TH-xx: ${t.thresholds[`${k}Ref`]}`);
  }
  if (t.thresholds.thresholdStatus !== '【待签署】') bad(`${label} thresholdStatus 应为【待签署】: ${t.thresholds.thresholdStatus}`);
  if (dirty === 0) ok(`${label} 阈值数值全部留空且引用 TH-xx（${thresholdKeys(t.thresholds).length} 项）`);
}

function verifyExtensions(t, label, issueIds) {
  const ext = t.templateExtensions ?? [];
  if (!Array.isArray(ext) || ext.length < 3) { bad(`${label} templateExtensions 应至少 3 项（字段缺口的实证）`); return; }
  let i = 0;
  for (const e of ext) {
    if (!nonEmpty(e.field)) bad(`${label} templateExtensions[${i}] 缺 field`);
    if (!issueIds.has(e.reasonRef)) bad(`${label} templateExtensions[${i}] reasonRef 不在问题登记: ${e.reasonRef}`);
    if (!nonEmpty(e.note)) bad(`${label} templateExtensions[${i}] 缺 note`);
    i += 1;
  }
  ok(`${label} ${ext.length} 条模板扩展字段均指向已登记问题`);
}

// ---------- 2) DVP 已填样例 ----------
function verifyDvpFilled(issueIds) {
  const p = join(ROOT, 'dvp', 'scoring-filled.json');
  if (!existsSync(p)) { bad('缺 dvp/scoring-filled.json'); return; }
  const t = readJson(p, 'DVP 已填样例');
  if (!t) return;
  const label = 'DVP 已填样例';

  if (t.status !== 'FILLED-REHEARSAL') bad(`${label} status 应为 FILLED-REHEARSAL: ${t.status}`);
  else ok(`${label} status = FILLED-REHEARSAL`);
  if (t.fixtureId !== 's1-rehearsal.dvp-scoring-filled') bad(`${label} fixtureId 不符: ${t.fixtureId}`);

  const templatePath = join(QC, 'templates', 'dvp-scoring-template.json');
  if (!existsSync(templatePath)) { bad('D19 DVP 模板缺失，无法核对形状'); return; }
  const tpl = readJson(templatePath, 'D19 DVP 模板');
  if (!tpl) return;

  // 彩排声明
  const r = t.rehearsal ?? {};
  for (const [k, v] of [['generatorRunExists', false], ['modelInvoked', false], ['servicesStarted', false],
    ['realClinicalBodyRead', false], ['thresholdsSigned', false], ['answerKeyReadBeforeStage1', true]]) {
    if (r[k] !== v) bad(`${label} rehearsal.${k} 应为 ${v}: ${r[k]}`);
  }
  if (r.evidenceLevel !== 'REHEARSAL_ONLY') bad(`${label} rehearsal.evidenceLevel 应为 REHEARSAL_ONLY`);
  else ok(`${label} 声明无生成 Run/无模型/无服务，证据级别 REHEARSAL_ONLY`);
  if (!Array.isArray(r.limitations) || r.limitations.length < 4) bad(`${label} rehearsal.limitations 应至少 4 条`);
  else ok(`${label} 局限声明 ${r.limitations.length} 条`);
  if (!existsSync(join(ROOT, '..', '..', r.blindAccessRecordRef ?? ''))) bad(`${label} blindAccessRecordRef 指向的文件不存在: ${r.blindAccessRecordRef}`);
  else ok(`${label} 盲测访问记录存在`);

  if (t.declaration?.containsConclusion !== true) bad(`${label} 应声明 containsConclusion=true（已填样例含彩排结论）`);
  else if (!nonEmpty(t.declaration?.containsConclusionNote)) bad(`${label} 含结论时须给 containsConclusionNote`);
  else ok(`${label} 结论声明为彩排结论（非业务 QC）`);
  if (t.declaration?.containsRealClinicalBodyText !== false || t.declaration?.containsRealPatientData !== false) {
    bad(`${label} 应声明不含真实临床正文/患者数据`);
  } else ok(`${label} 声明合成边界`);

  // 条目与 D13 黄金集
  const golden = readJson(join(PILOT, 'dvp', 'rule-expectations.json'), 'D13 黄金集');
  const blind = readJson(join(PILOT, 'blind', 'blind-answers.json'), 'D13 答案键');
  const proto = readJson(join(PILOT, 'dvp', 'protocol-synthetic.json'), 'D13 合成方案');
  const als = readJson(join(PILOT, 'dvp', 'als-structure-sample.json'), 'D13 ALS 结构');
  if (!golden || !blind || !proto || !als) return;
  const goldenRules = golden.rules ?? [];
  const items = t.items ?? [];
  const tplItems = tpl.items ?? [];

  if (items.length !== goldenRules.length) bad(`${label} 条目数 ${items.length} != 黄金集 ${goldenRules.length}`);
  else ok(`${label} 条目数 = ${items.length}`);
  if (!eq(items.map((x) => x.itemId), tplItems.map((x) => x.itemId))) bad(`${label} itemId 序列与 D19 模板不一致`);
  else ok(`${label} itemId 序列与 D19 模板一致`);

  const alsFields = new Set((als.forms ?? []).flatMap((f) => (f.fields ?? []).map((x) => x.fieldOid)));
  const sections = proto.sections ?? {};
  const byRule = new Map(goldenRules.map((x) => [x.id, x]));
  const byBlind = new Map((blind.dvp?.ruleJudgments ?? []).map((x) => [x.id, x]));
  const concl = { PASS: 0, 'N/A': 0, UNKNOWN: 0, NOT_RUN: 0 };
  let filled = 0;
  const seen = new Set();

  for (const it of items) {
    if (seen.has(it.itemId)) bad(`${label} itemId 重复: ${it.itemId}`);
    seen.add(it.itemId);
    const g = byRule.get(it.ruleId);
    if (!g) { bad(`${label} 条目引用未知规则: ${it.ruleId}`); continue; }
    const ti = tplItems.find((x) => x.itemId === it.itemId);
    if (!ti) { bad(`${label} ${it.itemId} 不在模板中`); continue; }
    if (ti.ruleId !== it.ruleId || !eq(ti.cqf, it.cqf) || ti.critical !== it.critical || ti.category !== it.category) {
      bad(`${label} ${it.itemId} 的规则/cqf/关键标记/类别与模板不一致`);
    }
    if (!eq(it.cqf, g.cqf)) bad(`${label} ${it.ruleId} cqf 与黄金集不一致`);
    for (const f of ['sourceCoordinate', 'expected', 'measured', 'evidenceRef', 'note']) {
      if (!nonEmpty(it[f])) bad(`${label} ${it.itemId}.${f} 应为非空文本`);
    }
    if (!TRI.includes(it.conclusion)) { bad(`${label} ${it.itemId}.conclusion 非法: ${it.conclusion}`); continue; }
    concl[it.conclusion] += 1;
    filled += 1;
    if (!it.measuredFacts || typeof it.measuredFacts !== 'object') bad(`${label} ${it.itemId} 缺 measuredFacts`);

    // 来源复算（逐条按 protocol-synthetic / als 结构核对 measuredFacts）
    const mf = it.measuredFacts ?? {};
    if (it.ruleId === 'R-DVP-001') {
      const item0 = sections['§5.1']?.items?.[0] ?? '';
      if (!/Age\s*>=\s*18/.test(item0)) bad(`${label} 来源 §5.1.items[0] 不含 'Age >= 18'`);
      if (mf.bound !== 18 || mf.operator !== '>=') bad(`${label} R-DVP-001 measuredFacts 与来源边界不符: ${JSON.stringify(mf)}`);
      if (!alsFields.has(mf.fieldOid)) bad(`${label} R-DVP-001 fieldOid 未物化: ${mf.fieldOid}`);
    }
    if (it.ruleId === 'R-DVP-002') {
      const egfr = sections['§6.2']?.expectedRange?.EGFR ?? {};
      if (mf.min !== egfr.min || mf.max !== egfr.max || mf.unit !== egfr.unit) bad(`${label} R-DVP-002 measuredFacts 与 §6.2 不符: ${JSON.stringify(mf)} vs ${JSON.stringify(egfr)}`);
      if (!alsFields.has(mf.fieldOid)) bad(`${label} R-DVP-002 fieldOid 未物化: ${mf.fieldOid}`);
    }
    if (it.ruleId === 'R-DVP-003') {
      const v2 = (sections['§7.1']?.visits ?? []).find((v) => v.visit === 'V2') ?? {};
      if (mf.windowDays !== v2.windowDays || mf.visit !== 'V2') bad(`${label} R-DVP-003 measuredFacts 与 §7.1 不符: ${JSON.stringify(mf)} vs ${JSON.stringify(v2)}`);
    }
    if (it.ruleId === 'R-DVP-004') {
      if (mf.pediatricScenario !== false) bad(`${label} R-DVP-004 measuredFacts.pediatricScenario 应为 false`);
      if (!/adult/i.test(proto.study?.population ?? '')) bad(`${label} 来源人群非成人: ${proto.study?.population}`);
    }
    if (it.ruleId === 'R-DVP-005') {
      if (mf.present !== false) bad(`${label} R-DVP-005 measuredFacts.present 应为 false`);
      if ('§12.3' in sections) bad(`${label} 来源竟含 §12.3，与 UNKNOWN 判定冲突`);
    }
    if (it.ruleId === 'R-DVP-006') {
      const sbp = sections['§6.1']?.expectedRange?.SYSBP ?? {};
      if (mf.min !== sbp.min || mf.max !== sbp.max || mf.unit !== sbp.unit) bad(`${label} R-DVP-006 measuredFacts 与 §6.1 不符: ${JSON.stringify(mf)} vs ${JSON.stringify(sbp)}`);
      if (!alsFields.has(mf.fieldOid)) bad(`${label} R-DVP-006 fieldOid 未物化: ${mf.fieldOid}`);
    }

    // 阶段 2：与黄金集和答案键一致
    const b = byBlind.get(it.ruleId);
    if (it.conclusion !== g.expectedConclusion) bad(`${label} 阶段 2：${it.ruleId} 阶段1=${it.conclusion} 黄金集=${g.expectedConclusion}`);
    if (b && it.conclusion !== b.expectedConclusion) bad(`${label} 阶段 2：${it.ruleId} 阶段1=${it.conclusion} 答案键=${b.expectedConclusion}`);
  }
  ok(`${label} 6 条均为非空来源坐标/预期/实测/证据/备注，三态合法`);
  ok(`${label} 结论与黄金集及答案键逐条一致（6/6）`);

  if (!Array.isArray(t.discrepancyLog) || t.discrepancyLog.length !== 0) bad(`${label} discrepancyLog 应为空数组（本次 0 差异）`);
  else ok(`${label} discrepancyLog 为空`);

  const s2 = t.stage2Reconciliation ?? {};
  const s2rows = s2.perRule ?? [];
  if (s2.disagreements !== 0) bad(`${label} 阶段 2 disagreements 应为 0: ${s2.disagreements}`);
  if (s2rows.length !== items.length) bad(`${label} 阶段 2 perRule 行数 ${s2rows.length} != ${items.length}`);
  let s2bad = 0;
  for (const row of s2rows) {
    const it = items.find((x) => x.ruleId === row.ruleId);
    if (!it || row.stage1 !== it.conclusion || row.result !== 'AGREE') s2bad += 1;
  }
  if (s2bad) bad(`${label} 阶段 2 逐条比对记录有 ${s2bad} 行与条目不一致`);
  else ok(`${label} 阶段 2 逐条比对记录与条目结论一致`);

  // 汇总
  const s = t.summary ?? {};
  if (s.totalItems !== items.length) bad(`${label} summary.totalItems=${s.totalItems} != ${items.length}`);
  if (s.criticalItems !== items.filter((x) => x.critical).length) bad(`${label} summary.criticalItems 不符`);
  if (s.sampledItems !== items.length) bad(`${label} summary.sampledItems 应为 ${items.length}（N<=20 全量枚举）`);
  for (const k of TRI) if (s.counts?.[k] !== concl[k]) bad(`${label} summary.counts.${k}=${s.counts?.[k]} 实测 ${concl[k]}`);
  if (s.denominators?.passDenominator !== items.length) bad(`${label} passDenominator 应为 ${items.length}`);
  if (s.denominators?.naDenominator !== concl['N/A']) bad(`${label} naDenominator 应等于 N/A 计数`);
  if (s.denominators?.unknownDenominator !== concl.UNKNOWN) bad(`${label} unknownDenominator 应等于 UNKNOWN 计数`);
  if (s.denominators?.notRunDenominator !== concl.NOT_RUN) bad(`${label} notRunDenominator 应等于 NOT_RUN 计数`);
  if (concl.PASS + concl['N/A'] + concl.UNKNOWN + concl.NOT_RUN !== items.length) bad(`${label} 三态之和 != 条目数`);
  if (!isNullish(s.percent)) bad(`${label} summary.percent 应为 null（不得只报单一百分比）`);
  if (s.passStrictlyExcludesUnknown !== true) bad(`${label} passStrictlyExcludesUnknown 应为 true`);
  if (s.verdictStatus !== 'NOT_RUN') bad(`${label} summary.verdictStatus 应为 NOT_RUN（阈值未签）`);
  else ok(`${label} 汇总 ${concl.PASS}/${concl['N/A']}/${concl.UNKNOWN}/${concl.NOT_RUN}，未知与不适用不入分子，整体判定 NOT_RUN`);

  // 阈值 / 评阅人 / 阈值键集与模板一致
  verifyThresholdsBlock(t, label);
  if (!eq(Object.keys(t.thresholds ?? {}).sort(), Object.keys(tpl.thresholds ?? {}).sort())) bad(`${label} thresholds 键集与 D19 模板不一致`);
  else ok(`${label} thresholds 键集与模板一致`);
  if (t.sampling?.ratio !== null || t.sampling?.denominator !== null) bad(`${label} sampling.ratio/denominator 应保持 null`);
  else if (t.sampling?.seed !== tpl.sampling?.seed) bad(`${label} sampling.seed 与模板不一致`);
  else ok(`${label} 抽样比例/分母留空，种子沿用 D13`);

  const rv = t.reviewerFields ?? {};
  if (!nonEmpty(rv.reviewerRole) || !/评阅/.test(rv.reviewerRole)) bad(`${label} reviewerRole 应只写角色: ${rv.reviewerRole}`);
  else ok(`${label} reviewerRole 只写角色`);
  if (rv.reviewerIndependentFromGenerator !== true) bad(`${label} reviewerIndependentFromGenerator 应为 true`);
  if (typeof rv.conflictOfInterestDeclared !== 'boolean') bad(`${label} conflictOfInterestDeclared 应为布尔值`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(rv.reviewDate ?? '')) bad(`${label} reviewDate 非 YYYY-MM-DD`);
  if (!isNullish(rv.signatureRef)) bad(`${label} signatureRef 应为 null（受控域未分配）`);
  if (!nonEmpty(rv.blindAccessLogRef)) bad(`${label} 缺 blindAccessLogRef`);

  const au = t.artifactUnderReview ?? {};
  if (!nonEmpty(au.absenceDeclaration)) bad(`${label} 无受评 Run 时须给 artifactUnderReview.absenceDeclaration`);
  else ok(`${label} 受评 Run 缺失已声明（无 Run 彩排）`);

  verifyExtensions(t, label, issueIds);
}

// ---------- 3) Listing 已填样例 ----------
const TRIPLE = ['SUBJID', 'RECORDID', 'SUBTRID'];
const COMPOSITE = ['SUBJID', 'RECORDID', 'SUBTRID', 'CSN'];
const tripOf = (r) => TRIPLE.map((k) => r[k] ?? '').join('|');
const compOf = (r) => COMPOSITE.map((k) => r[k] ?? '').join('|');
const hitStats = (rows) => {
  const counts = {};
  let total = 0;
  for (const r of rows) {
    if (r.RULE_HIT) { counts[r.RULE_HIT] = (counts[r.RULE_HIT] ?? 0) + 1; total += 1; }
  }
  return { counts, total };
};
const perDomain = (rows) => rows.reduce((m, r) => { m[r.FORM] = (m[r.FORM] ?? 0) + 1; return m; }, {});
const dupCount = (rows) => {
  const seen = new Set();
  let dup = 0;
  for (const r of rows) { const k = compOf(r); if (seen.has(k)) dup += 1; seen.add(k); }
  return dup;
};

function verifyListingFilled(issueIds) {
  const p = join(ROOT, 'listing', 'scoring-filled.json');
  if (!existsSync(p)) { bad('缺 listing/scoring-filled.json'); return; }
  const t = readJson(p, 'Listing 已填样例');
  if (!t) return;
  const label = 'Listing 已填样例';

  if (t.status !== 'FILLED-REHEARSAL') bad(`${label} status 应为 FILLED-REHEARSAL: ${t.status}`);
  else ok(`${label} status = FILLED-REHEARSAL`);
  if (t.fixtureId !== 's1-rehearsal.listing-scoring-filled') bad(`${label} fixtureId 不符: ${t.fixtureId}`);

  const tplPath = join(QC, 'templates', 'listing-scoring-template.json');
  if (!existsSync(tplPath)) { bad('D19 Listing 模板缺失'); return; }
  const tpl = readJson(tplPath, 'D19 Listing 模板');
  if (!tpl) return;

  const r = t.rehearsal ?? {};
  for (const [k, v] of [['generatorRunExists', false], ['modelInvoked', false], ['servicesStarted', false],
    ['rRerunExecuted', false], ['deliveredArtifactExists', false], ['realClinicalBodyRead', false],
    ['answerKeyReadBeforeStage1', true]]) {
    if (r[k] !== v) bad(`${label} rehearsal.${k} 应为 ${v}: ${r[k]}`);
  }
  if (r.evidenceLevel !== 'REHEARSAL_ONLY') bad(`${label} rehearsal.evidenceLevel 应为 REHEARSAL_ONLY`);
  else ok(`${label} 声明无 R 复跑/无交付工件/无模型，证据级别 REHEARSAL_ONLY`);
  if (!Array.isArray(r.limitations) || r.limitations.length < 3) bad(`${label} rehearsal.limitations 应至少 3 条`);

  // 批次数据
  const exp = readJson(join(PILOT, 'listing', 'scenario-expectations.json'), 'D13 场景合同');
  const A = parseCsvAbs(join(PILOT, 'listing', 'batch-A.csv'));
  const B = parseCsvAbs(join(PILOT, 'listing', 'batch-B.csv'));
  if (!exp) return;
  const factsA = { rows: A.rows.length, domain: perDomain(A.rows), hits: hitStats(A.rows), dup: dupCount(A.rows) };
  const factsB = { rows: B.rows.length, domain: perDomain(B.rows), hits: hitStats(B.rows), dup: dupCount(B.rows) };

  // 归属（三元组配对，strip 除 BATCH 外全等 = unchanged）
  const aByTriple = new Map();
  for (const ra of A.rows) { const k = tripOf(ra); aByTriple.set(k, [...(aByTriple.get(k) ?? []), ra]); }
  const strip = (x) => { const c = { ...x }; delete c.BATCH; return JSON.stringify(c); };
  const attr = { new: 0, modified: 0, unchanged: 0 };
  for (const rb of B.rows) {
    const cands = aByTriple.get(tripOf(rb));
    if (!cands || cands.length === 0) attr.new += 1;
    else if (cands.some((x) => strip(x) === strip(rb))) attr.unchanged += 1;
    else attr.modified += 1;
  }

  // 清单形状
  const checks = t.checklist ?? [];
  const tplChecks = tpl.checklist ?? [];
  if (checks.length !== 12 || tplChecks.length !== 12) { bad(`${label} checklist 应为 12 项（实际 ${checks.length}/${tplChecks.length}）`); return; }
  if (!eq(checks.map((c) => c.checkId), tplChecks.map((c) => c.checkId))) bad(`${label} checkId 序列与模板不一致`);
  else ok(`${label} 12 个 checkId 与模板一致`);

  const concl = { PASS: 0, 'N/A': 0, UNKNOWN: 0, NOT_RUN: 0 };
  for (const c of checks) {
    const tc = tplChecks.find((x) => x.checkId === c.checkId);
    if (!tc) { bad(`${label} 未知 checkId: ${c.checkId}`); continue; }
    for (const f of ['dimension', 'batch']) if (c[f] !== tc[f]) bad(`${label} ${c.checkId}.${f} 与模板不符`);
    if (!eq(c.refs, tc.refs) || c.goldenRef !== tc.goldenRef) bad(`${label} ${c.checkId} 的 refs/goldenRef 与模板不一致`);
    for (const f of ['expected', 'measured']) if (!nonEmpty(c[f])) bad(`${label} ${c.checkId}.${f} 应为非空文本`);
    if (!TRI.includes(c.conclusion)) { bad(`${label} ${c.checkId}.conclusion 非法: ${c.conclusion}`); continue; }
    concl[c.conclusion] += 1;
    if (!c.measuredFacts || typeof c.measuredFacts !== 'object') bad(`${label} ${c.checkId} 缺 measuredFacts`);
    if (c.conclusion === 'NOT_RUN' && !nonEmpty(c.notRunReason)) bad(`${label} ${c.checkId} NOT_RUN 须给 notRunReason`);
  }
  ok(`${label} 12 项均有预期/实测/三态/实测事实`);

  // 逐项重算比对
  const byId = new Map(checks.map((c) => [c.checkId, c]));
  const fact = (id) => byId.get(id)?.measuredFacts ?? {};
  const cmp = (id, key, want) => {
    const got = fact(id)[key];
    if (!eq(got, want)) bad(`${label} ${id}.measuredFacts.${key} 与 CSV 重算不符\n    记录 ${JSON.stringify(got)}\n    重算 ${JSON.stringify(want)}`);
  };
  cmp('LST-KEY-A', 'rows', factsA.rows);
  cmp('LST-KEY-A', 'duplicateCompositeKeys', factsA.dup);
  cmp('LST-KEY-B', 'rows', factsB.rows);
  cmp('LST-KEY-B', 'duplicateCompositeKeys', factsB.dup);
  cmp('LST-ROW-A', 'rows', factsA.rows);
  cmp('LST-ROW-A', 'perDomain', factsA.domain);
  cmp('LST-ROW-B', 'rows', factsB.rows);
  cmp('LST-ROW-B', 'perDomain', factsB.domain);
  cmp('LST-HIT-A', 'totalHitRows', factsA.hits.total);
  cmp('LST-HIT-B', 'totalHitRows', factsB.hits.total);
  const cmpRuleCounts = (id, recorded, actual) => {
    const rec = recorded ?? {};
    const bad0 = Object.keys(rec).filter((k) => (actual[k] ?? 0) !== rec[k]);
    const missing = Object.keys(actual).filter((k) => !(k in rec));
    if (bad0.length || missing.length) bad(`${label} ${id}.measuredFacts.perRule 与 CSV 重算不符（不一致: ${bad0.join(', ') || '无'}；未登记: ${missing.join(', ') || '无'}）`);
  };
  cmpRuleCounts('LST-HIT-A', fact('LST-HIT-A').perRule, factsA.hits.counts);
  cmpRuleCounts('LST-HIT-B', fact('LST-HIT-B').perRule, factsB.hits.counts);
  for (const [id, tset, batchLabel] of [['LST-OUT-A', A, 'A'], ['LST-OUT-B', B, 'B']]) {
    cmp(id, 'columns', tset.header.length);
    cmp(id, 'missingRequiredColumns', (exp.requiredColumns ?? []).filter((c) => !tset.header.includes(c)));
    cmp(id, 'extraColumns', tset.header.filter((c) => !(exp.requiredColumns ?? []).includes(c)));
    cmp(id, 'batchColumnValues', [...new Set(tset.rows.map((x) => x.BATCH))]);
    if (!eq([...(fact(id).ruleHitDistinct ?? [])].sort(), [...new Set(tset.rows.map((x) => x.RULE_HIT))].sort())) {
      bad(`${label} ${id}.measuredFacts.ruleHitDistinct 与 CSV 重算不符（集合）`);
    }
    if ([...new Set(tset.rows.map((x) => x.BATCH))].join(',') !== batchLabel) bad(`${label} ${id} BATCH 列含非 ${batchLabel} 值`);
  }
  cmp('LST-ATTR-B', 'new', attr.new);
  cmp('LST-ATTR-B', 'modified', attr.modified);
  cmp('LST-ATTR-B', 'unchanged', attr.unchanged);
  if (!eq(attr, exp.batches?.B?.attribution)) bad(`${label} 重算归属 ${JSON.stringify(attr)} 与场景合同不符`);
  else ok(`${label} 归属重算 new/modified/unchanged = ${attr.new}/${attr.modified}/${attr.unchanged}（与合同一致）`);

  // 差异项
  const diff = fact('LST-DIFF-01');
  const kv = exp.verifiableDifferences?.keyValue?.example ?? {};
  const ra = A.rows.find((x) => x.SUBJID === kv.subject && x.RECORDID === kv.recordId);
  const rb = B.rows.find((x) => x.SUBJID === kv.subject && x.RECORDID === kv.recordId);
  if (!ra || !rb) bad(`${label} 差异示例行缺失 ${kv.subject}/${kv.recordId}`);
  else {
    if (diff.keyValueExample?.A !== ra[kv.column] || diff.keyValueExample?.B !== rb[kv.column]) {
      bad(`${label} LST-DIFF-01 keyValueExample 与 CSV 不符: ${JSON.stringify(diff.keyValueExample)} vs A=${ra[kv.column]}/B=${rb[kv.column]}`);
    }
    if (ra[kv.column] === rb[kv.column]) bad(`${label} 差异示例两批键值相同（应不同）`);
  }
  if (diff.rowCountA !== factsA.rows || diff.rowCountB !== factsB.rows) bad(`${label} LST-DIFF-01 行数与 CSV 重算不符`);
  if (diff.hitTotals?.A !== factsA.hits.total || diff.hitTotals?.B !== factsB.hits.total) bad(`${label} LST-DIFF-01 命中总数与 CSV 重算不符`);
  const newId = exp.verifiableDifferences?.keyValue?.alsoNewKeyInB?.recordId;
  if (A.rows.some((x) => x.RECORDID === newId) || !B.rows.some((x) => x.RECORDID === newId)) bad(`${label} ${newId} 应只在 B`);
  else if (diff.newRowOnlyInB !== newId) bad(`${label} LST-DIFF-01 newRowOnlyInB 应为 ${newId}`);
  if (diff.fixtureDiffsVerified !== 4) bad(`${label} LST-DIFF-01 fixtureDiffsVerified 应为 4: ${diff.fixtureDiffsVerified}`);
  else ok(`${label} 夹具层 4 项可核验差异全部成立（行数/键值/命中/新增行）`);

  // 边界与不继承
  const edge = fact('LST-EDGE-01');
  if (edge.executed !== false) bad(`${label} LST-EDGE-01 executed 应为 false（无 R 程序/工件）`);
  const cases = edge.cases ?? [];
  for (const id of ['BC-EMPTY', 'BC-SINGLE', 'BC-MISSING-KEY', 'BC-SWAP']) {
    if (!cases.some((c) => String(c.id).startsWith(id) && /NOT_RUN/.test(String(c.status)))) bad(`${label} LST-EDGE-01 ${id} 应记 NOT_RUN`);
  }
  if (byId.get('LST-EDGE-01')?.conclusion !== 'NOT_RUN') bad(`${label} LST-EDGE-01 结论应为 NOT_RUN`);
  else ok(`${label} 边界用例如实 NOT_RUN（未执行，不计入通过）`);

  const ni = t.nonInheritance ?? {};
  if (!eq((ni.triggers ?? []).map((x) => x.id), ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'])) bad(`${label} 不继承触发 T1–T6 不完整`);
  if (ni.decision !== 'NOT_INHERIT') bad(`${label} nonInheritance.decision 应为 NOT_INHERIT: ${ni.decision}`);
  if (!eq(ni.triggeredIds, ['T1'])) bad(`${label} triggeredIds 应为 ['T1']（A→B 换批）: ${JSON.stringify(ni.triggeredIds)}`);
  if (fact('LST-NINH-01').decision !== ni.decision || !eq(fact('LST-NINH-01').triggeredIds, ni.triggeredIds)) bad(`${label} LST-NINH-01 measuredFacts 与 nonInheritance 判定不一致`);
  if (!nonEmpty(ni.decisionStatus) || !nonEmpty(ni.assessedByRole)) bad(`${label} 不继承判定须给 decisionStatus/assessedByRole`);
  else ok(`${label} 不继承判定已填（NOT_INHERIT，T1 触发，未签署）`);

  // 批次摘要与真实摘要
  const pilotManifest = readJson(join(PILOT, 'MANIFEST.json'), 'D13 MANIFEST');
  const pm = new Map((pilotManifest?.files ?? []).map((f) => [f.path, f.sha256]));
  for (const [b, file] of [['A', 'listing/batch-A.csv'], ['B', 'listing/batch-B.csv']]) {
    const declared = t.batches?.[b]?.inputDigest ?? '';
    const actual = 'sha256:' + sha256(readFileSync(join(PILOT, file)));
    if (declared !== actual) bad(`${label} 批次 ${b} inputDigest 与文件实际摘要不符: ${declared} vs ${actual}`);
    else if (pm.get(file) !== actual.slice(7)) bad(`${label} 批次 ${b} 摘要与 D13 清单不一致`);
    else ok(`${label} 批次 ${b} 摘要与 D13 清单一致`);
  }

  // 环境 / 差异日志 / 修订
  const env = t.environment ?? {};
  for (const f of ['rVersion', 'dependencyDigest', 'programDigest', 'executionRole', 'runStart', 'runEnd']) {
    if (!isNullish(env[f])) bad(`${label} environment.${f} 应为 null（未执行 R）: ${env[f]}`);
  }
  if (!Array.isArray(env.runLogRefs) || env.runLogRefs.length !== 0) bad(`${label} environment.runLogRefs 应为空数组`);
  if (!nonEmpty(env.notRunReason)) bad(`${label} environment 未执行须给 notRunReason`);
  else ok(`${label} 环境记录为未执行并写明原因`);
  if (!Array.isArray(t.diffLog) || t.diffLog.length !== 0) bad(`${label} diffLog 应为空（无交付工件可对账）`);
  if (!isNullish(t.revisionMap?.overwriteDetected)) bad(`${label} revisionMap.overwriteDetected 应为 null（无工件，不作 false 声明）`);
  else ok(`${label} 修订映射不伪造'未覆盖'结论`);

  // 汇总
  const s = t.summary ?? {};
  if (s.totalChecks !== checks.length) bad(`${label} summary.totalChecks != ${checks.length}`);
  if (s.sampledChecks !== checks.length) bad(`${label} summary.sampledChecks 应为 ${checks.length}`);
  for (const k of TRI) if (s.counts?.[k] !== concl[k]) bad(`${label} summary.counts.${k}=${s.counts?.[k]} 实测 ${concl[k]}`);
  if (s.denominators?.passDenominator !== checks.length) bad(`${label} passDenominator 应为 ${checks.length}`);
  if (s.denominators?.naDenominator !== concl['N/A']) bad(`${label} naDenominator 不符`);
  if (s.denominators?.unknownDenominator !== concl.UNKNOWN) bad(`${label} unknownDenominator 不符`);
  if (s.denominators?.notRunDenominator !== concl.NOT_RUN) bad(`${label} notRunDenominator 不符`);
  if (concl.PASS + concl['N/A'] + concl.UNKNOWN + concl.NOT_RUN !== checks.length) bad(`${label} 三态之和 != 12`);
  if (!isNullish(s.percent)) bad(`${label} summary.percent 应为 null`);
  if (s.passStrictlyExcludesUnknown !== true) bad(`${label} passStrictlyExcludesUnknown 应为 true`);
  if (s.verdictStatus !== 'NOT_RUN') bad(`${label} summary.verdictStatus 应为 NOT_RUN`);
  else ok(`${label} 汇总 ${concl.PASS}/${concl['N/A']}/${concl.UNKNOWN}/${concl.NOT_RUN}，分母 12，整体判定 NOT_RUN`);

  verifyThresholdsBlock(t, label);
  if (!eq(Object.keys(t.thresholds ?? {}).sort(), Object.keys(tpl.thresholds ?? {}).sort())) bad(`${label} thresholds 键集与模板不一致`);
  else ok(`${label} thresholds 键集与模板一致`);
  verifyExtensions(t, label, issueIds);
}

// ---------- 4) 程序问题登记 ----------
function verifyIssues() {
  const p = join(ROOT, 'program-issues.json');
  if (!existsSync(p)) { bad('缺 program-issues.json'); return new Set(); }
  const doc = readJson(p, 'program-issues.json');
  if (!doc) return new Set();
  const label = '问题登记';
  const issues = doc.issues ?? [];
  const obs = doc.observations ?? [];

  if (doc.ticket !== 'D25') bad(`${label} ticket 应为 D25`);
  if (doc.target !== 'docs/DEV-D19-QC-PROGRAM.md') bad(`${label} target 应为 D19 程序文档: ${doc.target}`);

  const ids = new Set();
  let i = 0;
  for (const it of issues) {
    i += 1;
    const want = `D25-P-${String(i).padStart(2, '0')}`;
    if (it.id !== want) bad(`${label} 编号应连续: 期望 ${want} 实际 ${it.id}`);
    if (ids.has(it.id)) bad(`${label} 编号重复: ${it.id}`);
    ids.add(it.id);
    if (!['field-gap', 'ambiguity', 'executability', 'scope-conflict'].includes(it.category)) bad(`${label} ${it.id} category 非法: ${it.category}`);
    if (!['BLOCKING', 'MAJOR', 'MINOR'].includes(it.severity)) bad(`${label} ${it.id} severity 非法: ${it.severity}`);
    if (!nonEmpty(it.title) || !nonEmpty(it.observedIn) || !nonEmpty(it.impact) || !nonEmpty(it.recommendation)) bad(`${label} ${it.id} 缺必填文本字段`);
    if (!Array.isArray(it.evidence) || it.evidence.length === 0) bad(`${label} ${it.id} 缺 evidence`);
    if (!Array.isArray(it.d19Refs) || it.d19Refs.length === 0) bad(`${label} ${it.id} 缺 d19Refs`);
    for (const ref of it.d19Refs ?? []) if (!/^§\d(\.\d+)?$/.test(ref)) bad(`${label} ${it.id} d19Refs 格式非法: ${ref}`);
    if (typeof it.blocksCompletion !== 'boolean') bad(`${label} ${it.id} blocksCompletion 应为布尔值`);
  }
  ok(`${label} ${issues.length} 条问题编号连续且字段齐全`);

  const byCat = {};
  const bySev = { BLOCKING: 0, MAJOR: 0, MINOR: 0 };
  for (const it of issues) { byCat[it.category] = (byCat[it.category] ?? 0) + 1; bySev[it.severity] += 1; }
  const c = doc.counts ?? {};
  if (c.total !== issues.length) bad(`${label} counts.total=${c.total} 实际 ${issues.length}`);
  if (c.blocking !== bySev.BLOCKING) bad(`${label} counts.blocking=${c.blocking} 实际 ${bySev.BLOCKING}`);
  if (c.major !== bySev.MAJOR) bad(`${label} counts.major=${c.major} 实际 ${bySev.MAJOR}`);
  if (c.minor !== bySev.MINOR) bad(`${label} counts.minor=${c.minor} 实际 ${bySev.MINOR}`);
  for (const [k, v] of Object.entries(c.byCategory ?? {})) if (byCat[k] !== v) bad(`${label} counts.byCategory.${k}=${v} 实际 ${byCat[k] ?? 0}`);
  if (!c.blocking) bad(`${label} 应至少登记 1 条 BLOCKING`);
  else ok(`${label} 计数自洽（BLOCKING ${bySev.BLOCKING} / MAJOR ${bySev.MAJOR} / MINOR ${bySev.MINOR}，类别 ${Object.keys(byCat).length} 类）`);

  const obsIds = new Set();
  for (const o of obs) {
    if (!/^O-\d{2}$/.test(o.id ?? '')) bad(`${label} 观察编号非法: ${o.id}`);
    if (obsIds.has(o.id)) bad(`${label} 观察编号重复: ${o.id}`);
    obsIds.add(o.id);
    for (const f of ['kind', 'title', 'evidence', 'reading', 'owner']) if (!nonEmpty(o[f])) bad(`${label} ${o.id} 缺 ${f}`);
  }
  if (obs.length === 0) bad(`${label} 应至少登记 1 条观察`);
  else ok(`${label} ${obs.length} 条观察（夹具/跨文档）编号合法`);

  return ids;
}

// ---------- 5) 与 D13 绑定 ----------
const BOUND_FILES = [
  'dvp/protocol-synthetic.json',
  'dvp/als-structure-sample.json',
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
  const pm = readJson(pilotManifestPath, 'D13 MANIFEST');
  if (!pm) return;
  const byPath = new Map((pm.files ?? []).map((f) => [f.path, f]));
  for (const rel of BOUND_FILES) {
    const declared = byPath.get(rel);
    if (!declared) { bad(`D13 manifest 未登记被引用文件: ${rel}`); continue; }
    const full = join(PILOT, rel);
    if (!existsSync(full)) { bad(`D13 被引用文件缺失: ${rel}`); continue; }
    if (sha256(readFileSync(full)) !== declared.sha256) bad(`D13 被引用文件摘要与自身清单不符（D13 已被改动？）: ${rel}`);
    else ok(`D13 绑定一致: ${rel}`);
  }
}

// ---------- 6) 与彩排记录文档一致性 ----------
function verifyRecordDoc(issueIds) {
  if (!existsSync(DOC)) { bad('缺 docs/DEV-D25-REHEARSAL-RECORD.md'); return; }
  const text = readFileSync(DOC, 'utf8');
  const missing = [...issueIds].filter((id) => !text.includes(id));
  if (missing.length) bad(`彩排记录缺问题号: ${missing.join(', ')}`);
  else ok(`彩排记录逐一登记 ${issueIds.size} 个程序问题号`);
  for (const needle of ['node fixtures/s1-rehearsal/verify.mjs', 'node fixtures/s1-qc/verify.mjs', 'node fixtures/s1-pilot/verify.mjs', 'NOT_RUN']) {
    if (!text.includes(needle)) bad(`彩排记录缺要素: ${needle}`);
  }
  ok('彩排记录含三条验收命令与 NOT_RUN 声明');
}

// ---------- run ----------
console.log(`校验彩排资产: ${toPosix(relative(process.cwd(), ROOT)) || ROOT}`);
verifyDigests();
const issueIds = verifyIssues();
verifyDvpFilled(issueIds);
verifyListingFilled(issueIds);
verifyPilotBinding();
verifyRecordDoc(issueIds);

for (const m of passes) console.log(`  [PASS] ${m}`);
if (failures.length) {
  console.error('\n失败项:');
  for (const m of failures) console.error(`  [FAIL] ${m}`);
  console.error(`\nRESULT: FAIL (${failures.length} 项失败 / ${passes.length} 项通过)`);
  process.exit(1);
}
console.log(`\nRESULT: PASS (${passes.length} 项检查全绿)`);
process.exit(0);
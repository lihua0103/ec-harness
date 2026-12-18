#!/usr/bin/env node
// fixtures/s1-listing-rerun/verify.mjs — D31 换批复跑记录校验（node 内置模块）
//  1) MANIFEST.json 摘要/字节数/文件集自校验（未登记文件即失败）。
//  2) 绑定核对：D13 夹具摘要（s1-pilot/MANIFEST.json）与实际字节一致；记录登记的输入/引擎模块摘要一致。
//  3) 引擎绑定：导入实装 plugins/dm-listing/src/comparison.ts，复算键方案/派生序号/全键唯一性。
//  4) 对账复算：行数/分域/规则命中/列头/BATCH/关键键值差异/逐行归属（D13 三元组与引擎全键两套口径）。
//  5) 验证套件复跑：经插件自带 tsx 执行 run-suite.mts（实装 comparisonMethodSuite 的 9 个固定用例）。
//  6) 边界用例复算：BC-EMPTY / BC-SINGLE / BC-MISSING-KEY / BC-SWAP（引擎层）。
//  7) 程序口径：不继承判定、NOT_RUN 清单、D25 交叉核对、与 D31 文档要点一致。
// 全绿输出末行 `RESULT: PASS` 且退出码 0；任何失败非零退出。

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const ROOT = (await import('./lib/clinical-qc-linux.mjs')).checkedListingRoot(import.meta.url);
const PILOT = join(ROOT, '..', 's1-pilot');
const REPO = join(ROOT, '..', '..');
const DOC = join(REPO, 'docs', 'DEV-D31-LISTING-BATCH-RERUN.md');
const MANIFEST_PATH = join(ROOT, 'MANIFEST.json');
const RECORD_PATH = join(ROOT, 'rerun-record.json');

const failures = [];
const passes = [];
const ok = (m) => passes.push(m);
const bad = (m) => failures.push(m);
const toPosix = (p) => p.split(sep).join('/');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const TRI = new Set(['PASS', 'N/A', 'UNKNOWN', 'NOT_RUN']);
const TH = /^TH-\d{2}$/;

const readJsonAbs = (abs, label) => {
  try { return JSON.parse(readFileSync(abs, 'utf8')); }
  catch (e) { bad(`${label} 解析失败: ${e.message}`); return null; }
};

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
  if (!lines.length) return { header: [], rows: [] };
  const header = lines[0].split(',').map((c) => c.trim());
  const rows = lines.slice(1).map((line) => {
    const cells = line.split(',');
    const row = {};
    header.forEach((h, i) => { row[h] = (cells[i] ?? '').trim(); });
    return row;
  });
  return { header, rows };
}

// ---------- 1) MANIFEST 自校验 ----------
const manifest = existsSync(MANIFEST_PATH) ? readJsonAbs(MANIFEST_PATH, 'MANIFEST.json') : null;
if (!manifest) {
  bad('MANIFEST.json 不存在');
} else {
  for (const key of ['fixtureSet', 'ticket', 'version', 'frozenDate', 'files', 'boundary']) {
    if (!(key in manifest)) bad(`MANIFEST 缺字段: ${key}`);
  }
  if (manifest.fixtureSet !== 's1-listing-rerun') bad(`manifest.fixtureSet 应为 s1-listing-rerun: ${manifest.fixtureSet}`);
  else ok('manifest.fixtureSet = s1-listing-rerun');
  if (manifest.ticket !== 'D31') bad(`manifest.ticket 应为 D31: ${manifest.ticket}`);
  else ok('manifest.ticket = D31');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(manifest.frozenDate ?? '')) bad(`frozenDate 非 YYYY-MM-DD: ${manifest.frozenDate}`);
  const b = manifest.boundary ?? {};
  if (b.containsRealPatientData !== false || b.containsRealClinicalBodyText !== false) bad('boundary 应声明不含真实患者数据与临床正文');
  else ok('boundary 声明合成边界');
  if (b.evidenceLevel !== 'ENGINEERING_VERIFIED') bad(`boundary.evidenceLevel 应为 ENGINEERING_VERIFIED: ${b.evidenceLevel}`);
  else ok('boundary.evidenceLevel = ENGINEERING_VERIFIED');
  if (b.generationAgentAccess !== 'denied') bad('boundary.generationAgentAccess 应为 denied');
  else ok('boundary.generationAgentAccess = denied');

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
    if (sha256(buf) !== f.sha256) bad(`摘要不符: ${rel}`);
    else if (typeof f.bytes === 'number' && f.bytes !== buf.length) bad(`字节数不符: ${rel}`);
    else ok(`摘要一致: ${rel}`);
  }
  for (const rel of actual) if (!declared.has(rel)) bad(`未登记文件（受控外新增）: ${rel}`);
  ok(`文件集核对: 声明 ${declared.size} 个 / 实际 ${actual.length} 个`);
}

// ---------- 2) 记录与绑定 ----------
const record = existsSync(RECORD_PATH) ? readJsonAbs(RECORD_PATH, 'rerun-record.json') : null;
if (!record) {
  bad('rerun-record.json 不存在');
} else {
  if (record.ticket !== 'D31') bad(`record.ticket 应为 D31: ${record.ticket}`);
  else ok('record.ticket = D31');
  if (record.nature !== 'synthetic-execution') bad(`record.nature 应为 synthetic-execution: ${record.nature}`);
  else ok('record.nature = synthetic-execution');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(record.executedDate ?? '')) bad(`executedDate 非日期: ${record.executedDate}`);
  else ok(`executedDate = ${record.executedDate}`);
  const d = record.declaration ?? {};
  if (d.containsRealPatientData !== false || d.containsRealClinicalBodyText !== false) bad('record 应声明不含真实患者数据/正文');
  else ok('record 声明合成边界');
  if (d.evidenceLevel !== 'ENGINEERING_VERIFIED') bad(`record.evidenceLevel 应为 ENGINEERING_VERIFIED: ${d.evidenceLevel}`);
  else ok('record.evidenceLevel = ENGINEERING_VERIFIED');
}

const pilotManifest = readJsonAbs(join(PILOT, 'MANIFEST.json'), 's1-pilot/MANIFEST.json');
const pilotFiles = new Map((pilotManifest?.files ?? []).map((f) => [f.path, f]));
const pilotDigest = (rel) => {
  const entry = pilotFiles.get(rel);
  if (!entry) { bad(`D13 MANIFEST 未登记: ${rel}`); return null; }
  const buf = readFileSync(join(PILOT, rel));
  if (sha256(buf) !== entry.sha256) { bad(`D13 文件摘要被改动: ${rel}`); return null; }
  return { sha256: entry.sha256, bytes: buf.length };
};

const inputFiles = {
  batchA: 'listing/batch-A.csv',
  batchB: 'listing/batch-B.csv',
  businessKeys: 'listing/business-keys.json',
  scenarioExpectations: 'listing/scenario-expectations.json',
  spec: 'listing/spec-synthetic.json',
};
for (const [key, rel] of Object.entries(inputFiles)) {
  const p = pilotDigest(rel);
  if (!p) continue;
  const declared = record?.inputs?.[key];
  if (!declared) { bad(`record.inputs 缺 ${key}`); continue; }
  if (declared.sha256 !== p.sha256 || declared.bytes !== p.bytes) bad(`record.inputs.${key} 摘要与 D13 实际不符`);
  else ok(`D13 输入绑定一致: ${key} (${p.sha256.slice(0, 12)}…)`);
}

if (!pilotManifest) bad('D13 MANIFEST 不可用，无法核对批次身份');
else {
  const pin = pilotManifest;
  for (const rel of Object.values(inputFiles)) {
    if (pilotFiles.has(rel)) ok(`D13 MANIFEST 覆盖: ${rel}`);
    else bad(`D13 MANIFEST 缺条目: ${rel}`);
  }
  if (pin.fixtureSet !== 's1-pilot') bad('s1-pilot MANIFEST fixtureSet 异常');
}

// ---------- 3) 引擎绑定（实装 comparison.ts） ----------
const engineUrl = pathToFileURL(join(REPO, 'plugins', 'dm-listing', 'src', 'comparison.ts')).href;
let engine;
try { engine = await import(engineUrl); ok('实装引擎可加载: plugins/dm-listing/src/comparison.ts'); }
catch (e) { bad(`实装引擎加载失败: ${e.message}`); }

if (engine) {
  if (engine.COMPARISON_CONTRACT_VERSION !== 'batch-comparison-v1') bad(`contractVersion 异常: ${engine.COMPARISON_CONTRACT_VERSION}`);
  else ok('contractVersion = batch-comparison-v1');
  if (record) {
    if (record.engine?.contractVersion !== engine.COMPARISON_CONTRACT_VERSION) bad('record.engine.contractVersion 与实际不符');
    else ok('record.engine.contractVersion 与实际一致');
    const methodsSrc = readFileSync(join(REPO, 'plugins', 'dm-listing', 'src', 'comparison-methods.ts'), 'utf8');
    const mv = /BATCH_COMPARISON_METHODS_VERSION = '([^']+)'/.exec(methodsSrc)?.[1];
    if (!mv) bad('无法读取 BATCH_COMPARISON_METHODS_VERSION');
    else if (record.engine?.methodsVersion !== mv) bad(`record.engine.methodsVersion 不符: ${record.engine?.methodsVersion} vs ${mv}`);
    else ok(`methodsVersion = ${mv}`);
    for (const m of Object.values(record.modules ?? {})) {
      const buf = readFileSync(join(REPO, m.path));
      if (sha256(buf) !== m.sha256 || buf.length !== m.bytes) bad(`引擎模块摘要不符（模块已变更，需受控再冻结）: ${m.path}`);
      else ok(`引擎模块摘要一致: ${m.path}`);
    }
    if (Object.keys(record.modules ?? {}).length < 4) bad('record.modules 应登记 ≥4 个模块');
  }
}

// ---------- 4) 对账复算 ----------
let exp, keys, A, B;
if (existsSync(join(PILOT, 'listing/scenario-expectations.json'))) {
  exp = readJsonAbs(join(PILOT, 'listing/scenario-expectations.json'), 'scenario-expectations.json');
  keys = readJsonAbs(join(PILOT, 'listing/business-keys.json'), 'business-keys.json');
  A = parseCsvAbs(join(PILOT, 'listing/batch-A.csv'));
  B = parseCsvAbs(join(PILOT, 'listing/batch-B.csv'));
}

if (engine && exp && keys && A && B && record) {
  const LISTING = 'SYN-001.manual';
  const plan = engine.deriveComparisonKeyPlans({ [LISTING]: A.header }, { [LISTING]: B.header })[0];
  if (!eq({ listing: plan.listing, baseKeys: plan.baseKeys, fullKey: plan.fullKey, source: plan.source }, record.keyPlan)) bad(`键方案与记录不符: ${JSON.stringify(plan)}`);
  else ok(`键方案 = ${plan.baseKeys.join('+')} + CmpRowSeq（${plan.source}）`);

  const seqA = engine.assignComparisonSeq(A.rows, plan.baseKeys);
  const seqB = engine.assignComparisonSeq(B.rows, plan.baseKeys);
  const dupA = engine.countDuplicateKeys(A.rows, plan.fullKey);
  const dupB = engine.countDuplicateKeys(B.rows, plan.fullKey);
  const bk = record.businessKeyChecks ?? {};
  if (dupA !== 0 || dupB !== 0) bad(`全键重复: A=${dupA} B=${dupB}`);
  else ok('两侧全键唯一性通过（重复 0）');
  if (!eq(seqA, bk.derivedSeqA) || !eq(seqB, bk.derivedSeqB)) bad('记录派生 CmpRowSeq 与复算不符');
  else ok('派生 CmpRowSeq 与记录一致');
  if (bk.sequenceColumnInBatchColumns !== false) bad('记录应如实登记 CmpRowSeq 不在 CSV 列（D25 P-10）');
  else ok('CmpRowSeq 非批次列，已如实登记');
  if (bk.minimalBusinessKeyAllColumnsPresent !== false) bad('minimalBusinessKey 全列存在声明与事实不符');
  else ok('minimalBusinessKey 缺 CmpRowSeq 如实登记');

  const ruleHits = (rows) => {
    const counts = {}; let total = 0;
    for (const r of rows) { const h = (r.RULE_HIT ?? '').trim(); if (h) { counts[h] = (counts[h] ?? 0) + 1; total++; } }
    return { counts, total };
  };
  const domain = (rows) => { const d = {}; for (const r of rows) d[r.FORM] = (d[r.FORM] ?? 0) + 1; return d; };
  const hA = ruleHits(A.rows), hB = ruleHits(B.rows);

  if (A.rows.length !== exp.batches.A.rowCount) bad(`A 行数 ${A.rows.length} ≠ 期望 ${exp.batches.A.rowCount}`);
  else ok(`A 行数 = ${A.rows.length}`);
  if (B.rows.length !== exp.batches.B.rowCount) bad(`B 行数 ${B.rows.length} ≠ 期望 ${exp.batches.B.rowCount}`);
  else ok(`B 行数 = ${B.rows.length}`);
  if (!eq(record.batches?.A?.domainCounts, domain(A.rows))) bad('A 分域计数与记录不符');
  if (!eq(record.batches?.B?.domainCounts, domain(B.rows))) bad('B 分域计数与记录不符');

  for (const [name, h] of [['A', hA], ['B', hB]]) {
    const want = exp.batches[name];
    const ruleMismatch = Object.entries(want.ruleHitCounts).filter(([rule, cnt]) => (h.counts[rule] ?? 0) !== cnt);
    if (ruleMismatch.length) bad(`批次 ${name} 规则命中计数不符: ${JSON.stringify(h.counts)} vs ${JSON.stringify(want.ruleHitCounts)}`);
    else ok(`批次 ${name} 规则命中 ${JSON.stringify(h.counts)}`);
    if (h.total !== want.totalRuleHitRows) bad(`批次 ${name} 命中总行数 ${h.total} ≠ ${want.totalRuleHitRows}`);
    if (!eq(record.batches?.[name]?.ruleHits, h.counts) || record.batches?.[name]?.totalRuleHitRows !== h.total) bad(`record.batches.${name} 命中与复算不符`);
  }

  const headerOk = A.header.length === exp.requiredColumns.length && A.header.every((c, i) => c === exp.requiredColumns[i]) && eq(A.header, B.header);
  if (!headerOk) bad('列头与 requiredColumns 不一致');
  else ok(`列头与 requiredColumns 一致（${A.header.length} 列）`);
  if (record.necessaryOutputs?.headerEqualsRequiredColumns !== true) bad('记录列头一致性声明应为 true');
  const batchSet = (rows) => [...new Set(rows.map((r) => r.BATCH))];
  if (!eq(batchSet(A.rows), ['A']) || !eq(batchSet(B.rows), ['B'])) bad('BATCH 归属串号');
  else ok('BATCH 归属无串号（A 全 A、B 全 B）');

  // 关键键值差异
  const find = (rows, subj, rec) => rows.find((r) => r.SUBJID === subj && r.RECORDID === rec);
  const diffChecks = [
    ['S003', 'R0005', 'CSN', '1', '2'],
    ['S001', 'R0002', 'ORRES', '142', '138'],
  ];
  for (const [s, r, col, va, vb] of diffChecks) {
    const ra = find(A.rows, s, r), rb = find(B.rows, s, r);
    if (!ra || !rb || ra[col] !== va || rb[col] !== vb) bad(`关键键值差异不符: ${s}/${r}.${col}`);
    else ok(`关键键值差异: ${r}.${col} A=${va} B=${vb}`);
  }
  if (find(B.rows, 'S004', 'R0007') && !find(A.rows, 'S004', 'R0007')) ok('R0007 仅存在于 B（新增行）');
  else bad('R0007 新增行不符');

  // 归属：两套口径
  const triple = ['SUBJID', 'RECORDID', 'SUBTRID'];
  const tripleOf = (r) => triple.map((k) => (r[k] ?? '')).join('|');
  const fullOf = (r, fullKey) => fullKey.map((k) => (r[k] ?? '')).join('|');
  const strip = (r) => { const c = { ...r }; delete c.BATCH; delete c.CmpRowSeq; return JSON.stringify(c); };
  const classify = (rowsB, rowsA, keyFn) => {
    const byKey = new Map();
    for (const ra of rowsA) { const k = keyFn(ra); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(ra); }
    const out = { new: 0, modified: 0, unchanged: 0 };
    const used = new Set();
    for (const rb of rowsB) {
      const cands = byKey.get(keyFn(rb)) ?? [];
      if (!cands.length) out.new++;
      else if (cands.some((ra) => strip(ra) === strip(rb))) out.unchanged++;
      else out.modified++;
      for (const ra of cands) used.add(ra);
    }
    out.old = rowsA.filter((ra) => !used.has(ra)).length;
    return out;
  };
  const tripleAttr = classify(B.rows, A.rows, tripleOf);
  delete tripleAttr.old;
  const aWithSeq = A.rows.map((r, i) => ({ ...r, CmpRowSeq: seqA[i] }));
  const bWithSeq = B.rows.map((r, i) => ({ ...r, CmpRowSeq: seqB[i] }));
  const engineAttr = classify(bWithSeq, aWithSeq, (r) => fullOf(r, plan.fullKey));
  if (!eq(tripleAttr, exp.batches.B.attribution)) bad(`三元组归属与期望不符: ${JSON.stringify(tripleAttr)}`);
  else ok(`三元组归属 = new ${tripleAttr.new} / modified ${tripleAttr.modified} / unchanged ${tripleAttr.unchanged}`);
  if (!eq(record.attribution?.d13TripleConvention, tripleAttr)) bad('记录三元组归属与复算不符');
  if (!eq(record.attribution?.engineFullKeyConvention, engineAttr)) bad(`记录全键归属与复算不符: ${JSON.stringify(engineAttr)}`);
  else ok(`引擎全键归属 = new ${engineAttr.new} / modified ${engineAttr.modified} / unchanged ${engineAttr.unchanged} / old ${engineAttr.old}（配对键未定义，双口径登记）`);
  if (record.attribution?.d13VerifiedAgainstExpectations !== true) bad('record.attribution.d13VerifiedAgainstExpectations 应为 true');

  // 逐行归属表
  const detail = record.attribution?.rowDetailB ?? [];
  if (detail.length !== B.rows.length) bad(`rowDetailB 条目数 ${detail.length} ≠ B 行数 ${B.rows.length}`);
  else {
    let mismatch = 0;
    for (const d of detail) {
      const rb = B.rows.find((r) => r.RECORDID === d.row.RECORDID && r.CSN === d.row.CSN);
      if (!rb) { mismatch++; continue; }
      const idx = B.rows.indexOf(rb);
      const rbSeq = bWithSeq[idx];
      if (tripleOf(rb) !== d.triple || fullOf(rbSeq, plan.fullKey) !== d.engineFullKey) mismatch++;
    }
    if (mismatch) bad(`rowDetailB 键值与复算不符 ${mismatch} 行`);
    else ok(`逐行归属表 ${detail.length} 行键值可复算`);
  }

  // 边界用例（引擎层）
  const bc = Object.fromEntries((record.boundaryCases ?? []).map((c) => [c.id, c]));
  for (const id of ['BC-EMPTY', 'BC-SINGLE', 'BC-MISSING-KEY', 'BC-SWAP']) {
    if (!bc[id]) bad(`边界用例缺失: ${id}`);
  }
  const emptySeq = engine.assignComparisonSeq([], plan.baseKeys);
  if (!eq(emptySeq, []) || engine.countDuplicateKeys([], plan.fullKey) !== 0) bad('BC-EMPTY 复算不符');
  else if (bc['BC-EMPTY'] && bc['BC-EMPTY'].conclusion === 'PASS') ok('BC-EMPTY：空表 → 空序列、重复 0、无崩溃');
  const singleSeq = engine.assignComparisonSeq([A.rows[0]], plan.baseKeys);
  if (!eq(singleSeq, [1]) || engine.countDuplicateKeys([A.rows[0]], plan.fullKey) !== 0) bad('BC-SINGLE 复算不符');
  else if (bc['BC-SINGLE'] && bc['BC-SINGLE'].conclusion === 'PASS') ok('BC-SINGLE：单行 → 序列 [1]、唯一性通过');
  const missingKeyRows = [
    { SUBJID: 'S001', RECORDID: 'R0001', SUBTRID: '1', CSN: '' },
    { SUBJID: 'S001', RECORDID: 'R0002', SUBTRID: '1', CSN: '1' },
  ];
  const mkPlan = engine.deriveComparisonKeyPlans({ X: A.header }, { X: A.header })[0];
  const mkSeq = engine.assignComparisonSeq(missingKeyRows, mkPlan.baseKeys);
  if (!eq(mkSeq, [1, 1]) || engine.countDuplicateKeys(missingKeyRows, mkPlan.fullKey) !== 0) bad('BC-MISSING-KEY 复算不符');
  else if (bc['BC-MISSING-KEY'] && bc['BC-MISSING-KEY'].conclusion === 'UNKNOWN' && bc['BC-MISSING-KEY'].observed?.degraded === false) ok('BC-MISSING-KEY：空值保留为键段、未降级未登记 → UNKNOWN（口径差异已登记）');
  else if (bc['BC-MISSING-KEY'] && bc['BC-MISSING-KEY'].conclusion !== 'UNKNOWN') bad('BC-MISSING-KEY 结论应为 UNKNOWN');
  if (bc['BC-SWAP'] && bc['BC-SWAP'].conclusion === 'NOT_RUN' && eq(bc['BC-SWAP'].observed?.crossBatchRows, 0)) ok('BC-SWAP：数据层无串号，产物层 NOT_RUN（无冻结 R 程序/工件）');

  // 对账表
  const items = record.reconciliation ?? [];
  if (items.length !== 12) bad(`对账项应为 12，实际 ${items.length}`);
  else ok('对账项 12/12 齐全');
  const ids = new Set(items.map((i) => i.checkId));
  for (const want of ['LST-KEY-A', 'LST-KEY-B', 'LST-ROW-A', 'LST-ROW-B', 'LST-HIT-A', 'LST-HIT-B', 'LST-OUT-A', 'LST-OUT-B', 'LST-ATTR-B', 'LST-DIFF-01', 'LST-EDGE-01', 'LST-NINH-01']) {
    if (!ids.has(want)) bad(`对账项缺失: ${want}`);
  }
  let badConv = 0, thRef = 0;
  for (const it of items) {
    if (!TRI.has(it.conclusion)) { badConv++; continue; }
    if (Object.values(it).some((v) => typeof v === 'string' && TH.test(v))) thRef++;
  }
  if (badConv) bad(`对账项结论非三态: ${badConv} 项`);
  else ok('对账项结论均为三态（PASS/N-A/UNKNOWN/NOT_RUN）');
  for (const it of items) {
    if (it.expected && /阈值|TH-\d/.test(it.expected) && !TH.test(it.expected)) bad(`对账项 ${it.checkId} 阈值未转引 TH-xx`);
  }
  const counts = items.reduce((acc, it) => { acc[it.conclusion] = (acc[it.conclusion] ?? 0) + 1; return acc; }, {});
  if ((counts.PASS ?? 0) !== 10 || (counts.UNKNOWN ?? 0) !== 2) bad(`对账三态计数异常: ${JSON.stringify(counts)}`);
  else ok(`对账三态：PASS ${counts.PASS} / UNKNOWN ${counts.UNKNOWN} / N/A ${counts['N/A'] ?? 0} / NOT_RUN ${counts.NOT_RUN ?? 0}`);

  // 不继承
  const ni = record.nonInheritance ?? {};
  if (ni.decision !== 'NOT_INHERITED') bad(`不继承判定应为 NOT_INHERITED: ${ni.decision}`);
  else ok('不继承判定 = NOT_INHERITED（T1 直接触发）');
  if (ni.triggers?.T1?.hit !== true) bad('T1 应判定触发（A→B 数据批次变化）');
  for (const t of ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']) {
    if (!ni.triggers?.[t] || typeof ni.triggers[t].hit !== 'boolean') bad(`不继承触发项 ${t} 缺失或非法`);
  }
  if (ni.impactAssessmentRef !== null) bad('impactAssessmentRef 本轮应为 null（无书面影响评估）');
  if ((record.notRun ?? []).length < 4) bad('NOT_RUN 清单应 ≥4 项');
  else ok(`NOT_RUN 登记 ${record.notRun.length} 项（含 R 复跑与真实模型切片）`);
  if (!(record.notRun ?? []).some((s) => /R 复跑/.test(s))) bad('NOT_RUN 清单缺 R 复跑');

  // D25 交叉核对
  const xc = record.crossCheckD25 ?? [];
  if (xc.length < 8) bad(`D25 交叉核对项应 ≥8，实际 ${xc.length}`);
  else if (xc.some((x) => x.consistent !== true)) bad('D25 交叉核对存在不一致项');
  else ok(`与 D25 彩排结论交叉核对 ${xc.length}/${xc.length} 一致`);
  const issues = record.openProgramIssues ?? [];
  for (const id of ['D25-P-09', 'D25-P-10', 'D25-P-11', 'D25-P-14']) {
    if (!issues.some((i) => i.id === id && i.status === 'OPEN')) bad(`程序问题 ${id} 缺失或非 OPEN`);
  }
}

// ---------- 5) 验证套件复跑（实装 9 用例） ----------
const tsx = join(REPO, 'plugins', 'dm-listing', 'node_modules', 'tsx', 'dist', 'loader.mjs');
const runner = join(ROOT, 'run-suite.mts');
if (!existsSync(tsx)) bad(`插件 tsx 不可用（${tsx}），无法执行实装验证套件`);
else if (!existsSync(runner)) bad('run-suite.mts 缺失');
else {
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(tsx).href, runner], { encoding: 'utf8' });
  if (run.status !== 0) {
    bad(`验证套件执行失败（exit ${run.status}）: ${(run.stderr ?? '').split(/\r?\n/).slice(-3).join(' | ')}`);
  } else {
    let suite;
    try { suite = JSON.parse((run.stdout ?? '').trim().split(/\r?\n/).pop()); }
    catch (e) { bad(`套件输出不可解析: ${e.message}`); }
    if (suite) {
      const cases = suite.cases ?? [];
      const passCount = cases.filter((c) => c.status === 'PASS').length;
      if (cases.length !== 9) bad(`套件用例数应为 9，实际 ${cases.length}`);
      else if (passCount !== 9) bad(`套件用例通过 ${passCount}/9`);
      else ok('实装验证套件 9/9 通过');
      if (!eq(cases.map((c) => c.id), suite.caseIds)) bad('用例 id 与 coverage 声明的 caseIds 不一致');
      else ok('用例 id 与 coverage caseIds 一致');
      if (new Set(cases.map((c) => c.group)).size < 3) bad('用例分组应覆盖 positive/negative/boundary');
      const rec = record?.suiteRerun;
      if (!rec) bad('record.suiteRerun 缺失');
      else {
        if (rec.suiteId !== suite.suiteId || rec.suiteVersion !== suite.suiteVersion) bad('记录套件 id/版本与实际不符');
        if (rec.candidateDigest !== suite.candidateDigest) bad('记录候选摘要与实装套件不符');
        if (!eq(rec.cases, cases)) bad('记录用例结果与本次复跑不符');
        else ok('记录 9 用例结果与本次复跑逐条一致');
        if (rec.passed !== 9 || rec.total !== 9) bad('记录套件计数应为 9/9');
      }
      if (typeof suite.candidateDigest !== 'string' || !/^[0-9a-f]{64}$/.test(suite.candidateDigest)) bad('候选摘要格式异常');
    }
  }
}

// ---------- 6) 文档一致性 ----------
if (!existsSync(DOC)) bad('docs/DEV-D31-LISTING-BATCH-RERUN.md 不存在');
else {
  const doc = readFileSync(DOC, 'utf8');
  const required = [
    'D31', 'batch-comparison-v1', 'plugins/dm-listing/src/comparison.ts',
    '9/9', '1/2/4', '2/1/4', 'NOT_INHERITED', 'NOT_RUN',
    'node fixtures/s1-pilot/verify.mjs', 'node fixtures/s1-qc/verify.mjs',
    'node fixtures/s1-listing-rerun/verify.mjs',
    '42/42', '61/61', 'D25 P-09', 'D25 P-10', 'D25 P-11', 'D25 P-14',
    'ENGINEERING_VERIFIED', 'BUSINESS_QC_VERIFIED',
  ];
  const missing = required.filter((s) => !doc.includes(s));
  if (missing.length) bad(`文档缺要点: ${missing.join(' | ')}`);
  else ok('文档含引擎定位/对账结论/三态与 NOT_RUN/三命令与阈值边界要点');
  if ((doc.match(/^\|/gm) ?? []).length < 20) bad('文档表格行过少（应含对账表/边界表/不继承表）');
  else ok('文档含结构化对账表');
}

// ---------- 输出 ----------
for (const p of passes) console.log(`  [PASS] ${p}`);
for (const f of failures) console.log(`  [FAIL] ${f}`);
if (failures.length) {
  console.log(`\nRESULT: FAIL (${failures.length} 项失败 / ${passes.length} 项通过)`);
  process.exit(1);
}
console.log(`\nRESULT: PASS (${passes.length} 项检查全绿)`);
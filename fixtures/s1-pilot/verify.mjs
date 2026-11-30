#!/usr/bin/env node
// fixtures/s1-pilot/verify.mjs — D13 夹具完整性校验（node 内置模块，无外部依赖）
//  1) 重算 MANIFEST.json 中每个文件的 sha256 与字节数，不一致 → 非零退出。
//  2) 检测未登记文件（受控外新增）→ 非零退出。
//  3) 重算批次 A/B 的行数/规则命中/键唯一性/批次归属，核对 scenario-expectations.json。
//  4) 核对 DVP 三态汇总：UNKNOWN / N/A 不计入通过分子。
// 全绿输出末行 `RESULT: PASS` 且退出码 0。

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = join(ROOT, 'MANIFEST.json');

const failures = [];
const passes = [];
const ok = (m) => passes.push(m);
const bad = (m) => failures.push(m);
const toPosix = (p) => p.split(sep).join('/');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));

function walk(dir) {
  const out = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(full));
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function parseCsv(rel) {
  const text = readFileSync(join(ROOT, rel), 'utf8').replace(/^﻿/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  if (lines.length === 0) return { header: [], rows: [] };
  const header = lines[0].split(',').map((c) => c.trim());
  const rows = lines.slice(1).map((line) => {
    const cells = line.split(',');
    const row = {};
    header.forEach((h, i) => { row[h] = (cells[i] ?? '').trim(); });
    return row;
  });
  return { header, rows };
}

// ---------- 1) + 2) 摘要与文件集校验 ----------
function verifyDigests() {
  if (!existsSync(MANIFEST_PATH)) { bad('MANIFEST.json 不存在'); return; }
  let manifest;
  try { manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')); }
  catch (e) { bad(`MANIFEST.json 解析失败: ${e.message}`); return; }

  for (const key of ['fixtureSet', 'version', 'frozenDate', 'files']) {
    if (!(key in manifest)) bad(`MANIFEST.json 缺字段: ${key}`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    bad('MANIFEST.json files 为空或非数组'); return;
  }
  if (!manifest.frozenDate || !/^\d{4}-\d{2}-\d{2}$/.test(manifest.frozenDate)) {
    bad(`frozenDate 非 YYYY-MM-DD: ${manifest.frozenDate}`);
  }

  const declared = new Map();
  for (const f of manifest.files) {
    if (!f.path || !f.sha256) { bad(`MANIFEST 条目缺 path/sha256: ${JSON.stringify(f)}`); continue; }
    if (declared.has(f.path)) bad(`MANIFEST 重复条目: ${f.path}`);
    declared.set(f.path, f);
  }

  // 实际文件集（排除 MANIFEST 自身）
  const actual = walk(ROOT)
    .map((full) => toPosix(relative(ROOT, full)))
    .filter((rel) => rel !== 'MANIFEST.json');

  // 每条声明重算摘要
  for (const [rel, f] of declared) {
    const full = join(ROOT, rel);
    if (!existsSync(full) || !statSync(full).isFile()) { bad(`声明文件缺失: ${rel}`); continue; }
    const buf = readFileSync(full);
    const digest = sha256(buf);
    if (digest !== f.sha256) bad(`摘要不符: ${rel}\n    期望 ${f.sha256}\n    实际 ${digest}`);
    else if (typeof f.bytes === 'number' && f.bytes !== buf.length) bad(`字节数不符: ${rel} 期望 ${f.bytes} 实际 ${buf.length}`);
    else ok(`摘要一致: ${rel}`);
  }

  // 未登记文件
  for (const rel of actual) {
    if (!declared.has(rel)) bad(`未登记文件（受控外新增）: ${rel}`);
  }
  // 声明但实际不存在已在上面覆盖
  ok(`文件集核对: 声明 ${declared.size} 个 / 实际 ${actual.length} 个`);
}

// ---------- 3) Listing 批次结构校验 ----------
const BUSINESS_KEY_TRIPLE = ['SUBJID', 'RECORDID', 'SUBTRID'];
const COMPOSITE_KEY = ['SUBJID', 'RECORDID', 'SUBTRID', 'CSN'];
const tripleOf = (r) => BUSINESS_KEY_TRIPLE.map((k) => r[k] ?? '').join('|');
const compositeOf = (r) => COMPOSITE_KEY.map((k) => r[k] ?? '').join('|');
const ruleHits = (rows) => {
  const counts = {};
  let total = 0;
  for (const r of rows) {
    const hit = (r.RULE_HIT ?? '').trim();
    if (hit) { counts[hit] = (counts[hit] ?? 0) + 1; total += 1; }
  }
  return { counts, total };
};
const hasDuplicateComposite = (rows) => {
  const seen = new Set();
  for (const r of rows) {
    const k = compositeOf(r);
    if (seen.has(k)) return true;
    seen.add(k);
  }
  return false;
};

function verifyListing() {
  const exp = readJson('listing/scenario-expectations.json');
  const A = parseCsv('listing/batch-A.csv');
  const B = parseCsv('listing/batch-B.csv');

  // 列头核对
  const required = exp.requiredColumns ?? [];
  for (const [name, t] of [['A', A], ['B', B]]) {
    const missing = required.filter((c) => !t.header.includes(c));
    if (missing.length) bad(`批次 ${name} 缺列: ${missing.join(', ')}`);
    else ok(`批次 ${name} 列头齐全 (${t.header.length} 列)`);
  }

  const per = {
    A: { rows: A.rows.length, ...ruleHits(A.rows), dup: hasDuplicateComposite(A.rows) },
    B: { rows: B.rows.length, ...ruleHits(B.rows), dup: hasDuplicateComposite(B.rows) },
  };

  for (const name of ['A', 'B']) {
    const want = exp.batches[name];
    if (!want) { bad(`scenario-expectations 缺批次 ${name}`); continue; }
    if (per[name].rows !== want.rowCount) bad(`批次 ${name} 行数: 期望 ${want.rowCount} 实际 ${per[name].rows}`);
    else ok(`批次 ${name} 行数 = ${per[name].rows}`);
    if (per[name].total !== want.totalRuleHitRows) bad(`批次 ${name} 命中总行数: 期望 ${want.totalRuleHitRows} 实际 ${per[name].total}`);
    else ok(`批次 ${name} 命中总行数 = ${per[name].total}`);
    for (const [rule, cnt] of Object.entries(want.ruleHitCounts ?? {})) {
      if ((per[name].counts[rule] ?? 0) !== cnt) bad(`批次 ${name} 规则 ${rule} 命中: 期望 ${cnt} 实际 ${per[name].counts[rule] ?? 0}`);
    }
    const wantUnique = want.keyUniqueness?.unique !== false;
    if (per[name].dup === wantUnique) bad(`批次 ${name} 键唯一性: 期望 unique=${wantUnique} 实际 unique=${!per[name].dup}`);
    else ok(`批次 ${name} 键唯一性 = ${!per[name].dup}`);
  }

  // 批次归属（B 相对 A）
  const aByTriple = new Map();
  for (const r of A.rows) {
    const k = tripleOf(r);
    if (!aByTriple.has(k)) aByTriple.set(k, []);
    aByTriple.get(k).push(r);
  }
  const strip = (r) => { const c = { ...r }; delete c.BATCH; return JSON.stringify(c); };
  let nNew = 0, nMod = 0, nUnchanged = 0;
  for (const rb of B.rows) {
    const cands = aByTriple.get(tripleOf(rb));
    if (!cands || cands.length === 0) { nNew += 1; continue; }
    if (cands.some((ra) => strip(ra) === strip(rb))) nUnchanged += 1; else nMod += 1;
  }
  const wantAttr = exp.batches.B.attribution ?? {};
  for (const [k, v] of [['new', nNew], ['modified', nMod], ['unchanged', nUnchanged]]) {
    if (wantAttr[k] !== v) bad(`批次 B 归属 ${k}: 期望 ${wantAttr[k]} 实际 ${v}`);
    else ok(`批次 B 归属 ${k} = ${v}`);
  }

  // 可核验差异
  const d = exp.verifiableDifferences ?? {};
  if (per.A.rows === per.B.rows) bad('可核验差异: 行数相同（应不同）'); else ok(`可核验差异: 行数 ${per.A.rows} vs ${per.B.rows}`);
  if (per.A.total === per.B.total) bad('可核验差异: 规则命中总数相同（应不同）'); else ok(`可核验差异: 规则命中总数 ${per.A.total} vs ${per.B.total}`);

  const kv = d.keyValue?.example;
  if (kv) {
    const ra = A.rows.find((r) => r.SUBJID === kv.subject && r.RECORDID === kv.recordId);
    const rb = B.rows.find((r) => r.SUBJID === kv.subject && r.RECORDID === kv.recordId);
    if (!ra || !rb) bad(`可核验差异: 键值示例行缺失 ${kv.subject}/${kv.recordId}`);
    else if (ra[kv.column] === rb[kv.column]) bad(`可核验差异: ${kv.recordId}.${kv.column} 两批相同（应不同）`);
    else ok(`可核验差异: ${kv.recordId}.${kv.column} A=${ra[kv.column]} B=${rb[kv.column]}`);
  }
  const nk = d.keyValue?.alsoNewKeyInB;
  if (nk) {
    const inA = A.rows.some((r) => r.RECORDID === nk.recordId);
    const inB = B.rows.some((r) => r.RECORDID === nk.recordId);
    if (inA || !inB) bad(`可核验差异: ${nk.recordId} 应仅在 B`);
    else ok(`可核验差异: ${nk.recordId} 仅在 B（新增行）`);
  }
}

// ---------- 4) DVP 三态汇总 ----------
function verifyDvpTriState() {
  const exp = readJson('dvp/rule-expectations.json');
  const rules = exp.rules ?? [];
  const legend = exp.triStateLegend ?? {};
  const allowed = new Set(Object.keys(legend).filter((k) => ['PASS', 'N/A', 'UNKNOWN', 'NOT_RUN'].includes(k)));
  if (!Array.isArray(exp.triStateLegend?.excludedFromPass) ||
      !['UNKNOWN', 'N/A', 'NOT_RUN'].every((x) => exp.triStateLegend.excludedFromPass.includes(x))) {
    bad('DVP triStateLegend.excludedFromPass 应包含 UNKNOWN/N/A/NOT_RUN');
  } else ok('DVP triStateLegend 声明 UNKNOWN/N/A/NOT_RUN 不计入通过');

  const counts = { PASS: 0, 'N/A': 0, UNKNOWN: 0, NOT_RUN: 0 };
  for (const r of rules) {
    const c = r.expectedConclusion;
    if (!['PASS', 'N/A', 'UNKNOWN', 'NOT_RUN'].includes(c)) bad(`规则 ${r.id} 三态非法: ${c}`);
    else counts[c] += 1;
  }
  const s = exp.summary ?? {};
  if (s.totalRules !== rules.length) bad(`DVP totalRules: 期望 ${s.totalRules} 实际 ${rules.length}`);
  else ok(`DVP 规则总数 = ${rules.length}`);
  for (const k of ['PASS', 'N/A', 'UNKNOWN', 'NOT_RUN']) {
    const want = s.counts?.[k];
    if (want !== counts[k]) bad(`DVP ${k} 计数: 期望 ${want} 实际 ${counts[k]}`);
    else ok(`DVP ${k} 计数 = ${counts[k]}`);
  }
  // 未知不得折算通过
  if (counts.UNKNOWN <= 0) bad('DVP 夹具应至少含 1 条 UNKNOWN 示例');
  else ok(`DVP 含 UNKNOWN 示例 = ${counts.UNKNOWN}（未计入通过）`);
  if (s.passStrictlyExcludesUnknown !== true) bad('DVP summary.passStrictlyExcludesUnknown 应为 true');
  else ok('DVP summary 明确 passStrictlyExcludesUnknown = true');
  const countsAsPass = s.countsAsPass ?? [];
  if (countsAsPass.length !== 1 || countsAsPass[0] !== 'PASS') bad(`DVP countsAsPass 应只含 PASS，实际 ${JSON.stringify(countsAsPass)}`);
  else ok('DVP countsAsPass = [PASS]（未知/不适用不入分子）');
  const sum = counts.PASS + counts['N/A'] + counts.UNKNOWN + counts.NOT_RUN;
  if (sum !== rules.length) bad(`DVP 三态之和 ${sum} != 规则数 ${rules.length}`);
  else ok('DVP 三态分列求和与规则总数一致');
}

// ---------- run ----------
console.log(`校验夹具: ${toPosix(relative(process.cwd(), ROOT)) || ROOT}`);
verifyDigests();
verifyListing();
verifyDvpTriState();

for (const m of passes) console.log(`  [PASS] ${m}`);
if (failures.length) {
  console.error('\n失败项:');
  for (const m of failures) console.error(`  [FAIL] ${m}`);
  console.error(`\nRESULT: FAIL (${failures.length} 项失败 / ${passes.length} 项通过)`);
  process.exit(1);
}
console.log(`\nRESULT: PASS (${passes.length} 项检查全绿)`);
process.exit(0);

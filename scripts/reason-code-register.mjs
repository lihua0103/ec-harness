#!/usr/bin/env node
// FAL-14 失败原因码集中登记：build 生成/更新集中清单（evidence/wp-03/reason-codes.{json,md}），
// check 重新扫描并与清单比对作门禁——清单外新增码或过期条目都以退出码 1 失败。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanReasonCodes } from './lib/reason-codes/scan.mjs';
import { parseFailureCodeTable } from './lib/reason-codes/g0-table.mjs';
import { buildRegistry, compareRegistry } from './lib/reason-codes/registry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_DIRS = ['packages', 'plugins'];
const SCOPE_LABELS = SCAN_DIRS.map((dir) => `${dir}/*/src`);
const G0_REGISTER_FILE = 'docs/ARCH-G0-DECISION-REGISTER-20261204.md';
const REGISTRY_JSON = 'evidence/wp-03/reason-codes.json';
const REGISTRY_MD = 'evidence/wp-03/reason-codes.md';
const SCHEMA = 'dsh.reason-code-registry/1';

/** 读取 G0 登记册 §3 失败码表；登记册是对照的锚，文件缺失或无表格时直接抛错。 */
function loadG0Rows() {
  const markdown = readFileSync(path.join(ROOT, G0_REGISTER_FILE), 'utf8');
  const rows = parseFailureCodeTable(markdown);
  if (rows.length === 0) throw new Error(`${G0_REGISTER_FILE}: §3 失败码表解析结果为空，请核对登记册结构`);
  return rows;
}

/** 当前 git 提交号；不可用时返回 'unknown'（清单仍可生成，仅可追溯性降级）。 */
function gitHead() {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : 'unknown';
}

/** 登记册的可读版：条目表格 + G0 表中代码未出现的码清单。 */
function renderMarkdown(registry) {
  const lines = [];
  const inG0 = registry.entries.filter((entry) => entry.inG0Table).length;
  lines.push('# 失败原因码集中登记（FAL-14）');
  lines.push('');
  lines.push(`- schema：${registry.schema}`);
  lines.push(`- 生成时间：${registry.generatedAt}`);
  lines.push(`- gitHead：${registry.gitHead}`);
  lines.push(`- 扫描范围：${registry.scope.join(', ')}`);
  lines.push(`- 不同码总数：${registry.entries.length}（${inG0} 个已登记于 G0 §3；G0 表中代码未出现 ${registry.g0OnlyCodes.length} 个）`);
  lines.push('');
  lines.push('新增原因码必须先登记于 G0 登记册 §3，再用 `node scripts/reason-code-register.mjs build` 更新本清单。');
  lines.push('');
  lines.push('| 失败码 | G0 §3 | 语义 | HTTP | 出现位置 |');
  lines.push('|---|---|---|---|---|');
  for (const entry of registry.entries) {
    const locations = entry.sources.map((source) => `${source.file}:${source.line} (${source.form})`).join('<br>');
    lines.push(`| \`${entry.code}\` | ${entry.inG0Table ? '是' : '否'} | ${entry.semantics ?? ''} | ${entry.http ?? ''} | ${locations} |`);
  }
  if (registry.g0OnlyCodes.length > 0) {
    lines.push('');
    lines.push('## G0 §3 中代码未出现的失败码（仅提示）');
    lines.push('');
    for (const code of registry.g0OnlyCodes) lines.push(`- \`${code}\``);
  }
  return `${lines.join('\n')}\n`;
}

/** build：扫描 → 解析 G0 表 → 生成登记册并写入 evidence/wp-03/ 下的 JSON 与 md。 */
function build() {
  const scanned = scanReasonCodes(ROOT, SCAN_DIRS);
  const registry = buildRegistry(scanned, loadG0Rows(), {
    generatedAt: new Date().toISOString(),
    gitHead: gitHead(),
    scope: SCOPE_LABELS,
  });
  const jsonFile = path.join(ROOT, REGISTRY_JSON);
  mkdirSync(path.dirname(jsonFile), { recursive: true });
  writeFileSync(jsonFile, `${JSON.stringify(registry, null, 2)}\n`);
  writeFileSync(path.join(ROOT, REGISTRY_MD), renderMarkdown(registry));
  const inG0 = registry.entries.filter((entry) => entry.inG0Table).length;
  console.log(`reason-code registry: ${registry.entries.length} distinct codes (${inG0} in G0 §3, ${registry.g0OnlyCodes.length} G0-only) -> ${REGISTRY_JSON}`);
  return 0;
}

/** check：重扫代码并与已生成清单比对；清单外新增、过期条目、清单缺失或损坏都以 1 失败。 */
function check() {
  const jsonFile = path.join(ROOT, REGISTRY_JSON);
  if (!existsSync(jsonFile)) {
    console.error(`reason-code registry gate: ${REGISTRY_JSON} missing — run "node scripts/reason-code-register.mjs build" first`);
    return 1;
  }
  let registry;
  try {
    registry = JSON.parse(readFileSync(jsonFile, 'utf8'));
  } catch (error) {
    console.error(`reason-code registry gate: ${REGISTRY_JSON} invalid JSON (${error.message})`);
    return 1;
  }
  if (registry?.schema !== SCHEMA) {
    console.error(`reason-code registry gate: unexpected schema ${JSON.stringify(registry?.schema ?? null)} (expected ${SCHEMA})`);
    return 1;
  }
  const scanned = scanReasonCodes(ROOT, SCAN_DIRS);
  const { unexpected, stale } = compareRegistry(registry, scanned);
  let failed = false;
  if (unexpected.length > 0) {
    failed = true;
    console.error(`reason-code registry gate: ${unexpected.length} code(s) not registered (register in G0 §3 first, then rebuild):`);
    for (const item of unexpected) {
      console.error(`- ${item.code}`);
      for (const source of item.sources) console.error(`    ${source.file}:${source.line} (${source.form})`);
    }
  }
  if (stale.length > 0) {
    failed = true;
    console.error(`reason-code registry gate: ${stale.length} stale entr(ies) no longer present in code (rebuild the registry):`);
    for (const item of stale) console.error(`- ${item.code}`);
  }
  if (registry.g0OnlyCodes?.length > 0) {
    console.log(`hint: ${registry.g0OnlyCodes.length} G0 §3 code(s) not present in code (informational only): ${registry.g0OnlyCodes.join(', ')}`);
  }
  if (!failed) {
    const distinct = new Set(scanned.map((source) => source.code)).size;
    console.log(`reason-code registry gate: PASS (${registry.entries.length} registered codes, ${distinct} scanned distinct codes)`);
  }
  return failed ? 1 : 0;
}

const command = process.argv[2];
if (command === 'build') {
  process.exitCode = build();
} else if (command === 'check') {
  process.exitCode = check();
} else {
  console.error('usage: node scripts/reason-code-register.mjs build|check');
  process.exitCode = 1;
}

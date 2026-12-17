#!/usr/bin/env node
/** PLT-12 七门准入取证脚本（现场真跑）。
 *  用途：现场真跑七门映射的测试文件、收集既有演练证据，用产品判定函数 evaluateGates
 *        （packages/platform-identity/src/enterprise/admission.ts）出本机七门判定，落
 *        evidence/s6/plt-12-seven-gates-<日期>.json。本脚本只写证据文件，不改产品代码。
 *  运行（仓库根；导入产品判定须以 tsx 运行，根目录无 tsx 时用包内的，例如：
 *    node packages/platform-control/node_modules/tsx/dist/cli.mjs scripts/plt-12-admission-evidence.mjs
 *  不以 tsx 运行时脚本照常出证据文件，denialCodes 置 null 并在 notes 说明）。
 *  参数：
 *    --only <gate>  只评指定门（其余门不进输出 gates，denialCodes 只基于该门证据）
 *    --list         打印七门映射后退出，不跑测试
 *    --strict       任一已评门 passed=false 则退出码 1（缺省 0）
 *    --out <路径>   覆盖缺省输出路径（缺省 evidence/s6/plt-12-seven-gates-<YYYYMMDD>.json）
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLT12_GATES, SPAWN_TIMEOUT_MS } from './lib/plt-12/gates.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OWNER = 'scripts/plt-12-admission-evidence.mjs';
const TARGET_ENV_NOTE =
  '目标环境（生产/隔离区）证据未采集，七门以本机证据判定；目标环境证据为空即保持关闭';

function usageAndExit(code) {
  console.error('用法：node <tsx cli.mjs> scripts/plt-12-admission-evidence.mjs [--only <gate>] [--list] [--strict] [--out <路径>]');
  console.error(`门：${PLT12_GATES.map((g) => g.gate).join(' | ')}`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { only: null, list: false, strict: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--only') {
      opts.only = argv[++i];
      if (!opts.only) usageAndExit(2);
    } else if (arg === '--list') opts.list = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--out') {
      opts.out = argv[++i];
      if (!opts.out) usageAndExit(2);
    } else usageAndExit(2);
  }
  return opts;
}

function defaultOutPath(now) {
  const d = new Date(now);
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `evidence/s6/plt-12-seven-gates-${ymd}.json`;
}

function printList() {
  for (const g of PLT12_GATES) {
    console.log(`${g.gate} | tests=${g.tests.join(', ')} | evidence=${g.evidence.join(', ') || '（无，按证据缺失处理）'} | ${g.note}`);
  }
}

const nodeEnv = () => ({
  ...process.env,
  PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
});

/** 把一个门的测试文件按所在包分组：同包多文件合一次 spawn（cwd=包根、用包内 tsx）；
 *  packages/ 之外的（如 scripts/ 下 .mjs）用 node --test、cwd=仓库根。 */
function planSpawns(tests) {
  const groups = new Map();
  for (const rel of tests) {
    const m = rel.match(/^(packages\/[^/]+)\/(.+)$/);
    const key = m ? m[1] : '__repo__';
    if (!groups.has(key)) {
      groups.set(key, m
        ? { cwd: join(ROOT, m[1]), tsx: join(ROOT, m[1], 'node_modules', 'tsx', 'dist', 'cli.mjs'), files: [], args: [] }
        : { cwd: ROOT, tsx: null, files: [], args: [] });
    }
    const group = groups.get(key);
    group.files.push(rel);
    group.args.push(m ? m[2] : join(ROOT, rel));
  }
  return [...groups.values()];
}

/** 跑一组测试文件，解析 node 测试运行器的 pass/fail 汇总（spec 格式 ℹ / TAP 格式 #）。 */
function runGroup(group) {
  const argv = group.tsx ? [group.tsx, '--test', ...group.args] : ['--test', ...group.args];
  const res = spawnSync(process.execPath, argv, {
    cwd: group.cwd,
    env: nodeEnv(),
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  const pick = (label) => Number(new RegExp(`(?:ℹ|#) ${label} (\\d+)`).exec(out)?.[1] ?? 0);
  const timedOut = res.error?.code === 'ETIMEDOUT' || res.signal === 'SIGTERM';
  const pass = pick('pass');
  const fail = pick('fail');
  return {
    files: group.files,
    pass,
    fail,
    exitCode: res.status,
    signal: res.signal ?? null,
    timedOut,
    // 与 scripts/accept-enterprise-harness.mjs 同口径：exit 0、fail=0、无未解析匹配才算过。
    ok: res.status === 0 && fail === 0 && !timedOut && !/Could not find/i.test(out),
  };
}

/** 评一个门：测试全过且该门全部 evidence 文件都存在才算 passed；原因逐条进 reasons。 */
function evaluateGate(def, now) {
  const missingEvidence = def.evidence.filter((rel) => !existsSync(join(ROOT, rel)));
  const evidenceRef = def.evidence.find((rel) => existsSync(join(ROOT, rel))) ?? '';
  const spawns = planSpawns(def.tests).map(runGroup);
  const reasons = [];
  for (const rel of missingEvidence) reasons.push(`EVIDENCE_MISSING: ${rel}`);
  for (const sp of spawns) {
    if (sp.ok) continue;
    const counts = `pass ${sp.pass}/fail ${sp.fail}${sp.timedOut ? '，超时杀掉' : ''}`;
    for (const file of sp.files) reasons.push(`TEST_FAILED: ${file}（${counts}）`);
  }
  const passed = spawns.length > 0 && spawns.every((sp) => sp.ok) && missingEvidence.length === 0;
  return {
    gate: def.gate,
    passed,
    evidenceRef,
    evidence: def.evidence.map((rel) => ({ path: rel, exists: !missingEvidence.includes(rel) })),
    tests: spawns.map(({ files, pass, fail, exitCode, signal, timedOut, ok }) => ({
      files, pass, fail, exitCode, signal, timedOut, ok,
    })),
    reasons,
    owner: OWNER,
    at: now,
  };
}

async function productDenialCodes(results, now, notes, onlyMode) {
  try {
    const { evaluateGates } = await import('../packages/platform-identity/src/enterprise/admission.ts');
    const evidenceItems = results.map((r) => ({
      gate: r.gate, passed: r.passed, evidenceRef: r.evidenceRef, owner: r.owner, at: r.at,
    }));
    const codes = evaluateGates(evidenceItems, now);
    if (onlyMode) notes.push(`--only 模式只提交 ${results[0].gate} 的证据，其余门的 ADMISSION_EVIDENCE_MISSING 属预期`);
    return codes;
  } catch {
    notes.push('未导入产品判定（须以 tsx 运行）');
    return null;
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.list) {
  printList();
  process.exit(0);
}
const defs = opts.only
  ? PLT12_GATES.filter((g) => g.gate === opts.only)
  : PLT12_GATES;
if (opts.only && defs.length === 0) {
  console.error(`未知门：${opts.only}`);
  usageAndExit(2);
}

const now = Date.now();
const results = defs.map((def) => evaluateGate(def, now));
const notes = [];
const denialCodes = await productDenialCodes(results, now, notes, Boolean(opts.only));
const missing = results.flatMap((r) => r.evidence.filter((e) => !e.exists).map((e) => `EVIDENCE_MISSING: ${e.path}`));

const payload = {
  generatedAt: new Date(now).toISOString(),
  mode: 'local-machine',
  targetEnvNote: TARGET_ENV_NOTE,
  gates: results,
  denialCodes,
  missing,
  notes,
};
const outPath = opts.out ?? defaultOutPath(now);
const outAbs = join(ROOT, outPath);
mkdirSync(dirname(outAbs), { recursive: true });
writeFileSync(outAbs, `${JSON.stringify(payload, null, 2)}\n`);

for (const r of results) {
  const pass = r.tests.reduce((s, t) => s + t.pass, 0);
  const fail = r.tests.reduce((s, t) => s + t.fail, 0);
  console.log(`${r.gate}: passed=${r.passed} 测试 pass=${pass}/fail=${fail} evidenceRef=${r.evidenceRef || '（空）'}${r.reasons.length ? ` 原因: ${r.reasons.join('; ')}` : ''}`);
}
console.log(`denialCodes=${denialCodes === null ? 'null' : JSON.stringify(denialCodes)}`);
if (notes.length) console.log(`notes: ${notes.join('; ')}`);
console.log(`out=${outPath}`);

process.exit(opts.strict && results.some((r) => !r.passed) ? 1 : 0);

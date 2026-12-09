#!/usr/bin/env node
// H04-03（Q 泳道）· 独立 RC 复验的**工程可执行部分**。
//
// 本脚本只做 QA 能在无人工介入下机械复算的部分：
//   1. 依赖闭包摘要（各包/插件 dependencies/devDependencies 的 name@version 排序后 sha256）
//   2. 锁文件事实：每个包/插件自己的 pnpm-lock.yaml（本仓库没有根 lockfile——此前只找根 lock，
//      永远报 present=false，是假阴性）；存在性 + 摘要 + 与 package.json 依赖名的逐项核对
//   3. 冻结制品摘要复算（freeze-rc-manifest.cjs --verify-digests：不重跑测试，只比源码字节）
//   4. 环境事实（Node/平台/arch/HEAD/工作树条目数）
//   5. R0–R6 与 A10–A16 的逐项分类：ENGINEERING_PASS / ENGINEERING_FAIL / NEEDS_ENVIRONMENT
//
// **不产出任何签署**：signoffs 全部显式 null。QA 签署必须由独立于生成者的具名主体作出。
// **不硬写任何 PASS**：每个 ENGINEERING_PASS 都对应一次本机实际执行/复算的结果；
//   A15（全仓门禁聚合）由冻结清单绑定——清单摘要与当前源码一致且清单内计数全绿才算数。
//
// 用法：
//   node scripts/rc-reverify.mjs            # 生成证据到 evidence/h04-03/rc-reverify.json
//   node scripts/rc-reverify.mjs --verify   # 复算并与已存证据比对（不一致非零退出）
//
// 退出码：0 = 工程项全部 ENGINEERING_PASS；1 = 有 ENGINEERING_FAIL；2 = 用法/基线缺失。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'evidence', 'h04-03');
const OUT_FILE = path.join(OUT_DIR, 'rc-reverify.json');

const PACKAGES = [
  'packages/platform-control',
  'packages/platform-identity',
  'packages/platform-knowledge',
  'packages/platform-workbench',
  'packages/platform-runtime',
  'packages/platform-viz',
  'packages/platform-workbook',
  'plugins/dm-dvp',
  'plugins/dm-listing',
  'plugins/dm-participants',
  'plugins/dm-viz',
].filter((dir) => existsSync(path.join(ROOT, dir, 'package.json')));

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const posix = (value) => value.split(path.sep).join('/');
const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function dependencyClosure(pkgDir) {
  const manifestPath = path.join(ROOT, pkgDir, 'package.json');
  if (!existsSync(manifestPath)) return { package: pkgDir, missing: true };
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const deps = { ...(manifest.dependencies ?? {}), ...(manifest.devDependencies ?? {}), ...(manifest.peerDependencies ?? {}) };
  const entries = Object.entries(deps).map(([name, version]) => `${name}@${version}`).sort();
  return {
    package: pkgDir,
    version: manifest.version ?? null,
    dependencyCount: entries.length,
    closureDigest: sha256(entries.join('\n')),
    entries,
  };
}

/** 每个包/插件自己的锁文件事实；缺锁文件或锁与 package.json 依赖名对不上都是事实，不粉饰。 */
function lockFacts() {
  const locks = PACKAGES.map((pkgDir) => {
    const manifest = JSON.parse(readFileSync(path.join(ROOT, pkgDir, 'package.json'), 'utf8'));
    const declared = Object.keys({ ...(manifest.dependencies ?? {}), ...(manifest.devDependencies ?? {}), ...(manifest.peerDependencies ?? {}) });
    const lockPath = path.join(ROOT, pkgDir, 'pnpm-lock.yaml');
    if (!existsSync(lockPath)) {
      return { package: pkgDir, present: false, declaredDependencies: declared.length, missingFromLock: [], matchesPackageJson: null, bytes: 0, sha256: null };
    }
    const text = readFileSync(lockPath, 'utf8');
    // importers 段落：从 `importers:` 到下一个顶层键（`packages:`）。
    const importers = /(?:^|\n)importers:\n([\s\S]*?)(?:\n[a-zA-Z][^\n]*:\n|$)/.exec(text)?.[1] ?? '';
    const missingFromLock = declared.filter((name) => !new RegExp(`^[ \\t]+'?${escapeRe(name)}'?:[ \\t]*$`, 'm').test(importers));
    return {
      package: pkgDir,
      present: true,
      lockfileVersion: /lockfileVersion:\s*['"]?([\d.]+)/.exec(text)?.[1] ?? null,
      declaredDependencies: declared.length,
      missingFromLock,
      matchesPackageJson: missingFromLock.length === 0,
      bytes: Buffer.byteLength(text),
      sha256: sha256(text),
    };
  });
  return {
    // 仓库没有根 lockfile：如实记录，不把它当成缺陷；锁的权威位置是各包目录。
    rootLock: existsSync(path.join(ROOT, 'pnpm-lock.yaml'))
      ? { present: true, sha256: sha256(readFileSync(path.join(ROOT, 'pnpm-lock.yaml'), 'utf8')) }
      : { present: false },
    locks,
    allPresent: locks.every((lock) => lock.present),
    allMatch: locks.every((lock) => lock.present && lock.matchesPackageJson),
  };
}

function environmentFacts() {
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    head: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout?.trim() ?? 'UNKNOWN',
    treeEntries: (spawnSync('git', ['status', '--porcelain=v1', '-z'], { cwd: ROOT, encoding: 'utf8' }).stdout ?? '')
      .split('\0').filter(Boolean).length,
  };
}

const MANIFEST_PATH = path.join(ROOT, 'evidence', 's6', 'rc-freeze-manifest.json');
const COUNT_PACKAGES = ['platform-control', 'platform-identity', 'platform-knowledge', 'platform-workbench'];
const FIXTURES = ['s1-pilot', 's1-qc', 's1-rehearsal', 's1-listing-rerun'];

/** 冻结清单生成时的计数是否全绿（与 freeze-rc-manifest.cjs 的 freezeCountsGreen 同口径）。 */
function freezeCountsGreen(manifest) {
  const ok = [];
  ok.push(manifest.verifyAll?.exit === 0 && manifest.verifyAll?.passed === manifest.verifyAll?.total && manifest.verifyAll?.total > 0);
  for (const fixture of FIXTURES) ok.push(manifest.fixtures?.[fixture]?.exit === 0 && manifest.fixtures[fixture]?.result === 'PASS');
  for (const pkg of COUNT_PACKAGES) ok.push(manifest.packages?.[pkg]?.counts?.exit === 0 && manifest.packages[pkg]?.counts?.fail === 0);
  ok.push(manifest.rollback?.exit === 0 && manifest.rollback?.fail === 0);
  return ok.every(Boolean);
}

/** R0：冻结制品摘要复算——只比源码字节，不重跑测试（完整复跑由 freeze-rc-manifest --verify 单独做）。 */
function freezeDigests() {
  const script = path.join(ROOT, 'scripts', 'freeze-rc-manifest.cjs');
  if (!existsSync(script)) return { status: 'ENGINEERING_FAIL', reason: 'freeze-rc-manifest.cjs 缺失' };
  const result = spawnSync(process.execPath, [script, '--verify-digests'], { cwd: ROOT, encoding: 'utf8', timeout: 10 * 60_000 });
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const start = out.indexOf('{');
  let parsed = null;
  if (start >= 0) {
    try { parsed = JSON.parse(out.slice(start, out.lastIndexOf('}') + 1)); } catch { parsed = null; }
  }
  const ok = result.status === 0 && parsed !== null && parsed.mismatches === 0;
  return {
    status: ok ? 'ENGINEERING_PASS' : 'ENGINEERING_FAIL',
    command: 'node scripts/freeze-rc-manifest.cjs --verify-digests',
    exitCode: result.status,
    countsReexecuted: false,
    stored: parsed?.stored ?? null,
    storedHead: parsed?.storedHead ?? null,
    recorded: parsed?.recorded ?? null,
    mismatchItems: parsed?.mismatchItems ?? null,
    ...(ok ? {} : { tail: out.split('\n').filter(Boolean).slice(-8) }),
  };
}

/** 逐项分类：工程可测的直接跑，其余明确标注缺口与需要谁签。 */
const ITEMS = [
  { id: 'R0', name: '冻结制品与摘要复算', kind: 'engineering' },
  { id: 'R1', name: '可信身份入口（无匿名写）', kind: 'engineering' },
  { id: 'R2', name: '执行恢复（取消/对账）', kind: 'engineering' },
  { id: 'R3', name: '经验蒸馏（账本/Episode）', kind: 'engineering' },
  { id: 'R4', name: '固定消费（runId 绑定）', kind: 'engineering' },
  { id: 'R5', name: '验证发布（回执/指针 CAS）', kind: 'engineering' },
  { id: 'R6', name: '每插件真实宿主业务验收', kind: 'environment' },
  { id: 'A10', name: 'DVP 盲对照（真实工具链 + 本地 R）', kind: 'environment' },
  { id: 'A11', name: '沉淀 vs 留出对照（模型/评测器冻结）', kind: 'environment' },
  { id: 'A12', name: '真实宿主业务/平台双样本', kind: 'environment' },
  { id: 'A13', name: '纳管分母全覆盖', kind: 'engineering' },
  { id: 'A14', name: '区域隔离压测（p95/并发/RPO/RTO）', kind: 'environment' },
  { id: 'A15', name: '全仓门禁聚合', kind: 'engineering' },
  { id: 'A16', name: '隔离环境迁移演练与运维签字', kind: 'environment' },
];

const PROBES = {
  R1: { dir: 'packages/platform-knowledge', files: ['tests/activation-bypass.test.mjs'], runner: true },
  R2: { dir: 'packages/platform-control', files: ['tests/worker-close-proof.test.ts'] },
  R3: { dir: 'packages/platform-control', files: ['tests/project-ledger.test.ts'] },
  R4: { dir: 'packages/platform-control', files: ['tests/run-binding-cross-run.test.ts'] },
  R5: { dir: 'packages/platform-knowledge', files: ['tests/release-policy.test.mjs'], runner: true },
  // verify-knowledge-coverage 没有「OK」标记行：以它自己的汇总行为准（coverage 通过数/总数 相等且 >0）。
  A13: { script: 'scripts/verify-knowledge-coverage.mjs', coverageLine: true },
};

/** 探针完整性判据：文件存在、退出码 0、pass>0、fail=0、输出无 "Could not find"（Node 对缺失文件只打印
 *  该行并 exit 0——不预检就会把「测试文件不存在」判成通过）。 */
function probeVerdict(r, out, { fileExists = true, scriptExists = true, marker, coverageLine = false } = {}) {
  const pass = Number(/[#ℹ]\s*pass\s+(\d+)/.exec(out)?.[1] ?? -1);
  const fail = Number(/[#ℹ]\s*fail\s+(\d+)/.exec(out)?.[1] ?? -1);
  const problems = [];
  if (!fileExists) problems.push('TEST_FILE_MISSING');
  if (!scriptExists) problems.push('SCRIPT_MISSING');
  if (r.status !== 0) problems.push(`exit=${r.status}`);
  if (r.error) problems.push(`error=${r.error.message}`);
  if (r.signal) problems.push(`signal=${r.signal}`);
  if (marker !== undefined) {
    if (!out.includes(marker)) problems.push(`marker ${marker} missing`);
  } else if (!coverageLine) {
    if (pass <= 0) problems.push('pass=0（没有测试真正执行）');
    if (fail !== 0) problems.push(`fail=${fail}`);
  }
  if (coverageLine) {
    const coverage = /coverage (\d+)\/(\d+) managed plugins/.exec(out);
    if (!coverage) problems.push('缺 coverage 汇总行');
    else if (Number(coverage[1]) === 0 || coverage[1] !== coverage[2]) problems.push(`coverage ${coverage[1]}/${coverage[2]} 未全覆盖`);
  }
  if (/Could not find/i.test(out)) problems.push('输出含 "Could not find"（有文件未解析）');
  return { status: problems.length === 0 ? 'ENGINEERING_PASS' : 'ENGINEERING_FAIL', pass, fail, exitCode: r.status, problems };
}

function classifyEngineering() {
  // 用可复算的方式判定工程项：跑对应测试文件/脚本，读退出码与计数。不做主观判断。
  const results = {};
  const nodeDir = path.dirname(process.execPath);
  const env = { ...process.env, PATH: `${nodeDir}${path.delimiter}${process.env.PATH ?? ''}` };
  for (const [id, probe] of Object.entries(PROBES)) {
    if (probe.script) {
      const script = path.join(ROOT, probe.script);
      if (!existsSync(script)) { results[id] = { status: 'ENGINEERING_FAIL', problems: ['SCRIPT_MISSING'] }; continue; }
      const r = spawnSync(process.execPath, [script], { cwd: ROOT, encoding: 'utf8', timeout: 10 * 60_000, env });
      const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
      results[id] = { ...probeVerdict(r, out, { marker: probe.marker, coverageLine: probe.coverageLine }), command: `node ${probe.script}` };
      continue;
    }
    const pkgRoot = path.join(ROOT, probe.dir);
    const fileExists = probe.files.every((file) => existsSync(path.join(pkgRoot, file)));
    const args = probe.runner
      ? [path.join(pkgRoot, 'scripts', 'run-tests.mjs'), ...probe.files]
      : [path.join(pkgRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'), '--test', ...probe.files.map((f) => path.join(pkgRoot, f))];
    const r = fileExists ? spawnSync(process.execPath, args, { cwd: pkgRoot, encoding: 'utf8', timeout: 15 * 60_000, env }) : { status: null, stdout: '', stderr: '' };
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    results[id] = {
      ...probeVerdict(r, out, { fileExists }),
      command: `${probe.runner ? 'node scripts/run-tests.mjs' : 'node node_modules/tsx/dist/cli.mjs --test'} ${probe.files.join(' ')} (cwd=${probe.dir})`,
    };
  }
  return results;
}

function build() {
  const closures = PACKAGES.map(dependencyClosure).filter((item) => !item.missing);
  const locks = lockFacts();
  const engineering = classifyEngineering();
  const digests = freezeDigests();
  const manifest = existsSync(MANIFEST_PATH) ? JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) : null;
  const items = ITEMS.map((item) => {
    if (item.kind === 'environment') {
      return { ...item, status: 'NEEDS_ENVIRONMENT', note: '需真实宿主/真实项目数据/压测环境，本机不可证' };
    }
    if (item.id === 'R0') {
      // R0 = 冻结清单摘要与当前源码一致 + 每个包/插件都有锁文件且与 package.json 一致。
      const lockOk = locks.allPresent && locks.allMatch;
      const ok = digests.status === 'ENGINEERING_PASS' && lockOk;
      return {
        ...item,
        status: ok ? 'ENGINEERING_PASS' : 'ENGINEERING_FAIL',
        note: ok
          ? `冻结清单摘要一致（${digests.stored}）；${locks.locks.length} 个包/插件锁文件齐备且与 package.json 一致`
          : [
              digests.status === 'ENGINEERING_PASS' ? null : '冻结清单摘要与当前源码不一致或清单缺失（须重新生成冻结清单）',
              locks.allPresent ? null : `缺锁文件：${locks.locks.filter((lock) => !lock.present).map((lock) => lock.package).join(',')}`,
              locks.allMatch ? null : `锁文件与 package.json 不一致：${locks.locks.filter((lock) => lock.present && !lock.matchesPackageJson).map((lock) => `${lock.package}(${lock.missingFromLock.join('/')})`).join(',')}`,
            ].filter(Boolean).join('；'),
        detail: { freeze: digests, locks: locks.locks.map(({ package: pkg, present, matchesPackageJson, sha256: hash }) => ({ package: pkg, present, matchesPackageJson, sha256: hash })) },
      };
    }
    if (item.id === 'A15') {
      // 由冻结清单绑定：摘要一致（digests OK）且清单内记录的计数全绿，才算当前源码的全仓门禁通过。
      const green = manifest !== null && freezeCountsGreen(manifest);
      const ok = digests.status === 'ENGINEERING_PASS' && green;
      return {
        ...item,
        status: ok ? 'ENGINEERING_PASS' : 'ENGINEERING_FAIL',
        note: ok
          ? `由冻结清单绑定：verify-all ${manifest.verifyAll.passed}/${manifest.verifyAll.total}、四包/夹具/回滚套件全绿，且摘要与当前源码一致（计数未重新执行）`
          : digests.status !== 'ENGINEERING_PASS'
            ? '冻结清单摘要与当前源码不一致：清单内计数不能代表当前源码'
            : '冻结清单内记录的计数不全绿（生成时 FREEZE REFUSED）',
        detail: {
          freezeDigests: digests.status,
          recorded: manifest?.verifyAll ? { passed: manifest.verifyAll.passed, total: manifest.verifyAll.total, exit: manifest.verifyAll.exit } : null,
          countsReexecuted: false,
        },
      };
    }
    const result = engineering[item.id];
    return {
      ...item,
      status: result?.status ?? 'ENGINEERING_FAIL',
      ...(result ? { detail: result } : { note: '没有对应的工程探针' }),
    };
  });
  const engineeringAllPass = items.filter((i) => i.kind === 'engineering').every((i) => i.status === 'ENGINEERING_PASS');
  return {
    schema: 'dsh.h04-03.rc-reverify/2',
    generatedAt: new Date().toISOString(),
    environment: environmentFacts(),
    lock: locks,
    closures: closures.map(({ package: pkg, version, dependencyCount, closureDigest }) => ({ package: pkg, version, dependencyCount, closureDigest })),
    items,
    engineeringAllPass,
    signoffs: { qa_lead: null, ops: null },
    requiredSignatures: [
      'qa_lead: 确认 R0–R6 适用项与 A10–A16 已复验（含真实宿主双样本与灾备 RPO/RTO 实测）',
      'ops: 确认灾备恢复与备份保留策略',
    ],
    remainingGaps: items.filter((i) => i.status !== 'ENGINEERING_PASS').map((i) => `${i.id} ${i.name}: ${i.status}`),
  };
}

function main() {
  const verify = process.argv.includes('--verify');
  mkdirSync(OUT_DIR, { recursive: true });
  if (verify) {
    if (!existsSync(OUT_FILE)) { console.error('RC_REVERIFY_NO_BASELINE'); process.exit(2); }
    const previous = JSON.parse(readFileSync(OUT_FILE, 'utf8'));
    const current = build();
    const mismatches = [];
    for (const closure of current.closures) {
      const before = previous.closures?.find((c) => c.package === closure.package);
      if (!before || before.closureDigest !== closure.closureDigest) mismatches.push(`dependency:${closure.package}`);
    }
    for (const lock of current.lock.locks) {
      const before = previous.lock?.locks?.find((c) => c.package === lock.package);
      if (!before || before.sha256 !== lock.sha256) mismatches.push(`lock:${lock.package}`);
    }
    for (const item of current.items) {
      if (item.kind !== 'engineering') continue;
      const before = previous.items?.find((c) => c.id === item.id);
      if (!before || before.status !== item.status) mismatches.push(`item:${item.id} ${before?.status ?? 'absent'}->${item.status}`);
    }
    if (mismatches.length) {
      console.error(`RC_REVERIFY_MISMATCH: ${mismatches.join(', ')}`);
      process.exit(1);
    }
    if (!current.engineeringAllPass) {
      console.error(`RC_REVERIFY_ENGINEERING_FAIL: ${current.remainingGaps.filter((gap) => !gap.includes('NEEDS_ENVIRONMENT')).join('; ') || 'engineering items not all pass'}`);
      process.exit(1);
    }
    console.log('RC_REVERIFY_VERIFIED');
    return;
  }
  const report = build();
  writeFileSync(OUT_FILE, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const counts = report.items.reduce((acc, i) => { acc[i.status] = (acc[i.status] ?? 0) + 1; return acc; }, {});
  const engineeringItems = report.items.filter((i) => i.kind === 'engineering');
  console.log(JSON.stringify({
    engineeringAllPass: report.engineeringAllPass,
    counts,
    engineeringFailed: engineeringItems.filter((i) => i.status !== 'ENGINEERING_PASS').map((i) => ({ id: i.id, status: i.status, note: i.note ?? '' })),
    gaps: report.remainingGaps,
    locks: { allPresent: report.lock.allPresent, allMatch: report.lock.allMatch, count: report.lock.locks.length },
    out: posix(path.relative(ROOT, OUT_FILE)),
    evidenceBytes: statSync(OUT_FILE).size,
  }, null, 2));
  console.log(report.engineeringAllPass ? 'RC_REVERIFY_ENGINEERING_PASS' : 'RC_REVERIFY_ENGINEERING_FAIL');
  process.exitCode = report.engineeringAllPass ? 0 : 1;
}

main();

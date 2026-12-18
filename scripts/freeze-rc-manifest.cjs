#!/usr/bin/env node
// D32（P 泳道）· RC 冻结清单生成与复算。
//
// 生成模式（无参数）：
//   - 实跑校验面（verify-all 聚合、四包测试套件、四套合成夹具 verify、发布指针回滚相关测试）；
//   - 对 13 包 src/tests 逐文件记录 sha256 与字节数，并按其等价于 platform-control/src/release-manifest.ts
//     的 directoryDigest 公式（递归、排序、POSIX 相对路径、[[path, sha256]] 的 JSON 串）给出目录摘要；
//   - 记录上游引擎 checkout/版本/清洁度、仓库 HEAD 与工作树状态、冻结时间戳；
//   - 计算交付材料构成清单（每项文件摘要或目录摘要）；
//   - 写出 evidence/s6/rc-freeze-manifest.json 并打印清单自身 sha256 与计数表。
//
// 复算模式（--verify）：重算以上全部摘要与计数并与清单比对；任何不一致打印后非零退出。
// 复算不重写清单，也不比对时间戳/工作树状态这类随执行时点变化的字段。
//
// 摘要复算模式（--verify-digests，REG-04）：只重算全部文件/目录摘要与上游事实并比对，**不重跑任何测试**
// （完整 --verify 约 40 分钟，不适合被其它门禁脚本嵌套调用）。通过 = 当前源码与清单生成时逐字节一致，
// 清单内记录的计数因此仍对应当前源码；输出显式标注 countsReexecuted=false，不冒充重新执行过。
// 摘要覆盖面（v3）：8 个平台包与 5 个插件、构建产物、锁、PG SQL、生产工具及上游 pin。
//
// 数据边界：本脚本只读仓库源码、脚本与合成夹具，不读任何真实临床正文、.runtime 真实项目目录
// 或真实知识库；计数只来自本机合成环境实际执行的命令输出。
const { createHash } = require('node:crypto');
const { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'evidence', 's6', 'rc-freeze-manifest.json');
const { SCHEMA, COUNT_PACKAGES: PACKAGES, DIGEST_PACKAGES, FIXTURES, UPSTREAM_ENGINE,
  deliveryPaths, assertPinnedUpstream, freezeCountsGreen } = require('./lib/rc-inputs.cjs');
const { withIsolatedPg } = require('./lib/isolated-pg.cjs');
const { discover } = require('./verify-all.cjs');

function expectedTotal() {
  const { failures, targets } = discover(ROOT);
  if (failures.length) throw new Error('RC_GATE_DISCOVERY_FAILED: ' + failures.join(', '));
  return targets.length;
}

// D26/R6 发布指针回滚与默认路由切换的测试文件（D30 §3 整改项 R-01 所在泳道的回滚证据）。
const ROLLBACK_TESTS = ['d26-freeze-outbox.test.ts', 'default-release.test.ts', 'review-provenance.test.ts', 'w6-extension-drill.test.ts'];
const VERIFY_TIMEOUT_MS = 45 * 60 * 1000;

const sha256Buffer = (data) => createHash('sha256').update(data).digest('hex');
const sha256File = (file) => sha256Buffer(readFileSync(file));
const posix = (value) => value.split(path.sep).join('/');

/** Same formula as platform-control/src/release-manifest.ts directoryDigest(). */
function directoryDigest(dir) {
  const files = [];
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) throw new Error('RC_SYMLINK: ' + full);
      if (info.isDirectory()) walk(full);
      else files.push([posix(path.relative(dir, full)), sha256Buffer(readFileSync(full))]);
    }
  };
  walk(dir);
  return sha256Buffer(Buffer.from(JSON.stringify(files), 'utf8'));
}

function walkFiles(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) throw new Error('RC_SYMLINK: ' + full);
    if (info.isDirectory()) out.push(...walkFiles(full, base));
    else out.push(posix(path.relative(base, full)));
  }
  return out;
}

function countFiles(dir) {
  return walkFiles(dir).length;
}

const nodeDir = path.dirname(process.execPath);
const npmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
function commandEnv(baseEnv) {
  const pathValue = `${nodeDir}${path.delimiter}${baseEnv.PATH ?? ''}`;
  // 继承子集筛选会把 --only 的局部通过误记为完整聚合。
  return { ...baseEnv, PATH: pathValue, Path: pathValue, EC_VERIFY_ONLY: '' };
}

/** Run a command, capture stdout+stderr (counts come from actual output), never throw. */
function capture(executable, args, cwd, baseEnv, timeout = VERIFY_TIMEOUT_MS) {
  const result = spawnSync(executable, args, { cwd, env: commandEnv(baseEnv), encoding: 'utf8', timeout, maxBuffer: 128 * 1024 * 1024 });
  return {
    status: result.status,
    signal: result.signal,
    error: result.error ? result.error.message : null,
    output: `${result.stdout ?? ''}\n${result.stderr ?? ''}`,
  };
}

function parseTestCounts(output) {
  const pick = (label) => {
    const matches = [...output.matchAll(new RegExp(`(?:^|\\n)[ℹ#]\\s*${label}\\s+(\\d+)`, 'g'))];
    return matches.length ? Number(matches[matches.length - 1][1]) : null;
  };
  return {
    tests: pick('tests'),
    pass: pick('pass'),
    fail: pick('fail'),
    cancelled: pick('cancelled'),
    skipped: pick('skipped'),
    todo: pick('todo'),
  };
}

function packageSuiteCommand(pkg) {
  if (pkg === 'platform-knowledge') {
    // 该包测试直接 import `src/*.ts`，必须沿用包内 verify 的 tsx + src-loader；
    // 裸 `node --test` 会因 .ts loader 缺失把 35 例误报失败（冻结清单因此永远不绿）。
    const directory = path.join(ROOT, 'packages', pkg);
    const tsx = require.resolve('tsx', { paths: [directory] });
    const loader = pathToFileURL(path.join(directory, 'tests', 'src-loader.mjs')).href;
    return {
      executable: process.execPath,
      args: ['--import', pathToFileURL(tsx).href, '--loader', loader, '--test', 'tests/*.test.mjs'],
      label: 'node --import tsx --loader tests/src-loader.mjs --test "tests/*.test.mjs"',
    };
  }
  return existsSync(npmCli)
    ? { executable: process.execPath, args: [npmCli, 'run', 'test'], label: 'npm run test' }
    : { executable: 'npm', args: ['run', 'test'], label: 'npm run test' };
}

function runPackageTests(pkg, env) {
  const directory = path.join(ROOT, 'packages', pkg);
  const suite = packageSuiteCommand(pkg);
  const run = capture(suite.executable, suite.args, directory, env);
  return { command: suite.label, ...parseTestCounts(run.output), exit: run.status, error: run.error };
}

function runVerifyAll() {
  const run = capture(process.execPath, [path.join(ROOT, 'scripts', 'verify-all.cjs')], ROOT, process.env);
  const matches = [...run.output.matchAll(/(\d+)\/(\d+) verification commands passed/g)];
  const last = matches.length ? matches[matches.length - 1] : null;
  const failed = [...run.output.matchAll(/^- (.+): check failed.*$/gm)].map((match) => match[1]);
  return {
    command: 'node scripts/verify-all.cjs',
    passed: last ? Number(last[1]) : null,
    total: last ? Number(last[2]) : null,
    exit: run.status,
    failedCommands: failed,
    error: run.error,
  };
}

function runFixture(name, env) {
  const directory = path.join(ROOT, 'fixtures', name);
  const run = capture(process.execPath, [path.join(directory, 'verify.mjs')], directory, env);
  // 全绿：`RESULT: PASS (N 项检查全绿)`；失败：`RESULT: FAIL (F 项失败 / P 项通过)`。
  const matches = [...run.output.matchAll(/RESULT: (PASS|FAIL) \((\d+) 项(检查全绿|失败)(?: \/ (\d+) 项(?:失败|通过))?\)/g)];
  const last = matches.length ? matches[matches.length - 1] : null;
  return {
    command: `node fixtures/${name}/verify.mjs`,
    result: last ? last[1] : null,
    checks: last ? Number(last[2]) : null,
    passed: last && last[3] === '检查全绿' ? Number(last[2]) : last && last[4] ? Number(last[4]) : null,
    exit: run.status,
    error: run.error,
  };
}

function runRollbackSuite(env) {
  const directory = path.join(ROOT, 'packages', 'platform-control');
  const tsx = path.join(directory, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const args = [tsx, '--test', ...ROLLBACK_TESTS.map((file) => path.join('tests', file))];
  const run = capture(process.execPath, args, directory, env);
  return {
    command: `node node_modules/tsx/dist/cli.mjs --test ${ROLLBACK_TESTS.map((file) => `tests/${file}`).join(' ')}`,
    files: ROLLBACK_TESTS,
    ...parseTestCounts(run.output),
    exit: run.status,
    error: run.error,
  };
}

/** 只读摘要（不跑测试）：版本、src/tests 逐文件 sha256 与字节数、src/tests/lib 目录摘要。 */
function collectPackageDigests(relativeDir) {
  const directory = path.join(ROOT, relativeDir);
  const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
  const files = [path.join(directory, 'src'), path.join(directory, 'tests')]
    .flatMap((area) => walkFiles(area, directory))
    .filter((relative) => !relative.split('/').includes('node_modules'))
    .sort()
    .map((relative) => ({
      path: posix(relative),
      bytes: statSync(path.join(directory, relative)).size,
      sha256: sha256File(path.join(directory, relative)),
    }));
  const digests = { src: directoryDigest(path.join(directory, 'src')), tests: directoryDigest(path.join(directory, 'tests')) };
  digests.lib = directoryDigest(path.join(directory, 'lib'));
  return { version: manifest.version, files, directoryDigests: digests };
}

function collectPackage(pkg, env) {
  return { ...collectPackageDigests(`packages/${pkg}`), counts: runPackageTests(pkg, env) };
}

function git(args, cwd = ROOT) {
  const run = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  return run.status === 0 ? run.stdout.trim() : null;
}

function collectUpstream() {
  const checkout = path.join(ROOT, UPSTREAM_ENGINE);
  if (!existsSync(path.join(checkout, '.git'))) {
    return { checkout: posix(UPSTREAM_ENGINE), available: false, reason: 'checkout missing (.git not found)' };
  }
  const engineManifestPath = path.join(checkout, 'package.json');
  const engineManifest = existsSync(engineManifestPath) ? JSON.parse(readFileSync(engineManifestPath, 'utf8')) : {};
  const status = git(['status', '--porcelain'], checkout);
  return {
    checkout: posix(UPSTREAM_ENGINE),
    available: true,
    packageName: engineManifest.name ?? null,
    version: engineManifest.version ?? null,
    commit: git(['rev-parse', 'HEAD'], checkout),
    commitDate: git(['log', '-1', '--format=%cI'], checkout),
    clean: status !== null && status === '',
  };
}

function deliveryEntry(id, relative, kind, digest, fileCount) {
  return { id, path: relative, kind, digest, files: fileCount };
}

function collectDeliveryMaterials() {
  const { files, directories } = deliveryPaths(ROOT);
  return [
    ...files.map((file) => deliveryEntry(file, file, 'file', sha256File(path.join(ROOT, file)), 1)),
    ...directories.map((dir) => deliveryEntry(dir, dir, 'directory', directoryDigest(path.join(ROOT, dir)), countFiles(path.join(ROOT, dir)))),
  ];
}

/** 只读摘要事实（不跑测试）：全部包/插件的文件摘要、交付材料摘要、上游 checkout 事实。 */
function collectDigestFacts() {
  const deliveryMaterials = collectDeliveryMaterials();
  const upstream = collectUpstream();
  assertPinnedUpstream(ROOT, upstream);
  const digestPackages = {};
  for (const dir of DIGEST_PACKAGES) digestPackages[dir] = collectPackageDigests(dir);
  return { digestPackages, deliveryMaterials, upstream };
}

/** All counts that the freeze binds. Digests are collected after the verification runs so that
 *  build outputs (lib/) reflect the same state the counts were produced against. */
async function collectFacts() {
  deliveryPaths(ROOT, { built: false });
  assertPinnedUpstream(ROOT, collectUpstream());
  const total = expectedTotal();
  const verifyAll = runVerifyAll();
  if (verifyAll.exit !== 0 || verifyAll.passed !== total || verifyAll.total !== total) {
    throw new Error('RC_GATE_FAILED: ' + JSON.stringify(verifyAll));
  }
  // 聚合门禁自行取得、释放独立 PG。四包、回滚与夹具在其结束后另取一轮，避免嵌套主机锁。
  const suites = await withIsolatedPg(ROOT, (pgEnv) => {
    const env = { ...pgEnv, EC_TEST_CONCURRENCY: '1' };
    const packages = Object.fromEntries(PACKAGES.map((pkg) => [pkg, collectPackage(pkg, env)]));
    const fixtures = Object.fromEntries(FIXTURES.map((name) => [name, runFixture(name, env)]));
    return { packages, fixtures, rollback: runRollbackSuite(env) };
  }, { maxGrowthBytes: 24 * 1024 ** 3 });
  return { verifyAll, ...suites, ...collectDigestFacts() };
}

function summarize(facts) {
  const lines = [];
  for (const pkg of PACKAGES) {
    const counts = facts.packages[pkg].counts;
    lines.push(`${pkg}: tests ${counts.tests} / pass ${counts.pass} / fail ${counts.fail} / skipped ${counts.skipped ?? 0} / exit ${counts.exit}`);
  }
  lines.push(`verify-all: ${facts.verifyAll.passed}/${facts.verifyAll.total} passed / exit ${facts.verifyAll.exit}`);
  for (const fixture of FIXTURES) {
    const result = facts.fixtures[fixture];
    lines.push(`fixture ${fixture}: ${result.result} (${result.checks} checks) / exit ${result.exit}`);
  }
  const rollback = facts.rollback;
  lines.push(`rollback tests: tests ${rollback.tests} / pass ${rollback.pass} / fail ${rollback.fail} / exit ${rollback.exit}`);
  lines.push(`upstream: ${facts.upstream.packageName ?? 'n/a'} ${facts.upstream.version ?? 'n/a'} @ ${(facts.upstream.commit ?? 'n/a').slice(0, 12)} clean=${facts.upstream.clean}`);
  return lines;
}

async function generate() {
  const facts = await collectFacts();
  const manifest = {
    schema: SCHEMA,
    ticket: 'D32',
    freeze: {
      generatedAt: new Date().toISOString(),
      generator: 'scripts/freeze-rc-manifest.cjs',
      repo: 'ec-clinical-dsh',
      branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
      head: git(['rev-parse', 'HEAD']),
      // 工作树的「干净/脏」在生成后立即变化、且本机 git status 曾返回空输出而不可鉴别，
      // 因此不作为冻结绑定字段记录；冻结对象是执行时点的工作树快照（含在途未提交改动）。
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
    },
    packages: facts.packages,
    digestPackages: facts.digestPackages,
    verifyAll: facts.verifyAll,
    fixtures: facts.fixtures,
    rollback: facts.rollback,
    upstream: facts.upstream,
    deliveryMaterials: facts.deliveryMaterials,
    bounds: {
      selfDocument: 'docs/DEV-D32-RC-MANIFEST.md',
      note: '该声明文档记录本清单的 sha256，因此不纳入本清单自身的交付摘要（自引用）；其摘要由交付报告另行记录。',
      dataBoundary: '只读仓库源码/脚本/合成夹具与上游引擎 checkout；未读真实临床正文、.runtime 真实项目目录或真实知识库。',
    },
  };
  const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
  console.log('counts:');
  for (const line of summarize(facts)) console.log(`  ${line}`);
  const errors = [];
  if (!freezeCountsGreen(manifest, expectedTotal())) errors.push('missing, partial or failed test counts');
  if (manifest.verifyAll.exit !== 0 || (manifest.verifyAll.passed !== manifest.verifyAll.total)) errors.push('verify-all did not pass fully');
  for (const fixture of FIXTURES) {
    if (facts.fixtures[fixture].exit !== 0 || facts.fixtures[fixture].result !== 'PASS') errors.push(`fixture ${fixture} not PASS`);
  }
  for (const pkg of PACKAGES) {
    if (facts.packages[pkg].counts.exit !== 0 || facts.packages[pkg].counts.fail !== 0) errors.push(`${pkg} tests not green`);
  }
  if (facts.rollback.exit !== 0 || facts.rollback.fail !== 0) errors.push('rollback tests not green');
  // 先判定、通过才写：门禁不通过时绝不覆写已提交的基线清单（否则审计追溯被污染）。
  if (errors.length) {
    console.error('\nFREEZE REFUSED (counts are not green):');
    for (const message of errors) console.error(`- ${message}`);
    console.error('manifest NOT written: the existing baseline is left untouched.');
    process.exitCode = 1;
    return;
  }
  if (existsSync(MANIFEST_PATH)) {
    const previousRaw = readFileSync(MANIFEST_PATH, 'utf8');
    if (previousRaw !== serialized) {
      let previousAt = 'n/a';
      try {
        previousAt = JSON.parse(previousRaw).freeze?.generatedAt ?? 'n/a';
      } catch {
        previousAt = 'unparsable';
      }
      console.log(`[freeze] 将覆写既有清单：${posix(path.relative(ROOT, MANIFEST_PATH))}（原 freeze.generatedAt=${previousAt} → 新 ${manifest.freeze.generatedAt}）`);
    }
  }
  mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
  writeFileSync(MANIFEST_PATH, serialized, 'utf8');
  const digest = sha256File(MANIFEST_PATH);
  console.log('RC freeze manifest written');
  console.log(`path:   ${posix(path.relative(ROOT, MANIFEST_PATH))}`);
  console.log(`sha256: ${digest}`);
  console.log(`time:   ${manifest.freeze.generatedAt}`);
  console.log('\nFREEZE OK');
}

async function verify() {
  if (!existsSync(MANIFEST_PATH)) {
    console.error(`Manifest missing: ${posix(path.relative(ROOT, MANIFEST_PATH))} — run without --verify first.`);
    process.exitCode = 1;
    return;
  }
  const stored = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  if (stored.schema !== SCHEMA) throw new Error('RC_SCHEMA_MISMATCH: expected ' + SCHEMA);
  if (!freezeCountsGreen(stored, expectedTotal())) throw new Error('RC_COUNTS_INVALID');
  const facts = await collectFacts();
  const mismatches = [];
  const same = (label, expected, actual) => {
    if (JSON.stringify(expected) !== JSON.stringify(actual)) mismatches.push(`${label}: manifest=${JSON.stringify(expected)} now=${JSON.stringify(actual)}`);
  };

  for (const pkg of PACKAGES) {
    const before = stored.packages?.[pkg] ?? {};
    const now = facts.packages[pkg];
    same(`${pkg}.directoryDigests.src`, before.directoryDigests?.src, now.directoryDigests.src);
    same(`${pkg}.directoryDigests.tests`, before.directoryDigests?.tests, now.directoryDigests.tests);
    same(`${pkg}.files`, before.files, now.files);
    same(`${pkg}.counts`, before.counts, now.counts);
  }
  same('verifyAll', stored.verifyAll, facts.verifyAll);
  for (const fixture of FIXTURES) same(`fixtures.${fixture}`, stored.fixtures?.[fixture], facts.fixtures[fixture]);
  same('rollback', stored.rollback, facts.rollback);
  same('digestPackages', stored.digestPackages, facts.digestPackages);
  same('deliveryMaterials', stored.deliveryMaterials, facts.deliveryMaterials);
  same('upstream', stored.upstream, facts.upstream);

  console.log('RC freeze manifest recomputed');
  console.log(`path:   ${posix(path.relative(ROOT, MANIFEST_PATH))}`);
  console.log(`stored: ${stored.freeze?.generatedAt ?? 'n/a'}`);
  console.log('counts:');
  for (const line of summarize(facts)) console.log(`  ${line}`);
  console.log(`\nmanifest sha256 (unchanged file): ${sha256File(MANIFEST_PATH)}`);
  if (mismatches.length) {
    console.error(`\nMISMATCH: ${mismatches.length} item(s) differ from the freeze manifest`);
    for (const mismatch of mismatches) console.error(`- ${mismatch}`);
    process.exitCode = 1;
    return;
  }
  console.log('\nVERIFY OK (all digests and counts match the freeze manifest)');
}

/** 摘要复算（REG-04）：与 verify() 同一套比对口径，但只比摘要类事实，不重跑测试。 */
function verifyDigests() {
  if (!existsSync(MANIFEST_PATH)) {
    console.error(`Manifest missing: ${posix(path.relative(ROOT, MANIFEST_PATH))} — run without arguments first.`);
    process.exitCode = 1;
    return;
  }
  const stored = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  if (stored.schema !== SCHEMA) throw new Error('RC_SCHEMA_MISMATCH: expected ' + SCHEMA);
  if (!freezeCountsGreen(stored, expectedTotal())) throw new Error('RC_COUNTS_INVALID');
  const facts = collectDigestFacts();
  const mismatches = [];
  const same = (label, expected, actual) => {
    if (JSON.stringify(expected) !== JSON.stringify(actual)) mismatches.push(`${label}: manifest=${JSON.stringify(expected)?.slice(0, 200)} now=${JSON.stringify(actual)?.slice(0, 200)}`);
  };
  same('digestPackages.keys', Object.keys(stored.digestPackages ?? {}).sort(), [...DIGEST_PACKAGES].sort());
  for (const dir of DIGEST_PACKAGES) same(`digestPackages.${dir}`, stored.digestPackages?.[dir], facts.digestPackages[dir]);
  same('deliveryMaterials', stored.deliveryMaterials, facts.deliveryMaterials);
  same('upstream', stored.upstream, facts.upstream);
  console.log(JSON.stringify({
    mode: 'verify-digests',
    countsReexecuted: false,
    stored: stored.freeze?.generatedAt ?? null,
    storedHead: stored.freeze?.head ?? null,
    schema: stored.schema ?? null,
    digestPackages: DIGEST_PACKAGES.length,
    deliveryMaterials: facts.deliveryMaterials.length,
    // 清单内记录的计数结论（未重新执行；只在摘要一致时对当前源码成立）
    recorded: {
      verifyAll: stored.verifyAll ? { passed: stored.verifyAll.passed, total: stored.verifyAll.total, exit: stored.verifyAll.exit } : null,
      freezeCountsGreen: freezeCountsGreen(stored, expectedTotal()),
    },
    mismatches: mismatches.length,
    ...(mismatches.length ? { mismatchItems: mismatches.slice(0, 20) } : {}),
  }, null, 2));
  if (mismatches.length) {
    console.error(`VERIFY DIGESTS MISMATCH: ${mismatches.length} item(s) differ from the freeze manifest`);
    process.exitCode = 1;
    return;
  }
  console.log('VERIFY DIGESTS OK (source bytes identical to the freeze manifest; counts not re-executed)');
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const unknown = [...args].filter((arg) => arg !== '--verify' && arg !== '--verify-digests');
  if (unknown.length) {
    console.error(`Unknown argument(s): ${unknown.join(' ')} (supported: --verify, --verify-digests)`);
    process.exitCode = 1;
  } else if (args.has('--verify') && args.has('--verify-digests')) {
    console.error('Pass either --verify or --verify-digests, not both.');
    process.exitCode = 1;
  } else if (args.has('--verify')) {
    await verify();
  } else if (args.has('--verify-digests')) {
    verifyDigests();
  } else {
    await generate();
  }}

if (require.main === module) main().catch((error) => {
  console.error('RC_FREEZE_FAILED: ' + error.message);
  process.exitCode = 1;
});
module.exports = { collectDeliveryMaterials, collectDigestFacts, commandEnv, parseTestCounts };

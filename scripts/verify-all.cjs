// Root verification entry. Package owners declare the complete applicable check set in verify;
// this runner does not infer compliance from a single typecheck, test or build command.
const { readdirSync, readFileSync, existsSync, statSync } = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');

function supportedNode(version) {
  const [major, minor] = version.split('.').map(Number);
  return major > 24 || (major === 24 && minor >= 9);
}

function validatedBaselineFailure(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'expected an object';
  if (!Array.isArray(parsed.entries)) return 'entries must be an array';
  const problems = [];
  parsed.entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`entries[${index}] must be an object`);
      return;
    }
    for (const field of ['rule', 'file', 'target', 'lane']) {
      if (typeof entry[field] !== 'string' || !entry[field].trim()) problems.push(`entries[${index}].${field} must be a non-empty string`);
    }
    if (!Number.isInteger(entry.count) || entry.count < 1) problems.push(`entries[${index}].count must be a positive integer`);
  });
  return problems.length ? problems.join('; ') : null;
}

/** The checker enforces the ratchet itself; the aggregator only proves the baseline exists
 *  and is well formed, so a missing/typoed file cannot silently disable the gate. */
function checkBoundaryBaseline(root) {
  const file = path.join(root, 'scripts', 'boundary-baseline.json');
  if (!existsSync(file) || !statSync(file).isFile()) return 'scripts/boundary-baseline.json missing (boundary ratchet baseline)';
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return `scripts/boundary-baseline.json: invalid JSON (${error.message})`;
  }
  const problem = validatedBaselineFailure(parsed);
  return problem ? `scripts/boundary-baseline.json: ${problem}` : null;
}

function discover(root) {
  const failures = [];
  const targets = [];
  const isFile = (file) => existsSync(file) && statSync(file).isFile();
  const directories = (directory) => existsSync(directory)
    ? readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
    : [];
  for (const group of ['packages', 'plugins', 'apps']) {
    for (const name of directories(path.join(root, group))) {
      const directory = path.join(root, group, name);
      const manifestPath = path.join(directory, 'package.json');
      if (!isFile(manifestPath)) {
        failures.push(`${group}/${name}: package.json missing`);
        continue;
      }
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('expected an object');
      } catch (error) {
        failures.push(`${group}/${name}: invalid package.json (${error.message})`);
        continue;
      }
      const label = manifest.name || `${group}/${name}`;
      const fail = (message) => failures.push(`${label}: ${message}`);
      if (!manifest.name || !manifest.version) fail('package.json needs name and version');
      if (manifest.type !== 'module') fail('package.json type must be module');
      // Configuration-only bundles need not expose code, or have src/ or a compiler.
      if (!manifest.main && !manifest.exports && !manifest.dsh?.bundle) fail('package.json needs main or exports');
      if (!manifest.engines?.node) fail('package.json needs engines.node');
      if (!isFile(path.join(directory, 'README.md'))) fail('README.md missing');
      if (manifest.dsh?.bundle) {
        const patch = manifest.dsh.bundle.patch;
        if (typeof patch !== 'string' || !patch.trim()) {
          fail('dsh.bundle.patch must name the shipped patch');
        } else {
          const resolved = path.resolve(directory, patch);
          const relative = path.relative(directory, resolved);
          if (path.isAbsolute(patch) || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            fail('dsh.bundle.patch must be inside the package');
          } else if (!isFile(resolved)) fail(`dsh.bundle.patch missing: ${patch}`);
        }
      }
      if (typeof manifest.scripts?.verify !== 'string' || !manifest.scripts.verify.trim()) {
        fail('explicit aggregate scripts.verify required; no typecheck/test/build fallback');
      } else {
        targets.push({ name: label, directory, kind: 'package', command: 'verify' });
      }
      // Declared scripts may use tsc, a shared build, inline checks, or other layouts.
      // Execute verify rather than pretending to parse arbitrary shell commands here.
    }
  }
  for (const [file, args, name] of [
    ['scripts/check-development-standard.mjs', [], 'development standard check'],
    ['scripts/check-development-standard.mjs', ['--self-test'], 'development standard checker self-test'],
    ['scripts/verify-applications.mjs', [], 'application registration check'],
    ['scripts/verify-knowledge-golden.mjs', [], 'knowledge golden retrieval check'],
    ['scripts/verify-knowledge-coverage.mjs', [], 'knowledge agent coverage check'],
    ['scripts/verify-knowledge-coverage.test.mjs', [], 'knowledge coverage gate self-test'],
    ['scripts/knowledge-retrieval-benchmark.mjs', ['--rows', '2000', '--repeat', '20', '--warmup', '5'], 'knowledge retrieval latency smoke (NFR-01)'],
    ['scripts/i18n-coverage-check.mjs', [], 'i18n coverage gate (NFR-10)'],
    ['scripts/accept-knowledge-roles.mjs', [], 'knowledge acceptance by real roles'],
    ['scripts/dvp-eval-90.mjs', ['--selftest'], 'DVP 独立评分协议自测（评分端根 verify 门）'],
    ['scripts/dvp-training-cleanup.mjs', ['--selftest'], 'DVP 轮末清理与归档序列自测（缺陷 a：先归档后清理）'],
    ['scripts/dvp-round-comparison.mjs', ['--selftest'], 'DVP 轮末三口径比对器自测（缺陷 e/g：差异集合同）'],
    ['scripts/verify-all.test.cjs', [], 'verification aggregator self-test'],
    ['scripts/storage-contract/judge.test.mjs', [], 'storage contract judge self-test'],
    ['scripts/storage-contract/rls/registry.test.mjs', [], 'storage contract RLS registry self-test'],
    ['scripts/store-authority-check.test.mjs', [], 'store authority checker self-test (STG-10)'],
    ['scripts/store-authority-check.mjs', [], 'store authority registry gate (STG-10)'],
    ['scripts/storage-contract/run.mjs', [], 'engine-agnostic storage contract suite (STG-02)'],
    ['scripts/setup-worker-profile.test.mjs', [], 'worker profile assembly check'],
    ['scripts/reason-code-register.test.mjs', [], 'reason code registry self-test'],
    ['scripts/reason-code-register.mjs', ['check'], 'reason code registry gate (FAL-14)'],
    ['scripts/fixture-isolation-check.test.mjs', [], 'fixture access isolation self-test'],
    ['scripts/fixture-isolation-check.mjs', [], 'fixture access isolation gate (reviewer-side assets)'],
    ['scripts/check-upstream-readonly.test.mjs', [], 'upstream read-only gate self-test'],
    ['scripts/check-upstream-readonly.mjs', [], 'upstream read-only gate (PLT-07)'],
    ['scripts/wp03-registries-check.test.mjs', [], 'WP-03 registries self-test'],
    ['scripts/wp03-registries-check.mjs', ['check'], 'invariant samples and decision switches registry (WP-03)'],
    ['scripts/plan-ledger.mjs', ['verify'], 'requirements ledger structural check (WP-03)'],
    ['scripts/rebuild-all.test.mjs', [], 'rebuild record self-test (WP-01)'],
    ['scripts/rebuild-all.mjs', ['--plan'], 'rebuild plan inventory check (WP-01)'],
    ['scripts/direct-scripts-registry.test.mjs', [], 'direct scripts controlled-list self-test (ENG-03)'],
    ['scripts/direct-scripts-registry.mjs', ['check'], 'direct scripts controlled-list gate (ENG-03)'],
    ['scripts/role-card-registration.test.mjs', [], 'role card registration self-test (WP-04)'],
    ['scripts/role-card-registration-check.mjs', [], 'per-package clinical role card registration check (WP-04)'],
  ]) {
    const entry = path.join(root, file);
    if (!isFile(entry)) failures.push(`${file} missing (required check)`);
    else targets.push({ name, directory: root, kind: 'node', args: file.endsWith('.test.cjs') || file.endsWith('.test.mjs') ? ['--test', entry] : [entry, ...args] });
  }
  for (const name of directories(path.join(root, 'prototypes'))) {
    const directory = path.join(root, 'prototypes', name);
    const entry = path.join(directory, 'verify.mjs');
    if (!isFile(entry)) failures.push(`prototype ${name}: verify.mjs missing`);
    else targets.push({ name: `prototype ${name} (not product acceptance)`, directory, kind: 'node', args: [entry] });
  }
  const baselineProblem = checkBoundaryBaseline(root);
  if (baselineProblem) failures.push(baselineProblem);
  return { failures, targets };
}

/** DMTF datetime（wmic 的 CreationDate，形如 20261205191105.554630+480）→ epoch 毫秒。 */
function dmtfToMs(value) {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d+)([+-]\d+)?$/.exec(String(value).trim());
  if (!match) return NaN;
  const [, year, month, day, hour, minute, second, fraction, offset] = match;
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second),
    Math.round(Number(`0.${fraction}`) * 1000));
  return offset ? ms - Number(offset) * 60_000 : ms;
}

/** 这些枚举输出的单元格不含逗号/引号转义；按表头取列，不依赖列顺序。 */
function parseProcessCsv(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length === 0) return [];
  const header = lines[0].split(',').map((name) => name.replace(/^"+|"+$/g, '').trim());
  return lines.slice(1).map((line) => {
    const cells = line.split(',');
    const row = {};
    header.forEach((name, index) => { row[name] = (cells[index] ?? '').replace(/^"+|"+$/g, '').trim(); });
    return row;
  });
}

function listWindowsProcesses() {
  const options = { encoding: 'utf8', windowsHide: true, timeout: 30_000 };
  const wmic = spawnSync('wmic', ['process', 'get', 'ProcessId,ParentProcessId,CreationDate', '/format:csv'], options);
  let rows;
  if (wmic.status === 0 && typeof wmic.stdout === 'string' && wmic.stdout.includes('ProcessId')) {
    rows = parseProcessCsv(wmic.stdout).map((row) => ({
      pid: Number(row.ProcessId), parent: Number(row.ParentProcessId), createdMs: dmtfToMs(row.CreationDate),
    }));
  } else {
    // wmic 在较新的 Windows 上是可移除组件；退回 CIM（日期形如 /Date(1700000000000)/）。
    const cim = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate | ConvertTo-Csv -NoTypeInformation'], options);
    if (cim.status !== 0 || typeof cim.stdout !== 'string') return [];
    rows = parseProcessCsv(cim.stdout).map((row) => ({
      pid: Number(row.ProcessId), parent: Number(row.ParentProcessId),
      createdMs: Number(/Date\((\d+)\)/.exec(row.CreationDate)?.[1] ?? NaN),
    }));
  }
  return rows.filter((row) => Number.isInteger(row.pid) && row.pid > 0);
}

/** 从仍存活的根出发按父进程号遍历后代（Windows）。只认目标启动之后创建的进程：父进程号会被
 *  复用，一个恰好挂在同一父进程号上的旧进程绝不能被当成后代。广度优先的逆序 = 自叶向根。 */
function descendantsOf(roots, startedAt, table) {
  const children = new Map();
  for (const row of table) {
    if (!Number.isFinite(row.createdMs) || row.createdMs < startedAt - 2000) continue;
    if (!children.has(row.parent)) children.set(row.parent, []);
    children.get(row.parent).push(row.pid);
  }
  const found = [];
  const seen = new Set(roots);
  for (let queue = [...roots]; queue.length > 0;) {
    const pid = queue.shift();
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      found.push(child);
      queue.push(child);
    }
  }
  return found.reverse();
}

/** 超时收尾（Windows）。必须在根进程还活着时做：libuv 给每个 Node 进程的直接子进程挂了
 *  「关闭即杀」的作业对象，根一死，中间层（npm 拉起的 cmd.exe 等）会被系统连带终止——父子链
 *  随之在进程表里断开，事后再从死根遍历将一无所获，而更深的后代（2026-12-05 实测：挂死的
 *  control 套件留下 npm run test → tsx → 测试进程 → 两个永不退出的 runner）继续与后续每个目标
 *  争抢资源。做法：遍历 → 自叶向根终止 → 以「已终止集合」为种子复查漏网的新生后代，至多 passes 轮。
 *  只终止后代，不动根本身（由调用方最后终止）。返回终止的数量。依赖可注入，便于回归测试。 */
function containOrphanedTree(rootPid, startedAt, {
  list = listWindowsProcesses,
  platform = process.platform,
  kill = (pid) => process.kill(pid, 'SIGKILL'),
  passes = 3,
} = {}) {
  if (platform !== 'win32' || !Number.isInteger(rootPid) || rootPid <= 0) return 0;
  let terminated = 0;
  const seeds = [rootPid];
  for (let pass = 0; pass < passes; pass += 1) {
    const table = list();
    if (!Array.isArray(table) || table.length === 0) break;
    const batch = descendantsOf(seeds, startedAt, table);
    if (batch.length === 0) break;
    for (const pid of batch) {
      try { kill(pid); terminated += 1; } catch { /* already gone */ }
    }
    seeds.push(...batch);
  }
  return terminated;
}

/** 默认执行器：异步 spawn + 自管超时。超时不同于 spawnSync 的「只终止直接子进程」——先把整棵
 *  后代树收掉、再终止根（见 containOrphanedTree）。结果形状与 spawnSync 一致（status/signal/error/pid）。 */
function executeTarget(executable, args, options, log = console.log) {
  const { cwd, stdio, env, shell, timeout } = options;
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(executable, args, { cwd, stdio, env, ...(shell ? { shell: true } : {}) });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ pid: child.pid, ...result });
    };
    const timer = setTimeout(() => {
      const contained = containOrphanedTree(child.pid, startedAt);
      if (contained > 0) log(`  (terminated ${contained} descendant process(es) of the hung target before its root)`);
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish({ status: null, signal: 'SIGKILL', error: Object.assign(new Error(`spawnSync ${executable} ETIMEDOUT`), { code: 'ETIMEDOUT' }) });
    }, timeout);
    child.once('error', (error) => finish({ status: null, error }));
    child.once('close', (code, signal) => finish({ status: code, signal }));
  });
}

/** `execute` 可注入（测试用）；返回值可以是 spawnSync 形状的结果或其 Promise。 */
async function runVerification(root, { execute = executeTarget, log = console.log, error = console.error } = {}) {
  const { failures, targets } = discover(root);
  // Per-target hard limit: a hung test is turned into an honest failure instead of a silent
  // fake run (2026-12-03: two gate runs stalled on load-sensitive real-process suites).
  // 15 minutes comfortably covers the slowest legitimate target (platform-control full chain).
  const targetTimeoutMs = 15 * 60_000;
  const nodeDir = path.dirname(process.execPath);
  const env = {
    ...process.env,
    PATH: `${nodeDir}${path.delimiter}${process.env.PATH ?? ''}`,
    Path: `${nodeDir}${path.delimiter}${process.env.Path ?? ''}`,
  };
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const npmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const useNpmCli = existsSync(npmCli);
  let failedCommands = 0;
  for (const target of targets) {
    log(`\n== ${target.name}${target.kind === 'package' ? ' (npm run verify)' : ''} ==`);
    const executable = target.kind === 'node' || useNpmCli ? process.execPath : npm;
    const args = target.kind === 'node' ? target.args : useNpmCli ? [npmCli, 'run', 'verify'] : ['run', 'verify'];
    let result;
    try {
      result = await execute(executable, args, {
        cwd: target.directory, stdio: 'inherit', env,
        shell: target.kind === 'package' && !useNpmCli && process.platform === 'win32',
        timeout: targetTimeoutMs,
        killSignal: 'SIGKILL',
      }, log);
    } catch (cause) {
      result = { status: null, error: cause };
    }
    if (result.status !== 0 || result.error || result.signal) {
      failedCommands++;
      const timedOut = result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGKILL';
      const detail = timedOut
        ? `(hung — killed after ${Math.round(targetTimeoutMs / 60_000)}m)`
        : result.error
          ? ` (${result.error.message})`
          : result.signal
            ? ` (${result.signal})`
            : ` (exit ${result.status})`;
      failures.push(`${target.name}: check failed${detail}`);
    }
  }
  log(`\n${targets.length - failedCommands}/${targets.length} verification commands passed (packages, tooling and prototypes are distinct checks).`);
  if (failures.length) {
    error('\nFAILED:');
    for (const failure of failures) error(`- ${failure}`);
  }
  return { failures, targets, failedCommands };
}

module.exports = { discover, runVerification, supportedNode, checkBoundaryBaseline, executeTarget, containOrphanedTree, descendantsOf, listWindowsProcesses, dmtfToMs, parseProcessCsv };
if (require.main === module) {
  if (!supportedNode(process.versions.node)) {
    console.error(`Node ${process.versions.node} is unsupported; require >=24.9.0.`);
    process.exitCode = 1;
  } else {
    runVerification(path.resolve(__dirname, '..')).then((result) => {
      if (result.failures.length) process.exitCode = 1;
    }).catch((error) => {
      console.error(`Verification run failed: ${error.message}`);
      process.exitCode = 1;
    });
  }
}

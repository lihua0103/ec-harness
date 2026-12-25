// Root verification entry. Package owners declare the complete applicable check set in verify;
// this runner does not infer compliance from a single typecheck, test or build command.
const { readdirSync, readFileSync, existsSync, statSync } = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const { withIsolatedPg } = require('./lib/isolated-pg.cjs');
const { trackOwnedGroup } = require('./lib/owned-linux-process-group.cjs');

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
    ['scripts/knowledge-retrieval-benchmark.mjs', ['--rows', '2000', '--repeat', '20', '--warmup', '5', '--engine', 'pg'], 'knowledge retrieval latency smoke (NFR-01)'],
    ['scripts/i18n-coverage-check.mjs', [], 'i18n coverage gate (NFR-10)'],
    ['scripts/accept-knowledge-roles.mjs', [], 'knowledge acceptance by real roles'],
    ['scripts/dvp-eval-90.mjs', ['--selftest'], 'DVP 独立评分协议自测（评分端根 verify 门）'],
    ['scripts/dvp-training-cleanup.mjs', ['--selftest'], 'DVP 轮末清理与归档序列自测（缺陷 a：先归档后清理）'],
    ['scripts/dvp-round-comparison.mjs', ['--selftest'], 'DVP 轮末三口径比对器自测（缺陷 e/g：差异集合同）'],
    ['scripts/verify-all.test.cjs', [], 'verification aggregator self-test'],
    ['scripts/storage-contract/judge.test.mjs', [], 'storage contract judge self-test'],
    ['scripts/storage-contract/rls/registry.test.mjs', [], 'storage contract RLS registry self-test'],
    ['scripts/storage-contract/run.mjs', [], 'engine-agnostic storage contract suite (STG-02)'],
    ['scripts/lib/owned-dir.test.mjs', [], 'owned-dir guard self-test'],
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
    ['scripts/doc-generational-gate.test.mjs', [], 'doc generational annotation gate self-test (ENG-02)'],
    ['scripts/doc-generational-gate.mjs', ['check'], 'doc generational annotation gate (ENG-02)'],
    ['scripts/role-card-registration.test.mjs', [], 'role card registration self-test (WP-04)'],
    ['scripts/role-card-registration-check.mjs', [], 'per-package clinical role card registration check (WP-04)'],
    ['scripts/sync-model-routes.test.cjs', [], 'model route sync self-test'],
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

const PROBE_INTERVAL_MS = 30_000;
const OUTPUT_TAIL_LINES = 200;

/** 整树终止：Windows 用 taskkill /PID <pid> /T /F 按父子链收整棵树（npm→cmd→tsx→测试 runner
 *  一起走，不依赖子孙自行响应）。Linux 只能由 executeTarget 持有的自有进程组句柄终止，不接受裸 PID。
 *  spawnImpl 可注入供回归测试；返回是否发出了终止指令。 */
function killProcessTree(pid, platform = process.platform, spawnImpl = spawnSync) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (platform === 'win32') {
    const result = spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 30_000, windowsHide: true });
    return result.status === 0;
  }
  if (process.platform === 'linux' || platform !== process.platform || pid <= 1) return false;
  try { process.kill(-pid, 'SIGKILL'); return true; } catch { /* 进程组不在了，退回单杀 */ }
  try { process.kill(pid, 'SIGKILL'); return true; } catch { return false; }
}

/** 默认执行器：异步 spawn + 进程自检。2026-12-15 裁定：全量门禁不设超时——这里没有定时杀进程
 *  路径（containOrphanedTree 保留导出供回归测试，不再被定时器触发）。代替超时的是存活自检：
 *  每 30 秒 process.kill(pid, 0) 探测，ESRCH = 进程已消失；若此刻 'close' 尚未触发，按「程序
 *  中断」收尾。每次探测回调 onProbe({ elapsedMs, passCount, failCount })，供调用方顺带打
 *  heartbeat——passCount/failCount 是目标累计输出里 ✔/✖ 的增量计数（写一行数一行，环形截断
 *  丢弃旧行不影响计数）。stdio 管道模式下内存里只保留最后 200 行输出（环形截断），随结果以
 *  output 行数组返回。结果形状与 spawnSync 一致（status/signal/error/pid，外加 output）。
 *  options.signal（预算取消信号）：abort 即整树终止（Windows taskkill /T /F，直接子进程收到
 *  SIGTERM / TerminateProcess）；abort/error/探活失联三个入口幂等地只触发一次树杀，resolve
 *  只发生在 close/error 之后——等直接子进程真正收尾，不等待失联的孙进程。 */
function executeTarget(executable, args, options, onProbe = null) {
  const { cwd, stdio, env, shell, signal = null } = options;
  return new Promise((resolve) => {
    const startedAt = Date.now();
    // Only cancellable Linux targets need a separate session. Keep child handles
    // referenced and wait for close. A cancelled launch must not start any work.
    const privateSession = process.platform === 'linux' && signal !== null;
    if (privateSession && signal.aborted) {
      resolve({ status: null, error: new Error('target cancelled before launch'), output: [] });
      return;
    }
    const child = spawn(executable, args, {
      cwd, stdio, env, ...(shell ? { shell: true } : {}), ...(privateSession ? { detached: true } : {}),
    });
    const group = privateSession ? trackOwnedGroup(child) : null;
    // The isolation runner converts SIGINT/SIGTERM into a synchronous exit.
    // Never leave a detached session behind on that exit path.
    if (group) process.once('exit', group.terminate);
    // 预算取消 = 整树终止：taskkill /T /F 趁根还活着按父子链收满整棵树（先于直接单杀，防中
    // 间层死掉后父子链断裂收不到深处后代）。treeKilled 幂等：abort/error/探活失联共用一次。
    // 正常退出绝不补杀——进程号可能已被复用，补杀会误伤无关进程。
    let treeKilled = false;
    const killTreeOnce = () => {
      if (treeKilled || !child.pid) return;
      if (group) {
        treeKilled = group.terminate();
        return;
      }
      treeKilled = true;
      try { killProcessTree(child.pid); } catch { /* already gone */ }
    };
    const onAbort = () => {
      killTreeOnce();
      if (!group && child.pid && child.exitCode === null && !child.killed) {
        try { child.kill(); } catch { /* already gone */ }
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      // 挂载时已 abort 但进程尚未 spawn 完成的竞态：spawn 成功即刻补一次通知
      child.once('spawn', () => { if (signal.aborted) onAbort(); });
    }
    // 环形截断：只留最后 OUTPUT_TAIL_LINES 行，防止长输出撑爆内存。
    const tail = [];
    let pending = '';
    // ✔/✖ 用例计数对累计写过的原始输出增量统计：数过的行即使被环形截断丢掉，计数也不丢。
    let passCount = 0;
    let failCount = 0;
    const countMarks = (line) => {
      passCount += (line.match(/✔/g) ?? []).length;
      failCount += (line.match(/✖/g) ?? []).length;
    };
    const keepTail = () => { if (tail.length > OUTPUT_TAIL_LINES) tail.splice(0, tail.length - OUTPUT_TAIL_LINES); };
    const onChunk = (chunk) => {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) countMarks(line);
      tail.push(...lines);
      keepTail();
    };
    if (child.stdout) child.stdout.on('data', onChunk);
    if (child.stderr) child.stderr.on('data', onChunk);
    let settled = false;
    let outputTimeout;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearInterval(probeTimer);
      clearTimeout(outputTimeout);
      if (group) process.removeListener('exit', group.terminate);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (pending) { countMarks(pending); tail.push(pending); }
      keepTail();
      resolve({ pid: child.pid, ...result, output: tail });
    };
    if (group) child.once('exit', () => {
      if (settled) return;
      // The leader has already exited. A descendant still holding a pipe
      // must neither keep the runner alive nor authorize a PID-based kill.
      outputTimeout = setTimeout(() => {
        finish({ status: null, error: new Error('target output did not close after exit') });
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 2000);
    });
    const probeTimer = setInterval(() => {
      try {
        process.kill(child.pid, 0);
      } catch (error) {
        if (error.code !== 'ESRCH') return; // 探测本身失败不等于进程已死，留给 close 事件定论
        if (signal?.aborted) killTreeOnce(); // 取消后根已失联：幂等补齐那次树杀
        finish({ status: null, error: new Error('target process vanished (interrupted/crashed) without close event') });
        return;
      }
      if (typeof onProbe === 'function') onProbe({ elapsedMs: Date.now() - startedAt, passCount, failCount });
    }, PROBE_INTERVAL_MS);
    // error/close 与 abort 竞态时补齐那一次树杀；未取消的正常收尾不触发（见上方 treeKilled 注释）。
    child.once('error', (error) => {
      if (signal?.aborted) killTreeOnce();
      finish({ status: null, error });
    });
    child.once('close', (code, signalName) => {
      if (signal?.aborted) killTreeOnce();
      finish({ status: code, signal: signalName });
    });
  });
}

const HEARTBEAT_INTERVAL_MS = 5 * 60_000;
const DEFAULT_CONCURRENCY = 6;
/** 单一并发预算的内层份额：每个在跑目标的嵌套测试并发统一压到 1，杜绝外层 6 × 内层 6 = 36
 *  的乘法（总并发 = 外层池 + 1 个互斥目标）。目标命令（npm run verify → tsx --test 等）应读
 *  EC_TEST_CONCURRENCY；仍硬编码 --test-concurrency 的包脚本需各自接线后才真正吃到该值。 */
const INNER_TEST_CONCURRENCY = 1;
const MUTEX_TARGET_PATTERN = 'storage contract';

/** concurrency → 正整数；非法值抛错（CLI 侧打印并 exit(1)）。 */
function concurrencyFrom(value, source) {
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${source} must be a positive integer, got: ${JSON.stringify(value)}`);
  }
  return parsed;
}

/** CLI `--concurrency N` 优先于环境变量 VERIFY_ALL_CONCURRENCY，都缺省用默认值。 */
function resolveConcurrency(argv, env) {
  const flag = argv.indexOf('--concurrency');
  if (flag >= 0) {
    const raw = argv[flag + 1];
    if (raw === undefined) throw new Error('--concurrency needs a value (positive integer)');
    return concurrencyFrom(raw, '--concurrency');
  }
  return env.VERIFY_ALL_CONCURRENCY === undefined
    ? DEFAULT_CONCURRENCY
    : concurrencyFrom(env.VERIFY_ALL_CONCURRENCY, 'VERIFY_ALL_CONCURRENCY');
}

/** CLI `--only a,b` / `--only=a` 优先于环境变量 EC_VERIFY_ONLY：逗号分隔、去空白、丢空项；
 *  缺省（或裁剪后只剩空项）返回 null，等价于不过滤。 */
function resolveOnly(argv, env) {
  const flag = argv.indexOf('--only');
  let raw;
  if (flag >= 0) {
    raw = argv[flag + 1];
    if (raw === undefined) throw new Error('--only needs a value (comma-separated name substrings)');
  } else {
    const inline = argv.find((arg) => arg.startsWith('--only='));
    raw = inline === undefined ? env.EC_VERIFY_ONLY : inline.slice('--only='.length);
  }
  if (raw === undefined || raw === null) return null;
  const items = String(raw).split(',').map((item) => item.trim()).filter(Boolean);
  return items.length ? items : null; // 裁剪后只剩空项（如 `--only " , "`）等价于未指定
}

/** `--only` 的目标子集：只保留名字含任一子串的目标；给了过滤但没有目标匹配时抛 OnlyNoMatchError
 *  （message 一行列出全部可用目标名），不进门禁；only 为 null 时原样返回。 */
class OnlyNoMatchError extends Error {}
function selectTargetsByOnly(targets, only) {
  if (only === null || only === undefined) return targets;
  const matched = targets.filter((target) => only.some((substring) => target.name.includes(substring)));
  if (matched.length === 0) {
    throw new OnlyNoMatchError(`--only ${only.join(',')} matched no verification target; available targets: ${targets.map((target) => target.name).join(', ')}`);
  }
  return matched;
}

/** 把 node 目录前置到子进程 PATH：Windows 下父环境的路径键可能是 PATH 或 Path，大小写视为同一个键；
 *  先删掉所有匹配 /^path$/i 的键，再只写回一个（保留原键名，无则用 PATH），避免同时存在时子进程命中空值。 */
function buildChildEnv(parentEnv, nodeDir) {
  const env = { ...parentEnv };
  const pathKeys = Object.keys(env).filter((key) => /^path$/i.test(key));
  let pathKey = 'PATH';
  let parentPath = '';
  for (const key of pathKeys) {
    const value = env[key];
    if (typeof value === 'string' && value) {
      pathKey = key;
      parentPath = value;
      break;
    }
  }
  if (!pathKeys.includes(pathKey) && pathKeys.length > 0) pathKey = pathKeys[0];
  for (const key of pathKeys) delete env[key];
  env[pathKey] = `${nodeDir}${path.delimiter}${parentPath}`;
  return env;
}

/** `execute` 可注入（测试用）；返回值可以是 spawnSync 形状的结果或其 Promise。
 *  baseEnv：默认路径由 runGate 传入本轮隔离 PG 的完整环境副本；纯测直调不传时回退 process.env。
 *  父环境只读复制、绝不被改写；隔离键（PG*与 TEMP 三键/三条连接串/EC_TEST_PG_RUN）以 baseEnv
 *  为准、目标不得覆盖——每个目标拿到的是独立副本，改写不影响兄弟目标与隔离基线。
 *  signal：预算取消信号。取消后不再派发新目标（未派发的如实记入 failures）；已启动的子进程由
 *  execute 收到 signal 后自行收尾，本函数等全部在跑 execute 落定（close 收齐）才返回交还 PG。 */
async function runVerification(root, { execute = executeTarget, log = console.log, error = console.error, concurrency = DEFAULT_CONCURRENCY, baseEnv = null, signal = null, only = null } = {}) {
  if (!Number.isInteger(concurrency) || concurrency <= 0) throw new Error(`concurrency must be a positive integer, got: ${JSON.stringify(concurrency)}`);
  const { failures, targets } = discover(root);
  const selected = selectTargetsByOnly(targets, only);
  // 2026-12-15 用户裁定：全量门禁不设单目标超时——完整的失败清单优先，慢而合法的套件必须跑完；
  // 单条用例挂死由测试运行器自身的 --test-timeout 兜底，真僵死目标按设计留给人工处置。
  // 代替旧「30 分钟杀进程」的是进程自检：executeTarget 每 30 秒 process.kill(pid, 0) 探活，
  // 进程消失且无 close 事件即记「程序中断」失败；此处再每 5 分钟为在跑目标打一行 [heartbeat]
  // （带该目标已捕获输出中的 ✔/✖ 用例计数，实时反映进度）。
  // 目标分两类并行：name 含 'storage contract' 的互斥类共享 PG 模板库，任一时刻至多 1 个；
  // 其余进 concurrency 大小的工人池。两类不共享资源，可同时运行。
  const nodeDir = path.dirname(process.execPath);
  const parentEnv = baseEnv ?? process.env;
  const env = buildChildEnv(parentEnv, nodeDir);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const npmCli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const useNpmCli = existsSync(npmCli);
  let failedCommands = 0;
  let announcedOnly = false;
  const runTarget = async (target) => {
    const startedAt = Date.now();
    log(`== START ${target.name}${target.kind === 'package' ? ' (npm run verify)' : ''} ==`);
    if (only && !announcedOnly) {
      announcedOnly = true;
      log(`== ONLY ${only.join(',')} ==`);
    }
    let lastHeartbeatMs = 0;
    const onProbe = ({ elapsedMs, passCount, failCount }) => {
      if (elapsedMs - lastHeartbeatMs >= HEARTBEAT_INTERVAL_MS) {
        lastHeartbeatMs = elapsedMs;
        log(`[heartbeat] ${target.name} alive ${Math.round(elapsedMs / 60_000)}m ✔${passCount} ✖${failCount}`);
      }
    };
    const executable = target.kind === 'node' || useNpmCli ? process.execPath : npm;
    const args = target.kind === 'node' ? target.args : useNpmCli ? [npmCli, 'run', 'verify'] : ['run', 'verify'];
    let result;
    try {
      result = await execute(executable, args, {
        cwd: target.directory,
        // 并行下 'inherit' 会把多目标输出串行混排；改为管道捕获，目标结束时只回放其输出尾部。
        stdio: ['ignore', 'pipe', 'pipe'],
        // 每目标一份副本：单个目标改写自己的 env 不污染兄弟目标与隔离基线；EC_TEST_CONCURRENCY
        // 显式注入单一预算的内层份额，父环境里的旧值（如再入时的外层 6）一律被覆盖。
        env: { ...env, EC_TEST_CONCURRENCY: String(INNER_TEST_CONCURRENCY) },
        shell: target.kind === 'package' && !useNpmCli && process.platform === 'win32',
        signal,
      }, onProbe);
    } catch (cause) {
      result = { status: null, error: cause };
    }
    const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
    log(`== DONE ${target.name} (exit ${result.status ?? result.signal ?? 'unknown'}, ${Math.floor(elapsedSeconds / 60)}m${String(elapsedSeconds % 60).padStart(2, '0')}s) ==`);
    if (Array.isArray(result.output) && result.output.length > 0) {
      for (const line of result.output) log(line);
    } else {
      log('(no output)');
    }
    if (result.status !== 0 || result.error || result.signal) {
      failedCommands++;
      const detail = result.error
        ? ` (${result.error.message})`
        : result.signal
          ? ` (${result.signal})`
          : ` (exit ${result.status})`;
      failures.push(`${target.name}: check failed${detail}`);
    }
  };
  // 取消即停派发：drain 的 aborted 检查到 shift→spawn 之间全是同步代码，没有竞态窗口；
  // 剩余目标留在队列里，收尾时如实记为未派发。
  const aborted = () => signal?.aborted === true;
  const drain = async (queue) => {
    while (queue.length > 0) {
      if (aborted()) break;
      await runTarget(queue.shift());
    }
  };
  const mutexQueue = selected.filter((target) => target.name.includes(MUTEX_TARGET_PATTERN));
  const pooledQueue = selected.filter((target) => !target.name.includes(MUTEX_TARGET_PATTERN));
  const workers = Array.from({ length: Math.min(concurrency, pooledQueue.length) }, () => drain(pooledQueue));
  workers.push(drain(mutexQueue)); // 互斥类只派一个工人：任一时刻至多 1 个在跑
  await Promise.all(workers);
  if (aborted()) {
    const remaining = mutexQueue.length + pooledQueue.length;
    if (remaining > 0) failures.push(`budget signal aborted: ${remaining} target(s) not dispatched`);
  }
  log(`\n${selected.length - failedCommands}/${selected.length} verification commands passed (packages, tooling and prototypes are distinct checks).`);
  if (failures.length) {
    error('\nFAILED:');
    for (const failure of failures) error(`- ${failure}`);
  }
  return { failures, targets: selected, failedCommands };
}

/** 预算模块硬依赖：scripts/lib/pg-run-budget.cjs 必须存在且导出 withPgRunBudget（签名
 *  async withPgRunBudget(env, callback, options={})，callback(signal)，触发时 signal.abort，
 *  等回调收尾才抛）。模块缺席或导出损坏一律硬失败并向上抛（CLI 侧转成非 0 退出码）：门禁
 *  绝不允许在无预算状态下静默裸跑（2026-12-15 资源护栏裁定）。load 可注入供单测模拟缺失。 */
function defaultPgRunBudget(log, load = () => require('./lib/pg-run-budget.cjs')) {
  let budget;
  try {
    budget = load();
  } catch (error) {
    if (error?.code === 'MODULE_NOT_FOUND' || error?.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error(`预算模块 scripts/lib/pg-run-budget.cjs 缺失（${error.message}）：拒绝无预算跑门禁，请先落盘该模块`);
    }
    throw error;
  }
  if (typeof budget?.withPgRunBudget !== 'function') {
    throw new Error('scripts/lib/pg-run-budget.cjs 未导出 withPgRunBudget：预算接线损坏，拒绝无预算跑门禁');
  }
  return budget.withPgRunBudget;
}

/** CLI 默认路径（withPg / withBudget 可注入供纯测，绝不真连实例）：每轮独立 PG（2026-12-15 裁定）。
 *  真正执行子命令前先经 withIsolatedPg 建独立回环实例，再把本轮 env 逐级传给所有 spawn：
 *  父环境不改写，隔离键（PG*与 TEMP 三键/三条连接串/EC_TEST_PG_RUN）以本轮值为准、任务不得
 *  覆盖；不再默认调用全实例反向清理脚本（cleanupTestDatabases 仅保留为手动封装）。
 *  预算接线（withIsolatedPg 回调内）：withBudget 缺省 = 懒加载 withPgRunBudget（签名
 *  async withPgRunBudget(env, callback, options={})，callback(signal)）；传函数 = 注入假件；
 *  传 null = 明确关闭。signal 传给 runVerification：取消后不再取新目标，已启动的自有子进程
 *  被通知退出、close 收齐才交还 PG（预算等回调收尾才上抛，防竞态）。
 *  实例启动失败或收尾回收失败都从这里向上抛，由 CLI 转成非 0 退出码——只有独立运行器正常
 *  收尾（callback 返回且停机确认成功）且全部目标通过，整体才算成功。
 *  日志脱敏：只透传 log/error 与错误 message（隔离运行器的报错不含口令），绝不回显 env。 */
async function runGate(root, { withPg = withIsolatedPg, withBudget, budgetOptions = {}, concurrency = DEFAULT_CONCURRENCY, only = null, execute, log = console.log, error = console.error } = {}) {
  // 空过滤快速失败：先校验子集命中，绝不为了「一个目标都不匹配」去启动隔离实例。
  if (only) selectTargetsByOnly(discover(root).targets, only);
  const runRound = (pgEnv, signal = null) => runVerification(root, { execute, concurrency, only, log, error, baseEnv: pgEnv, signal });
  // 磁盘预检与运行预算共用同一组阈值：实例启动前预检 = minFree（默认 8GiB）+ growth（默认 10GiB；
  // 整轮 CLI 传 24GiB）= 32GiB，未传的键落到 isolated-pg 的 DEFAULTS 默认值
  const diskOptions = { log, minFreeBytes: budgetOptions.minFreeBytes, maxGrowthBytes: budgetOptions.maxGrowthBytes };
  return withPg(root, (pgEnv) => {
    const budgetFn = withBudget === undefined ? defaultPgRunBudget(log) : withBudget;
    if (typeof budgetFn !== 'function') return runRound(pgEnv);
    // 预算包在回调外：abort 由预算触发；预算要等本回调（含子进程 close）收尾才上抛，PG 不被提前回收
    return budgetFn(pgEnv, (signal) => runRound(pgEnv, signal), { log, ...budgetOptions });
  }, diskOptions);
}

/** 清库脚本的手动封装：drop 残留的测试库（模板/开发/业务库在清扫脚本的保护白名单内）。
 *  2026-12-15 用户裁定：全量门禁改为每轮独立 PG 后，verify-all 不再自动调用本函数——
 *  隔离实例由 withIsolatedPg 在收尾确认停止后整目录删除；本封装仅保留给人工/遗留流程调用。
 *  spawn 可注入（测试用）。 */
function cleanupTestDatabases({ spawn = spawnSync, scriptPath = path.join(__dirname, 'cleanup-test-databases.mjs'), log = console.log, timeoutMs = 10 * 60_000 } = {}) {
  let result;
  try {
    result = spawn(process.execPath, [scriptPath, '--yes'], { timeout: timeoutMs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    log(`[cleanup] cleanup-test-databases failed to spawn: ${error.message}`);
    return;
  }
  const lines = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.split('\n').map((line) => line.trim()).filter(Boolean);
  const summary = lines.findLast((line) => line.includes('cleaned=')) ?? lines.at(-1) ?? '(no output)';
  const suffix = result.error ? ` (${result.error.message})` : '';
  log(`[cleanup] ${summary}${suffix}`);
}

module.exports = { discover, runVerification, runGate, resolveOnly, defaultPgRunBudget, supportedNode, checkBoundaryBaseline, executeTarget, containOrphanedTree, descendantsOf, listWindowsProcesses, dmtfToMs, parseProcessCsv, cleanupTestDatabases, killProcessTree, INNER_TEST_CONCURRENCY, buildChildEnv };
if (require.main === module) {
  if (!supportedNode(process.versions.node)) {
    console.error(`Node ${process.versions.node} is unsupported; require >=24.9.0.`);
    process.exitCode = 1;
  } else {
    let concurrency;
    let only;
    try {
      concurrency = resolveConcurrency(process.argv, process.env);
    } catch (error) {
      console.error(`Invalid concurrency: ${error.message}`);
      process.exit(1);
    }
    try {
      only = resolveOnly(process.argv, process.env);
    } catch (error) {
      console.error(`Invalid only: ${error.message}`);
      process.exit(1);
    }
    // 每轮独立 PG：实例启动/回收失败（runGate 上抛）与目标失败同样落在退出码 1；
    // 只有独立运行器正常收尾且全部目标通过才整体成功。不再有无条件的收尾清库。
    // 预算按 2026-12-16 新基建实测定值（整轮库数按整实例累计、运行期不回收，故取各段之和）：
    // platform-control 120 库 / 4.77GiB（evidence/arch-refactor-20261216/test-runs/single-pc-via-gate-r7.log）、
    // platform-knowledge 387 库 / 4.87GiB（test-runs/single-pk-via-gate-r1.log）、其余 49 目标 141 库 / 2.30GiB
    // （test-runs/rest-49-via-gate-r1.log、rest-dvp-selftests-r1.log）；合计 648 库 / 11.93GiB，取 2 倍余量向上取整。
    // 旧基建整轮外推约 1900 库 / 27GB，若回归到每实例克隆库会在此预算内被拦。
    // 不再靠抬预算解决：自建库只增不减的结构性出路是「少建库」（把逐用例建库的测试迁到
    // schema 夹具）；运行期 DROP 在并发写负载下会触发慢 checkpoint、顶掉 60 秒桥超时
    // （r5 实测 reclaimed=2/failed=73），所以整轮不回收、实例最后整体销毁。
    runGate(path.resolve(__dirname, '..'), { concurrency, only, budgetOptions: { maxNonSystemDatabases: 1300, maxGrowthBytes: 24 * 1024 ** 3 } }).then((result) => {
      if (result.failures.length) process.exitCode = 1;
    }).catch((error) => {
      console.error(`Verification gate failed: ${error.message}`); // message 不含口令，可安全回显
      // --only 一个目标都没匹配上：stderr 已列出可用目标名，退出码 2；其余失败维持 1。
      process.exitCode = error instanceof OnlyNoMatchError ? 2 : 1;
    });
  }
}

#!/usr/bin/env node
// ENG-08 上游升级门禁：升级锁定版本前必须过评测集回归与合同测试，并留下可复核的回执。
// 四步串行：① 装配锁定（resolveWorkerAssembly 单元测试；给了 --deployment 时另校验部署 JSON）
//          ② 评测集回归（training/evaluation-set 的升档判定内核测试）
//          ③ 存储合同测试（scripts/storage-contract/run.mjs --adapter control-pg）
//          ④ 回退路径（备份 upstream-pin.json → 模拟新锁定版本 → 还原并逐字节校验；可选复跑合同）
// 任一步失败即如实记 FAIL 并 exit 1，不把失败折成通过。
// 应用升级门禁：--app-upgrade <记录 JSON> 复用 src/release/upgrade-gate.ts 的 decideUpgradeGate，
// 有回归通过记录且 30 天内有可回退演练才 exit 0，否则 exit 2（判定本身失败仍 exit 1）。
// 参数：--receipt <文件>、--deployment <部署 JSON>、--only <步骤 id>、--rollback-contract、
//       --app-upgrade <记录 JSON>。
import {
  allControlContractsPassed, checkDrillArgs, CONTRACT_SCHEMA, ENGINEERING_FLAG, engineeringScope,
} from './storage-contract/lib/engineering.mjs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CONTROL_DIR = join(ROOT, 'packages', 'platform-control');
// 与包内测试同一 tsx 模块加载器，避免 CLI 额外创建 IPC 监听端口。
const UPSTREAM_PIN = join(ROOT, 'evidence', 'wp-01', 'upstream-pin.json');
const UPSTREAM_PACKAGE = join(ROOT, 'upstream', 'deepseek-harness-git', 'package.json');
const DEFAULT_RECEIPT = join(ROOT, 'evidence', 'wp-01', 'receipts', 'eng-08-upgrade-gate.json');
const RECEIPT_ID = 'eng-08-upgrade-gate';
const TEST_TIMEOUT_MS = 5 * 60_000;
const CONTRACT_TIMEOUT_MS = 15 * 60_000;

/**
 * 解析参数：--receipt <文件>、--deployment <部署 JSON>、--only <步骤 id>、--app-upgrade <记录 JSON>，
 * 以及开关 --rollback-contract。
 * 参数：argv 为 process.argv.slice(2)。
 * 返回：{ receipt, deployment?, only?, appUpgrade?, rollbackContract }。
 */
function parseArgs(argv) {
  const options = { receipt: DEFAULT_RECEIPT, rollbackContract: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--rollback-contract') {
      options.rollbackContract = true;
      continue;
    }
    if (flag !== '--receipt' && flag !== '--deployment' && flag !== '--only' && flag !== '--app-upgrade') {
      throw new Error(`未知参数：${flag}`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} 缺少取值`);
    index += 1;
    if (value.trim() === '') throw new Error(`${flag} 不能为空`);
    if (flag === '--receipt') options.receipt = value;
    else if (flag === '--deployment') options.deployment = value;
    else if (flag === '--app-upgrade') options.appUpgrade = value;
    else options.only = value;
  }
  return options;
}

/** 计算文本的 sha256（回执里用来标识工作区状态）。 */
function digestOf(text) {
  return createHash('sha256').update(text ?? '', 'utf8').digest('hex');
}

/** 运行一条 git 命令并返回 stdout；失败时返回空串，不阻塞门禁。 */
function gitOutput(args) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : '';
}

/** 读取上游锁定信息；缺失时如实返回 null，不伪造版本。 */
function readUpstreamPin() {
  try {
    const pin = JSON.parse(readFileSync(UPSTREAM_PIN, 'utf8'));
    const name = existsSync(UPSTREAM_PACKAGE)
      ? String(JSON.parse(readFileSync(UPSTREAM_PACKAGE, 'utf8')).name ?? '@deepseek-ai/dsh-root')
      : '@deepseek-ai/dsh-root';
    return `${name}@${pin.version}@${String(pin.commit).slice(0, 12)}`;
  } catch {
    return null;
  }
}

/**
 * 执行一个子进程步骤。
 * 参数：command 为可执行文件；args 为参数数组；cwd 为工作目录；timeout 为毫秒上限。
 * 返回：{ status, output, elapsedMs }；status 为退出码，超时或启动失败记非 0。
 */
function runStep(command, args, { cwd, timeout }) {
  const start = Date.now();
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  });
  const elapsedMs = Date.now() - start;
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const status = result.error ? (result.error.code === 'ETIMEDOUT' ? 'timeout' : `spawn-error:${result.error.message}`) : result.status;
  return { status, output, elapsedMs };
}

/** 取输出末尾一行非空内容，作为回执 detail 的摘要。 */
function lastLine(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length === 0 ? '' : lines[lines.length - 1].slice(0, 240);
}

/** 从 node --test 输出里取通过/失败计数；取不到时退回末行摘要。 */
function testSummary(text) {
  const pass = /(?:ℹ|#)\s*pass\s+(\d+)/.exec(text);
  const fail = /(?:ℹ|#)\s*fail\s+(\d+)/.exec(text);
  if (pass && fail) return `pass=${pass[1]} fail=${fail[1]}`;
  return lastLine(text);
}

/** 从合同测试输出里取计数行与崩溃提示；取不到时退回末行摘要。 */
function contractSummary(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const tally = lines.find((line) => line.startsWith('storage-contract control-pg:'));
  const crash = lines.find((line) => line.includes('崩溃') || line.includes('NOT_COVERED') || line.includes('输出不可读'));
  const summary = [tally, crash].filter(Boolean).join('；');
  return summary === '' ? lastLine(text) : summary.slice(0, 400);
}

/** 装配锁定：单元测试必跑；提供 --deployment 时再用 readDeployment 校验部署 JSON。 */
function checkAssemblyLock(deployment) {
  const test = runStep(process.execPath, ['--import', 'tsx', '--test', 'tests/assembly.test.ts'], {
    cwd: CONTROL_DIR,
    timeout: TEST_TIMEOUT_MS,
  });
  if (test.status !== 0) return { ok: false, detail: `装配锁定单元测试失败：exit=${test.status}；${lastLine(test.output)}` };
  if (deployment === undefined) {
    return { ok: true, detail: `装配锁定单元测试通过（exit=0，${test.elapsedMs}ms）；未提供 --deployment，跳过部署 JSON 校验` };
  }
  const target = resolve(deployment);
  const code = [
    "import { readDeployment } from './src/deployment.ts';",
    `const deployment = await readDeployment(${JSON.stringify(target)});`,
    'console.log(JSON.stringify({ applications: deployment.applications.length, worker: deployment.config.worker.runtimeBundleDigest }));',
  ].join('\n');
  const check = runStep('node', ['--import', 'tsx/esm', '--eval', code], { cwd: CONTROL_DIR, timeout: TEST_TIMEOUT_MS });
  if (check.status !== 0) return { ok: false, detail: `部署 JSON 校验失败：exit=${check.status}；${lastLine(check.output)}` };
  return { ok: true, detail: `装配锁定单元测试与部署 JSON 均通过（${test.elapsedMs}ms）；${lastLine(check.output)}` };
}

/** 评测集回归：跑升档判定内核的既有测试集。 */
function checkEvaluationSet() {
  const result = runStep(process.execPath, ['--import', 'tsx', '--test', 'tests/evaluation-set.test.ts'], {
    cwd: CONTROL_DIR,
    timeout: TEST_TIMEOUT_MS,
  });
  if (result.status !== 0) return { ok: false, detail: `评测集回归失败：exit=${result.status}；${lastLine(result.output)}` };
  return { ok: true, detail: `评测集回归通过（exit=0，${result.elapsedMs}ms）；${testSummary(result.output)}` };
}

/** 存储合同测试：control-pg 适配器，结果写到临时文件后由适配器退出码判定。 */
function checkStorageContract(options, restored = false) {
  const { drill } = options;
  const outFile = drill
    ? join(drill.dir, restored ? 'contract-restored.json' : 'contract-before.json')
    : join(ROOT, 'node_modules', '.cache', `eng08-storage-contract-${process.pid}.json`);
  mkdirSync(dirname(outFile), { recursive: true });
  const result = runStep(process.execPath, ['scripts/storage-contract/run.mjs', '--adapter', 'control-pg', '--out', outFile, ...(drill ? [ENGINEERING_FLAG] : [])], {
    cwd: ROOT,
    timeout: CONTRACT_TIMEOUT_MS,
  });
  if (result.status !== 0) return { ok: false, detail: `存储合同测试失败：exit=${result.status}；${contractSummary(result.output)}` };
  if (drill) {
    const report = JSON.parse(readFileSync(outFile, 'utf8'));
    if (report.schema !== CONTRACT_SCHEMA || report.runId !== drill.runId || !report.engineeringOnly ||
        report.productionReady !== false || !allControlContractsPassed(report.adapters?.['control-pg'])) {
      return { ok: false, detail: '工程合同输出与租约、范围或逐条结果不符' };
    }
  }
  return { ok: true, detail: `存储合同测试通过（exit=0，${result.elapsedMs}ms）；${contractSummary(result.output)}` };
}

/** 比较两份字节内容，返回首个差异位置的说明；完全一致时返回“无差异”。 */
function firstDiff(left, right) {
  const max = Math.max(left.length, right.length);
  for (let index = 0; index < max; index += 1) {
    if (left[index] !== right[index]) {
      return `首个差异位于字节 ${index}（还原 ${left[index] ?? 'EOF'} / 备份 ${right[index] ?? 'EOF'}）`;
    }
  }
  return '无差异';
}

/**
 * 回退路径：备份锁定文件 → 模拟应用新锁定版本 → 还原并与备份逐字节比对。
 * 参数：options.rollbackContract 为 true 时还原后再跑一次存储合同测试。
 * 返回：{ ok, detail }；任何一步不一致都记 FAIL 并打印差异。
 */
function checkRollback(options) {
  if (!existsSync(UPSTREAM_PIN)) return { ok: false, detail: `回退路径失败：锁定文件不存在（${UPSTREAM_PIN}）` };
  const original = readFileSync(UPSTREAM_PIN);
  // 工程演练仅在新建的独立目录中操作锁文件副本，不改正式输入及回执。
  const workPin = options.drill ? join(options.drill.dir, 'pin-copy.json') : UPSTREAM_PIN;
  if (options.drill) writeFileSync(workPin, original, { flag: 'wx', mode: 0o600 });
  const backupFile = options.drill ? join(options.drill.dir, 'pin-backup.json') : join(ROOT, 'node_modules', '.cache', `eng08-rollback-${process.pid}.json`);
  mkdirSync(dirname(backupFile), { recursive: true });
  writeFileSync(backupFile, original, { flag: options.drill ? 'wx' : 'w' });
  try {
    const lock = JSON.parse(original.toString('utf8'));
    const simulated = Buffer.from(`${JSON.stringify({ ...lock, version: `${lock.version ?? '0.0.0'}+rollback-drill` }, null, 2)}\n`, 'utf8');
    writeFileSync(workPin, simulated);
    const applied = readFileSync(workPin);
    if (applied.equals(original)) return { ok: false, detail: '回退路径失败：模拟新锁定版本未改变文件内容' };
    writeFileSync(workPin, readFileSync(backupFile));
    const restored = readFileSync(workPin);
    if (!restored.equals(original)) {
      return { ok: false, detail: `回退路径失败：还原内容与备份不一致（${firstDiff(restored, original)}；长度 ${restored.length}/${original.length}）` };
    }
  } finally {
    writeFileSync(workPin, original);
    rmSync(backupFile, { force: true });
  }
  const lockDigest = digestOf(original.toString('utf8')).slice(0, 12);
  if (!options.rollbackContract) {
    return { ok: true, detail: `锁定文件已还原且与备份逐字节一致（sha256 ${lockDigest}）；未给 --rollback-contract，跳过回退后合同复跑` };
  }
  const contract = checkStorageContract(options, true);
  if (!contract.ok) return { ok: false, detail: `回退后合同测试失败：${contract.detail}` };
  return { ok: true, detail: `锁定文件已还原且与备份逐字节一致（sha256 ${lockDigest}）；回退后合同复跑通过：${contract.detail}` };
}

/** 应用升级门禁（ENG-08）：读记录 JSON，复用 src/release/upgrade-gate.ts 的 decideUpgradeGate 判定；
 *  通过 exit 0、拒绝 exit 2。判定没产出结论（文件缺失、TS 启动失败）按 1 失败，不折成拒绝。 */
function runAppUpgrade(file) {
  const target = resolve(file);
  if (!existsSync(target)) throw new Error(`--app-upgrade 记录文件不存在：${target}`);
  const code = [
    "import { readFileSync } from 'node:fs';",
    "import { decideUpgradeGate } from './src/release/upgrade-gate.ts';",
    "const input = JSON.parse(readFileSync(process.argv[1], 'utf8'));",
    'const decision = decideUpgradeGate(input);',
    'console.log(JSON.stringify(decision));',
  ].join('\n');
  const result = runStep('node', ['--import', 'tsx/esm', '--eval', code, target], {
    cwd: CONTROL_DIR,
    timeout: TEST_TIMEOUT_MS,
  });
  const lines = result.output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let decision = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]);
      if (parsed && typeof parsed.passed === 'boolean') {
        decision = parsed;
        break;
      }
    } catch {
      // 非 JSON 行（启动告警等）跳过，继续往前找判定行。
    }
  }
  if (result.status !== 0 || decision === null) {
    throw new Error(`应用升级门禁判定未产出结论：exit=${result.status}；${lastLine(result.output)}`);
  }
  const failures = Array.isArray(decision.failures) ? decision.failures : [];
  const summary = failures.map((item) => `${item.gateId}:${item.reason}`).join(', ') || '无';
  console.log(`[upgrade-gate] app-upgrade ${decision.passed ? 'PASS' : 'BLOCKED'} — 未过项：${summary}`);
  return decision.passed ? 0 : 2;
}

/** 主流程：跑四步、汇总、写回执，返回进程退出码。 */
function main() {
  const { args, drill } = checkDrillArgs(process.argv.slice(2), 'upgrade');
  const options = { ...parseArgs(args), drill };
  if (options.appUpgrade !== undefined) return runAppUpgrade(options.appUpgrade);
  const startedAt = new Date().toISOString();
  const steps = [
    { id: 'eng-08-assembly-lock', name: '装配锁定', run: () => checkAssemblyLock(options.deployment) },
    { id: 'eng-08-evaluation-set', name: '评测集回归', run: checkEvaluationSet },
    { id: 'eng-08-storage-contract', name: '存储合同测试', run: () => checkStorageContract(options) },
    { id: 'eng-08-rollback', name: '回退路径', run: () => checkRollback(options) },
  ];
  const selected = options.only === undefined ? steps : steps.filter((step) => step.id === options.only);
  if (selected.length === 0) throw new Error(`--only 未匹配任何步骤：${options.only}`);
  const cases = [];
  let failed = false;
  for (const step of selected) {
    console.log(`[upgrade-gate] ${step.id} 开始`);
    const outcome = step.run();
    if (!outcome.ok) failed = true;
    console.log(`[upgrade-gate] ${step.id} ${outcome.ok ? 'PASS' : 'FAIL'} — ${outcome.detail}`);
    cases.push({
      id: step.id,
      covers: ['ENG-08'],
      status: outcome.ok ? 'PASS' : 'FAIL',
      detail: outcome.detail,
      evidence: resolve(options.receipt),
    });
  }
  if (drill) {
    if (engineeringScope().runId !== drill.runId) throw new Error('工程租约已变更');
    const report = {
      schema: 'dsh.engineering-upgrade/1', engineeringOnly: true, productionReady: false, runId: drill.runId,
      startedAt, finishedAt: new Date().toISOString(), rollbackContract: options.rollbackContract,
      sourcePinSha256: digestOf(readFileSync(UPSTREAM_PIN)), exitCode: failed ? 1 : 0,
      steps: cases.map(({ id, name, status, detail }) => ({ id, name, status, detail })),
    };
    writeFileSync(resolve(options.receipt), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log(`LINUX_ENGINEERING_ONLY: 工程复验 ${failed ? 'FAIL' : 'PASS'}，不产生正式验收回执`);
    return failed ? 1 : 0;
  }
  const receipt = {
    schema: 'dsh.plan-receipt/1',
    id: RECEIPT_ID,
    wp: 'WP-01',
    gate: 'upgrade-gate',
    command: `node scripts/upgrade-gate.mjs --receipt ${options.receipt}${options.deployment ? ` --deployment ${options.deployment}` : ''}${options.only ? ` --only ${options.only}` : ''}${options.rollbackContract ? ' --rollback-contract' : ''}`,
    exitCode: failed ? 1 : 0,
    startedAt,
    finishedAt: new Date().toISOString(),
    codeVersion: {
      head: gitOutput(['rev-parse', 'HEAD']).trim(),
      gitStatusDigest: digestOf(gitOutput(['status', '--porcelain'])),
      gitDiffDigest: digestOf(gitOutput(['diff'])),
      upstream: readUpstreamPin(),
    },
    executor: 'machine:local',
    origin: 'current-round',
    covers: ['ENG-08'],
    cases,
  };
  const receiptPath = resolve(options.receipt);
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  console.log(`[upgrade-gate] 回执已写入 ${receiptPath}，总判定 ${failed ? 'FAIL' : 'PASS'}`);
  return failed ? 1 : 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`[upgrade-gate] 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

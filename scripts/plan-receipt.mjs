#!/usr/bin/env node
/** 通用回执生成入口（plan-receipt）· run / list / --selftest。
 *
 *  用途：运行一条门禁命令，按真实退出码自动写出 dsh.plan-receipt/1 计划回执
 *  （PASS/FAIL/NOT_RUN 由脚本按退出结果计算，不由人声称），供 scripts/plan-ledger.mjs 汇总证据台账。
 *
 *  用法：
 *    node scripts/plan-receipt.mjs run --wp WP-01 --id <名称> --gate <门禁名> \
 *        --covers <需求ID,逗号分隔> [--note <文本>] [--timeout-ms <n>] [--root <目录>] -- <命令> [参数…]
 *    node scripts/plan-receipt.mjs list [--wp WP-01] [--root <目录>]
 *    node scripts/plan-receipt.mjs --selftest
 *
 *  行为：待测命令在 <root> 下以 shell:false 直接执行（命令须是可直接执行的程序路径，如 node）；
 *    stdout 与 stderr 合并写入 evidence/wp-<两位小写>/logs/<id>.log；
 *    回执写 evidence/wp-<两位小写>/receipts/<id>.json；--timeout-ms 缺省为 0（不限时）。
 *  状态：正常退出 0 → PASS；正常退出非 0 → FAIL；超时被杀 → FAIL（reason=timeout after <n>ms）；
 *    无法启动 → NOT_RUN（reason=错误码）；其他信号终止 → FAIL（reason=signal=…）。
 *    命令没有正常结束绝不写 PASS。
 *
 *  退出码：被测命令的退出码（PASS 即 0；超时/信号终止/无法启动无退出码，报 1）；
 *    参数或台账校验失败 → 2；--selftest 有失败用例 → 1。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const SELF = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SELF), '..');
const LEDGER_SCHEMA = 'dsh.plan-ledger/1';
const RECEIPT_SCHEMA = 'dsh.plan-receipt/1';
const CURRENT_ROUND = 'current-round';
const WP_ID_PATTERN = /^WP-\d{2}$/;
const RECEIPT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{2,80}$/;
const MAX_BUFFER = 256 * 1024 * 1024;

const toPosix = (p) => p.split(/[\\/]/).join('/');
const relFromRoot = (root, file) => toPosix(relative(root, file));
const wpToDir = (wp) => `wp-${wp.slice(3).toLowerCase()}`;
const sha256Text = (text) => createHash('sha256').update(text).digest('hex');
const nowIso = () => new Date().toISOString();

/** 只读执行 git；失败返回空串（不抛错，head 由调用方降级为 unknown）。 */
function gitRaw(root, args) {
  try {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    return result.status === 0 && typeof result.stdout === 'string' ? result.stdout : '';
  } catch {
    return '';
  }
}

/** 上游检出指纹 <name>@<version>@<HEAD 前 12 位>；package.json 或 git 任一取不到都写 unavailable。 */
function upstreamVersion(root) {
  try {
    const upstreamDir = join(root, 'upstream', 'deepseek-harness-git');
    const pkg = JSON.parse(readFileSync(join(upstreamDir, 'package.json'), 'utf8'));
    const head = spawnSync('git', ['-C', upstreamDir, 'rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
    const headSha = head.status === 0 && typeof head.stdout === 'string' ? head.stdout.trim() : '';
    if (!pkg.name || !pkg.version || !headSha) return 'unavailable';
    return `${pkg.name}@${pkg.version}@${headSha.slice(0, 12)}`;
  } catch {
    return 'unavailable';
  }
}

function computeCodeVersion(root) {
  return {
    head: gitRaw(root, ['rev-parse', 'HEAD']).trim() || 'unknown',
    gitStatusDigest: sha256Text(gitRaw(root, ['status', '--porcelain'])),
    gitDiffDigest: sha256Text(gitRaw(root, ['diff', 'HEAD'])),
    upstream: upstreamVersion(root),
  };
}

/** 读取 <root>/evidence/wp-03/requirements-ledger.json；不存在/损坏返回 error（退出 2）。 */
function loadLedger(root) {
  const ledgerPath = join(root, 'evidence', 'wp-03', 'requirements-ledger.json');
  if (!existsSync(ledgerPath)) return { error: `台账不存在：${relFromRoot(root, ledgerPath)}（root=${root}）` };
  let ledger;
  try {
    ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  } catch (error) {
    return { error: `台账解析失败 ${relFromRoot(root, ledgerPath)}：${error.message}` };
  }
  if (!ledger || ledger.schema !== LEDGER_SCHEMA || !Array.isArray(ledger.workPackages) || !Array.isArray(ledger.slots)) {
    return { error: `台账结构不符（应为 ${LEDGER_SCHEMA}，含 workPackages/slots 数组）：${relFromRoot(root, ledgerPath)}` };
  }
  return { ledger, ledgerPath };
}

/** 接受值的选项（--replace 是布尔开关，不吃下一个参数）；支持 --name value 与 --name=value。 */
const RUN_VALUE_FLAGS = new Set(['--wp', '--id', '--gate', '--covers', '--note', '--timeout-ms', '--root']);

function parseRunArgs(rest) {
  const opts = { wp: undefined, id: undefined, gate: undefined, covers: undefined, note: undefined, timeoutMs: 0, root: undefined, replace: false };
  let command = null;
  let args = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--') {
      if (i + 1 >= rest.length) return { error: '-- 之后缺少待测命令' };
      command = rest[i + 1];
      args = rest.slice(i + 2);
      break;
    }
    if (!arg.startsWith('--')) return { error: `意外参数 ${JSON.stringify(arg)}（选项必须以 -- 开头；待测命令放在 -- 之后）` };
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    let value;
    if (eq !== -1) value = arg.slice(eq + 1);
    else if (RUN_VALUE_FLAGS.has(name)) { value = rest[i + 1]; i += 1; }
    switch (name) {
      case '--wp': opts.wp = value; break;
      case '--id': opts.id = value; break;
      case '--gate': opts.gate = value; break;
      case '--covers': opts.covers = value; break;
      case '--note': opts.note = value; break;
      case '--timeout-ms': opts.timeoutMs = value; break;
      case '--root': opts.root = value; break;
      case '--replace': opts.replace = true; break;
      default: return { error: `未知选项 ${name}` };
    }
  }
  if (command === null) return { error: '缺少 -- 与待测命令' };
  if (opts.wp === undefined || opts.id === undefined || !opts.gate || opts.covers === undefined) {
    return { error: '缺少或空缺必填选项 --wp/--id/--gate/--covers' };
  }
  const timeoutMs = Number(opts.timeoutMs);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) return { error: `--timeout-ms 必须是非负整数毫秒，实际 ${JSON.stringify(opts.timeoutMs)}` };
  if (opts.root !== undefined && !String(opts.root).trim()) return { error: '--root 不能为空' };
  return { opts: { ...opts, timeoutMs }, command, args };
}

const LIST_VALUE_FLAGS = new Set(['--wp', '--root']);

function parseListArgs(rest) {
  const opts = { wp: undefined, root: undefined };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) return { error: `意外参数 ${JSON.stringify(arg)}（选项必须以 -- 开头）` };
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    let value;
    if (eq !== -1) value = arg.slice(eq + 1);
    else if (LIST_VALUE_FLAGS.has(name)) { value = rest[i + 1]; i += 1; }
    switch (name) {
      case '--wp': opts.wp = value; break;
      case '--root': opts.root = value; break;
      default: return { error: `未知选项 ${name}` };
    }
  }
  return { opts };
}

/** 运行门禁命令并写回执；返回 { exit }，校验类问题返回 { error }（由调用方退出 2）。 */
function runGate(root, opts, command, args) {
  const wpDir = wpToDir(opts.wp);
  const receiptsDir = join(root, 'evidence', wpDir, 'receipts');
  const logsDir = join(root, 'evidence', wpDir, 'logs');
  const receiptPath = join(receiptsDir, `${opts.id}.json`);
  const logPath = join(logsDir, `${opts.id}.log`);
  if (!opts.replace && existsSync(receiptPath)) {
    return { error: `同名回执已存在：${relFromRoot(root, receiptPath)}；确认覆盖请加 --replace` };
  }
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(receiptsDir, { recursive: true });
  const startedAt = nowIso();
  const beganAt = Date.now();
  const result = spawnSync(command, args, {
    cwd: root,
    env: process.env,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
    timeout: opts.timeoutMs > 0 ? opts.timeoutMs : undefined,
    shell: false,
  });
  const durationMs = Date.now() - beganAt;
  const finishedAt = nowIso();
  // 状态只按真实退出结果计算：正常退出 0 才 PASS；超时/无法启动/信号终止绝不 PASS。
  let status;
  let reason;
  if (result.status === 0) status = 'PASS';
  else if (result.status !== null) status = 'FAIL';
  else if (result.error?.code === 'ETIMEDOUT') { status = 'FAIL'; reason = `timeout after ${opts.timeoutMs}ms`; }
  else if (result.error) { status = 'NOT_RUN'; reason = String(result.error.code ?? result.error.message ?? 'spawn-error'); }
  else { status = 'FAIL'; reason = `signal=${result.signal ?? 'unknown'}`; }
  let logText = `${typeof result.stdout === 'string' ? result.stdout : ''}${typeof result.stderr === 'string' ? result.stderr : ''}`;
  if (result.error) logText += `无法运行 ${command}：${result.error.code ?? ''} ${result.error.message ?? ''}\n`;
  writeFileSync(logPath, logText);
  const exitCode = result.status;
  const caseEntry = {
    id: opts.id,
    covers: opts.covers,
    status,
    ...(reason ? { reason } : {}),
    detail: `exit=${exitCode ?? 'null'}，耗时${durationMs}${opts.note ? `；${opts.note}` : ''}`,
    evidence: relFromRoot(root, logPath),
  };
  const receipt = {
    schema: RECEIPT_SCHEMA,
    id: opts.id,
    wp: opts.wp,
    gate: opts.gate,
    command: [command, ...args].join(' '),
    exitCode,
    startedAt,
    finishedAt,
    codeVersion: computeCodeVersion(root),
    executor: 'machine:local',
    origin: CURRENT_ROUND,
    covers: opts.covers,
    cases: [caseEntry],
  };
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(`${status} ${relFromRoot(root, receiptPath)}`);
  // 无退出码（超时/信号终止/无法启动）时按 1 报出。
  return { exit: typeof exitCode === 'number' ? exitCode : 1 };
}

function runRun(argv) {
  const parsed = parseRunArgs(argv);
  if (parsed.error) return usageFail(`用法错误：${parsed.error}`);
  const { opts, command, args } = parsed;
  const root = opts.root !== undefined ? resolve(opts.root) : REPO_ROOT;
  if (!existsSync(root)) return usageFail(`root 目录不存在：${root}`);
  const loaded = loadLedger(root);
  if (loaded.error) return usageFail(loaded.error);
  if (!WP_ID_PATTERN.test(opts.wp)) return usageFail(`--wp 应匹配 WP-两位数字（如 WP-01），实际 ${JSON.stringify(opts.wp)}`);
  const wpIds = new Set(loaded.ledger.workPackages.map((wp) => wp.id));
  if (!wpIds.has(opts.wp)) return usageFail(`--wp ${opts.wp} 不在台账 workPackages（${[...wpIds].sort().join('、')}）`);
  if (!RECEIPT_ID_PATTERN.test(opts.id)) return usageFail(`--id 应匹配 ^[a-z0-9][a-z0-9-]{2,80}$，实际 ${JSON.stringify(opts.id)}`);
  const covers = opts.covers.split(',').map((id) => id.trim()).filter(Boolean);
  if (!covers.length) return usageFail('--covers 至少要给一个需求 ID');
  const slotIds = new Set(loaded.ledger.slots.map((slot) => slot.id));
  const unknownCovers = covers.filter((id) => !slotIds.has(id));
  if (unknownCovers.length) return usageFail(`--covers 含台账 slots 里没有的 ID：${unknownCovers.join('、')}`);
  const outcome = runGate(root, { ...opts, covers }, command, args);
  if (outcome.error) return usageFail(outcome.error);
  return outcome.exit;
}

const rollupStatus = (cases) => {
  if (!Array.isArray(cases) || cases.length === 0) return 'UNKNOWN';
  if (cases.some((entry) => entry?.status === 'FAIL')) return 'FAIL';
  if (cases.some((entry) => entry?.status === 'UNKNOWN')) return 'UNKNOWN';
  if (cases.some((entry) => entry?.status === 'NOT_RUN')) return 'NOT_RUN';
  return cases.every((entry) => entry?.status === 'PASS') ? 'PASS' : 'UNKNOWN';
};

function runList(argv) {
  const parsed = parseListArgs(argv);
  if (parsed.error) return usageFail(`用法错误：${parsed.error}`);
  if (parsed.opts.wp !== undefined && !WP_ID_PATTERN.test(parsed.opts.wp)) {
    return usageFail(`--wp 应匹配 WP-两位数字，实际 ${JSON.stringify(parsed.opts.wp)}`);
  }
  if (parsed.opts.root !== undefined && !String(parsed.opts.root).trim()) return usageFail('--root 不能为空');
  const root = parsed.opts.root !== undefined ? resolve(parsed.opts.root) : REPO_ROOT;
  const evidenceDir = join(root, 'evidence');
  if (!existsSync(evidenceDir)) return 0;
  const wantedDir = parsed.opts.wp !== undefined ? wpToDir(parsed.opts.wp) : null;
  for (const wpDir of readdirSync(evidenceDir).sort()) {
    if (!/^wp-\d{2}$/.test(wpDir)) continue;
    if (wantedDir && wpDir !== wantedDir) continue;
    const receiptsDir = join(evidenceDir, wpDir, 'receipts');
    if (!existsSync(receiptsDir)) continue;
    for (const name of readdirSync(receiptsDir).sort()) {
      if (!name.endsWith('.json')) continue;
      const file = join(receiptsDir, name);
      let receipt;
      try {
        receipt = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        console.error(`跳过无法解析的回执 ${relFromRoot(root, file)}`);
        continue;
      }
      const covers = Array.isArray(receipt?.covers) ? receipt.covers.join(',') : '';
      console.log(`${relFromRoot(root, file)}\tid=${receipt?.id ?? ''}\twp=${receipt?.wp ?? ''}\tstatus=${rollupStatus(receipt?.cases)}\tcovers=${covers}\tfinishedAt=${receipt?.finishedAt ?? ''}`);
    }
  }
  return 0;
}

/* ---- 自测（--selftest 与 plan-receipt.test.mjs 跑同一段断言；临时目录全部在 os.tmpdir() 下） ---- */

/** 最小伪仓库根：evidence/wp-03/requirements-ledger.json 含 WP-01/WP-03 与两个 slot。 */
function makeTmpLedgerRoot() {
  const root = mkdtempSync(join(tmpdir(), 'plan-receipt-selftest-'));
  mkdirSync(join(root, 'evidence', 'wp-03'), { recursive: true });
  const ledger = {
    schema: LEDGER_SCHEMA,
    workPackages: [{ id: 'WP-01' }, { id: 'WP-03' }],
    slots: [{ id: 'ENG-01' }, { id: 'ENG-02' }],
  };
  writeFileSync(join(root, 'evidence', 'wp-03', 'requirements-ledger.json'), `${JSON.stringify(ledger, null, 2)}\n`);
  return root;
}

const runCli = (root, args) => spawnSync(process.execPath, [SELF, ...args], { cwd: root, encoding: 'utf8' });

function selftestPass() {
  const root = makeTmpLedgerRoot();
  try {
    const cli = runCli(root, ['run', '--wp', 'WP-01', '--id', 'demo-pass', '--gate', 'selftest', '--covers', 'ENG-01', '--note', '首轮', '--root', root, '--', process.execPath, '-e', 'console.log("ok")']);
    assert.equal(cli.status, 0, `CLI 退出码应为 0，stderr：${cli.stderr}`);
    assert.match(cli.stdout, /PASS evidence\/wp-01\/receipts\/demo-pass\.json/);
    const receipt = JSON.parse(readFileSync(join(root, 'evidence', 'wp-01', 'receipts', 'demo-pass.json'), 'utf8'));
    assert.equal(receipt.schema, RECEIPT_SCHEMA);
    assert.equal(receipt.id, 'demo-pass');
    assert.equal(receipt.wp, 'WP-01');
    assert.equal(receipt.gate, 'selftest');
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.executor, 'machine:local');
    assert.equal(receipt.origin, CURRENT_ROUND);
    assert.deepEqual(receipt.covers, ['ENG-01']);
    assert.ok(receipt.command.endsWith('-e console.log("ok")'), `command 应为命令与参数的拼接，实际：${receipt.command}`);
    assert.equal(receipt.cases.length, 1);
    assert.equal(receipt.cases[0].id, 'demo-pass');
    assert.equal(receipt.cases[0].status, 'PASS');
    assert.equal(receipt.cases[0].evidence, 'evidence/wp-01/logs/demo-pass.log');
    assert.match(receipt.cases[0].detail, /^exit=0，耗时\d+；首轮$/);
    const logText = readFileSync(join(root, 'evidence', 'wp-01', 'logs', 'demo-pass.log'), 'utf8');
    assert.ok(logText.includes('ok'), `日志应含命令输出，实际：${JSON.stringify(logText)}`);
    assert.equal(receipt.codeVersion.upstream, 'unavailable', '临时目录无上游检出应写 unavailable');
    assert.match(receipt.startedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(receipt.finishedAt, /^\d{4}-\d{2}-\d{2}T/);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function selftestFail() {
  const root = makeTmpLedgerRoot();
  try {
    const cli = runCli(root, ['run', '--wp', 'WP-01', '--id', 'demo-fail', '--gate', 'selftest', '--covers', 'ENG-01,ENG-02', '--root', root, '--', process.execPath, '-e', 'console.error("boom"); process.exit(3)']);
    assert.equal(cli.status, 3, `CLI 应透传被测命令退出码 3，stderr：${cli.stderr}`);
    assert.match(cli.stdout, /FAIL evidence\/wp-01\/receipts\/demo-fail\.json/);
    const receipt = JSON.parse(readFileSync(join(root, 'evidence', 'wp-01', 'receipts', 'demo-fail.json'), 'utf8'));
    assert.equal(receipt.exitCode, 3);
    assert.equal(receipt.cases[0].status, 'FAIL');
    assert.match(receipt.cases[0].detail, /^exit=3，耗时\d+$/);
    assert.ok(existsSync(join(root, 'evidence', 'wp-01', 'logs', 'demo-fail.log')), '日志文件应存在');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function selftestNotRun() {
  const root = makeTmpLedgerRoot();
  try {
    const cli = runCli(root, ['run', '--wp', 'WP-01', '--id', 'demo-notrun', '--gate', 'selftest', '--covers', 'ENG-01', '--root', root, '--', 'definitely-not-a-real-cmd-selftest', '--version']);
    assert.equal(cli.status, 1, `无法启动应退出 1，stderr：${cli.stderr}`);
    assert.match(cli.stdout, /NOT_RUN evidence\/wp-01\/receipts\/demo-notrun\.json/);
    const receipt = JSON.parse(readFileSync(join(root, 'evidence', 'wp-01', 'receipts', 'demo-notrun.json'), 'utf8'));
    assert.equal(receipt.exitCode, null);
    assert.equal(receipt.cases[0].status, 'NOT_RUN');
    assert.equal(receipt.cases[0].reason, 'ENOENT');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function selftestTimeout() {
  const root = makeTmpLedgerRoot();
  try {
    const cli = runCli(root, ['run', '--wp', 'WP-01', '--id', 'demo-timeout', '--gate', 'selftest', '--covers', 'ENG-01', '--timeout-ms', '400', '--root', root, '--', process.execPath, '-e', 'setInterval(() => {}, 1000)']);
    assert.equal(cli.status, 1, `超时无退出码应报 1，stderr：${cli.stderr}`);
    assert.match(cli.stdout, /FAIL evidence\/wp-01\/receipts\/demo-timeout\.json/);
    const receipt = JSON.parse(readFileSync(join(root, 'evidence', 'wp-01', 'receipts', 'demo-timeout.json'), 'utf8'));
    assert.equal(receipt.cases[0].status, 'FAIL');
    assert.equal(receipt.cases[0].reason, 'timeout after 400ms');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function selftestUnknownCovers() {
  const root = makeTmpLedgerRoot();
  try {
    const cli = runCli(root, ['run', '--wp', 'WP-01', '--id', 'demo-ghost', '--gate', 'selftest', '--covers', 'ENG-01,NOPE-99', '--root', root, '--', process.execPath, '-e', '']);
    assert.equal(cli.status, 2, `covers 未知应退出 2，stderr：${cli.stderr}`);
    assert.ok(cli.stderr.includes('NOPE-99'), 'stderr 应指明未知 ID');
    assert.ok(!existsSync(join(root, 'evidence', 'wp-01', 'receipts', 'demo-ghost.json')), '不得写回执');
    assert.ok(!existsSync(join(root, 'evidence', 'wp-01', 'logs', 'demo-ghost.log')), '不得写日志');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function selftestDuplicate() {
  const root = makeTmpLedgerRoot();
  try {
    const first = runCli(root, ['run', '--wp', 'WP-01', '--id', 'demo-dup', '--gate', 'selftest', '--covers', 'ENG-01', '--note', '第一次', '--root', root, '--', process.execPath, '-e', 'process.exit(3)']);
    assert.equal(first.status, 3);
    const second = runCli(root, ['run', '--wp', 'WP-01', '--id', 'demo-dup', '--gate', 'selftest', '--covers', 'ENG-01', '--note', '第二次', '--root', root, '--', process.execPath, '-e', '']);
    assert.equal(second.status, 2, '同名回执未加 --replace 应退出 2');
    assert.ok(second.stderr.includes('--replace'), 'stderr 应提示 --replace');
    const receipt = JSON.parse(readFileSync(join(root, 'evidence', 'wp-01', 'receipts', 'demo-dup.json'), 'utf8'));
    assert.ok(receipt.cases[0].detail.includes('第一次'), '被拒绝后回执必须保持原样');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function selftestReplace() {
  const root = makeTmpLedgerRoot();
  try {
    const first = runCli(root, ['run', '--wp', 'WP-01', '--id', 'demo-replace', '--gate', 'selftest', '--covers', 'ENG-01', '--note', '第一次', '--root', root, '--', process.execPath, '-e', '']);
    assert.equal(first.status, 0);
    const second = runCli(root, ['run', '--wp', 'WP-01', '--id', 'demo-replace', '--gate', 'selftest', '--covers', 'ENG-01', '--replace', '--note', '第二次', '--root', root, '--', process.execPath, '-e', '']);
    assert.equal(second.status, 0, `--replace 应允许覆盖，stderr：${second.stderr}`);
    const receipt = JSON.parse(readFileSync(join(root, 'evidence', 'wp-01', 'receipts', 'demo-replace.json'), 'utf8'));
    assert.ok(receipt.cases[0].detail.includes('第二次'), '覆盖后应写入新 note');
    assert.ok(!receipt.cases[0].detail.includes('第一次'), '覆盖后不得残留旧 note');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function selftestList() {
  const root = makeTmpLedgerRoot();
  try {
    const run = runCli(root, ['run', '--wp', 'WP-01', '--id', 'demo-list', '--gate', 'selftest', '--covers', 'ENG-01', '--root', root, '--', process.execPath, '-e', '']);
    assert.equal(run.status, 0);
    const all = runCli(root, ['list', '--root', root]);
    assert.equal(all.status, 0, `list 应退出 0，stderr：${all.stderr}`);
    assert.match(all.stdout, /evidence\/wp-01\/receipts\/demo-list\.json/);
    assert.match(all.stdout, /id=demo-list/);
    assert.match(all.stdout, /wp=WP-01/);
    assert.match(all.stdout, /status=PASS/);
    assert.match(all.stdout, /covers=ENG-01/);
    assert.match(all.stdout, /finishedAt=\d{4}-\d{2}-\d{2}T/);
    const filtered = runCli(root, ['list', '--wp', 'WP-03', '--root', root]);
    assert.equal(filtered.status, 0);
    assert.equal(filtered.stdout.trim(), '', '过滤到无回执的 wp 应输出为空');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function selftestUsage() {
  {
    const root = mkdtempSync(join(tmpdir(), 'plan-receipt-selftest-'));
    try {
      const cli = runCli(root, ['run', '--wp', 'WP-01', '--id', 'demo-x', '--gate', 'g', '--covers', 'ENG-01', '--root', root, '--', process.execPath, '-e', '']);
      assert.equal(cli.status, 2, '台账缺失应退出 2');
      assert.ok(cli.stderr.includes('台账不存在'), 'stderr 应说明台账缺失');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  {
    const root = makeTmpLedgerRoot();
    try {
      const unregistered = runCli(root, ['run', '--wp', 'WP-02', '--id', 'demo-x', '--gate', 'g', '--covers', 'ENG-01', '--root', root, '--', process.execPath, '-e', '']);
      assert.equal(unregistered.status, 2, 'wp 不在台账应退出 2');
      const badId = runCli(root, ['run', '--wp', 'WP-01', '--id', 'Bad_ID', '--gate', 'g', '--covers', 'ENG-01', '--root', root, '--', process.execPath, '-e', '']);
      assert.equal(badId.status, 2, 'id 不合法应退出 2');
      const badTimeout = runCli(root, ['run', '--wp', 'WP-01', '--id', 'demo-x', '--gate', 'g', '--covers', 'ENG-01', '--timeout-ms', 'abc', '--root', root, '--', process.execPath, '-e', '']);
      assert.equal(badTimeout.status, 2, 'timeout 非整数应退出 2');
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
}

const SELF_TEST_CASES = [
  { name: 'run 退出 0 → PASS 且日志与回执落盘（schema/executor/origin/codeVersion 断言）', fn: selftestPass },
  { name: 'run 退出 3 → FAIL 且透传退出码 3', fn: selftestFail },
  { name: 'run 无法启动 → NOT_RUN（reason=ENOENT）且 CLI 退出 1', fn: selftestNotRun },
  { name: 'run 超时被杀 → FAIL（reason=timeout after <n>ms）且 CLI 退出 1', fn: selftestTimeout },
  { name: 'covers 含未知 ID → 退出 2 且不写回执与日志', fn: selftestUnknownCovers },
  { name: '重复 id 不加 --replace → 退出 2 且回执保持原样', fn: selftestDuplicate },
  { name: '--replace → 覆盖成功', fn: selftestReplace },
  { name: 'list 列出回执且 --wp 过滤生效', fn: selftestList },
  { name: '用法校验：台账缺失/wp 未登记/id 不合法/timeout 非整数 → 退出 2', fn: selftestUsage },
];

/** 跑全部自测用例，返回 [{name, ok, message?}]；--selftest 与 node:test 共用同一组断言。 */
function runSelfTests(logger = (line) => console.log(line)) {
  const results = [];
  for (const { name, fn } of SELF_TEST_CASES) {
    try {
      fn();
      results.push({ name, ok: true });
      logger(`ok ${name}`);
    } catch (error) {
      results.push({ name, ok: false, message: error.message });
      logger(`FAIL ${name}：${error.message}`);
    }
  }
  return results;
}

const USAGE = '用法：node scripts/plan-receipt.mjs run --wp WP-01 --id <名称> --gate <门禁名> --covers <需求ID,…> [--note 文本] [--timeout-ms n] [--root 目录] -- <命令> [参数…]\n'
  + '      node scripts/plan-receipt.mjs list [--wp WP-01] [--root 目录]\n'
  + '      node scripts/plan-receipt.mjs --selftest';
const usageFail = (message) => {
  console.error(`${message}\n${USAGE}`);
  return 2;
};

const invokedDirectly = Boolean(process.argv[1]) && resolve(process.argv[1]) === SELF;
if (invokedDirectly) {
  const command = process.argv[2];
  if (command === 'run') process.exitCode = runRun(process.argv.slice(3));
  else if (command === 'list') process.exitCode = runList(process.argv.slice(3));
  else if (command === '--selftest') {
    const results = runSelfTests();
    if (results.some((item) => !item.ok)) process.exitCode = 1;
  } else {
    console.error(USAGE);
    process.exitCode = 2;
  }
}

export { SELF_TEST_CASES, runSelfTests };

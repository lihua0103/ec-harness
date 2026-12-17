'use strict';
// pg-owned-command：W1 独立 CLI 的「本轮自建」子命令执行器。isolated-pg.cjs 的 CLI 原先用裸
// spawnSync 跑子命令，既不受 PG 运行预算监视也没有有限超时；这里以 withPgRunBudget 包住异步
// 子进程（复用 verify-all.cjs 的 executeTarget，函数体内延迟加载避免顶层 require 环），把
// 「预算取消信号 + 有限超时」合流成一个 AbortSignal 传下去（abort 即整树终止），等 close 落定
// 才交还预算收尾；自然退出时退出码原样保留，Promise<number> 即子命令退出码。
// 关闭确认分级（classifyExecution）：executeTarget 只等直接子进程 close，孙进程退出无从确认，
// 凡非自然退出（超时树杀/预算树杀/信号终止/spawn 失败或失联无 close）一律显式保守——错误带
// retainLease=true 交调用方保留租约（隔离实例目录不删、留现场排查）；与预算中止同时发生时
// retainLease 错误优先上抛（预算异常挂 cause），不被 PgRunBudgetError 吞掉；纯预算超限照常抛
// PgRunBudgetError，若曾对在跑子进程做过树杀，再额外标 retainLease=true。
const { withPgRunBudget, PgRunBudgetError } = require('./pg-run-budget.cjs');

/** 有限超时缺省：30 分钟。executeTarget 自身不设定时杀路径（verify-all 2026-12-15 裁定），
 *  独立 CLI 的单条命令必须有界：到点整树终止并保守保留租约。 */
const DEFAULT_COMMAND_TIMEOUT_MS = 30 * 60_000;

/** 有限超时上限：4 小时。env 覆盖超过该值视为非法，warn 后回默认。 */
const MAX_COMMAND_TIMEOUT_MS = 4 * 60 * 60_000;

/** env 覆盖：EC_ISOLATED_PG_COMMAND_TIMEOUT_MS 为正整数且 ≤上限才生效；缺省或非法（warn）回
 *  DEFAULT_COMMAND_TIMEOUT_MS。W5 内层预算 45 分钟 > 缺省 30 分钟墙，经此调大到预算之上。 */
function resolveCommandTimeoutMs(env = process.env, warn = console.error) {
  const raw = env.EC_ISOLATED_PG_COMMAND_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_COMMAND_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_COMMAND_TIMEOUT_MS) {
    warn(`[isolated-pg] EC_ISOLATED_PG_COMMAND_TIMEOUT_MS=${raw} 非法（须为 1～${MAX_COMMAND_TIMEOUT_MS} 的整数毫秒），回默认 ${DEFAULT_COMMAND_TIMEOUT_MS}ms`);
    return DEFAULT_COMMAND_TIMEOUT_MS;
  }
  return value;
}

/** 延迟加载 executeTarget：verify-all.cjs 顶层已 require isolated-pg.cjs 一族，顶层反向
 *  require 会成环；推迟到首次调用才解析。测试注入 execute 时完全不触碰 verify-all。 */
function defaultExecute() {
  return require('../verify-all.cjs').executeTarget;
}

/** argv 契约：非空数组且首项是非空字符串命令；违者立即拒绝，不进预算。 */
function assertArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== 'string' || argv[0].length === 0) {
    const shape = Array.isArray(argv) ? `长度 ${argv.length} 的数组` : typeof argv;
    throw new TypeError(`runOwnedCommand 需要非空 argv 且首项为命令字符串，收到${shape}`);
  }
}

/**
 * 跑一次子命令并等 close：把预算取消信号与有限超时合流进一个 controller，executeTarget 只认
 * 这一个 signal。超时到点记 timedOut 并 abort（reason=超时错误）；finally 里撤掉定时器与预算
 * 监听，无论成败都不留句柄。返回 { execution, timedOut, budgetAborted } 供关闭确认分级。
 */
async function runOnce(execute, argv, env, options, budgetSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  let budgetAborted = false;
  const onBudgetAbort = () => {
    budgetAborted = true;
    controller.abort(budgetSignal.reason);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`子命令超时（${timeoutMs}ms）：${argv[0]}`));
  }, timeoutMs);
  try {
    if (budgetSignal.aborted) onBudgetAbort();
    else budgetSignal.addEventListener('abort', onBudgetAbort, { once: true });
    const execution = await execute(argv[0], argv.slice(1), {
      cwd: options.cwd,
      env,
      stdio: options.stdio ?? 'inherit',
      shell: false,
      signal: controller.signal,
    }, options.onProbe ?? null);
    return { execution, timedOut, budgetAborted };
  } finally {
    clearTimeout(timer);
    budgetSignal.removeEventListener('abort', onBudgetAbort); // 收尾：预算信号上不留监听
  }
}

/** 关闭确认分级：自然退出返回 { code, subtreeUnconfirmed }（退出码原样保留）；其余一律返回
 *  { error } 且 error.retainLease=true——树杀只确认直接子进程 close，子树退出未确认。 */
function classifyExecution(execution, { timedOut, budgetAborted, command, timeoutMs }) {
  if (timedOut) {
    const error = new Error(`子命令超时（${timeoutMs}ms），已整树终止：${command}`);
    if (execution.error) error.cause = execution.error;
    error.retainLease = true;
    return { error };
  }
  if (execution.error) {
    execution.error.retainLease = true; // spawn 失败或失联无 close：关闭无法确认
    return { error: execution.error };
  }
  if (execution.status === null) {
    const error = new Error(`子命令被信号终止（signal=${execution.signal ?? 'none'}），退出码不可得：${command}`);
    error.retainLease = true;
    return { error };
  }
  return { code: execution.status, subtreeUnconfirmed: budgetAborted };
}

/**
 * runOwnedCommand(argv, env, options)：在本轮隔离 PG 实例的预算内执行一条子命令。
 * - env 既是预算范围守卫（EC_TEST_PG_RUN/PGHOST/归属标记）也是子进程环境，原样传递不改写；
 * - 返回子命令退出码（Promise<number>）；预算超限抛 PgRunBudgetError；超时或关闭无法确认抛
 *   retainLease=true 的错误，且不被预算异常吞掉（此时预算异常挂在该错误的 cause 上）；
 * - 曾对在跑子进程做过预算树杀的，预算异常额外带 retainLease=true（子树退出未确认）；
 * - options：timeoutMs（缺省 DEFAULT_COMMAND_TIMEOUT_MS）、cwd、stdio（缺省 'inherit'）、
 *   onProbe、budgetOptions（透传 withPgRunBudget）、execute/withPgRunBudget（测试注入用，
 *   缺省 execute 延迟加载 verify-all.cjs 的 executeTarget）。
 */
async function runOwnedCommand(argv, env, options = {}) {
  assertArgv(argv);
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error(`非法 timeoutMs=${timeoutMs}：必须为 ≥1 的整数`);
  const execute = options.execute ?? defaultExecute();
  const withBudget = options.withPgRunBudget ?? withPgRunBudget;
  let retainLeaseError = null;
  let subtreeUnconfirmed = false;
  try {
    return await withBudget(env, async (budgetSignal) => {
      const { execution, timedOut, budgetAborted } = await runOnce(execute, argv, env, options, budgetSignal, timeoutMs);
      const verdict = classifyExecution(execution, { timedOut, budgetAborted, command: argv[0], timeoutMs });
      if (verdict.error) {
        retainLeaseError = verdict.error; // 记下来：预算异常不得吞掉它
        throw verdict.error;
      }
      subtreeUnconfirmed = verdict.subtreeUnconfirmed;
      return verdict.code;
    }, options.budgetOptions);
  } catch (error) {
    if (error instanceof PgRunBudgetError) {
      if (retainLeaseError) {
        retainLeaseError.cause = error; // 关闭确认失败优先上抛，预算异常降为线索
        throw retainLeaseError;
      }
      if (subtreeUnconfirmed) error.retainLease = true; // 预算树杀后子树退出未确认：保守保留租约
    }
    throw error;
  }
}

module.exports = { runOwnedCommand, DEFAULT_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS, resolveCommandTimeoutMs };

/** 生成轮命令行参数解析：复用学习轮的默认常量与项目选择，只暴露本脚本声明的选项。 */
import {
  APP_ID,
  DEFAULT_APP_VERSION,
  DEFAULT_CONCURRENCY,
  DEFAULT_CONTROL,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REGISTRY,
  DEFAULT_TIMEOUT_MIN,
  DEFAULT_TOKEN_ENV,
  resolveAppVersion,
  selectProjects,
} from '../dvp-learning-round/args.mjs';
import { codedError } from '../dvp-learning-round/errors.mjs';

export {
  APP_ID,
  DEFAULT_APP_VERSION,
  DEFAULT_CONCURRENCY,
  DEFAULT_CONTROL,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REGISTRY,
  DEFAULT_TIMEOUT_MIN,
  DEFAULT_TOKEN_ENV,
  resolveAppVersion,
  selectProjects,
};

export const SCENARIO_ID = 'dvp.produce';

/** 规范化控制面基址：去空白与尾部斜杠；空值返回 null。 */
export function normalizeControlBase(value) {
  return typeof value === 'string' && value.trim() ? value.trim().replace(/\/+$/, '') : null;
}

/** CR03（A8）：解析唯一可信控制面来源。入口 --control 为权威源；环境变量 DSH_CONTROL_BASE
 *  若同时存在且与 CLI 源不一致，立即抛 CONTROL_SOURCE_CONFLICT（拒绝客户端/下载/消费/摘要跨源混用）。
 *  仅当调用方未提供 CLI 源（模块级诊断）才使用单一 env 源；两者皆无返回 null。 */
export function resolveControlSource({ control, env = process.env } = {}) {
  const cliSource = normalizeControlBase(control);
  const envSource = normalizeControlBase(env?.DSH_CONTROL_BASE);
  if (cliSource && envSource && cliSource !== envSource) {
    throw codedError('CONTROL_SOURCE_CONFLICT', `--control (${cliSource}) 与 DSH_CONTROL_BASE (${envSource}) 不一致，拒绝跨源`);
  }
  return cliSource ?? envSource ?? null;
}

export const USAGE = [
  '用法：node scripts/dvp-generation-round.mjs --round <R4> [选项]',
  '  --registry <json>      项目登记文件（默认 .runtime/train-20261218/registry-r2.json）',
  '  --round <id>           轮次标识，如 R4（必填）',
  '  --projects <a,b>       项目目录名，逗号分隔（缺省 registry 全部项目）',
  '  --limit <n>            最多处理前 n 个项目',
  '  --concurrency <n>      项目并发上限（默认 2）',
  '  --control <url>        控制面 API 基址（默认 http://127.0.0.1:3096/api）；唯一可信来源，与 DSH_CONTROL_BASE 冲突即拒绝',
  '  --app-version <ver>    ec.dvp 应用版本（缺省取 registry.appVersion，再缺省 0.3.30）',
  '  --timeout-min <n>      单项目等待队形终态超时分钟数（默认 240）',
  '  --token-env <name>     operator 凭据所在环境变量名（默认 DSH_KNOWLEDGE_OPERATOR_TOKEN）',
  '  --consumer-runs <p=run[,p=run]>  按项目显式受权消费 runId 映射；SCORING_RECEIPT_AUTHORITY 开时正式链必填，缺失不取 producer/lead',
  '  --dry-run              只打印将执行的步骤与目标文本，不发请求、不写文件',
  '  --help                 打印本用法',
].join('\n');

function positiveInteger(raw, flag, max) {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || (max !== undefined && value > max)) {
    throw new Error(`ARGUMENT_INVALID: ${flag} 需要正整数${max === undefined ? '' : `（≤${max}）`}`);
  }
  return value;
}

function nextValue(argv, index, flag) {
  const value = argv[index + 1];
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
    throw new Error(`ARGUMENT_REQUIRED: ${flag}`);
  }
  return value;
}

function trimTrailingSlash(value) {
  return value.replace(/\/+$/, '');
}

/** REV-DSH r5-A：解析 --consumer-runs 'P1=run-a,P2=run-b' 为按项目受权消费 run 映射（纯函数）。
 *  正式链（SCORING_RECEIPT_AUTHORITY 开）必填且只认显式映射，不从 producer/lead 补；
 *  形状非法或项目重复映射直接拒绝。 */
export function parseConsumerRuns(raw, flag = '--consumer-runs') {
  const pairs = raw.split(',').map((item) => item.trim()).filter(Boolean);
  if (pairs.length === 0) throw new Error(`ARGUMENT_INVALID: ${flag} 需要至少一个 项目目录=runId 映射`);
  const map = {};
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    const dir = eq > 0 ? pair.slice(0, eq).trim() : '';
    const runId = eq > 0 ? pair.slice(eq + 1).trim() : '';
    if (!dir || !runId || runId.includes('=')) {
      throw new Error(`ARGUMENT_INVALID: ${flag} 需要形如 项目目录=runId 的映射（收到 '${pair}'）`);
    }
    if (Object.prototype.hasOwnProperty.call(map, dir)) {
      throw new Error(`ARGUMENT_INVALID: ${flag} 项目 '${dir}' 重复映射`);
    }
    map[dir] = runId;
  }
  return map;
}

/** 正式链防呆（纯函数）：--consumer-runs 里的项目必须都在本轮选中列表内，拼写错误直接拒绝（fail-closed）。 */
export function assertConsumerRunsCoverSelection(consumerRuns, projectDirs) {
  if (!consumerRuns || typeof consumerRuns !== 'object') return;
  const selected = new Set(projectDirs);
  const unknown = Object.keys(consumerRuns).filter((dir) => !selected.has(dir));
  if (unknown.length > 0) {
    throw new Error(`ARGUMENT_INVALID: --consumer-runs 项目不在本轮选择内：${unknown.join(',')}`);
  }
}

export function parseArgs(argv) {
  const parsed = {
    registry: DEFAULT_REGISTRY,
    round: undefined,
    projects: undefined,
    limit: undefined,
    concurrency: DEFAULT_CONCURRENCY,
    control: DEFAULT_CONTROL,
    appVersion: undefined,
    timeoutMin: DEFAULT_TIMEOUT_MIN,
    dryRun: false,
    tokenEnv: DEFAULT_TOKEN_ENV,
    consumerRuns: undefined,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--dry-run') parsed.dryRun = true;
    else if (arg === '--consumer-runs') {
      parsed.consumerRuns = parseConsumerRuns(nextValue(argv, index, arg), arg);
      index += 1;
    } else if (arg === '--registry') {
      parsed.registry = nextValue(argv, index, arg);
      index += 1;
    } else if (arg === '--round') {
      parsed.round = nextValue(argv, index, arg);
      index += 1;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(parsed.round)) {
        throw new Error('ARGUMENT_INVALID: --round 只允许字母数字与 . _ -（最多 32 字符）');
      }
    } else if (arg === '--projects') {
      const raw = nextValue(argv, index, arg);
      index += 1;
      const names = raw.split(',').map((name) => name.trim()).filter(Boolean);
      if (names.length === 0) throw new Error('ARGUMENT_INVALID: --projects 需要至少一个项目目录名');
      parsed.projects = names;
    } else if (arg === '--limit') {
      parsed.limit = positiveInteger(nextValue(argv, index, arg), arg);
      index += 1;
    } else if (arg === '--concurrency') {
      parsed.concurrency = positiveInteger(nextValue(argv, index, arg), arg, 16);
      index += 1;
    } else if (arg === '--control') {
      parsed.control = trimTrailingSlash(nextValue(argv, index, arg));
      index += 1;
    } else if (arg === '--app-version') {
      parsed.appVersion = nextValue(argv, index, arg);
      index += 1;
    } else if (arg === '--timeout-min') {
      parsed.timeoutMin = positiveInteger(nextValue(argv, index, arg), arg, 1440);
      index += 1;
    } else if (arg === '--token-env') {
      parsed.tokenEnv = nextValue(argv, index, arg);
      index += 1;
    } else {
      throw new Error(`ARGUMENT_UNKNOWN: ${arg}`);
    }
  }
  if (!parsed.help && !parsed.round) throw new Error('ARGUMENT_REQUIRED: --round');
  return parsed;
}

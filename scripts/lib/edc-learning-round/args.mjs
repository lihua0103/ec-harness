/** 学习轮命令行参数解析与默认值：比生成轮多 --build-round（缺省同 --round）。 */

export const DEFAULT_REGISTRY = '.runtime/train-20261218/registry-r2.json';
export const DEFAULT_CONTROL = 'http://127.0.0.1:3096/api';
export const DEFAULT_KNOWLEDGE = 'http://127.0.0.1:3098';
export const DEFAULT_APP_VERSION = '0.3.30';
export const DEFAULT_TIMEOUT_MIN = 300;
export const DEFAULT_CONCURRENCY = 2;
export const DEFAULT_TOKEN_ENV = 'DSH_KNOWLEDGE_OPERATOR_TOKEN';
export const DEFAULT_POLL_INTERVAL_MS = 20_000;
export const PLUGIN_ID = 'edc-build';
export const SCENARIO_ID = 'edc.distill';
export const APP_ID = 'ec.build';
export const EDC_TOPICS = ['edc-build', 'database-design', 'convention', 'parsing', 'als', 'standards'];

export const USAGE = [
  '用法：node scripts/edc-learning-round.mjs --round <E1> [选项]',
  '  --registry <json>      项目登记文件（默认 .runtime/train-20261218/registry-r2.json）',
  '  --round <id>           学习轮次标识，如 E1（必填）',
  '  --build-round <id>     生成轮次标识（缺省同 --round）',
  '  --projects <a,b>       项目目录名，逗号分隔（缺省 registry 全部项目）',
  '  --limit <n>            最多处理前 n 个项目',
  '  --concurrency <n>      项目并发上限（默认 2）',
  '  --control <url>        控制面 API 基址（默认 http://127.0.0.1:3096/api）',
  '  --knowledge <url>      知识服务基址（默认 http://127.0.0.1:3098）',
  '  --app-version <ver>    ec.build 应用版本（缺省取 registry.appVersion，再缺省 0.3.30）',
  '  --timeout-min <n>      单项目等待队形终态超时分钟数（默认 300）',
  '  --token-env <name>     operator 凭据所在环境变量名（默认 DSH_KNOWLEDGE_OPERATOR_TOKEN）',
  '  --dry-run              只打印将执行的步骤与目标文本，不发请求、不复制文件',
  '  --help                 打印本用法',
].join('\n');

const ROUND_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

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

function roundValue(raw, flag) {
  if (!ROUND_PATTERN.test(raw)) {
    throw new Error(`ARGUMENT_INVALID: ${flag} 只允许字母数字与 . _ -（最多 32 字符）`);
  }
  return raw;
}

export function parseArgs(argv) {
  const parsed = {
    registry: DEFAULT_REGISTRY,
    round: undefined,
    buildRound: undefined,
    projects: undefined,
    limit: undefined,
    concurrency: DEFAULT_CONCURRENCY,
    control: DEFAULT_CONTROL,
    knowledge: DEFAULT_KNOWLEDGE,
    appVersion: undefined,
    timeoutMin: DEFAULT_TIMEOUT_MIN,
    dryRun: false,
    tokenEnv: DEFAULT_TOKEN_ENV,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--dry-run') parsed.dryRun = true;
    else if (arg === '--registry') {
      parsed.registry = nextValue(argv, index, arg);
      index += 1;
    } else if (arg === '--round') {
      parsed.round = roundValue(nextValue(argv, index, arg), arg);
      index += 1;
    } else if (arg === '--build-round') {
      parsed.buildRound = roundValue(nextValue(argv, index, arg), arg);
      index += 1;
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
    } else if (arg === '--knowledge') {
      parsed.knowledge = trimTrailingSlash(nextValue(argv, index, arg));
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
  if (!parsed.help && !parsed.buildRound) parsed.buildRound = parsed.round;
  return parsed;
}

/** 应用版本：命令行显式值优先，其次 registry 条目，再回落默认 0.3.30。 */
export function resolveAppVersion(explicit, registryEntry) {
  const fromEntry = registryEntry && typeof registryEntry === 'object' ? registryEntry.appVersion : undefined;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  if (typeof fromEntry === 'string' && fromEntry.trim()) return fromEntry.trim();
  return DEFAULT_APP_VERSION;
}

/** 从 registry 里挑出项目列表（跳过 __ 开头的辅助键），保留给定顺序，并应用 --limit。 */
export function selectProjects(registryData, { projects, limit } = {}) {
  if (!registryData || typeof registryData !== 'object' || Array.isArray(registryData)) {
    throw new Error('REGISTRY_INVALID: registry 必须是对象');
  }
  const names = projects === undefined
    ? Object.keys(registryData).filter((name) => !name.startsWith('__'))
    : [...projects];
  const selected = names.map((dir) => {
    const entry = registryData[dir];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`PROJECT_UNKNOWN: ${dir}`);
    }
    if (typeof entry.projectId !== 'string' || !entry.projectId.trim()) {
      throw new Error(`REGISTRY_ENTRY_INVALID: ${dir}.projectId`);
    }
    if (typeof entry.shortName !== 'string' || !entry.shortName.trim()) {
      throw new Error(`REGISTRY_ENTRY_INVALID: ${dir}.shortName`);
    }
    return { dir, ...entry };
  });
  return limit === undefined ? selected : selected.slice(0, limit);
}

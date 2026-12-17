/** KnowledgeStore 门面目标解析（纯函数面）：路径 → {库名, 连接串}，不建库、不连接、不写 env。
 *
 *  从 bootstrap 抽出的目的：命名与 URL 独立成一个可复用解析面，控制面不经门面构造也能用同一规则
 *  定位「同一路径 = 同一库」。契约：
 *  - 库名稳定：`ecpknw_<绝对路径 sha256 前 24 位>`，不含 PID——服务重启换 PID、跨进程都读同一库；
 *    不再向 KNOWLEDGE_PG_DB_MAP 累积动态映射（env 里的映射只读，永不写回）。
 *  - 显式映射保留：KNOWLEDGE_PG_DB_MAP 里「绝对路径 → 库名」优先于稳定派生（定位旧库的口子），
 *    目标库名必须过合法性校验；映射目标不存在时不允许建空库顶替（bootstrap 供给面显式报错）。
 *  - 旧 PID 派生库（ecpknw_<sha8>_<pid>）不猜不改：供给前发现候选即报错要求显式映射。
 *  - `:memory:`（或以 ':memory:' 结尾）保持一次性语义：每次解析一个随机临时库名。
 *  - 连接串只读环境，优先级 KNOWLEDGE_PG_URL > EC_CLINICAL_PG_URL > DATABASE_URL；全缺显式报错，
 *    不再回落带口令的缺省串（部署直连走 authority-store，不经本解析）。
 *  错误一律用稳定码（message 即码），不回显连接串/凭据。
 */
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';

/** 「绝对路径 → 库名」映射的承载环境变量：只读消费（fork 子进程经环境继承拿到同一显式映射）。
 *  旧实现把首次派生结果写回这里，重启换 PID 后读不到上一轮的动态条目——正是本次移除的根因。 */
const DB_MAP_ENV = 'KNOWLEDGE_PG_DB_MAP';
/** 门面库（命名空间）前缀；模板库前缀 ecknw_tmpl_ 与之可区分（见 bootstrap.ts）。 */
export const KNOWLEDGE_PG_DATABASE_PREFIX = 'ecpknw_';
/** 稳定库名的形状：ecpknw_ + 24 位小写 hex（不含 PID、不含下划线段）。 */
const STABLE_DATABASE_PATTERN = /^ecpknw_[0-9a-f]{24}$/;
/** PG 库名合法性：小写字母开头，只含小写字母/数字/下划线，≤63 字节（无需引号即可安全进 DDL）。 */
const DATABASE_NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;

/** 门面库目标：库名 + 指向该库的连接串（由基础 URL 改写库组件得到）。 */
export interface KnowledgeStoreTarget {
  /** 门面库（命名空间）库名。 */
  database: string;
  /** 连接该库的连接串。 */
  connectionString: string;
}

/** 基础连接串解析：KNOWLEDGE_PG_URL > EC_CLINICAL_PG_URL > DATABASE_URL（与 authority-store 同序，
 *  多 DATABASE_URL 兜底）；全缺抛 KNOWLEDGE_PG_URL_REQUIRED，绝不回落带口令的缺省串。 */
export function resolveKnowledgePgBase(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.KNOWLEDGE_PG_URL ?? env.EC_CLINICAL_PG_URL ?? env.DATABASE_URL;
  if (!base) throw new Error('KNOWLEDGE_PG_URL_REQUIRED');
  return base;
}

/** 只读取映射：非字符串值丢弃；JSON 损坏显式报错（稳定码，见下），不再静默当空映射。 */
export function readKnowledgePgDbMap(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(env[DB_MAP_ENV] ?? '{}') as Record<string, unknown>;
  } catch {
    throw new Error('KNOWLEDGE_PG_DB_MAP_INVALID_JSON');
  }
  const map: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) if (typeof value === 'string') map[key] = value;
  return map;
}

/** 库名合法性校验：显式映射目标必须能安全进 DDL（小写、≤63 字节、无需引号）。 */
export function isValidKnowledgePgDatabaseName(database: string): boolean {
  return DATABASE_NAME_PATTERN.test(database);
}

/** 是否稳定派生名（ecpknw_<24hex>）：供给面据此决定是否做「旧 PID 派生库在场」检查。 */
export function isStableKnowledgePgDatabase(database: string): boolean {
  return STABLE_DATABASE_PATTERN.test(database);
}

/** 普通路径 → 稳定库名：ecpknw_<sha256(绝对路径) 前 24 位>。不含 PID、不查映射、不写 env。
 *  sha256 输入与旧派生同一（绝对化后的路径），故前 8 位即旧名 ecpknw_<sha8>_<pid> 的 sha8 段。 */
export function stableKnowledgePgDatabase(absolutePath: string): string {
  const hash = createHash('sha256').update(absolutePath).digest('hex');
  return `${KNOWLEDGE_PG_DATABASE_PREFIX}${hash.slice(0, 24)}`;
}

/** 旧 PID 派生名候选的 LIKE 前缀（ecpknw_<sha8>_）：稳定名与旧名同源同截取起点，取稳定名 sha 段
 *  前 8 位即旧候选的 sha8。仅对通过 isStableKnowledgePgDatabase 的名字有意义。 */
export function legacyKnowledgePgCandidatePrefix(stableDatabase: string): string {
  const sha8 = stableDatabase.slice(KNOWLEDGE_PG_DATABASE_PREFIX.length, KNOWLEDGE_PG_DATABASE_PREFIX.length + 8);
  return `${KNOWLEDGE_PG_DATABASE_PREFIX}${sha8}_`;
}

/** 名字是否为旧 PID 派生库（ecpknw_<sha8>_<数字 pid>）：稳定名 hex 段不含下划线、mem 段以 'm'
 *  开头（非 hex），都不会误命中；供 pg_database 扫描后过滤。 */
export function isLegacyKnowledgePgCandidate(stableDatabase: string, name: string): boolean {
  return new RegExp(`^${legacyKnowledgePgCandidatePrefix(stableDatabase)}\\d+$`).test(name);
}

/** 字符串路径 → PG 库名（只命名，不需要连接配置；':memory:' 每次随机）。
 *  显式映射优先且校验库名；非法映射名抛 KNOWLEDGE_PG_DB_MAP_INVALID_NAME。 */
export function resolveKnowledgePgDatabaseName(path: string, env: NodeJS.ProcessEnv = process.env): string {
  if (path === ':memory:' || path.endsWith(':memory:')) {
    return `${KNOWLEDGE_PG_DATABASE_PREFIX}mem_${randomUUID().slice(0, 8)}`;
  }
  const absolute = isAbsolute(path) ? path : resolve(path);
  const mapped = readKnowledgePgDbMap(env)[absolute];
  if (mapped !== undefined) {
    if (!isValidKnowledgePgDatabaseName(mapped)) throw new Error('KNOWLEDGE_PG_DB_MAP_INVALID_NAME');
    return mapped;
  }
  return stableKnowledgePgDatabase(absolute);
}

/** 把连接串的库组件替换为指定库（URL 形态走 URL 解析；libpq 关键字形态改写/追加 dbname）。 */
export function withKnowledgePgDatabase(connectionString: string, database: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(connectionString)) {
    const url = new URL(connectionString);
    url.pathname = `/${database}`;
    return url.toString();
  }
  if (/\bdbname\s*=/i.test(connectionString)) {
    return connectionString.replace(/(\bdbname\s*=)\s*(?:'[^']*'|\S+)/i, (_match, lead: string) => `${lead}${database}`);
  }
  return `${connectionString.trim()} dbname=${database}`;
}

/** 门面目标解析（./pg 公开面）：路径 → {库名, 连接串}。纯解析：不建库、不连接、不写 env。
 *  连接基础 URL 缺失时抛 KNOWLEDGE_PG_URL_REQUIRED（库名派生本身不需要配置，见
 *  resolveKnowledgePgDatabaseName）。 */
export function resolveKnowledgeStoreTarget(path: string, env: NodeJS.ProcessEnv = process.env): KnowledgeStoreTarget {
  const base = resolveKnowledgePgBase(env);
  const database = resolveKnowledgePgDatabaseName(path, env);
  return { database, connectionString: withKnowledgePgDatabase(base, database) };
}

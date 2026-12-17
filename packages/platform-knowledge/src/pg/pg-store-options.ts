/** PgKnowledgeStore 的装配参数与运行时依赖解析。
 *
 *  与 platform-control/src/pg 的同步桥同源：control 包的 exports 未暴露 `./pg`，知识包也不依赖
 *  `@ec-clinical/platform-control`（见 package.json），因此这里自建精简连接层，避免跨包依赖改造。
 *  唯一的外部运行时依赖是 `pg` 驱动：本包没有声明它，按候选位置探测（control 包的 node_modules 或仓库根）。
 */
import { existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PgKnowledgeStoreOptions {
  /** PostgreSQL 连接串；缺省读 KNOWLEDGE_PG_URL / DATABASE_URL。 */
  connectionString?: string;
  /** pg 驱动目录或入口文件；缺省按候选位置探测。 */
  pgModulePath?: string;
  /** 审计链 prev_hash 唯一冲突（并发分叉）的重试次数；缺省 50（4 并发写者 × 25 事件实测需 50）。 */
  auditRetryLimit?: number;
  /** 同步桥单次调用超时（毫秒）。 */
  bridgeTimeoutMs?: number;
}

/** 连接串只从显式参数或环境变量取，不把账号口令写进代码。 */
export function resolvePgConnectionString(options: PgKnowledgeStoreOptions = {}): string {
  const connectionString = options.connectionString ?? process.env.KNOWLEDGE_PG_URL ?? process.env.DATABASE_URL;
  if (!connectionString) throw new Error('KNOWLEDGE_PG_CONNECTION_REQUIRED');
  return connectionString;
}

/** pg 驱动解析：显式路径 → 本包可解析 → 同仓 control 包 node_modules → 仓库根 node_modules。
 *  候选从包根推导，不写相对本文件的固定 `../` 层数：本文件在 src/pg/（tsx 直跑）与 lib 产物
 *  （顶层 bundle lib/cordis.js、tsc 产 lib/pg/）目录深度不同，固定层数只对一种上下文成立
 *  （曾致 lib 运行态 KNOWLEDGE_PG_MODULE_NOT_FOUND）。先向上定位包根（最近的含 package.json
 *  的目录，src 与 lib 两种上下文都落在包内、命中同一包根），再从包根数候选位置。 */
export function resolvePgModulePath(explicit?: string): string {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error('KNOWLEDGE_PG_MODULE_NOT_FOUND');
    return explicit;
  }
  try {
    return createRequire(import.meta.url).resolve('pg');
  } catch {
    // 本包未安装 pg：继续按同仓候选位置探测。
  }
  const packageRoot = findPackageRoot();
  const candidates = [
    join(packageRoot, '../platform-control/node_modules/pg'),
    join(packageRoot, '../../node_modules/pg'),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'package.json'))) return candidate;
  }
  throw new Error('KNOWLEDGE_PG_MODULE_NOT_FOUND');
}

/** 从本模块位置向上找最近的含 package.json 的目录（即本包根）。 */
function findPackageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error('KNOWLEDGE_PG_MODULE_NOT_FOUND');
    dir = parent;
  }
}

/**
 * 把 SQLite 风格的 `?` 占位符转成 PostgreSQL 的 `$1..$n`（与 control 包 pg-connection.ts 同一实现）。
 * 字符串字面量、双引号标识符、行注释、块注释、美元引用串里的 `?` 不参与替换。
 */
export function toPgPlaceholders(sql: string): string {
  let out = '';
  let parameter = 0;
  let state: 'code' | 'single' | 'double' | 'line-comment' | 'block-comment' | 'dollar' = 'code';
  let dollarTag = '';
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (state === 'code') {
      if (ch === "'") { state = 'single'; out += ch; continue }
      if (ch === '"') { state = 'double'; out += ch; continue }
      if (ch === '-' && next === '-') { state = 'line-comment'; out += ch; continue }
      if (ch === '/' && next === '*') { state = 'block-comment'; out += ch; continue }
      if (ch === '$') {
        const match = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
        if (match) { dollarTag = match[0]; state = 'dollar'; out += dollarTag; i += dollarTag.length - 1; continue }
      }
      if (ch === '?') { parameter++; out += `$${parameter}`; continue }
      out += ch;
      continue;
    }
    if (state === 'single') {
      out += ch;
      if (ch === "'" && next === "'") { out += next; i++; continue }
      if (ch === "'") state = 'code';
      continue;
    }
    if (state === 'double') {
      out += ch;
      if (ch === '"' && next === '"') { out += next; i++; continue }
      if (ch === '"') state = 'code';
      continue;
    }
    if (state === 'line-comment') {
      out += ch;
      if (ch === '\n') state = 'code';
      continue;
    }
    if (state === 'block-comment') {
      out += ch;
      if (ch === '*' && next === '/') { out += next; i++; state = 'code'; }
      continue;
    }
    // dollar-quoted
    if (ch === '$' && sql.startsWith(dollarTag, i)) {
      out += dollarTag;
      i += dollarTag.length - 1;
      state = 'code';
      continue;
    }
    out += ch;
  }
  return out;
}

/** 供测试与诊断：一个目录是否像已安装的 pg 包。 */
export function isPgPackageDir(path: string): boolean {
  try {
    return statSync(join(path, 'package.json')).isFile();
  } catch {
    return false;
  }
}

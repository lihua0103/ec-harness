/** 运维备份域：backup。
 *
 *  SQLite 版用 `VACUUM INTO '路径'` 写一份一致的单文件副本（store.ts:3007）。
 *  PostgreSQL 没有等价的单语句，这里改调 `pg_dump` 生成逻辑备份：目标是目录时用
 *  `--format=directory`，是文件时用 `--format=custom`。口令只经 `PGPASSWORD` 环境变量传递，
 *  不拼进命令行（进程列表可见）。二进制定位优先级：`EC_CLINICAL_PG_BIN`/`PG_BIN` > PATH >
 *  Windows 默认安装根；逻辑与 control 包 backup-pg.ts 同源，但此处复制而非跨包 import。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { PgKnowledgeConn } from './connection.js';

const pgBinEnv = 'EC_CLINICAL_PG_BIN';
let cachedBinDir: string | undefined;

/** 定位 PostgreSQL 客户端 bin 目录；找不到时抛错而不是静默返回空串。 */
function pgBinDir(): string {
  if (cachedBinDir !== undefined) return cachedBinDir;
  const configured = process.env[pgBinEnv] ?? process.env.PG_BIN;
  const exe = process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump';
  if (configured && existsSync(join(configured, exe))) {
    cachedBinDir = configured;
    return configured;
  }
  try {
    execFileSync(exe, ['--version'], { stdio: 'ignore' });
    cachedBinDir = '';
    return '';
  } catch {
    /* not on PATH — fall through to the default install roots */
  }
  if (process.platform === 'win32') {
    const root = 'C:/Program Files/PostgreSQL';
    const versions = existsSync(root)
      ? readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }))
      : [];
    for (const version of versions) {
      const candidate = join(root, version, 'bin');
      if (existsSync(join(candidate, exe))) {
        cachedBinDir = candidate;
        return candidate;
      }
    }
  }
  throw new Error(`KNOWLEDGE_BACKUP_PG_TOOL_NOT_FOUND: pg_dump not found on PATH; set ${pgBinEnv} to the PostgreSQL bin directory`);
}

const pgTool = (name: string): string => {
  const dir = pgBinDir();
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  return dir === '' ? exe : join(dir, exe);
};

/** 目录目标：已存在的目录或带尾分隔符的路径；其余按文件处理。 */
function isDirectoryTarget(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return /[\\/]$/.test(targetPath);
  }
}

/** 连接串拆成 `pg_dump --dbname` 用的 conninfo 与口令；口令从命令行剥离，只走 PGPASSWORD。 */
function splitConnectionString(connectionString: string): { conninfo: string; password?: string } {
  const parts: string[] = [];
  let password: string | undefined;
  let rest = connectionString;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(connectionString)) {
    const url = new URL(connectionString);
    if (url.hostname) parts.push(`host=${url.hostname}`);
    if (url.port) parts.push(`port=${url.port}`);
    if (url.username) parts.push(`user=${decodeURIComponent(url.username)}`);
    if (url.password) password = decodeURIComponent(url.password);
    const database = url.pathname.replace(/^\//, '');
    if (database) parts.push(`dbname=${database}`);
    for (const [key, value] of url.searchParams) {
      if (key === 'password') password = value;
      else parts.push(`${key}=${value}`);
    }
    return { conninfo: parts.join(' '), password };
  }
  // libpq 关键字连接串：`host=... user=... password=... dbname=...`
  rest = connectionString.replace(/(^|\s)password\s*=\s*('([^']*)'|[^\s]*)/i, (_match, lead: string, raw: string, quoted?: string) => {
    password = quoted ?? raw.replace(/^'|'$/g, '');
    return lead;
  });
  return { conninfo: rest.trim().replace(/\s+/g, ' '), password };
}

/** STG-07：知识库备份的角色与 RLS 清单摘要。仓库外的审计锚点文件由控制面清单覆盖；
 *  这里把「恢复后必须一致」的库内安全事实（角色/策略）固定成可复算摘要，恢复时重算比对。 */
export interface PgBackupSecurityInventory {
  rolesDigest: string;
  rlsDigest: string;
  digest: string;
  roleCount: number;
  policyCount: number;
}

const digestOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** 读角色与 RLS 策略并计算摘要；只读，不修改任何对象。 */
export function backupSecurityInventory(conn: PgKnowledgeConn): PgBackupSecurityInventory {
  const roles = conn.query(
    'SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles ORDER BY rolname',
  );
  const policies = conn.query(
    'SELECT schemaname, tablename, policyname, cmd, roles, qual, with_check FROM pg_policies ORDER BY schemaname, tablename, policyname',
  );
  const rolesDigest = digestOf(roles);
  const rlsDigest = digestOf(policies);
  return {
    rolesDigest,
    rlsDigest,
    digest: digestOf({ rolesDigest, rlsDigest }),
    roleCount: roles.length,
    policyCount: policies.length,
  };
}

/** KA16：一致备份到 `targetPath`（文件 → custom 归档，目录 → directory 归档）。 */
export function backup(_conn: PgKnowledgeConn, targetPath: string, connectionString?: string): void {
  const url = connectionString ?? process.env.KNOWLEDGE_PG_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error('KNOWLEDGE_BACKUP_CONNECTION_REQUIRED');
  const { conninfo, password } = splitConnectionString(url);
  const format = isDirectoryTarget(targetPath) ? 'directory' : 'custom';
  const env = password ? { ...process.env, PGPASSWORD: password } : process.env;
  const result = spawnSync(
    pgTool('pg_dump'),
    [`--format=${format}`, '--no-owner', '--no-privileges', '--file', targetPath, '--dbname', conninfo],
    { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) throw new Error(`KNOWLEDGE_BACKUP_PG_DUMP_FAILED: ${result.error.message}`);
  if (result.status !== 0) {
    const stderr = (result.stderr ?? '').trim().split(/\r?\n/).slice(-10).join('\n');
    throw new Error(`KNOWLEDGE_BACKUP_PG_DUMP_FAILED: ${stderr || `exit ${result.status}`}`);
  }
}

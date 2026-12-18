/** STG-02 知识库 PostgreSQL 合同探针的公共辅助：建/删测试库、应用建表/标识/RLS 脚本、
 *  实例化真实 PgKnowledgeStore、只读核对与测试用子进程。
 *  连接参数走环境变量（PGPASSWORD 必填，口令不进源码）；每个合同一个独立测试库 ecknwtest_<id>_<pid>_<随机段>，跑完记账延迟删库（运行期零 DROP）。
 *  写路径一律走真实 store 的方法；psql 只用于建库、应用仓库自带 SQL 脚本、以及探针的只读核对与
 *  刻意伪造旧链（行篡改/分叉注入），不替代 store 的任何正常写入。 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { requireDrillPg } from '../../../lib/clinical-drill-pg.mjs';
import { deferDrop } from '../../../../packages/platform-knowledge/tests/deferred-drop.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { engineeringScope, ENGINEERING_FLAG } from '../../lib/engineering.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PgKnowledgeStore } from '../../../../packages/platform-knowledge/src/pg/pg-knowledge-store.ts';
import type { KnowledgeDraft } from '../../../../packages/platform-knowledge/src/schema.ts';

/** 仓库根（support.ts 位于 scripts/storage-contract/adapters/knowledge-pg/ 下，向上四级）。 */
export const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
export const SCHEMA_SQL = join(REPO_ROOT, 'packages/platform-knowledge/pg/knowledge-schema.sql');
export const IDENTITY_SQL = join(REPO_ROOT, 'packages/platform-knowledge/pg/identity.sql');
export const RLS_SQL = join(REPO_ROOT, 'packages/platform-knowledge/pg/rls-policies.sql');
export const BIND_ORG_SQL = join(REPO_ROOT, 'packages/platform-knowledge/pg/bind-instance-org.sql');
export const LADDER_SQL = join(REPO_ROOT, 'packages/platform-knowledge/pg/schema-ladder.sql');
const KNOWLEDGE_PKG_ROOT = join(REPO_ROOT, 'packages/platform-knowledge');
const STORE_SOURCE = join(KNOWLEDGE_PKG_ROOT, 'src/pg/pg-knowledge-store.ts');

// 所有连接参数仅来自已核对的隔离实例。正式运行器注入的 psql 优先。
const drill = process.argv.at(-1) === ENGINEERING_FLAG ? engineeringScope('knowledge-pg') : undefined;
if (!drill && (Object.keys(process.env).some(key => key.startsWith('CLINICAL_DRILL_')) || requireDrillPg() !== 'ISOLATED_RUNNER'))
  throw new Error('知识库合同只能使用正式隔离运行器或显式工程租约');
if (drill && (process.argv.length !== 4 || dirname(process.argv[2]) !== drill.dir ||
    !/^storage-contract-knowledge-pg-[0-9]+-[0-9]+\.json$/.test(basename(process.argv[2])))) {
  throw new Error('工程知识库结果只能写入本次独立目录');
}
export const engineeringOnly = !!drill;
export function checkLease(): void {
  if (drill && engineeringScope('knowledge-pg').runId !== drill.runId) throw new Error('知识库工程租约已变更');
}
const PSQL = drill ? join(process.env.PG_BIN!, 'psql')
  : process.env.PG_PSQL_BIN || process.env.PSQL_BIN || 'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe';
const HOST = process.env.PGHOST!;
const PORT = process.env.PGPORT!;
const USER = process.env.PGUSER!;
const PASSWORD = process.env.PGPASSWORD!;
const ADMIN_DB = 'postgres';

export interface ProbeResult {
  id: string;
  status: 'PASS' | 'GAP' | 'ERROR';
  observed: string;
  evidence: string;
}

export interface PsqlOutcome {
  status: number;
  stdout: string;
  stderr: string;
}

export function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 首条 stderr 非空行，用于证据里不刷屏。 */
export function firstError(outcome: PsqlOutcome): string {
  const line = outcome.stderr.split('\n').map((row) => row.trim()).find((row) => row.length > 0);
  return line ?? `退出码 ${outcome.status}`;
}

function env(): NodeJS.ProcessEnv {
  return { ...process.env, PGPASSWORD: PASSWORD, PGOPTIONS: '-c lc_messages=C' };
}

function baseArgs(db: string, extra: string[]): string[] {
  return ['-X', '-q', '-h', HOST, '-p', PORT, '-U', USER, '-d', db, '-v', 'ON_ERROR_STOP=1', ...extra];
}

/** 在指定库执行一段 SQL（多条语句按 psql 语义作为一次简单查询发送）。 */
export function exec(db: string, sql: string, timeoutMs = 120000): PsqlOutcome {
  const result = spawnSync(PSQL, baseArgs(db, ['-c', sql]), {
    env: env(),
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** 执行一个仓库自带的 SQL 脚本文件（psql -f）。 */
export function execFile(db: string, file: string, timeoutMs = 180000): PsqlOutcome {
  const binding = file === BIND_ORG_SQL ? ['-v', 'instance_org=default'] : [];
  const result = spawnSync(PSQL, baseArgs(db, [...binding, '-f', file]), {
    env: env(),
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** 只读核对用的单值/单行查询：-tA 输出，行内以制表符分隔；失败返回空数组（调用方按行数判失败）。 */export function rows(db: string, sql: string, timeoutMs = 120000): string[][] {
  const result = spawnSync(PSQL, baseArgs(db, ['-tA', '-F', '\t', '-c', sql]), {
    env: env(),
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (result.status !== 0) return [];
  // Windows 下 psql 输出 CRLF：末列会带 \r，逐行剥掉，否则字段比对会假失败。
  return (result.stdout ?? '')
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.length > 0)
    .map((line) => line.split('\t'));
}

/** 首行首列数值；无行或非数字返回 -1，让探针判失败而不是误得 0。 */
export function scalar(db: string, sql: string, timeoutMs = 120000): number {
  const value = rows(db, sql, timeoutMs)[0]?.[0];
  return value === undefined ? -1 : Number(value);
}

export function text(db: string, sql: string, timeoutMs = 120000): string {
  return rows(db, sql, timeoutMs)[0]?.[0] ?? '';
}

/** 测试库名带进程号与随机段：同机并行跑本适配器（多会话/多轮）时各进程库名不同且同进程内各合同
 *  各自唯一；随机段让进程号复用撞上残留旧库的概率可忽略，建库前不再发任何防御性删库语句（运行期零删库）。 */
export function dbName(id: string): string {
  return `ecknwtest_${id.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_${process.pid}_${randomBytes(4).toString('hex')}`;
}

/** 建独立测试库并应用知识库建表脚本；返回 { name, error }（error 为空表示就绪）。
 *  不做防御 DROP：万一撞名 CREATE 失败原样报错，残留库交由延迟清理清单统一回收。 */
export function createDb(id: string): { name: string; error: string } {
  checkLease();
  const name = dbName(id);
  const created = exec(ADMIN_DB, `CREATE DATABASE ${name}`);
  if (created.status !== 0) return { name, error: `建库失败：${firstError(created)}` };
  const applied = execFile(name, SCHEMA_SQL);
  if (applied.status !== 0) return { name, error: `建表脚本失败：${firstError(applied)}` };
  return { name, error: '' };
}

/** 记账延迟删库：库名追加进延迟删库清单（运行期零 DROP，套件结束后由批量脚本统一 DROP，
 *  残留连接由批量脚本的 WITH (FORCE) 踢掉；失败只影响延迟清理，不影响合同结论）。 */
export function dropDb(name: string): void {
  // 工程演练随专属实例整体回收，禁止把临时库名写入正式清理清单。
  if (!drill) deferDrop(name);
}

/** 真实 store 的连接串：账号口令只从环境变量取。 */
export function connectionString(db: string): string {
  return `postgres://${encodeURIComponent(USER)}:${encodeURIComponent(PASSWORD)}@${HOST}:${PORT}/${db}`;
}

/** 实例化真实 PgKnowledgeStore（一条连接一个 worker），调用方负责 close。 */
export function openStore(db: string): PgKnowledgeStore {
  return new PgKnowledgeStore({ connectionString: connectionString(db) });
}

/** 合同探针用的最小合法知识草稿（normalizeDraft 的必填面）。 */
export function draft(knowledgeId: string, pluginId = 'demo'): KnowledgeDraft {
  return {
    knowledgeId,
    scope: 'plugin',
    pluginId,
    kind: 'technical_method',
    title: `probe ${knowledgeId}`,
    problemSignal: 'probe signal',
    cause: 'probe cause',
    method: 'probe method',
    scenarios: ['probe'],
    edc: ['probe'],
    topics: ['probe'],
    preconditions: [],
    notApplicable: [],
    counterexamples: [],
    sources: ['probe'],
  };
}

export function iso(): string {
  return new Date().toISOString();
}

/** 同步等待（持锁事务里用：主线程忙等，store 的 worker 线程不受影响）。 */
export function sleepSync(ms: number): void {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    // busy wait
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 运行一条合同：建库 → 执行探针 → 删除库；探针自身异常降级为 ERROR（不吞、不伪造结论）。 */
export async function runProbe(id: string, body: (db: string) => Promise<Omit<ProbeResult, 'id'>>): Promise<ProbeResult> {
  const { name, error } = createDb(id);
  if (error) {
    dropDb(name);
    return { id, status: 'ERROR', observed: `测试库未就绪: ${error}`, evidence: `createDb(${id}) + ${SCHEMA_SQL}` };
  }
  try {
    return { id, ...(await body(name)) };
  } catch (caught) {
    return { id, status: 'ERROR', observed: `探针异常: ${errText(caught)}`, evidence: '探针自身抛出意外异常，未得出合同结论' };
  } finally {
    dropDb(name);
  }
}

// ---------- 测试用子进程（并发/单写者合同）：脚本生成到临时目录，不落仓库 ----------
// 协议：子进程开 store 后向 stderr 写一行 READY，然后等 stdin 关闭（= 门开）再动手，
// 结束时向 stdout 打一行 JSON。

let workerDir = '';
function workerDirectory(): string {
  if (!workerDir) workerDir = mkdtempSync(join(tmpdir(), 'dsh-stg02-knwpg-'));
  return workerDir;
}

/** 清理子进程脚本临时目录。 */
export function cleanupWorkers(): void {
  if (!workerDir) return;
  rmSync(workerDir, { recursive: true, force: true });
  workerDir = '';
}

/** 子进程里 import 真实 store 用的模块 URL（临时目录里的脚本按绝对 URL 解析）。 */
export function storeModuleUrl(): string {
  return pathToFileURL(STORE_SOURCE).href;
}

export interface WorkerOutcome {
  sent: boolean;
  value: unknown;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export interface WorkerHandle {
  child: ChildProcess;
  ready: Promise<void>;
  gate(): void;
  /** 向子进程 stdin 写一行（子进程按行等待起跑信号时用，不关流）。 */
  send(line: string): void;
  done(timeoutMs?: number): Promise<WorkerOutcome>;
  kill(): void;
}

/** 把 worker 源码写到临时目录并以 tsx 启动（.mts：临时目录无 package.json，按 ESM 解析才能 import store）。 */
export function spawnStoreWorker(name: string, source: string, connection: string, args: string[] = []): WorkerHandle {
  const script = join(workerDirectory(), `${name}.mts`);
  writeFileSync(script, source);
  const child = spawn(process.execPath, ['--import', 'tsx', script, ...args], {
    cwd: KNOWLEDGE_PKG_ROOT,
    // 临时连接串仅传给本子进程，禁止出现在命令行及进程列表中。
    env: { ...process.env, EC_STORAGE_WORKER_URL: connection },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // 监听必须在 spawn 时就挂上：子进程可能早于 done() 就退出，之后再挂会错过 close 事件。
  const sink = captureOutput(child);
  const ready = waitReady(child);
  return {
    child,
    ready,
    gate() {
      child.stdin?.end();
    },
    send(line: string) {
      child.stdin?.write(`${line}
`);
    },
    done(timeoutMs = 60000) {
      return sink(timeoutMs);
    },
    kill() {
      if (child.exitCode === null && !child.killed) child.kill();
      // 已 kill 的子进程不能再把父进程的事件循环吊住：解除 stdio 引用。
      child.unref();
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    },
  };
}

function waitReady(child: ChildProcess, timeoutMs = 30000): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, timeoutMs);
    const onData = (chunk: unknown) => {
      if (String(chunk).includes('READY')) finish();
    };
    function finish() {
      clearTimeout(timer);
      child.stderr?.off('data', onData);
      child.off('close', finish);
      resolve();
    }
    child.stderr?.on('data', onData);
    child.once('close', finish);
  });
}

/** spawn 时即挂输出监听，done() 只消费已缓存的结果；子进程早退也不会丢 close。 */
function captureOutput(child: ChildProcess): (timeoutMs: number) => Promise<WorkerOutcome> {
  let stdout = '';
  let stderr = '';
  let exitCode: number | null = null;
  let exited = false;
  const waiters: Array<() => void> = [];
  child.stdout?.on('data', (chunk: unknown) => {
    stdout += String(chunk);
  });
  child.stderr?.on('data', (chunk: unknown) => {
    stderr += String(chunk);
  });
  child.once('close', (code: number | null) => {
    exitCode = code;
    exited = true;
    for (const notify of waiters.splice(0)) notify();
  });
  return (timeoutMs: number) =>
    new Promise<WorkerOutcome>((resolve) => {
      let settled = false;
      let timedOut = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const lines = stdout
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        const last = lines[lines.length - 1];
        let value: unknown = null;
        let sent = false;
        if (last !== undefined) {
          try {
            value = JSON.parse(last);
            sent = true;
          } catch {
            sent = false;
          }
        }
        resolve({ sent, value, stderr, exitCode, timedOut });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
        // kill 后仍等 close，由 close 回调收尾；超时兜底再给 5 秒。
        setTimeout(finish, 5000);
      }, timeoutMs);
      if (exited) finish();
      else waiters.push(finish);
    });
}

// ---------- 子进程 JSON 的运行时收窄（外部数据先检查再使用，不用 any/断言） ----------

export interface SimpleWorkerValue {
  ok: boolean;
  error?: string;
  waitMs?: number;
  releaseId?: string;
  written?: number;
}

export function readSimpleValue(value: unknown): SimpleWorkerValue | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.ok !== 'boolean') return null;
  return {
    ok: record.ok,
    ...(typeof record.error === 'string' ? { error: record.error } : {}),
    ...(typeof record.waitMs === 'number' ? { waitMs: record.waitMs } : {}),
    ...(typeof record.releaseId === 'string' ? { releaseId: record.releaseId } : {}),
    ...(typeof record.written === 'number' ? { written: record.written } : {}),
  };
}

export interface ClaimWorkerValue {
  claimed: boolean;
  executorId?: string;
  taskId?: string;
  executionEpoch?: number;
  error?: string;
}

export function readClaimValue(value: unknown): ClaimWorkerValue | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.claimed !== 'boolean') return null;
  return {
    claimed: record.claimed,
    ...(typeof record.executorId === 'string' ? { executorId: record.executorId } : {}),
    ...(typeof record.taskId === 'string' ? { taskId: record.taskId } : {}),
    ...(typeof record.executionEpoch === 'number' ? { executionEpoch: record.executionEpoch } : {}),
    ...(typeof record.error === 'string' ? { error: record.error } : {}),
  };
}

/** STG-02 知识库合同探针的公共辅助：临时目录、只读核对、子进程门控、结果封装。
 *  只收真正跨类别重复的部分；探针逻辑在各类别文件里。 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

/** 仓库根（support.ts 位于 scripts/storage-contract/adapters/knowledge/ 下，向上四级）。 */
export const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const TSX_CLI = join(REPO_ROOT, 'packages/platform-knowledge/node_modules/tsx/dist/cli.mjs');
const KNOWLEDGE_PKG_ROOT = join(REPO_ROOT, 'packages/platform-knowledge');
const WORKER_DIR = join(REPO_ROOT, 'scripts/storage-contract/workers');

export interface ProbeResult {
  id: string;
  status: 'PASS' | 'GAP' | 'ERROR';
  observed: string;
  evidence: string;
}

/** 单条合同的临时工作目录（每条合同独立一个库文件）。 */
export function contractDir(root: string, id: string): string {
  const dir = join(root, id.toLowerCase());
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function iso(): string {
  return new Date().toISOString();
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 运行一条合同：建独立目录 → 执行探针 → 探针自身异常降级为 ERROR（不吞、不伪造结论）。 */
export async function runProbe(
  id: string,
  root: string,
  body: (dir: string) => Promise<Omit<ProbeResult, 'id'>>,
): Promise<ProbeResult> {
  const dir = contractDir(root, id);
  try {
    return { id, ...(await body(dir)) };
  } catch (error) {
    return { id, status: 'ERROR', observed: `探针异常: ${errText(error)}`, evidence: '探针自身抛出意外异常，未得出合同结论' };
  }
}

/** 只读连接：仅用于核对（数行数、读 pragma、读状态行），绝不写库。 */
export function readOnlyDb(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true, allowExtension: false });
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 首行首列的数值（COUNT/PRAGMA）；行缺失返回 -1，让调用方判失败而不是误得 0。 */
export function numeric(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): number {
  const row: unknown = db.prepare(sql).get(...params);
  if (!isObject(row)) return -1;
  const first = Object.values(row)[0];
  return typeof first === 'number' ? first : Number(first);
}

export function userVersion(path: string): number {
  const db = readOnlyDb(path);
  try {
    return numeric(db, 'PRAGMA user_version');
  } finally {
    db.close();
  }
}

// ---------- 子进程门控（多进程合同的探针面） ----------
// 协议：子进程开库后向 stderr 写一行 READY，然后等 stdin 关闭（= 门开）再动手，
// 结束时向 stdout 打一行 JSON。父进程收集到全部 READY 后同时关门，保证同时起步。

export interface WorkerSpec {
  script: string;
  args: string[];
}

export interface WorkerOutcome {
  sent: boolean;
  value: unknown;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

export interface WorkerGroup {
  /** 等全部子进程 READY（超时 30s 视为就绪，靠 done 超时兜底）。 */
  ready(): Promise<void>;
  /** 同时放行所有子进程。 */
  gate(): Promise<void>;
  /** 等全部退出并解析 stdout 的 JSON；超时先 kill 再按超时回报。 */
  done(timeoutMs?: number): Promise<WorkerOutcome[]>;
  killAll(): void;
}

export function workerScript(name: string): string {
  return join(WORKER_DIR, name);
}

export async function startWorkers(specs: WorkerSpec[]): Promise<WorkerGroup> {
  const children = specs.map((spec) =>
    spawn(process.execPath, [TSX_CLI, spec.script, ...spec.args], {
      cwd: KNOWLEDGE_PKG_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }),
  );
  const readyPromise = Promise.all(children.map((child) => waitReady(child)));
  return {
    ready: () => readyPromise,
    async gate() {
      await readyPromise;
      for (const child of children) child.stdin?.end();
    },
    done(timeoutMs = 60000) {
      return Promise.all(children.map((child) => collect(child, timeoutMs)));
    },
    killAll() {
      for (const child of children) if (child.exitCode === null && !child.killed) child.kill();
    },
  };
}

/** gate + done 一次到位（不需要中途插步骤的合同用这个）。 */
export async function runWorkers(specs: WorkerSpec[], timeoutMs = 60000): Promise<WorkerOutcome[]> {
  const group = await startWorkers(specs);
  try {
    await group.gate();
    return await group.done(timeoutMs);
  } finally {
    group.killAll();
  }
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

function collect(child: ChildProcess, timeoutMs: number): Promise<WorkerOutcome> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout?.on('data', (chunk: unknown) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk: unknown) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.once('close', (code: number | null) => {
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
      resolve({ sent, value, stderr, exitCode: code, timedOut });
    });
  });
}

// ---------- 子进程 JSON 的运行时收窄（外部数据先检查再使用，不用 any/断言） ----------

export interface SimpleWorkerValue {
  ok: boolean;
  error?: string;
  waitMs?: number;
  version?: number;
}

export function readSimpleValue(value: unknown): SimpleWorkerValue | null {
  if (!isObject(value) || typeof value.ok !== 'boolean') return null;
  return {
    ok: value.ok,
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
    ...(typeof value.waitMs === 'number' ? { waitMs: value.waitMs } : {}),
    ...(typeof value.version === 'number' ? { version: value.version } : {}),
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
  if (!isObject(value) || typeof value.claimed !== 'boolean') return null;
  return {
    claimed: value.claimed,
    ...(typeof value.executorId === 'string' ? { executorId: value.executorId } : {}),
    ...(typeof value.taskId === 'string' ? { taskId: value.taskId } : {}),
    ...(typeof value.executionEpoch === 'number' ? { executionEpoch: value.executionEpoch } : {}),
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
  };
}

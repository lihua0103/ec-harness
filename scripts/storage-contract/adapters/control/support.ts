/** 控制面合同探针共享辅助（support）：临时库生命周期、只读核对、合成夹具、子进程启动。
 *
 *  约定（STG-02 B0）：写入只走 PlatformStore 的方法；只读核对（数行数、读状态列）用
 *  readOnly 连接。唯一例外 CTL-WR-01：测试代码用裸连接执行 BEGIN IMMEDIATE 探测引擎文件锁，
 *  不走业务表。临时库一律建在 os.tmpdir 的 mkdtemp 目录下，用完清理。 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlatformStore, type InputCommit, type RunRecord, type RunSnapshot } from '../../../../packages/platform-control/src/store.ts';

export type ContractStatus = 'PASS' | 'GAP' | 'ERROR';
/** 探针回执：observed 写实测现象（带关键数字/错误码），evidence 写观察手段。 */
export interface ContractResult {
  id: string;
  status: ContractStatus;
  observed: string;
  evidence: string;
}

// 适配器由包根（packages/platform-control）经 tsx 启动：仓库内目录从这里推导。
export const PACKAGE_ROOT = process.cwd();
export const REPO_ROOT = resolve(PACKAGE_ROOT, '..', '..');
const TSX_CLI = join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const WORKERS_DIR = resolve(REPO_ROOT, 'scripts', 'storage-contract', 'workers');

export const SHA = (seed: string): string => seed.padEnd(64, '0').slice(0, 64);
export const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** 建独立临时目录并返回；调用方负责在 finally 里 rmSafe。 */
export const tempRoot = (label: string): string => mkdtempSync(join(tmpdir(), `stg02ctl-${label}-`));
/** Windows 上 WAL -shm 可能短暂占用，带重试清理；残留不掩盖探针结论。 */
export const rmSafe = (root: string): void => {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* 尽力清理 */ }
};
export const dbPathIn = (root: string): string => join(root, 'control.sqlite');
export const openControlStore = (root: string): PlatformStore => new PlatformStore(dbPathIn(root));
export const openReadOnly = (root: string): DatabaseSync => new DatabaseSync(dbPathIn(root), { readOnly: true, allowExtension: false });

// node:sqlite 的行是无类型记录，这里按列名取值（与 store.ts 内部解码同一做法）。
type Row = Record<string, unknown>;
export const queryRow = (conn: DatabaseSync, sql: string, ...params: unknown[]): Row | undefined =>
  conn.prepare(sql).get(...params) as Row | undefined;
/** 只读查询多行（node:sqlite 的行按列名取值）。 */
export const queryAll = (conn: DatabaseSync, sql: string, ...params: unknown[]): Row[] =>
  conn.prepare(sql).all(...params) as Row[];
/** sql 必须把计数列命名为 n。缺行返回 -1，让调用方显式看到“没读到”。 */
export const countOf = (conn: DatabaseSync, sql: string, ...params: unknown[]): number =>
  Number(queryRow(conn, sql, ...params)?.n ?? -1);
/** sqlite_master 里是否存在某类对象（table/index/...）。 */
export const objectExists = (conn: DatabaseSync, type: string, name: string): boolean =>
  queryRow(conn, "SELECT 1 AS one FROM sqlite_master WHERE type=? AND name=?", type, name) !== undefined;
/** 上面谓词的反面，阶梯回滚探针里读起来更直白。 */
export const objectAbsent = (conn: DatabaseSync, type: string, name: string): boolean =>
  !objectExists(conn, type, name);
/** outbox 状态行快照（state/attempts/claimed_by/updated_at），重复完成与晚到回执探针共用。 */
export const readOutboxRow = (conn: DatabaseSync, messageId: string): Row | undefined =>
  queryRow(conn, 'SELECT state, attempts, claimed_by, updated_at FROM outbox_messages WHERE message_id=?', messageId);
/** 执行并捕获异常消息；未抛出返回 null（探针据此区分“被拒”与“被接受”）。 */
export const captureError = (action: () => void): string | null => {
  try {
    action();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

// ── 合成夹具（全部合成数据，不含真实业务内容）────────────────────────────────

const barrier = (): RunSnapshot['barrier'] => ({
  inputsSettled: false,
  descendantsDone: false,
  artifactsRegistered: false,
  cleanedUp: false,
});
/** 最小合法 Run 记录：仅 runInsert 需要的列；workId 缺省 null 避开 one-active-per-work 索引。 */
export const synthRun = (
  runId: string,
  options: { workId?: string; idempotencyKey?: string; state?: RunSnapshot['state'] } = {},
): RunRecord => ({
  runId,
  workId: options.workId ?? null,
  ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
  appId: 'syn-app',
  appVersion: '1.0.0',
  releaseDigest: SHA('d'),
  planDigest: SHA('p'),
  inputDigest: SHA('i'),
  input: { goal: 'synthetic storage-contract probe' },
  model: null,
  dispatchedThrough: null,
  result: null,
  snapshot: {
    runId,
    state: options.state ?? 'QUEUED',
    revision: 1,
    cancelRequested: false,
    fencingToken: 0,
    barrier: barrier(),
  },
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});
/** D2 封闭形态的知识个案事件体（knowledgeOutboxEnqueue 落库前会校验，不符即拒）。 */
export const kcapEvent = (eventId: string, runId: string) => ({
  eventId,
  contributor: 'platform-control',
  projectionVersion: 'l01-case/1',
  kind: 'run.failed',
  runId,
  pluginId: 'syn-kn',
  projectId: 'SYN-P',
});
export const ledgerEntry = (entryId: string, fingerprint: string) => ({
  entryId,
  kind: 'METHOD_APPLIED' as const,
  situationFingerprint: fingerprint,
  evidenceRefs: [{ source: 'syn', digest: SHA('e') }],
  outcome: 'APPLIED' as const,
});

/** 包一层：探针本体只报 PASS/GAP；意外异常记 ERROR，且不丢失合同 id。 */
export const runProbe = (id: string, probe: () => ContractResult): ContractResult => {
  try {
    return probe();
  } catch (error) {
    return {
      id,
      status: 'ERROR',
      observed: `探针异常: ${error instanceof Error ? error.message : String(error)}`,
      evidence: '探针抛出意外异常，结论不可用',
    };
  }
};
export const runProbeAsync = async (id: string, probe: () => Promise<ContractResult>): Promise<ContractResult> => {
  try {
    return await probe();
  } catch (error) {
    return {
      id,
      status: 'ERROR',
      observed: `探针异常: ${error instanceof Error ? error.message : String(error)}`,
      evidence: '探针抛出意外异常，结论不可用',
    };
  }
};

// ── 子进程（workers/control-*.ts）启动与收集 ─────────────────────────────────

interface WorkerHandle {
  child: ChildProcess;
  lines: string[];
  stderrText: string;
  exit: Promise<{ code: number | null }>;
}
/** 与适配器同方式启动子进程（包根 + tsx），逐行收集 stdout。失败时由调用方 killWorker。 */
export const launchWorker = (name: string, args: string[]): WorkerHandle => {
  const child = spawn(process.execPath, [TSX_CLI, join(WORKERS_DIR, name), ...args], {
    cwd: PACKAGE_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines: string[] = [];
  let stdoutBuffer = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString();
    for (;;) {
      const index = stdoutBuffer.indexOf('\n');
      if (index < 0) break;
      const line = stdoutBuffer.slice(0, index).trim();
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      if (line) lines.push(line);
    }
  });
  let stderrText = '';
  child.stderr?.on('data', (chunk: Buffer) => { stderrText += chunk.toString(); });
  const exit = new Promise<{ code: number | null }>((resolveExit) => {
    child.on('close', (code) => resolveExit({ code }));
  });
  return { child, lines, stderrText, exit };
};
export const killWorker = (handle: WorkerHandle): void => {
  try { handle.child.kill(); } catch { /* already gone */ }
};
/** 等子进程退出；超时先杀再抛，保证探针不会无限等待。 */
export const waitForExit = async (handle: WorkerHandle, timeoutMs: number, what: string): Promise<{ code: number | null }> => {
  let overdue = false;
  const timer = setTimeout(() => { overdue = true; killWorker(handle); }, timeoutMs);
  try {
    const outcome = await handle.exit;
    if (overdue) throw new Error(`${what} 超时被终止`);
    return outcome;
  } finally {
    clearTimeout(timer);
  }
};
/** 轮询等到子进程 stdout 出现包含给定片段的行，超时杀掉并抛错（带 stderr 末行便于诊断）。 */
const waitForLine = async (handle: WorkerHandle, fragment: string, timeoutMs: number, what: string): Promise<string> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = handle.lines.find((line) => line.includes(fragment));
    if (found !== undefined) return found;
    if (Date.now() > deadline) {
      const tail = handle.stderrText.trim().split('\n').at(-1)?.slice(0, 160) ?? '';
      killWorker(handle);
      throw new Error(`${what} 未在 ${timeoutMs}ms 内输出 ${fragment}${tail ? `；子进程 stderr 末行：${tail}` : ''}`);
    }
    await sleep(50);
  }
};
/** 从子进程 stdout 行里取第一条包含片段的 JSON（子进程约定恰好打一行结果）。 */
const parseJsonLine = (lines: string[], fragment: string): Row | undefined => {
  const line = lines.find((candidate) => candidate.includes(fragment));
  if (line === undefined) return undefined;
  try { return JSON.parse(line) as Row; } catch { return undefined; }
};

/** 并发类合同的公共流程：并行起 N 个子进程、限时收集全部退出。 */
export const runWorkersConcurrently = async (
  workerName: string,
  argSets: string[][],
  timeoutMs: number,
  what: string,
): Promise<{ handles: WorkerHandle[]; exits: Array<{ code: number | null }> }> => {
  const handles = argSets.map((args) => launchWorker(workerName, args));
  try {
    const exits = await Promise.all(handles.map((handle) => waitForExit(handle, timeoutMs, what)));
    return { handles, exits };
  } catch (error) {
    for (const handle of handles) killWorker(handle);
    throw error;
  }
};

export const workerLines = (handle: WorkerHandle): string[] => handle.lines;
/** 子进程 stderr 最后一行（截断），供失败诊断信息使用。 */
export const workerStderrTail = (handle: WorkerHandle): string =>
  handle.stderrText.trim().split('\n').at(-1)?.slice(0, 120) ?? '';
export { parseJsonLine, waitForLine };
export type { WorkerHandle };

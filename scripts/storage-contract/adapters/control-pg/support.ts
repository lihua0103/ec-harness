/** 控制面 PG 合同探针共享辅助（support）：独立测试库生命周期、同步连接、子进程启动。
 *
 *  约定（STG-02 B2）：每条合同一个独立测试库 ecctltest_<label>_<pid>_<n>；建库走
 *  「模板库」——先把 pg/control-schema.sql 应用到 ecctltest_template_<pid>_<随机段>，再按 TEMPLATE 克隆，
 *  避免每条合同重放 978 行 DDL。跑完统一 DROP（入口 finally 调 dropTestDbs）。
 *  PG 侧尚无 PgPlatformStore：探针经 PgConnection 执行与 store 方法同语义的 SQL，
 *  并在 evidence 里写明「库侧等价、store 层未实现」。
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgConnection, type PgRow } from '../../../../packages/platform-control/src/pg/pg-connection.ts';

export type ContractStatus = 'PASS' | 'GAP' | 'ERROR';
/** 探针回执：observed 写实测现象（带关键数字/错误码），evidence 写观察手段。 */
export interface ContractResult {
  id: string;
  status: ContractStatus;
  observed: string;
  evidence: string;
}

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..', '..', '..', '..');
export const PACKAGE_ROOT = join(REPO_ROOT, 'packages', 'platform-control');
const TSX_CLI = join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const SCHEMA_SQL = join(PACKAGE_ROOT, 'pg', 'control-schema.sql');
export const ADAPTER_ENTRY = resolve(HERE, '..', 'control-pg.ts');

/** 模板库名 = 前缀 + 进程号 + 随机段：每个适配器进程独占一个模板库，并行进程（含同机多会话
 *  同时跑本套件）不会互删对方的模板；此前固定名 ecctltest_template 被并行进程互删。 */
const templateDatabaseName = (prefix: string): string =>
  `${prefix}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const TEMPLATE_DB = templateDatabaseName('ecctltest_template');
const HOST = process.env.PGHOST ?? 'localhost';
const PORT = process.env.PGPORT ?? '5432';
const USER = process.env.PGUSER ?? 'postgres';
const PASSWORD = process.env.PGPASSWORD ?? '123456';
const CALL_TIMEOUT_MS = 120_000;

export const databaseUrl = (database: string): string =>
  `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;

export const SHA = (seed: string): string => seed.padEnd(64, '0').slice(0, 64);
export const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

export const openAdmin = (): PgConnection => new PgConnection(databaseUrl('postgres'), { callTimeoutMs: CALL_TIMEOUT_MS });
export const openDb = (database: string): PgConnection =>
  new PgConnection(databaseUrl(database), { callTimeoutMs: CALL_TIMEOUT_MS });

let templateReady = false;
const createdDatabases: string[] = [];

/** 建模板库并应用 pg/control-schema.sql（进程内只做一次）。 */
export const ensureTemplate = (): void => {
  if (templateReady) return;
  const admin = openAdmin();
  try {
    admin.exec(`DROP DATABASE IF EXISTS ${TEMPLATE_DB} WITH (FORCE)`);
    admin.exec(`CREATE DATABASE ${TEMPLATE_DB}`);
  } finally {
    admin.close();
  }
  const conn = openDb(TEMPLATE_DB);
  try {
    conn.exec(readFileSync(SCHEMA_SQL, 'utf8'));
  } finally {
    conn.close();
  }
  templateReady = true;
};

/** 克隆模板库得到本条合同的独立测试库，返回库名（跑完由 dropTestDbs 清理）。 */
export const createTestDb = (label: string): string => {
  ensureTemplate();
  const name = `ecctltest_${label}_${process.pid}_${createdDatabases.length}`.toLowerCase();
  const admin = openAdmin();
  try {
    admin.exec(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DB}`);
  } finally {
    admin.close();
  }
  createdDatabases.push(name);
  return name;
};

/** 删掉本次进程建过的全部测试库与模板库（连接必须先关）。 */
export const dropTestDbs = (): void => {
  if (createdDatabases.length === 0 && !templateReady) return;
  const admin = openAdmin();
  try {
    for (const name of createdDatabases.splice(0)) admin.exec(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    admin.exec(`DROP DATABASE IF EXISTS ${TEMPLATE_DB} WITH (FORCE)`);
  } finally {
    admin.close();
  }
  templateReady = false;
};

// ── 只读核对与夹具 ───────────────────────────────────────────────────────────

/** sql 必须把计数列命名为 n。缺行返回 -1，让调用方显式看到「没读到」。 */
export const countOf = (conn: PgConnection, sql: string, ...params: unknown[]): number =>
  Number(conn.prepare(sql).get(...params)?.n ?? -1);

export const queryRow = (conn: PgConnection, sql: string, ...params: unknown[]): PgRow | undefined =>
  conn.prepare(sql).get(...params);

export const queryAll = (conn: PgConnection, sql: string, ...params: unknown[]): PgRow[] =>
  conn.prepare(sql).all(...params);

/** 执行并捕获异常消息；未抛出返回 null（探针据此区分「被拒」与「被接受」）。 */
export const captureError = (action: () => void): string | null => {
  try {
    action();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

/** 与 store.runInsert 同列的 Run 插入；body 用最小合成 JSON（不带队形身份）。 */
export const insertRun = (
  conn: PgConnection,
  runId: string,
  options: { workId?: string | null; idempotencyKey?: string | null; state?: string } = {},
): void => {
  const at = '2026-01-01T00:00:00.000Z';
  conn
    .prepare(
      `INSERT INTO runs(run_id,work_id,idempotency_key,dispatched_through,result_body,app_id,app_version,release_digest,plan_digest,state,revision,input_digest,input_body,body,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      runId,
      options.workId ?? null,
      options.idempotencyKey ?? null,
      null,
      null,
      'syn-app',
      '1.0.0',
      SHA('d'),
      SHA('p'),
      options.state ?? 'QUEUED',
      1,
      SHA('i'),
      JSON.stringify({ goal: 'synthetic storage-contract probe' }),
      JSON.stringify({ runId }),
      at,
      at,
    );
};

/** 与 store.outboxEnqueue 同语义；返回 message_id。 */
export const enqueueOutbox = (conn: PgConnection, runId: string, at: string): string => {
  const messageId = `dispatch-${runId}`;
  conn
    .prepare(
      'INSERT INTO outbox_messages(message_id,run_id,kind,state,attempts,next_attempt_at,created_at,updated_at,recovery_epoch) VALUES(?,?,?,?,?,?,?,?,?)',
    )
    .run(messageId, runId, 'run.dispatch', 'PENDING', 0, at, at, at, 0);
  return messageId;
};

/** 与 store.outboxClaim 同语义（过期回收 + 原子认领），返回被本持有者认领的 message_id。 */
export const claimOutbox = (
  conn: PgConnection,
  owner: string,
  nowIso: string,
  limit: number,
  claimTtlMs: number,
): string[] =>
  conn.transaction(() => {
    conn
      .prepare(
        "UPDATE outbox_messages SET state='PENDING', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE state='CLAIMED' AND claim_expires_at IS NOT NULL AND claim_expires_at<=?",
      )
      .run(nowIso, nowIso);
    const due = conn
      .prepare("SELECT message_id FROM outbox_messages WHERE state='PENDING' AND next_attempt_at<=? ORDER BY next_attempt_at, created_at LIMIT ?")
      .all(nowIso, limit);
    const expires = new Date(Date.parse(nowIso) + claimTtlMs).toISOString();
    const claimed: string[] = [];
    for (const row of due) {
      const result = conn
        .prepare(
          "UPDATE outbox_messages SET state='CLAIMED', claimed_by=?, claim_expires_at=?, attempts=attempts+1, updated_at=? WHERE message_id=? AND state='PENDING'",
        )
        .run(owner, expires, nowIso, String(row.message_id));
      if (Number(result.changes) === 1) claimed.push(String(row.message_id));
    }
    return claimed;
  });

/** 与 store.dispatchClaimAcquire 同语义：过期清理 + 唯一持有者。 */
export const acquireDispatchClaim = (
  conn: PgConnection,
  runId: string,
  launchId: string,
  fencingToken: number,
  nowIso: string,
  ttlMs: number,
): boolean =>
  conn.transaction(() => {
    conn.prepare('DELETE FROM dispatch_claims WHERE run_id=? AND expires_at<=?').run(runId, nowIso);
    const result = conn
      .prepare('INSERT INTO dispatch_claims(run_id,launch_id,fencing_token,claimed_at,expires_at) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING')
      .run(runId, launchId, fencingToken, nowIso, new Date(Date.parse(nowIso) + ttlMs).toISOString());
    return Number(result.changes) === 1;
  });

/** 与 store.outboxComplete 同语义：按 message_id + 持有者条件更新，晚到/越权回执不改行。 */
export const completeOutbox = (conn: PgConnection, messageId: string, owner: string): void => {
  conn
    .prepare(
      "UPDATE outbox_messages SET state='DONE', claimed_by=NULL, claim_expires_at=NULL, updated_at=? WHERE message_id=? AND state='CLAIMED' AND claimed_by=?",
    )
    .run(new Date().toISOString(), messageId, owner);
};

// ── 探针包装 ─────────────────────────────────────────────────────────────────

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

// ── 子进程（并发类合同）──────────────────────────────────────────────────────

export interface PgWorkerHandle {
  child: ReturnType<typeof spawn>;
  lines: string[];
  stderrText: string;
  exit: Promise<{ code: number | null }>;
}

/** 以 --pg-worker 模式启动本适配器（同 tsx + 包根），逐行收集 stdout。 */
export const launchPgWorker = (kind: string, args: string[]): PgWorkerHandle => {
  const child = spawn(process.execPath, [TSX_CLI, ADAPTER_ENTRY, '--pg-worker', kind, ...args], {
    cwd: PACKAGE_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines: string[] = [];
  let buffer = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    for (;;) {
      const index = buffer.indexOf('\n');
      if (index < 0) break;
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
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

export const killPgWorker = (handle: PgWorkerHandle): void => {
  try { handle.child.kill(); } catch { /* already gone */ }
};

export const waitForExit = async (handle: PgWorkerHandle, timeoutMs: number, what: string): Promise<{ code: number | null }> => {
  let overdue = false;
  const timer = setTimeout(() => { overdue = true; killPgWorker(handle); }, timeoutMs);
  try {
    const outcome = await handle.exit;
    if (overdue) throw new Error(`${what} 超时被终止`);
    return outcome;
  } finally {
    clearTimeout(timer);
  }
};

/** 并行起 N 个子进程、限时收集全部退出。 */
export const runWorkersConcurrently = async (
  kind: string,
  argSets: string[][],
  timeoutMs: number,
  what: string,
): Promise<{ handles: PgWorkerHandle[]; exits: Array<{ code: number | null }> }> => {
  const handles = argSets.map((args) => launchPgWorker(kind, args));
  try {
    const exits = await Promise.all(handles.map((handle) => waitForExit(handle, timeoutMs, what)));
    return { handles, exits };
  } catch (error) {
    for (const handle of handles) killPgWorker(handle);
    throw error;
  }
};

/** 从子进程 stdout 行里取第一条包含片段的 JSON（子进程约定恰好打一行结果）。 */
export const parseJsonLine = (lines: string[], fragment: string): PgRow | undefined => {
  const line = lines.find((candidate) => candidate.includes(fragment));
  if (line === undefined) return undefined;
  try { return JSON.parse(line) as PgRow; } catch { return undefined; }
};

export const workerStderrTail = (handle: PgWorkerHandle): string =>
  handle.stderrText.trim().split('\n').at(-1)?.slice(0, 160) ?? '';

/** 子进程入口：--pg-worker <kind> <args...>；结果按约定打一行 JSON 到 stdout。 */
export const runWorkerMode = (kind: string, args: string[]): void => {
  const [database, ...rest] = args;
  if (!database) throw new Error(`pg worker ${kind} 缺库名`);
  if (kind === 'outbox-claim') {
    const [owner] = rest;
    const conn = openDb(database);
    try {
      const claimed = claimOutbox(conn, owner, new Date().toISOString(), 8, 60_000);
      console.log(JSON.stringify({ claimed }));
    } finally {
      conn.close();
    }
    return;
  }
  if (kind === 'dispatch-claim') {
    const [runId, launchId] = rest;
    const conn = openDb(database);
    try {
      const won = acquireDispatchClaim(conn, runId, launchId, 1, new Date().toISOString(), 60_000);
      console.log(JSON.stringify({ won }));
    } finally {
      conn.close();
    }
    return;
  }
  throw new Error(`unknown pg worker kind: ${kind}`);
};

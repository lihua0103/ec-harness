/** 并发类合同（PG）：多进程认领 outbox 互斥、多进程争抢派发认领恰一个成功。
 *
 *  子进程复用本适配器入口的 --pg-worker 模式（同 tsx + 包根），每个子进程一条独立 PG 连接。 */
import {
  countOf, createTestDb, enqueueOutbox, openDb, parseJsonLine, runProbeAsync,
  runWorkersConcurrently, workerStderrTail, type ContractResult,
} from './support.ts';

const WORKER_TIMEOUT_MS = 120_000;

/** CTL-CONC-01：4 进程同时 outboxClaim 8 条到期消息，每条恰被一个进程认领到。 */
const probeConcurrentOutboxClaim = async (): Promise<ContractResult> => {
  const db = createTestDb('conc01');
  const expected = new Set<string>();
  const creator = openDb(db);
  try {
    const now = new Date().toISOString();
    for (let index = 0; index < 8; index += 1) {
      const runId = `run-conc01-${index}`;
      expected.add(enqueueOutbox(creator, runId, now));
    }
  } finally {
    creator.close();
  }
  const owners = ['conc-a', 'conc-b', 'conc-c', 'conc-d'];
  const { exits, handles } = await runWorkersConcurrently(
    'outbox-claim',
    owners.map((owner) => [db, owner]),
    WORKER_TIMEOUT_MS,
    'CTL-CONC-01 子进程',
  );
  const claimedByOwner = owners.map((owner, index) => {
    const parsed = parseJsonLine(handles[index].lines, '"claimed"');
    return { owner, ids: Array.isArray(parsed?.claimed) ? (parsed?.claimed as string[]) : [] };
  });
  const claimedAll = claimedByOwner.flatMap((entry) => entry.ids);
  const duplicates = claimedAll.filter((messageId, index) => claimedAll.indexOf(messageId) !== index);
  const missing = [...expected].filter((messageId) => !claimedAll.includes(messageId));
  const crashed = exits.map((exit, index) => ({ exit, index })).find((entry) => entry.exit.code !== 0);
  const pass = !crashed && duplicates.length === 0 && missing.length === 0;
  const detail = claimedByOwner.map((entry) => `${entry.owner}=${entry.ids.length}条`).join(' ');
  const crashTail = crashed ? `；子进程 ${owners[crashed.index]} 非 0 退出（stderr: ${workerStderrTail(handles[crashed.index])}）` : '';
  return {
    id: 'CTL-CONC-01',
    status: pass ? 'PASS' : 'GAP',
    observed: pass
      ? `4 进程认领 8 条到期消息：${detail}，合计 ${claimedAll.length} 条，无重复、无遗漏。`
      : `4 进程认领结果 ${detail}：重复=${duplicates.length} 遗漏=${missing.length}${crashTail}。`,
    evidence: '父进程 enqueue 8 条 PENDING；4 个子进程（本入口 --pg-worker outbox-claim）各调一次与 store 同语义的 claim，父进程汇总比对。',
  };
};

/** CTL-CONC-02：4 进程同时争抢同一 run_id 的派发认领，恰有一个成功。 */
const probeConcurrentDispatchClaim = async (): Promise<ContractResult> => {
  const db = createTestDb('conc02');
  const runId = 'run-conc02';
  const launchIds = ['launch-conc02-a', 'launch-conc02-b', 'launch-conc02-c', 'launch-conc02-d'];
  const { exits, handles } = await runWorkersConcurrently(
    'dispatch-claim',
    launchIds.map((launchId) => [db, runId, launchId]),
    WORKER_TIMEOUT_MS,
    'CTL-CONC-02 子进程',
  );
  const winners = launchIds.filter(
    (_launchId, index) => parseJsonLine(handles[index].lines, '"won"')?.won === true,
  );
  const crashed = exits.map((exit, index) => ({ exit, index })).find((entry) => entry.exit.code !== 0);
  const conn = openDb(db);
  let claimRows = -1;
  try {
    claimRows = countOf(conn, 'SELECT COUNT(*) AS n FROM dispatch_claims WHERE run_id=?', runId);
  } finally {
    conn.close();
  }
  const pass = !crashed && winners.length === 1 && claimRows === 1;
  const crashTail = crashed ? `；子进程 ${launchIds[crashed.index]} 非 0 退出（stderr: ${workerStderrTail(handles[crashed.index])}）` : '';
  return {
    id: 'CTL-CONC-02',
    status: pass ? 'PASS' : 'GAP',
    observed: pass
      ? `4 进程同时争抢同一 Run 的派发认领：恰有 1 个成功（${winners[0]}），dispatch_claims 行数=${claimRows}。`
      : `4 进程争抢结果：成功者=${winners.length ? winners.join(',') : '无'}，dispatch_claims 行数=${claimRows}${crashTail}。`,
    evidence: '4 个子进程（本入口 --pg-worker dispatch-claim）各调一次与 store 同语义的 acquire（run_id 主键 + ON CONFLICT DO NOTHING）；父进程汇总 won 标志并数行。',
  };
};

/** 跑本类别全部合同。 */
export const runConcurrency = (): Promise<ContractResult>[] => [
  runProbeAsync('CTL-CONC-01', probeConcurrentOutboxClaim),
  runProbeAsync('CTL-CONC-02', probeConcurrentDispatchClaim),
];

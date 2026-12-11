/** 并发类合同（STG-02）：多进程认领 outbox 互斥、多进程争抢派发认领恰一个成功。 */
import {
  countOf, dbPathIn, openControlStore, openReadOnly, parseJsonLine, rmSafe, runProbeAsync,
  runWorkersConcurrently, tempRoot, workerLines, workerStderrTail, type ContractResult,
} from './support.ts';

const WORKER_TIMEOUT_MS = 90_000;

/** CTL-CONC-01：4 进程同时 outboxClaim 8 条到期消息，每条恰被一个进程认领到。 */
const probeConcurrentOutboxClaim = async (): Promise<ContractResult> => {
  const root = tempRoot('conc01');
  const expected = new Set<string>();
  try {
    const creator = openControlStore(root);
    try {
      const now = new Date().toISOString();
      for (let index = 0; index < 8; index += 1) {
        const runId = `run-conc01-${index}`;
        creator.outboxEnqueue(runId, now);
        expected.add(`dispatch-${runId}`);
      }
    } finally {
      creator.close();
    }
    const owners = ['conc-a', 'conc-b', 'conc-c', 'conc-d'];
    const { exits, handles } = await runWorkersConcurrently(
      'control-outbox-claim.ts',
      owners.map((owner) => [dbPathIn(root), owner]),
      WORKER_TIMEOUT_MS,
      'CTL-CONC-01 子进程',
    );
    const claimedByOwner = owners.map((owner, index) => {
      const parsed = parseJsonLine(workerLines(handles[index]), '"claimed"');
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
      evidence: '父库 outboxEnqueue 造 8 条 PENDING；4 个子进程（workers/control-outbox-claim.ts）各调一次 outboxClaim 并回传认领 id，父进程汇总比对。',
    };
  } finally {
    rmSafe(root);
  }
};

/** CTL-CONC-02：4 进程同时 dispatchClaimAcquire 同一 runId，恰有一个成功。 */
const probeConcurrentDispatchClaim = async (): Promise<ContractResult> => {
  const root = tempRoot('conc02');
  let ro: ReturnType<typeof openReadOnly> | undefined;
  try {
    const creator = openControlStore(root);
    creator.close(); // 只需建好 schema 与文件
    const runId = 'run-conc02';
    const launchIds = ['launch-conc02-a', 'launch-conc02-b', 'launch-conc02-c', 'launch-conc02-d'];
    const { exits, handles } = await runWorkersConcurrently(
      'control-dispatch-claim.ts',
      launchIds.map((launchId) => [dbPathIn(root), runId, launchId]),
      WORKER_TIMEOUT_MS,
      'CTL-CONC-02 子进程',
    );
    const winners = launchIds.filter(
      (_launchId, index) => parseJsonLine(workerLines(handles[index]), '"won"')?.won === true,
    );
    const crashed = exits.map((exit, index) => ({ exit, index })).find((entry) => entry.exit.code !== 0);
    ro = openReadOnly(root);
    const claimRows = countOf(ro, 'SELECT COUNT(*) AS n FROM dispatch_claims WHERE run_id=?', runId);
    const pass = !crashed && winners.length === 1 && claimRows === 1;
    const crashTail = crashed ? `；子进程 ${launchIds[crashed.index]} 非 0 退出（stderr: ${workerStderrTail(handles[crashed.index])}）` : '';
    return {
      id: 'CTL-CONC-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `4 进程同时争抢同一 Run 的派发认领：恰有 1 个成功（${winners[0]}），dispatch_claims 行数=${claimRows}。`
        : `4 进程争抢结果：成功者=${winners.length ? winners.join(',') : '无'}，dispatch_claims 行数=${claimRows}${crashTail}。`,
      evidence: '4 个子进程（workers/control-dispatch-claim.ts）各调一次 dispatchClaimAcquire（同 runId、不同 launchId）；父进程汇总 won 标志，只读连接数 dispatch_claims 行数。',
    };
  } finally {
    ro?.close();
    rmSafe(root);
  }
};

/** 跑本类别全部合同。 */
export const runConcurrency = (): Promise<ContractResult>[] => [
  runProbeAsync('CTL-CONC-01', probeConcurrentOutboxClaim),
  runProbeAsync('CTL-CONC-02', probeConcurrentDispatchClaim),
];

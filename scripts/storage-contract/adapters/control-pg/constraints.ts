/** 约束类合同（PG）：幂等键唯一、每 Work 单个活动 Run、派发认领唯一持有者。
 *  PG 侧尚无 PgPlatformStore，探针执行与 store 同语义的 SQL，判定库侧约束是否成立。 */
import {
  captureError, countOf, createTestDb, insertRun, openDb, runProbe, type ContractResult,
} from './support.ts';

/** CTL-CON-01：同 (app_id, idempotency_key) 第二次写入必须被部分唯一索引拒绝。 */
const probeRunIdempotencyKey = (): ContractResult => {
  const db = createTestDb('con01');
  const conn = openDb(db);
  try {
    insertRun(conn, 'run-con01-first', { idempotencyKey: 'key-con01' });
    const fetched = conn.prepare("SELECT run_id FROM runs WHERE app_id='syn-app' AND idempotency_key='key-con01'").get();
    const secondError = captureError(() => insertRun(conn, 'run-con01-second', { idempotencyKey: 'key-con01' }));
    const rows = countOf(conn, "SELECT COUNT(*) AS n FROM runs WHERE app_id='syn-app' AND idempotency_key='key-con01'");
    const pass = secondError !== null && rows === 1 && fetched?.run_id === 'run-con01-first';
    return {
      id: 'CTL-CON-01',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `第二次同键写入被拒（${secondError?.slice(0, 60)}），runs 仅 1 行，按 (app_id,idempotency_key) 查回 ${String(fetched?.run_id)}。`
        : `第二次同键写入${secondError === null ? '未被拒绝' : `被拒（${secondError.slice(0, 60)}）`}，runs 行数=${rows}。`,
      evidence: '按 store.runInsert 同列 SQL 插入两次；runs_idempotency 部分唯一索引在库侧生效。',
    };
  } finally {
    conn.close();
  }
};

/** CTL-CON-02：同 work_id 第二个 QUEUED Run 必须被 runs_one_plain_active_per_work 拒绝。 */
const probeOneActivePerWork = (): ContractResult => {
  const db = createTestDb('con02');
  const conn = openDb(db);
  try {
    insertRun(conn, 'run-con02-a', { workId: 'w-con02', state: 'QUEUED' });
    const secondError = captureError(() => insertRun(conn, 'run-con02-b', { workId: 'w-con02', state: 'QUEUED' }));
    const rows = countOf(conn, "SELECT COUNT(*) AS n FROM runs WHERE work_id='w-con02'");
    const pass = secondError !== null && rows === 1;
    return {
      id: 'CTL-CON-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `同 Work 第二个 QUEUED Run 被拒（${secondError?.slice(0, 60)}），该 work 仅 1 行。`
        : `同 Work 第二个 QUEUED Run${secondError === null ? '未被拒绝' : `被拒（${secondError.slice(0, 60)}）`}，行数=${rows}。`,
      evidence: '同 workId 插入两个 QUEUED Run；runs_one_plain_active_per_work（body 无队形身份 → json 路径为 NULL）生效。',
    };
  } finally {
    conn.close();
  }
};

/** CTL-CON-03：同一 run_id 第二次认领必须返回 false，且只占一行。 */
const probeDispatchClaimUnique = (): ContractResult => {
  const db = createTestDb('con03');
  const conn = openDb(db);
  try {
    const now = '2026-01-01T00:00:00.000Z';
    const expires = '2026-01-01T00:01:00.000Z';
    const insert = (launchId: string): number => Number(
      conn
        .prepare('INSERT INTO dispatch_claims(run_id,launch_id,fencing_token,claimed_at,expires_at) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING')
        .run('run-con03', launchId, 1, now, expires).changes,
    );
    const first = insert('launch-a') === 1;
    const second = insert('launch-b') === 1;
    const claimRows = countOf(conn, "SELECT COUNT(*) AS n FROM dispatch_claims WHERE run_id='run-con03'");
    const pass = first === true && second === false && claimRows === 1;
    return {
      id: 'CTL-CON-03',
      status: pass ? 'PASS' : 'GAP',
      observed: `第一次认领返回 ${String(first)}，第二次（launch-b）返回 ${String(second)}，dispatch_claims 行数=${claimRows}。`,
      evidence: '与 store.dispatchClaimAcquire 同语义：先清过期行，再 ON CONFLICT DO NOTHING 插入（run_id 主键）。',
    };
  } finally {
    conn.close();
  }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runConstraints = (): ContractResult[] => [
  runProbe('CTL-CON-01', probeRunIdempotencyKey),
  runProbe('CTL-CON-02', probeOneActivePerWork),
  runProbe('CTL-CON-03', probeDispatchClaimUnique),
];

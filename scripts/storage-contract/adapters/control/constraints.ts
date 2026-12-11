/** 约束类合同（STG-02）：幂等键唯一、每 Work 单个未结清 Run、派发认领唯一持有者。 */
import {
  captureError, countOf, openControlStore, openReadOnly, rmSafe, runProbe,
  synthRun, tempRoot, type ContractResult,
} from './support.ts';

/** CTL-CON-01：同 (appId, idempotencyKey) 第二次 runInsert 必须被拒，按键能查回第一行。 */
const probeRunIdempotencyKey = (): ContractResult => {
  const root = tempRoot('con01');
  const store = openControlStore(root);
  let ro: ReturnType<typeof openReadOnly> | undefined;
  try {
    store.runInsert(synthRun('run-con01-first', { idempotencyKey: 'key-con01' }));
    const fetched = store.runByIdempotencyKey('syn-app', 'key-con01');
    const secondError = captureError(() => store.runInsert(synthRun('run-con01-second', { idempotencyKey: 'key-con01' })));
    ro = openReadOnly(root);
    const rows = countOf(ro, "SELECT COUNT(*) AS n FROM runs WHERE app_id='syn-app' AND idempotency_key='key-con01'");
    const pass = secondError !== null && rows === 1 && fetched?.runId === 'run-con01-first';
    return {
      id: 'CTL-CON-01',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `第二次同键写入被拒（${secondError?.slice(0, 60)}），runs 仅 1 行，runByIdempotencyKey 查回第一行 ${String(fetched?.runId)}。`
        : `第二次同键写入${secondError === null ? '未被拒绝' : `被拒（${secondError.slice(0, 60)}）`}，runs 行数=${rows}，按键查回=${fetched?.runId ?? '无'}。`,
      evidence: '调用 runInsert 两次 + runByIdempotencyKey；只读连接数 runs 中该 (app_id,idempotency_key) 行数。',
    };
  } finally {
    ro?.close();
    store.close();
    rmSafe(root);
  }
};

/** CTL-CON-02：同 workId 的第二个 QUEUED Run 必须被库侧唯一索引拒绝（普通 Run 走
 *  runs_one_plain_active_per_work；带队形身份的按 Work + 队形实例 + 步骤限一个活动，走
 *  runs_one_active_per_formation_step，本探针的两个 Run 都不带队形身份）。 */
const probeOneActivePerWork = (): ContractResult => {
  const root = tempRoot('con02');
  const store = openControlStore(root);
  let ro: ReturnType<typeof openReadOnly> | undefined;
  try {
    store.runInsert(synthRun('run-con02-a', { workId: 'w-con02', state: 'QUEUED' }));
    const secondError = captureError(() => store.runInsert(synthRun('run-con02-b', { workId: 'w-con02', state: 'QUEUED' })));
    ro = openReadOnly(root);
    const rows = countOf(ro, "SELECT COUNT(*) AS n FROM runs WHERE work_id='w-con02'");
    const pass = secondError !== null && rows === 1;
    return {
      id: 'CTL-CON-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `同 Work 第二个 QUEUED Run 被拒（${secondError?.slice(0, 60)}），该 work 仅 1 行。`
        : `同 Work 第二个 QUEUED Run${secondError === null ? '未被拒绝' : `被拒（${secondError.slice(0, 60)}）`}，该 work 行数=${rows}。`,
      evidence: 'runInsert 两次（同 workId、不同 runId、均 QUEUED）；只读连接数 runs 中该 work_id 行数。',
    };
  } finally {
    ro?.close();
    store.close();
    rmSafe(root);
  }
};

/** CTL-CON-03：同一 runId 第二次 dispatchClaimAcquire 必须返回 false，且只占一行认领。 */
const probeDispatchClaimUnique = (): ContractResult => {
  const root = tempRoot('con03');
  const store = openControlStore(root);
  let ro: ReturnType<typeof openReadOnly> | undefined;
  try {
    const now = new Date().toISOString();
    const first = store.dispatchClaimAcquire('run-con03', 'launch-a', 1, now, 60_000);
    const second = store.dispatchClaimAcquire('run-con03', 'launch-b', 2, now, 60_000);
    ro = openReadOnly(root);
    const claimRows = countOf(ro, "SELECT COUNT(*) AS n FROM dispatch_claims WHERE run_id='run-con03'");
    const pass = first === true && second === false && claimRows === 1;
    return {
      id: 'CTL-CON-03',
      status: pass ? 'PASS' : 'GAP',
      observed: `第一次认领返回 ${String(first)}，第二次（launch-b）返回 ${String(second)}，dispatch_claims 行数=${claimRows}。`,
      evidence: 'dispatchClaimAcquire 两次（同 runId、不同 launchId）；只读连接数 dispatch_claims 中该 run_id 行数。',
    };
  } finally {
    ro?.close();
    store.close();
    rmSafe(root);
  }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runConstraints = (): ContractResult[] => [
  runProbe('CTL-CON-01', probeRunIdempotencyKey),
  runProbe('CTL-CON-02', probeOneActivePerWork),
  runProbe('CTL-CON-03', probeDispatchClaimUnique),
];

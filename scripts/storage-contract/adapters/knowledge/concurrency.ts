/** STG-02 并发类合同探针：KNW-CONC-01 多进程并发追加链、KNW-CONC-02 任务认领互斥+epoch 栅栏、KNW-CONC-03 指针 CAS。
 *  子进程脚本在 ../../workers/ 下，经 support.startWorkers 用 stdin 门同时放行。 */

import { join } from 'node:path';
import { KnowledgeStore, type KnowledgeReleaseRecord } from '../../../../packages/platform-knowledge/src/store.ts';
import {
  iso,
  readClaimValue,
  readSimpleValue,
  runProbe,
  runWorkers,
  sleep,
  workerScript,
  type ProbeResult,
  type WorkerOutcome,
} from './support.ts';

const CAS_TENANT = { orgId: 'acme', region: 'eu' };
const CAS_MANIFEST = 'f'.repeat(64);

function casRelease(releaseId: string): KnowledgeReleaseRecord {
  return {
    releaseId,
    pluginId: 'demo',
    orgId: CAS_TENANT.orgId,
    region: CAS_TENANT.region,
    audience: 'org:acme',
    entries: [{ knowledgeId: 'k.cas', revision: 1, contentDigest: 'c'.repeat(64) }],
    manifestDigest: CAS_MANIFEST,
    approver: 'user:probe',
    state: 'CURRENT',
    createdAt: iso(),
  };
}

/** KNW-CONC-01：4 进程各写 25 条 event() → 链长 100、链校验通过、prev_hash 无复用。 */
async function probeConcurrentAppend(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  new KnowledgeStore(dbPath).close();
  const specs = [0, 1, 2, 3].map((i) => ({
    script: workerScript('knowledge-audit-race-worker.ts'),
    args: [dbPath, `w${i}`, '25'],
  }));
  const outcomes = await runWorkers(specs, 90000);
  const failed = outcomes.filter((outcome) => !outcome.sent || outcome.timedOut || !simpleOk(outcome));
  const store = new KnowledgeStore(dbPath);
  try {
    const report = store.verifyAuditChain();
    const rows = store.auditExport();
    const reused = rows.length - new Set(rows.map((row) => row.prevHash)).size;
    const pass = outcomes.length === 4 && failed.length === 0 && report.chainValid && report.total === 100 && reused === 0;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `4 进程各写 25 条：链长=${report.total}（期望 100），chainValid=${report.chainValid}（问题码=[${report.problems.join(',')}]，断链=${report.breaks.length} 处），prev_hash 复用=${reused}，未正常完成的子进程=${failed.length}`,
      evidence: 'workers/knowledge-audit-race-worker.ts 经 stdin 门同时放行 + 重开 store 调 verifyAuditChain/auditExport 逐条核对',
    };
  } finally {
    store.close();
  }
}

function simpleOk(outcome: WorkerOutcome): boolean {
  const value = readSimpleValue(outcome.value);
  return value?.ok === true;
}

/** KNW-CONC-02：两个认领者恰一个拿到任务；租约过期被第三方重新认领后，旧 epoch 的完成/续租被拒。 */
async function probeTaskClaim(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  insertClaimTask(dbPath);
  const claims = await claimInParallel(dbPath);
  const winners = claims.filter((claim) => claim?.claimed === true);
  const losers = claims.filter((claim) => claim?.claimed === false);
  const winner = winners[0];
  if (!(winners.length === 1 && losers.length === 1) || !winner || !winner.taskId) {
    return {
      status: 'GAP',
      observed: `两个认领者的结果=[${claims.map((claim) => JSON.stringify(claim)).join(' | ')}]；认领互斥不成立（期望恰 1 个成功 1 个空手）`,
      evidence: 'workers/knowledge-task-claim-worker.ts 两进程同时 validationTaskClaim（租约 400ms）',
    };
  }
  await sleep(700);
  const store = new KnowledgeStore(dbPath);
  try {
    const fence = checkEpochFence(store, winner);
    const pass = fence.reclaimOk && fence.oldComplete === false && fence.oldLease === false && fence.newComplete === true;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `两进程同时认领：恰 1 个拿到（exec=${winner.executorId}，epoch=${winner.executionEpoch}），另 1 个空手；租约过期后 exec.c 重新认领=${fence.reclaimOk}（epoch=${String(fence.reclaimEpoch)}）；旧执行者 validationTaskComplete=${fence.oldComplete}、validationTaskUpdateLease=${fence.oldLease}（均被 execution_epoch 栅栏拒绝）；新执行者完成=${fence.newComplete}`,
      evidence: 'store.validationTaskClaim/Complete/UpdateLease 实测 + 子进程 stdout JSON（support.readClaimValue 收窄）',
    };
  } finally {
    store.close();
  }
}

/** 建一个立即可认领的 QUEUED 任务（仅此探针的队列种子）。 */
function insertClaimTask(dbPath: string): void {
  const queue = new KnowledgeStore(dbPath);
  try {
    const now = iso();
    queue.validationTaskInsert({
      taskId: 'task.claim',
      idempotencyKey: 'idem.claim',
      pluginId: 'demo',
      orgId: 'acme',
      region: 'eu',
      knowledgeId: 'k.claim',
      revision: 1,
      candidateDigest: 'd'.repeat(64),
      validatorId: 'validator:probe',
      state: 'QUEUED',
      attempt: 0,
      executionEpoch: 1,
      nextAttemptAt: new Date(Date.now() - 1000).toISOString(),
      createdAt: now,
      updatedAt: now,
    });
  } finally {
    queue.close();
  }
}

/** 两个子进程同时起跑认领，返回收窄后的认领结果。 */
async function claimInParallel(dbPath: string): Promise<Array<ReturnType<typeof readClaimValue>>> {
  const claimWorker = workerScript('knowledge-task-claim-worker.ts');
  const outcomes = await runWorkers(
    [
      { script: claimWorker, args: [dbPath, 'exec.a', '400'] },
      { script: claimWorker, args: [dbPath, 'exec.b', '400'] },
    ],
    60000,
  );
  return outcomes.map((outcome) => readClaimValue(outcome.value));
}

/** 租约过期后由第三方重新认领，再用旧执行者的凭据尝试完成/续租（应被 epoch 栅栏拒绝）。 */
function checkEpochFence(store: KnowledgeStore, winner: { taskId: string; executorId?: string; executionEpoch?: number }) {
  const oldExecutor = winner.executorId ?? '';
  const oldEpoch = winner.executionEpoch ?? -1;
  const reclaim = store.validationTaskClaim('exec.c', iso(), new Date(Date.now() + 60000).toISOString());
  const reclaimOk = reclaim !== undefined && reclaim.taskId === winner.taskId && reclaim.executionEpoch === oldEpoch + 1;
  const oldComplete = store.validationTaskComplete(winner.taskId, oldExecutor, oldEpoch, 'req.stale', 'COMPLETED', { probe: 'stale' }, iso());
  const oldLease = store.validationTaskUpdateLease(winner.taskId, oldExecutor, oldEpoch, iso(), iso());
  const newComplete =
    reclaim !== undefined && store.validationTaskComplete(reclaim.taskId, 'exec.c', reclaim.executionEpoch, 'req.fresh', 'COMPLETED', { probe: 'fresh' }, iso());
  return { reclaimOk, oldComplete, oldLease, newComplete, reclaimEpoch: reclaim?.executionEpoch };
}

/** KNW-CONC-03：两进程以同一 expectedVersion=1 切换指针 → 恰一个成功，另一个 RELEASE_VERSION_STALE。 */
async function probePointerCas(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  const setup = new KnowledgeStore(dbPath);
  try {
    setup.releaseInsert(casRelease('rel.cas.a'));
    setup.releaseInsert(casRelease('rel.cas.b'));
    setup.transaction(() => setup.releasePointerSwitch('demo', CAS_TENANT, 'rel.cas.a', CAS_MANIFEST, 0));
  } finally {
    setup.close();
  }
  const casWorker = workerScript('knowledge-release-cas-worker.ts');
  const releases = ['rel.cas.a', 'rel.cas.b'];
  const outcomes = await runWorkers(
    releases.map((releaseId) => ({ script: casWorker, args: [dbPath, releaseId] })),
    60000,
  );
  const values = outcomes.map((outcome) => readSimpleValue(outcome.value));
  const winners = values.filter((value) => value?.ok === true);
  const stale = values.filter((value) => value?.ok === false && (value.error ?? '').includes('RELEASE_VERSION_STALE'));
  const winnerIndex = values.findIndex((value) => value?.ok === true);
  const store = new KnowledgeStore(dbPath);
  try {
    const pointer = store.releasePointer('demo', CAS_TENANT);
    const exactlyOne = winners.length === 1 && stale.length === 1 && values.length === 2;
    const pointerOk = pointer !== undefined && winnerIndex >= 0 && pointer.releaseId === releases[winnerIndex] && pointer.version === 2;
    const pass = exactlyOne && pointerOk;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `两进程同 expectedVersion=1 切换：成功=${winners.length}，RELEASE_VERSION_STALE=${stale.length}（另一进程报错=[${values.map((value) => value?.error ?? '无').join(' | ')}]）；指针终值 releaseId=${String(pointer?.releaseId)} version=${String(pointer?.version)}（应指向赢家、version=2）`,
      evidence: 'workers/knowledge-release-cas-worker.ts 两进程事务内 releasePointerSwitch + store.releasePointer 读终值',
    };
  } finally {
    store.close();
  }
}

export async function runConcurrencyContracts(root: string): Promise<ProbeResult[]> {
  const results: ProbeResult[] = [];
  results.push(await runProbe('KNW-CONC-01', root, probeConcurrentAppend));
  results.push(await runProbe('KNW-CONC-02', root, probeTaskClaim));
  results.push(await runProbe('KNW-CONC-03', root, probePointerCas));
  return results;
}

/** STG-02 知识库 PG 并发类合同探针：KNW-CONC-01 多进程并发追加、KNW-CONC-02 任务认领互斥+epoch 栅栏、
 *  KNW-CONC-03 发布指针 CAS。
 *  子进程脚本在临时目录生成（不落仓库），每个子进程实例化自己的真实 PgKnowledgeStore（一条 pg 连接），
 *  经 stdin 门同时起跑；写入一律走 store 方法，探针父进程只做种子与只读核对。 */

import type { KnowledgeReleaseRecord } from '../../../../packages/platform-knowledge/src/learning.ts';
import {
  connectionString,
  iso,
  openStore,
  readClaimValue,
  readSimpleValue,
  runProbe,
  sleep,
  spawnStoreWorker,
  storeModuleUrl,
  type ProbeResult,
  type WorkerOutcome,
} from './support.ts';

const CAS_TENANT = { orgId: 'acme', region: 'eu' };
const CAS_MANIFEST = 'f'.repeat(64);
const DIGEST = 'd'.repeat(64);

/** 子进程公共骨架：import 真实 store → READY → 等门开 → 执行动作 → stdout 一行 JSON。
 *  prelude 在 READY 之后、等门之前执行（给需要接父进程起跑信号行的探针挂 stdin 监听）。 */
function workerSource(body: string, prelude = ''): string {
  return `import { PgKnowledgeStore } from '${storeModuleUrl()}';

const connectionString = process.env.EC_STORAGE_WORKER_URL;
if (!connectionString) throw new Error('STORAGE_WORKER_CONNECTION_REQUIRED');
const [startAtText, ...args] = process.argv.slice(2);
const startAt = Number(startAtText);

function waitGate(): Promise<void> {
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
  });
}

async function main(): Promise<void> {
  const store = new PgKnowledgeStore({ connectionString });
  try {
    process.stderr.write('READY\\n');
${prelude}
    await waitGate();
${body}
  } finally {
    store.close();
  }
}

void main();
`;
}

const APPEND_WORKER = workerSource(`    const prefix = args[0];
    const count = Number(args[1]);
    let written = 0;
    let firstError = '';
    for (let i = 0; i < count; i += 1) {
      try {
        store.event(prefix + '-' + i, 1, 'CONCURRENT_WRITE', { prefix, index: i });
        written += 1;
      } catch (error) {
        if (!firstError) firstError = error instanceof Error ? error.message : String(error);
      }
    }
    process.stdout.write(JSON.stringify({ ok: firstError === '', written, count, error: firstError || undefined }) + String.fromCharCode(10));`);

const CLAIM_WORKER = workerSource(`    const startMatch = /START (\\d+)/.exec(startText);
    const startMs = startMatch ? Number(startMatch[1]) : startAt;
    // 忙等到父进程下发的统一起跑时刻：两个子进程的认领窗口从同一毫秒开始，不随 tsx 启动抖动漂移。
    while (Date.now() < startMs) {
      // busy wait
    }
    const executorId = args[0];
    const leaseMs = Number(args[1]);
    const now = new Date().toISOString();
    const task = store.validationTaskClaim(executorId, now, new Date(Date.now() + leaseMs).toISOString());
    process.stdout.write(JSON.stringify({
      claimed: task !== undefined,
      executorId,
      taskId: task?.taskId,
      executionEpoch: task?.executionEpoch,
    }) + '\\n');`, `    let startText = '';
    process.stdin.on('data', (chunk) => { startText += String(chunk); });`);

const CAS_WORKER = workerSource(`    const releaseId = args[0];
    try {
      store.transaction(() => store.releasePointerSwitch('demo', { orgId: 'acme', region: 'eu' }, releaseId, '${CAS_MANIFEST}', 1));
      process.stdout.write(JSON.stringify({ ok: true, releaseId }) + '\\n');
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, releaseId, error: error instanceof Error ? error.message : String(error) }) + '\\n');
    }`);

/** 跑一组子进程：等全部 READY 后同时开门，收集结果。signalStart=true 时先向各子进程
 *  下发一行 `START <毫秒>` 统一起跑时刻（全部 READY 后才算，避开 tsx 启动耗时差异），再关门。 */
async function runWorkers(name: string, source: string, argSets: string[][], timeoutMs = 120000, signalStart = false): Promise<WorkerOutcome[]> {
  const connection = connectionString(name);
  const startAt = String(Date.now() + 1500);
  const handles = argSets.map((args) => spawnStoreWorker(`${name}-${args.join('-')}`, source, connection, [startAt, ...args]));
  try {
    await Promise.all(handles.map((handle) => handle.ready));
    if (signalStart) {
      const startAtMs = Date.now() + 300;
      for (const handle of handles) handle.send(`START ${startAtMs}`);
    }
    for (const handle of handles) handle.gate();
    return await Promise.all(handles.map((handle) => handle.done(timeoutMs)));
  } finally {
    for (const handle of handles) handle.kill();
  }
}

/** KNW-CONC-01：4 个 store 连接各写 25 条 event() → 链长 100、链校验通过、prev_hash 无复用。
 *  子进程用 store 默认装配（不覆盖 auditRetryLimit），默认配置下的实际表现就是要报的事实。 */
async function probeConcurrentAppend(db: string): Promise<Omit<ProbeResult, 'id'>> {
  openStore(db).close();
  const outcomes = await runWorkers(
    db,
    APPEND_WORKER,
    [0, 1, 2, 3].map((i) => [`w${i}`, '25']),
  );
  const failed = outcomes.filter((outcome) => !outcome.sent || outcome.timedOut || readSimpleValue(outcome.value)?.ok !== true);
  const failureText = failed
    .map((outcome) => readSimpleValue(outcome.value)?.error ?? (outcome.timedOut ? '子进程超时' : '子进程未回执'))
    .slice(0, 1)
    .join('');
  const writtenTotal = outcomes.reduce((sum, outcome) => sum + Number(readSimpleValue(outcome.value)?.written ?? 0), 0);
  const store = openStore(db);
  try {
    const report = store.verifyAuditChain();
    const exported = store.auditExport();
    const reused = exported.length - new Set(exported.map((row) => row.prevHash)).size;
    const pass = outcomes.length === 4 && failed.length === 0 && report.chainValid && report.total === 100 && reused === 0;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `4 个 store 连接各写 25 条 event()（store 默认装配）：链长=${report.total}（期望 100），chainValid=${report.chainValid}（问题码=[${report.problems.join(',')}]，断链=${report.breaks.length} 处），prev_hash 复用=${reused}，各进程实际写成功条数合计=${writtenTotal}，未正常完成的子进程=${failed.length}${failureText ? `（首条：${failureText}）` : ''}`,
      evidence: '临时目录生成的子进程各自实例化真实 PgKnowledgeStore（一条 pg 连接，默认装配），stdin 门同时放行后各写 25 次 store.event（FOR UPDATE 锁链头 + prev_hash 唯一索引冲突重试，默认上限 50 次：4 并发写者 × 25 事件实测需 50，默认 5 时链长 94/100）+ 父进程 store.verifyAuditChain/auditExport 逐条核对',
    };
  } finally {
    store.close();
  }
}

/** 建一个立即可认领的 QUEUED 任务（仅此探针的队列种子）。 */
function insertClaimTask(db: string): void {
  const queue = openStore(db);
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
      candidateDigest: DIGEST,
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

/** KNW-CONC-02：两个认领者恰一个拿到任务；租约过期被第三方重新认领后，旧 epoch 的完成/续租被拒。 */
async function probeTaskClaim(db: string): Promise<Omit<ProbeResult, 'id'>> {
  insertClaimTask(db);
  const outcomes = await runWorkers(db, CLAIM_WORKER, [
    ['exec.a', '5000'],
    ['exec.b', '5000'],
  ], 120000, true);
  const claims = outcomes.map((outcome) => readClaimValue(outcome.value));
  const winners = claims.filter((claim) => claim?.claimed === true);
  const losers = claims.filter((claim) => claim?.claimed === false);
  const winner = winners[0];
  if (!(winners.length === 1 && losers.length === 1) || !winner || !winner.taskId) {
    return {
      status: 'GAP',
      observed: `两个认领者的结果=[${claims.map((claim) => JSON.stringify(claim)).join(' | ')}]；认领互斥不成立（期望恰 1 个成功 1 个空手）`,
      evidence: '两个子进程各实例化真实 PgKnowledgeStore，在父进程下发的同一毫秒起跑时刻同时 validationTaskClaim（租约 5000ms）',
    };
  }
  await sleep(5500);
  const store = openStore(db);
  try {
    const oldExecutor = winner.executorId ?? '';
    const oldEpoch = winner.executionEpoch ?? -1;
    const reclaim = store.validationTaskClaim('exec.c', iso(), new Date(Date.now() + 60000).toISOString());
    const reclaimOk = reclaim !== undefined && reclaim.taskId === winner.taskId && reclaim.executionEpoch === oldEpoch + 1;
    const oldComplete = store.validationTaskComplete(winner.taskId, oldExecutor, oldEpoch, 'req.stale', 'COMPLETED', { probe: 'stale' }, iso());
    const oldLease = store.validationTaskUpdateLease(winner.taskId, oldExecutor, oldEpoch, iso(), iso());
    const newComplete =
      reclaim !== undefined &&
      store.validationTaskComplete(reclaim.taskId, 'exec.c', reclaim.executionEpoch, 'req.fresh', 'COMPLETED', { probe: 'fresh' }, iso());
    const pass = reclaimOk && oldComplete === false && oldLease === false && newComplete === true;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `两进程同时认领：恰 1 个拿到（exec=${oldExecutor}，epoch=${oldEpoch}），另 1 个空手；租约过期后 exec.c 重新认领=${reclaimOk}（epoch=${String(reclaim?.executionEpoch)}）；旧执行者 validationTaskComplete=${oldComplete}、validationTaskUpdateLease=${oldLease}（均被 execution_epoch 栅栏拒绝）；新执行者完成=${newComplete}`,
      evidence: '两个子进程各实例化真实 PgKnowledgeStore，在父进程下发的同一毫秒起跑时刻同时 store.validationTaskClaim（UPDATE ... WHERE task_id=(SELECT ...) RETURNING *，租约 5000ms）+ 父进程 store.validationTaskClaim/Complete/UpdateLease 实测 epoch 栅栏',
    };
  } finally {
    store.close();
  }
}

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

/** KNW-CONC-03：两进程以同一 expectedVersion=1 切换指针 → 恰一个成功，另一个 RELEASE_VERSION_STALE。 */
async function probePointerCas(db: string): Promise<Omit<ProbeResult, 'id'>> {
  const setup = openStore(db);
  const releases = ['rel.cas.a', 'rel.cas.b'];
  try {
    for (const releaseId of releases) setup.releaseInsert(casRelease(releaseId));
    setup.transaction(() => setup.releasePointerSwitch('demo', CAS_TENANT, 'rel.cas.a', CAS_MANIFEST, 0));
  } finally {
    setup.close();
  }
  const outcomes = await runWorkers(db, CAS_WORKER, releases.map((releaseId) => [releaseId]));
  const values = outcomes.map((outcome) => readSimpleValue(outcome.value));
  const winners = values.filter((value) => value?.ok === true);
  const stale = values.filter((value) => value?.ok === false && (value.error ?? '').includes('RELEASE_VERSION_STALE'));
  const winnerIndex = values.findIndex((value) => value?.ok === true);
  const store = openStore(db);
  try {
    const pointer = store.releasePointer('demo', CAS_TENANT);
    const exactlyOne = winners.length === 1 && stale.length === 1 && values.length === 2;
    const pointerOk = pointer !== undefined && winnerIndex >= 0 && pointer.releaseId === releases[winnerIndex] && pointer.version === 2;
    const pass = exactlyOne && pointerOk;
    return {
      status: pass ? 'PASS' : 'GAP',
      observed: `两进程同 expectedVersion=1 切换：成功=${winners.length}，RELEASE_VERSION_STALE=${stale.length}（另一进程报错=[${values.map((value) => value?.error ?? '无').join(' | ')}]）；指针终值 releaseId=${String(pointer?.releaseId)} version=${String(pointer?.version)}（应指向赢家、version=2）`,
      evidence: '两个子进程各实例化真实 PgKnowledgeStore 在 store.transaction 内 releasePointerSwitch(expectedVersion=1) + 父进程 store.releasePointer 读终值（CAS 由 UPDATE ... WHERE version=? 单语句保证）',
    };
  } finally {
    store.close();
  }
}

export const concurrencyProbes: Array<[string, (db: string) => Promise<Omit<ProbeResult, 'id'>>]> = [
  ['KNW-CONC-01', probeConcurrentAppend],
  ['KNW-CONC-02', probeTaskClaim],
  ['KNW-CONC-03', probePointerCas],
];

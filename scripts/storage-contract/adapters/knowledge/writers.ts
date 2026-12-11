/** STG-02 单一写者类合同探针（PLT-02、NFR-03）：
 *  KNW-WR-01 引擎文件锁互斥（甲用裸连接 BEGIN IMMEDIATE 持锁，以探测引擎文件锁本身；测试代码）；
 *  KNW-WR-02 写权交接记录——知识库无此机制，不执行探针，直接 GAP。 */

import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../../../../packages/platform-knowledge/src/store.ts';
import { readSimpleValue, runProbe, sleep, startWorkers, workerScript, type ProbeResult } from './support.ts';

const HOLD_MS = 1500;

/** KNW-WR-01：甲持裸 BEGIN IMMEDIATE 期间乙进程写库被阻塞；甲提交后乙成功，链不分叉。 */
async function probeSingleWriter(dir: string): Promise<Omit<ProbeResult, 'id'>> {
  const dbPath = join(dir, 'knowledge.sqlite');
  new KnowledgeStore(dbPath).close();
  const group = await startWorkers([{ script: workerScript('knowledge-writer-block-worker.ts'), args: [dbPath] }]);
  try {
    await group.ready();
    // 以下裸连接仅用于 KNW-WR-01：探测的就是 SQLite 引擎文件锁本身，不走 store 事务。
    const holder = new DatabaseSync(dbPath);
    holder.exec('BEGIN IMMEDIATE');
    await group.gate();
    const finished = group.done(30000);
    await sleep(HOLD_MS);
    holder.exec('COMMIT');
    holder.close();
    const outcomes = await finished;
    const outcome = outcomes[0];
    const value = readSimpleValue(outcome?.value);
    const store = new KnowledgeStore(dbPath);
    try {
      const report = store.verifyAuditChain();
      const blockedThenSucceeded = value?.ok === true && (value.waitMs ?? 0) >= 1000;
      const pass = blockedThenSucceeded && report.chainValid && report.total === 1;
      return {
        status: pass ? 'PASS' : 'GAP',
        observed: `甲以裸连接 BEGIN IMMEDIATE 持锁 ${HOLD_MS}ms 期间，乙进程 store.transaction 写入等待 ${(value?.waitMs ?? 0)}ms 后${value?.ok === true ? '成功' : `失败（${value?.error ?? '未知'}）`}；乙提交后链长=${report.total}（期望 1，甲的空事务不留行），chainValid=${report.chainValid}`,
        evidence: `workers/knowledge-writer-block-worker.ts 单进程在甲持锁后被放行；甲的锁由裸连接 BEGIN IMMEDIATE/COMMIT 持有（裸连接仅用于探测引擎文件锁本身，不经 store 事务；测试代码）；时序由 support.startWorkers 的 ready/gate 两阶段保证（乙开库完成→甲拿锁→乙才动手）`,
      };
    } finally {
      store.close();
    }
  } finally {
    group.killAll();
  }
}

/** KNW-WR-02：知识库当前没有写权交接记录机制（架构 §6.3：SQLite 下靠文件锁物理强制），B0 不改知识库表结构，故不执行探针，直接记 GAP。 */
async function probeWriterHandover(): Promise<Omit<ProbeResult, 'id'>> {
  return {
    status: 'GAP',
    observed: '未执行探针；知识库现状靠 SQLite 文件锁保证同一时刻只有一个写事务，没有写者更替的记录',
    evidence: 'packages/platform-knowledge/src/store.ts 构造函数与 transaction()，架构 §6.3「SQLite 下靠文件锁物理强制」',
  };
}

export async function runWriterContracts(root: string): Promise<ProbeResult[]> {
  return [await runProbe('KNW-WR-01', root, probeSingleWriter), await runProbe('KNW-WR-02', root, probeWriterHandover)];
}

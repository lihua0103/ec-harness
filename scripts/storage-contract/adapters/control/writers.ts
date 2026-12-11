/** 单一写者合同（PLT-02/NFR-03）：引擎文件锁互斥 + 写者租约的持有/接管/围栏/释放。
 *
 *  CTL-WR-01 是测试代码：甲乙两个子进程用裸连接执行 BEGIN IMMEDIATE 探测引擎文件锁（不走业务表）。
 *  CTL-WR-02..05 走 PlatformStore 的租约选项与 writer_lease/writer_handoffs 只读核对；
 *  持有者子进程见 workers/control-lease-holder.ts。本文件只做进程编排与判定。 */
import { DatabaseSync } from 'node:sqlite';
import { PlatformError } from '../../../../packages/platform-control/src/registry.ts';
import { PlatformStore } from '../../../../packages/platform-control/src/store.ts';
import {
  captureError, countOf, dbPathIn, killWorker, launchWorker, openReadOnly, parseJsonLine, queryAll,
  rmSafe, runProbe, runProbeAsync, sleep, tempRoot, waitForExit, waitForLine, workerLines,
  workerStderrTail, type ContractResult, type WorkerHandle,
} from './support.ts';

/** model_catalog 单行 upsert 夹具（WR-04 的最简写入路径，同 writer-lease 测试）。 */
const catalogRow = (catalogId: string) => ({
  catalogId,
  runtimeBundleDigest: 'd'.repeat(64),
  entries: [],
  catalogDigest: 'd'.repeat(64),
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});
/** 只读连接读 writer_handoffs 全行（按 sequence 升序）。 */
const handoffRows = (ro: DatabaseSync): Array<Record<string, unknown>> =>
  queryAll(ro, 'SELECT sequence, from_owner, to_owner, epoch, reason, at FROM writer_handoffs ORDER BY sequence');

/** CTL-WR-01：编排甲（持锁→等释放→提交）与乙（首试被拒→重试成功），按 stdout 事件判定。 */
const probeWriterExclusion = async (): Promise<ContractResult> => {
  const root = tempRoot('wr01');
  const creator = new PlatformStore(dbPathIn(root));
  creator.close(); // 只需建好 schema 与文件
  const holder = launchWorker('control-wr-holder.ts', [dbPathIn(root)]);
  let contenderHandle: WorkerHandle | null = null;
  try {
    await waitForLine(holder, '"locked"', 15_000, 'CTL-WR-01 甲进程持锁');
    contenderHandle = launchWorker('control-wr-contender.ts', [dbPathIn(root)]);
    const contender = contenderHandle; // 非空别名：后续等待/判定都用它
    const firstLine = await waitForLine(contender, '"first"', 15_000, 'CTL-WR-01 乙进程首次尝试');
    const first = JSON.parse(firstLine) as { blocked?: boolean; error?: string };
    // 乙首试已被拒/阻塞后，让甲提交，乙重试应能取得写事务。
    holder.child.stdin?.write(`${JSON.stringify({ cmd: 'release' })}\n`);
    const holderExit = await waitForExit(holder, 30_000, 'CTL-WR-01 甲进程提交');
    const contenderExit = await waitForExit(contender, 30_000, 'CTL-WR-01 乙进程重试');
    const acquired = parseJsonLine(workerLines(contender), '"acquired"');
    const pass = holderExit.code === 0 && contenderExit.code === 0 && first.blocked === true && acquired !== undefined;
    return {
      id: 'CTL-WR-01',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `甲持写事务期间乙 BEGIN IMMEDIATE 被拒（${String(first.error ?? 'SQLITE_BUSY').slice(0, 60)}）；甲提交后乙重试取得写事务并提交成功。`
        : `乙首次尝试 blocked=${String(first.blocked)}，甲退出码=${String(holderExit.code)}，乙退出码=${String(contenderExit.code)}，乙重试${acquired ? '成功' : '未成功'}；stderr 甲[${workerStderrTail(holder)}] 乙[${workerStderrTail(contender)}]。`,
      evidence: 'workers/control-wr-holder.ts（甲）与 control-wr-contender.ts（乙），均用裸连接 BEGIN IMMEDIATE 探测引擎文件锁（测试代码，不走业务表）；按子进程 stdout 的 locked/first/acquired 事件判定。',
    };
  } finally {
    if (contenderHandle) killQuietly(contenderHandle);
    killQuietly(holder);
    rmSafe(root);
  }
};

/** CTL-WR-02：子进程持租约期间，主进程第二个租约必须被拒（WRITER_LEASE_HELD）且交接记录不新增。 */
const probeLeaseSecondHolderRefused = async (): Promise<ContractResult> => {
  const root = tempRoot('wr02');
  const holder = launchWorker('control-lease-holder.ts', ['hold', dbPathIn(root)]);
  let ro: DatabaseSync | undefined;
  try {
    await waitForLine(holder, 'HELD', 15_000, 'CTL-WR-02 子进程持租约');
    let secondHolderCode = '';
    try {
      const second = new PlatformStore(dbPathIn(root), { writerLease: true });
      second.close();
    } catch (error) {
      secondHolderCode = error instanceof PlatformError ? error.code : `非 PlatformError：${String(error).slice(0, 60)}`;
    }
    ro = openReadOnly(root);
    const handoffs = handoffRows(ro).length;
    const pass = secondHolderCode === 'WRITER_LEASE_HELD' && handoffs === 1;
    return {
      id: 'CTL-WR-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `租约持有期间第二个持有者开库被拒（${secondHolderCode}），writer_handoffs 只有持有者自己的 1 条 acquired。`
        : `第二个持有者${secondHolderCode === '' ? '未被拒绝' : `结果=${secondHolderCode}`}，writer_handoffs 行数=${handoffs}（期望 1）。`,
      evidence: 'workers/control-lease-holder.ts 持租约；主进程 new PlatformStore(path,{writerLease:true}) 捕获 PlatformError；只读连接数 writer_handoffs。',
    };
  } finally {
    holder.child.stdin?.write('exit\n');
    await waitForExit(holder, 15_000, 'CTL-WR-02 子进程退出');
    ro?.close();
    killQuietly(holder);
    rmSafe(root);
  }
};

/** CTL-WR-03：持有者进程死亡后可接管——epoch 加 1，交接记录新增 owner_dead 且 from_owner 为死者。 */
const probeLeaseTakeoverAfterDeath = async (): Promise<ContractResult> => {
  const root = tempRoot('wr03');
  const holder = launchWorker('control-lease-holder.ts', ['hold', dbPathIn(root)]);
  let ro: DatabaseSync | undefined;
  try {
    await waitForLine(holder, 'HELD', 15_000, 'CTL-WR-03 子进程持租约');
    ro = openReadOnly(root);
    const deadOwner = String(queryAll(ro, 'SELECT owner FROM writer_lease WHERE lease_id=1')[0]?.owner ?? '');
    ro.close();
    ro = undefined;
    killWorker(holder); // 进程死亡（不发 release、不 close）
    await waitForExit(holder, 15_000, 'CTL-WR-03 死去持有者退出');
    const takeover = new PlatformStore(dbPathIn(root), { writerLease: true });
    ro = openReadOnly(root);
    try {
      const epoch = takeover.writerLeaseStatus()?.epoch ?? -1;
      const rows = handoffRows(ro);
      const pass = epoch === 2 && rows.length === 2
        && rows[1]?.reason === 'owner_dead' && rows[1]?.from_owner === deadOwner;
      return {
        id: 'CTL-WR-03',
        status: pass ? 'PASS' : 'GAP',
        observed: pass
          ? `持有者（${deadOwner}）被强杀后接管成功：epoch=2，writer_handoffs 第 2 条 reason=owner_dead 且 from_owner=${deadOwner}。`
          : `接管后 epoch=${String(epoch)}（期望 2），writer_handoffs 行数=${rows.length}，末条 reason=${String(rows[1]?.reason)} from_owner=${String(rows[1]?.from_owner)}（期望 owner_dead/${deadOwner}）。`,
        evidence: '子进程持租约被 SIGKILL；主进程带租约接管后读 writerLeaseStatus()，只读连接读 writer_lease.owner 与 writer_handoffs 全行。',
      };
    } finally {
      takeover.close();
    }
  } finally {
    ro?.close();
    killQuietly(holder);
    rmSafe(root);
  }
};

/** CTL-WR-04：租约过期的旧写者写入被拒（WRITER_LEASE_LOST），不落行。同进程两把手即可。 */
const probeLeaseFencesOldWriter = async (): Promise<ContractResult> => {
  const root = tempRoot('wr04');
  // 短租约、无心跳：600ms 后必过期，乙（默认配置）随即接管。
  const a = new PlatformStore(dbPathIn(root), { writerLease: { ttlMs: 200, heartbeatMs: 0 } });
  let ro: DatabaseSync | undefined;
  try {
    await sleep(600);
    const b = new PlatformStore(dbPathIn(root), { writerLease: true });
    try {
      const epoch = b.writerLeaseStatus()?.epoch ?? -1;
      let txnCode = '';
      try {
        a.transaction(() => { a.modelCatalogPut(catalogRow('catalog-wr04-txn')); });
      } catch (error) {
        txnCode = error instanceof PlatformError ? error.code : `非 PlatformError：${String(error).slice(0, 60)}`;
      }
      const directError = captureError(() => { a.modelCatalogPut(catalogRow('catalog-wr04-direct')); });
      ro = openReadOnly(root);
      const rows = countOf(ro, 'SELECT COUNT(*) AS n FROM model_catalog');
      const pass = epoch === 2 && txnCode === 'WRITER_LEASE_LOST'
        && directError !== null && directError.includes('WRITER_LEASE_LOST') && rows === 0;
      return {
        id: 'CTL-WR-04',
        status: pass ? 'PASS' : 'GAP',
        observed: pass
          ? `乙接管（epoch=2）后，旧写者甲事务内写入被拒（WRITER_LEASE_LOST）、直写也被引擎拒绝（${String(directError).slice(0, 40)}），model_catalog 行数=0。`
          : `epoch=${String(epoch)}，事务写入${txnCode === '' ? '未被拒' : `结果=${txnCode}`}，直写${directError === null ? '未被拒' : `错误=${directError.slice(0, 60)}`}，model_catalog 行数=${rows}。`,
        evidence: '甲以 {ttlMs:200,heartbeatMs:0} 开库并静置过期，乙默认配置接管；甲经 transaction 内 modelCatalogPut 与直写各写一次；只读连接数 model_catalog。',
      };
    } finally {
      b.close();
    }
  } finally {
    a.close();
    ro?.close();
    rmSafe(root);
  }
};

/** CTL-WR-05：正常 close 释放租约，下一持有者接管，交接记录末条 reason=released。 */
const probeLeaseReleasedOnClose = (): ContractResult => {
  const root = tempRoot('wr05');
  let ro: DatabaseSync | undefined;
  try {
    const a = new PlatformStore(dbPathIn(root), { writerLease: true });
    a.close();
    const b = new PlatformStore(dbPathIn(root), { writerLease: true });
    ro = openReadOnly(root);
    try {
      const rows = handoffRows(ro);
      const last = rows[rows.length - 1];
      const pass = last?.reason === 'released' && (b.writerLeaseStatus()?.epoch ?? -1) >= 2;
      return {
        id: 'CTL-WR-05',
        status: pass ? 'PASS' : 'GAP',
        observed: pass
          ? `甲 close 释放后乙接管（epoch=${String(b.writerLeaseStatus()?.epoch)}），writer_handoffs 末条 reason=released。`
          : `writer_handoffs 末条 reason=${String(last?.reason)}，乙 epoch=${String(b.writerLeaseStatus()?.epoch)}。`,
        evidence: '两把默认配置的租约先后开库；甲 close 后只读连接读 writer_handoffs 末行与 writerLeaseStatus()。',
      };
    } finally {
      b.close();
    }
  } finally {
    ro?.close();
    rmSafe(root);
  }
};

/** 杀掉仍在运行的子进程并关闭其 stdin，保证失败路径不留下悬挂进程。 */
const killQuietly = (handle: WorkerHandle): void => {
  killWorker(handle);
  try { handle.child.stdin?.end(); } catch { /* gone */ }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runWriters = (): Promise<ContractResult>[] => [
  runProbeAsync('CTL-WR-01', probeWriterExclusion),
  runProbeAsync('CTL-WR-02', probeLeaseSecondHolderRefused),
  runProbeAsync('CTL-WR-03', probeLeaseTakeoverAfterDeath),
  runProbeAsync('CTL-WR-04', probeLeaseFencesOldWriter),
  runProbe('CTL-WR-05', probeLeaseReleasedOnClose),
];

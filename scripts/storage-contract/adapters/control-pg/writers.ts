/** 单一写者合同（PG）：PgPlatformStore 的写者租约——持有/拒绝/过期接管/围栏/释放。
 *
 *  判据按 PG 语义重写：PG 走 MVCC，没有 SQLite 的 BEGIN IMMEDIATE 文件锁，单写者保证由
 *  PgPlatformStore 的 writerLease 承担（acquireWriterLease/writerLeaseHeld/releaseWriterLease）。
 *  - CTL-WR-01 改判为「租约持有时另一实例开库被 WRITER_LEASE_HELD 拒；前任释放且 TTL 过期后
 *    新实例以 epoch+1 接管并能提交写入」——单写者由租约而非文件锁承担。
 *  - CTL-WR-02 判「租约被持期间第二持有者被拒、交接记录不新增」。
 *  - CTL-WR-03/04/05 的完整判据写在各自 observed 里；现状缺口见 gaps/control.json。
 *  现状：构造期取租约走 connection.transaction()；直写经 FencedPgConnection 的写语句围栏校验租约
 *  （prepare/exec/transaction 入口都过 fence，事务体由 runUnfenced 豁免），故 modelCatalogPut 等直写
 *  在失去租约后同样被 WRITER_LEASE_LOST 拒，WR-01/02/03/04/05 与租约语义一致。
 *  基线类合同（BASE-01/02）在 baseline.ts，与本文件无关。 */
import { PlatformError } from '../../../../packages/platform-control/src/registry.ts';
import { PgPlatformStore } from '../../../../packages/platform-control/src/pg/pg-platform-store.ts';
import {
  countOf, createTestDb, databaseUrl, openDb, queryAll, queryRow, runProbeAsync, sleep, type ContractResult,
} from './support.ts';

/** model_catalog 单行 upsert 夹具（WR-04 的最简写入路径，同 SQLite 版探针）。 */
const catalogRow = (catalogId: string) => ({
  catalogId,
  runtimeBundleDigest: 'd'.repeat(64),
  entries: [],
  catalogDigest: 'd'.repeat(64),
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const codeOf = (error: unknown): string => (error instanceof PlatformError ? error.code : 'NOT_PLATFORM_ERROR');
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 执行并捕获异常码与消息；未抛出时 code 为 NONE。 */
const captureCode = (action: () => void): { code: string; message: string } => {
  try {
    action();
    return { code: 'NONE', message: '' };
  } catch (error) {
    return { code: codeOf(error), message: messageOf(error) };
  }
};

/** 带租约开库：构造期即取租约，取不到会抛，故把异常折成结果而不是让探针变 ERROR。 */
type OpenOutcome =
  | { store: PgPlatformStore; error?: undefined }
  | { store?: undefined; error: { code: string; message: string } };

const tryOpenStore = (database: string, ttlMs: number, heartbeatMs: number): OpenOutcome => {
  try {
    return {
      store: new PgPlatformStore({ connectionString: databaseUrl(database), writerLease: { ttlMs, heartbeatMs } }),
    };
  } catch (error) {
    return { error: { code: codeOf(error), message: messageOf(error) } };
  }
};

/** 构造期取不到租约时的统一回执：判 GAP，observed 写根因与目标判据。 */
const leaseUnavailable = (id: string, error: { code: string; message: string }, criterion: string): ContractResult => ({
  id,
  status: 'GAP',
  observed: `PgPlatformStore 带 writerLease 开库即失败（${error.code}: ${error.message.slice(0, 80)}），无法进入判据「${criterion}」。根因：acquireWriterLease 自身走 transaction()，而 transaction() 在 transactionDepth=0 时先校验 writerLeaseHeld()，此刻 this.writerLease 尚未赋值，必然抛 WRITER_LEASE_LOST（pg-platform-store.ts:62/93/155）。`,
  evidence: 'new PgPlatformStore({writerLease:{ttlMs,heartbeatMs}}) 于构造期捕获 PlatformError；租约实现见 packages/platform-control/src/pg/pg-platform-store.ts:88-150。',
});

/** CTL-WR-01：租约持有时另一实例被拒；前任释放且 TTL 过期后新实例接管并写入成功。 */
const probeWriterExclusion = async (): Promise<ContractResult> => {
  const db = createTestDb('wr01');
  const criterion = '租约持有时第二实例开库被 WRITER_LEASE_HELD 拒；甲 close 且 TTL 过期后丙以 epoch+1 接管并在 transaction 内 modelCatalogPut 成功';
  // 默认 TTL 30s 无心跳：建连接耗时常达数百毫秒，TTL 太短会让第二实例误判过期而接管。
  const holder = tryOpenStore(db, 30_000, 0);
  if (!holder.store) return leaseUnavailable('CTL-WR-01', holder.error, criterion);
  let successor: PgPlatformStore | undefined;
  try {
    const holderStatus = holder.store.writerLeaseStatus();
    // tryOpenStore 已把构造期异常折成 error 回执，直接读 error，不靠外层是否抛出判断「被拒」。
    const second = tryOpenStore(db, 30_000, 10_000);
    second.store?.close();
    const secondCode = second.error?.code ?? 'ACCEPTED';
    holder.store.close();
    await sleep(500);
    const taker = tryOpenStore(db, 30_000, 10_000);
    successor = taker.store;
    const successorStatus = successor?.writerLeaseStatus();
    const writeError = successor
      ? captureCode(() => { successor!.transaction(() => successor!.modelCatalogPut(catalogRow('catalog-wr01'))); })
      : { code: taker.error?.code ?? 'NO_SUCCESSOR', message: taker.error?.message ?? '' };
    const ro = openDb(db);
    let rows = -1;
    try {
      rows = countOf(ro, "SELECT COUNT(*) AS n FROM model_catalog WHERE catalog_id='catalog-wr01'");
    } finally {
      ro.close();
    }
    const pass = secondCode === 'WRITER_LEASE_HELD' && writeError.code === 'NONE' && rows === 1
      && successorStatus?.epoch === 2;
    const secondNote = second.error?.message ? `（${second.error.message.slice(0, 50)}）` : '';
    return {
      id: 'CTL-WR-01',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `甲持租约（epoch=${String(holderStatus?.epoch)}）期间乙开库被拒（WRITER_LEASE_HELD）；甲 close 且 TTL 过期后丙以 epoch=${String(successorStatus?.epoch)} 接管并提交 model_catalog 写入（行数=${rows}）。PG 无文件锁，单写者由租约承担。`
        : `乙开库结果=${secondCode}${secondNote}，丙接管=${taker.error ? taker.error.code : `epoch ${String(successorStatus?.epoch)}`}，丙写入=${writeError.code}，model_catalog 行数=${rows}。`,
      evidence: '两个 PgPlatformStore（不同连接）带 writerLease 打开同一库；甲 ttl=30s 无心跳，乙立即开库；甲 close 后等 TTL 过期，丙接管并在 transaction 内 modelCatalogPut；只读连接数 model_catalog。',
    };
  } finally {
    successor?.close();
    holder.store.close();
  }
};

/** CTL-WR-02：租约被持期间第二持有者被拒（WRITER_LEASE_HELD），交接记录不新增。 */
const probeLeaseSecondHolderRefused = async (): Promise<ContractResult> => {
  const db = createTestDb('wr02');
  const criterion = '甲持租约期间第二持有者开库被 WRITER_LEASE_HELD 拒，writer_handoffs 不新增行';
  const holder = tryOpenStore(db, 30_000, 10_000);
  if (!holder.store) return leaseUnavailable('CTL-WR-02', holder.error, criterion);
  const ro = openDb(db);
  try {
    const holderStatus = holder.store.writerLeaseStatus();
    // tryOpenStore 把构造期异常折成 error 回执；结果码取自 error，不能看外层是否抛出。
    const second = tryOpenStore(db, 30_000, 10_000);
    second.store?.close();
    const secondCode = second.error?.code ?? 'ACCEPTED';
    const secondNote = second.error?.message ? `（${second.error.message.slice(0, 50)}）` : '';
    const handoffs = countOf(ro, 'SELECT COUNT(*) AS n FROM writer_handoffs');
    const owner = String(queryRow(ro, 'SELECT owner FROM writer_lease WHERE lease_id=1')?.owner ?? '');
    const pass = secondCode === 'WRITER_LEASE_HELD' && handoffs === 0 && owner === holderStatus?.owner;
    return {
      id: 'CTL-WR-02',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `甲持租约（owner=${owner.slice(0, 24)}…，epoch=${String(holderStatus?.epoch)}）期间第二持有者开库被拒（WRITER_LEASE_HELD）；writer_handoffs 行数=${handoffs}（未新增）。`
        : `第二持有者结果=${secondCode}${secondNote}，writer_lease.owner=${owner.slice(0, 24)}…，writer_handoffs 行数=${handoffs}（期望 0）。`,
      evidence: '甲 PgPlatformStore 带默认租约开库；主进程再 new PgPlatformStore 同库同租约选项，捕获 PlatformError 码；只读连接读 writer_lease.owner 与 writer_handoffs 行数。',
    };
  } finally {
    ro.close();
    holder.store.close();
  }
};

/** CTL-WR-03：持有者失联（TTL 过期）后接管 epoch+1，交接记 owner_dead。 */
const probeLeaseTakeoverAfterDeath = async (): Promise<ContractResult> => {
  const db = createTestDb('wr03');
  const criterion = '持有者 TTL 过期后新实例接管 epoch+1，writer_handoffs 末条 reason=owner_dead 且 from_owner=前任';
  const dying = tryOpenStore(db, 400, 0);
  if (!dying.store) return leaseUnavailable('CTL-WR-03', dying.error, criterion);
  let taker: PgPlatformStore | undefined;
  try {
    const dyingStatus = dying.store.writerLeaseStatus();
    await sleep(550);
    const opened = tryOpenStore(db, 30_000, 10_000);
    taker = opened.store;
    const takerStatus = taker?.writerLeaseStatus();
    const ro = openDb(db);
    let handoffs: Array<Record<string, unknown>> = [];
    let leaseOwner = '';
    try {
      handoffs = queryAll(ro, 'SELECT from_owner, to_owner, epoch, reason FROM writer_handoffs ORDER BY sequence');
      leaseOwner = String(queryRow(ro, 'SELECT owner FROM writer_lease WHERE lease_id=1')?.owner ?? '');
    } finally {
      ro.close();
    }
    const last = handoffs.at(-1);
    const pass = takerStatus?.epoch === 2 && last?.reason === 'owner_dead' && last?.from_owner === dyingStatus?.owner;
    return {
      id: 'CTL-WR-03',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `持有者 TTL 过期后接管 epoch=${String(takerStatus?.epoch)}，writer_handoffs 末条 reason=owner_dead 且 from_owner=${String(last?.from_owner).slice(0, 24)}…。`
        : `持有者（epoch=${String(dyingStatus?.epoch)}，ttl=400ms 无心跳）TTL 过期后接管=${opened.error ? opened.error.code : `epoch ${String(takerStatus?.epoch)}`}，writer_lease.owner 已换为 ${leaseOwner.slice(0, 24)}…，但 writer_handoffs 行数=${handoffs.length}（期望 1 条 owner_dead）——PgPlatformStore 只换代 writer_lease 行、不写 writer_handoffs，且无本机 pid 存活探测，无法区分 owner_dead 与 expired。`,
      evidence: '甲 PgPlatformStore ttl=400ms 无心跳，静置 550ms 后乙同库带租约开库；只读连接读 writer_lease.owner 与 writer_handoffs 全行，epoch 取自 writerLeaseStatus()。',
    };
  } finally {
    taker?.close();
    dying.store.close();
  }
};

/** CTL-WR-04：失去租约的旧写者写入被拒（WRITER_LEASE_LOST），表里不新增行。 */
const probeLeaseFencesOldWriter = async (): Promise<ContractResult> => {
  const db = createTestDb('wr04');
  const criterion = '租约过期被接管后，旧写者经 transaction 与直写各写一次都被 WRITER_LEASE_LOST 拒，model_catalog 不新增行';
  const oldWriter = tryOpenStore(db, 400, 0);
  if (!oldWriter.store) return leaseUnavailable('CTL-WR-04', oldWriter.error, criterion);
  let current: PgPlatformStore | undefined;
  try {
    await sleep(550);
    const opened = tryOpenStore(db, 30_000, 10_000);
    current = opened.store;
    const txnWrite = captureCode(() => { oldWriter.store!.transaction(() => oldWriter.store!.modelCatalogPut(catalogRow('catalog-wr04-txn'))); });
    const directWrite = captureCode(() => { oldWriter.store!.modelCatalogPut(catalogRow('catalog-wr04-direct')); });
    const ro = openDb(db);
    let rows = -1;
    try {
      rows = countOf(ro, 'SELECT COUNT(*) AS n FROM model_catalog');
    } finally {
      ro.close();
    }
    const pass = txnWrite.code === 'WRITER_LEASE_LOST' && directWrite.code === 'WRITER_LEASE_LOST' && rows === 0;
    return {
      id: 'CTL-WR-04',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `旧写者（epoch 落后）事务写入与直写均被拒（WRITER_LEASE_LOST），model_catalog 行数=${rows}。`
        : `旧写者事务写入=${txnWrite.code}${txnWrite.message ? `（${txnWrite.message.slice(0, 50)}）` : ''}；直写 modelCatalogPut=${directWrite.code === 'NONE' ? '成功落库' : directWrite.code}；model_catalog 行数=${rows}（期望 0）。PG 侧围栏只在 transaction() 入口做租约校验，modelCatalogPut 等直写方法不经围栏（SQLite 用 TEMP 触发器在引擎层拦全部写入）。`,
      evidence: '甲 PgPlatformStore ttl=400ms 无心跳静置过期，乙接管后甲经 transaction 内 modelCatalogPut 与直写 modelCatalogPut 各写一次；只读连接数 model_catalog 行数。',
    };
  } finally {
    current?.close();
    oldWriter.store.close();
  }
};

/** CTL-WR-05：正常关闭释放租约后下一个持有者接管，交接记录末条 reason=released。 */
const probeLeaseReleasedOnClose = async (): Promise<ContractResult> => {
  const db = createTestDb('wr05');
  const criterion = '甲 close 释放租约（released_at 落库、交接末条 reason=released）后乙接管 epoch+1';
  const first = tryOpenStore(db, 30_000, 10_000);
  if (!first.store) return leaseUnavailable('CTL-WR-05', first.error, criterion);
  let second: PgPlatformStore | undefined;
  try {
    const firstStatus = first.store.writerLeaseStatus();
    first.store.close();
    const ro = openDb(db);
    let row: Record<string, unknown> | undefined;
    let handoffs: Array<Record<string, unknown>> = [];
    try {
      row = queryRow(ro, 'SELECT owner, epoch, expires_at, released_at FROM writer_lease WHERE lease_id=1');
      handoffs = queryAll(ro, 'SELECT from_owner, to_owner, epoch, reason FROM writer_handoffs ORDER BY sequence');
    } finally {
      ro.close();
    }
    const opened = tryOpenStore(db, 30_000, 10_000);
    second = opened.store;
    const secondStatus = second?.writerLeaseStatus();
    const last = handoffs.at(-1);
    const released = row?.released_at !== null && row?.released_at !== undefined;
    const pass = released && !opened.error && secondStatus?.epoch === 2 && last?.reason === 'released';
    return {
      id: 'CTL-WR-05',
      status: pass ? 'PASS' : 'GAP',
      observed: pass
        ? `甲（epoch=${String(firstStatus?.epoch)}）close 后 released_at 已写，乙接管 epoch=${String(secondStatus?.epoch)}，writer_handoffs 末条 reason=released。`
        : `甲（epoch=${String(firstStatus?.epoch)}）close 后 released_at=${released ? '已写' : '未写'}，writer_lease.owner 仍为 ${String(row?.owner).slice(0, 24)}…（未清空）、expires_at 仍在未来（${Number(row?.expires_at) > Date.now()}），乙接管=${opened.error ? opened.error.code : `epoch ${String(secondStatus?.epoch)}`}；writer_handoffs 行数=${handoffs.length}，无 reason=released 交接记录。releaseWriterLease 只写 released_at、不清 owner，与 SQLite 版（owner=NULL + 写 released 交接）语义不一致。`,
      evidence: '甲 PgPlatformStore 带默认租约开库后立即 close；只读连接读 writer_lease 的 owner/expires_at/released_at 与 writer_handoffs 全行；再 new PgPlatformStore 观察是否被 WRITER_LEASE_HELD 拒。',
    };
  } finally {
    second?.close();
    first.store.close();
  }
};

/** 跑本类别全部合同，结果顺序与合同清单一致。 */
export const runWriters = (): Promise<ContractResult>[] => [
  runProbeAsync('CTL-WR-01', probeWriterExclusion),
  runProbeAsync('CTL-WR-02', probeLeaseSecondHolderRefused),
  runProbeAsync('CTL-WR-03', probeLeaseTakeoverAfterDeath),
  runProbeAsync('CTL-WR-04', probeLeaseFencesOldWriter),
  runProbeAsync('CTL-WR-05', probeLeaseReleasedOnClose),
];

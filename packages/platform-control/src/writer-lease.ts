/** Opt-in single-writer lease over the control-plane store (PLT-02/NFR-03). SQLite keeps it off by
 *  default (writes stay guarded by SQLite's file lock, opt in via PlatformStore options); the PG
 *  deployment path (bootstrap/openControlStore via pgWriterLeaseEnabled) enables it by default
 *  because a PG database can be shared by several processes with no file lock to fall back on. When enabled,
 *  a second writer is refused while the lease is valid; takeover after expiry or owner death leaves
 *  a handoff record in writer_handoffs; a fenced old writer has every write rejected at the engine
 *  level by the TEMP triggers installed in src/writer-lease-schema.ts. */
import type { PgConnection } from './pg/pg-connection.js';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PlatformError } from './registry.js';
import { installWriterFence } from './writer-lease-schema.js';

export interface WriterLeaseOptions {
  /** Lease lifetime in milliseconds (default 30000). */
  ttlMs?: number;
  /** Heartbeat interval (default ttlMs / 3); 0 disables the heartbeat timer. */
  heartbeatMs?: number;
  /** Clock for expiry decisions and timestamps; injectable for tests. */
  now?: () => number;
}

export interface WriterLeaseHandle {
  owner: string;
  epoch: number;
  /** 当前库里的租约行是否仍属于本进程且 epoch 相同。只读。 */
  held(db: PgConnection): boolean;
  /** Heartbeat timer, exposed so store.close() can clear it. */
  timer?: NodeJS.Timeout;
  /** Tables that could not be fenced (only when a table name contains a double quote). */
  unfencedTables: string[];
}

interface LeaseRow {
  owner: string | null;
  epoch: number;
  expires_at: number;
}

interface OwnerIdentity {
  hostname: string;
  pid: number;
}

/** owner 串 `<hostname>|<pid>|<随机串>` → 主机名与 pid；解析不出返回 null。 */
function parseOwner(owner: string): OwnerIdentity | null {
  const parts = owner.split('|');
  const pid = Number(parts[1]);
  if (parts.length < 3 || !parts[0] || !Number.isInteger(pid) || pid <= 0) return null;
  return { hostname: parts[0], pid };
}

/** 对方进程是否还活着：本机才探测（process.kill(pid,0)，EPERM 算活着、ESRCH 算死了）；
 *  异机或解析不出按活着处理（宁可不接管，也不能误夺权）。 */
function isOwnerAlive(owner: string, localHostname: string): boolean {
  const parsed = parseOwner(owner);
  if (parsed === null || parsed.hostname !== localHostname) return true;
  try {
    process.kill(parsed.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 读 lease_id=1 的租约行；没有行返回 undefined。只读。 */
function readLeaseRow(db: PgConnection): LeaseRow | undefined {
  return db.prepare('SELECT owner, epoch, expires_at FROM writer_lease WHERE lease_id=1').get() as LeaseRow | undefined;
}

/** 接管/复用既有租约行：owner 换成自己、epoch+1、刷新三个时间、清 released_at，并写一条交接记录。
 *  调用方须已在事务内。reason：released=前任正常释放；expired=过期；owner_dead=进程已死。 */
function takeOverLease(db: PgConnection, previous: LeaseRow, owner: string, epoch: number, isoAt: string, expiresAt: number, reason: 'released' | 'expired' | 'owner_dead'): void {
  db.prepare('UPDATE writer_lease SET owner=?, epoch=?, acquired_at=?, heartbeat_at=?, expires_at=?, released_at=NULL WHERE lease_id=1')
    .run(owner, epoch, isoAt, isoAt, expiresAt);
  db.prepare('INSERT INTO writer_handoffs(from_owner, to_owner, epoch, reason, at) VALUES (?, ?, ?, ?, ?)')
    .run(previous.owner, owner, epoch, reason, isoAt);
}

/** 心跳定时器：每 heartbeatMs 续一次租（同一 owner+epoch 才生效）；改动行数不是 1 或出错即自停。
 *  定时器 unref，不阻止进程退出。副作用：周期性 BEGIN IMMEDIATE 写 writer_lease。 */
function startHeartbeat(db: PgConnection, handle: WriterLeaseHandle, ttlMs: number, heartbeatMs: number, now: () => number): NodeJS.Timeout {
  const timer = setInterval(() => {
    try {
      const stamp = now();
      db.exec('BEGIN IMMEDIATE');
      const changed = db
        .prepare('UPDATE writer_lease SET heartbeat_at=?, expires_at=? WHERE lease_id=1 AND owner=? AND epoch=?')
        .run(new Date(stamp).toISOString(), stamp + ttlMs, handle.owner, handle.epoch).changes;
      db.exec('COMMIT');
      if (Number(changed) !== 1) clearInterval(timer);
    } catch {
      try { db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
      clearInterval(timer);
    }
  }, heartbeatMs);
  timer.unref();
  return timer;
}

/** 取得写者租约：无行则插入（epoch=1，交接记录 acquired）；行 owner 为空、已过期或对方进程已死
 *  则接管（epoch+1，交接记录 released/expired/owner_dead）；对方仍持有时回滚并抛
 *  PlatformError('WRITER_LEASE_HELD')。副作用：writer_lease/writer_handoffs 写入、TEMP 围栏触发器、
 *  心跳定时器（heartbeatMs>0 时）。 */
export function acquireWriterLease(db: PgConnection, options: WriterLeaseOptions = {}): WriterLeaseHandle {
  const ttlMs = options.ttlMs ?? 30000;
  const heartbeatMs = options.heartbeatMs ?? Math.floor(ttlMs / 3);
  const now = options.now ?? Date.now;
  const localHostname = hostname();
  const owner = `${localHostname}|${process.pid}|${randomUUID().slice(0, 8)}`;
  const startedAt = now();
  const isoAt = new Date(startedAt).toISOString();
  db.exec('BEGIN IMMEDIATE');
  let epoch: number;
  try {
    const row = readLeaseRow(db);
    if (!row) {
      epoch = 1;
      db.prepare('INSERT INTO writer_lease(lease_id, owner, epoch, acquired_at, heartbeat_at, expires_at) VALUES (1, ?, ?, ?, ?, ?)')
        .run(owner, epoch, isoAt, isoAt, startedAt + ttlMs);
      db.prepare("INSERT INTO writer_handoffs(from_owner, to_owner, epoch, reason, at) VALUES (NULL, ?, ?, 'acquired', ?)")
        .run(owner, epoch, isoAt);
    } else if (row.owner === null) {
      epoch = row.epoch + 1;
      takeOverLease(db, row, owner, epoch, isoAt, startedAt + ttlMs, 'released');
    } else {
      const alive = isOwnerAlive(row.owner, localHostname);
      if (row.expires_at > startedAt && alive) {
        db.exec('ROLLBACK');
        throw new PlatformError('WRITER_LEASE_HELD', `${row.owner} 持有写权，到期时间 ${row.expires_at}`);
      }
      epoch = row.epoch + 1;
      takeOverLease(db, row, owner, epoch, isoAt, startedAt + ttlMs, alive ? 'expired' : 'owner_dead');
    }
    db.exec('COMMIT');
  } catch (error) {
    if (error instanceof PlatformError) throw error; // already rolled its transaction back above
    try { db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
    throw error;
  }

  const handle: WriterLeaseHandle = {
    owner,
    epoch,
    unfencedTables: [],
    held: (target: PgConnection): boolean => {
      const current = readLeaseRow(target);
      return current !== undefined && current.owner === owner && Number(current.epoch) === epoch;
    },
  };
  installWriterFence(db, epoch, handle.unfencedTables);
  if (heartbeatMs > 0) handle.timer = startHeartbeat(db, handle, ttlMs, heartbeatMs, now);
  return handle;
}

/** 释放租约：行 owner 与 epoch 都匹配本 handle 才置空 owner、写 released_at，并记一条
 *  released 交接（to_owner 是自己）；不匹配则不动任何行。副作用：清心跳定时器、写库。 */
export function releaseWriterLease(db: PgConnection, lease: WriterLeaseHandle): void {
  if (lease.timer) clearInterval(lease.timer);
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = readLeaseRow(db);
    if (row !== undefined && row.owner === lease.owner && Number(row.epoch) === lease.epoch) {
      const at = new Date().toISOString();
      db.prepare('UPDATE writer_lease SET owner=NULL, released_at=? WHERE lease_id=1').run(at);
      db.prepare("INSERT INTO writer_handoffs(from_owner, to_owner, epoch, reason, at) VALUES (?, ?, ?, 'released', ?)")
        .run(lease.owner, lease.owner, lease.epoch, at);
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* nothing to roll back */ }
    throw error;
  }
}

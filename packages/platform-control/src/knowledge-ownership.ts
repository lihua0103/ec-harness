/** STG-10：知识库权威副本的归属收口。
 *
 *  同一知识库文件/库只允许一个进程持有写权。归属登记放在知识库旁的 sidecar（`<库>.owner`），
 *  控制面因此不需要写知识库本身。启动时发现另一个仍存活的 owner 就拒绝并抛
 *  `KNOWLEDGE_STORE_OWNERSHIP_CONFLICT`，不静默并行写；对方进程已死或心跳过期才允许接管。
 *  恢复流程不得绕过本收口：恢复前的归属检查与 `recovery/guarded-restore` 的同一守卫串联使用。 */
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';

export interface KnowledgeStoreOwnership {
  storeId: string;
  owner: string;
  heartbeatAt: string;
}

const OWNERSHIP_TTL_MS = 60_000;

export interface OwnershipClaimInput {
  /** 知识库文件路径（或库标识）；sidecar 路径为 `<storePath>.owner`。 */
  storePath: string;
  owner: string;
  now: string;
  /** 对方 owner 是否仍存活；缺省按存活处理（宁可不接管，也不能误夺权）。 */
  isOwnerAlive?: (owner: string) => boolean;
  ttlMs?: number;
}

/** 解析 `<host>|<pid>|...` 的 pid；解析不出按存活处理。 */
export function ownerPid(owner: string): number | null {
  const parts = owner.split('|');
  const pid = Number(parts[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** 默认存活判定：本机 pid 存在即活着（EPERM 也算活着）；异机/解析不出按活着处理。 */
export function defaultOwnerAlive(owner: string): boolean {
  const pid = ownerPid(owner);
  if (pid === null) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const readOwner = (lockPath: string): { owner?: unknown; heartbeatAt?: unknown } | undefined => {
  try {
    return JSON.parse(readFileSync(lockPath, 'utf8')) as { owner?: unknown; heartbeatAt?: unknown };
  } catch {
    return undefined;
  }
};

/** 取得知识库写权：独占创建 sidecar；已存在时仅当同一 owner、对方已死或心跳过期才接管。
 *  对方仍存活且心跳未过期时抛 KNOWLEDGE_STORE_OWNERSHIP_CONFLICT（零写入）。 */
export function claimKnowledgeStoreOwnership(input: OwnershipClaimInput): KnowledgeStoreOwnership {
  if (typeof input.storePath !== 'string' || input.storePath.trim() === '') {
    throw new Error('KNOWLEDGE_STORE_OWNERSHIP_INVALID');
  }
  if (typeof input.owner !== 'string' || input.owner.trim() === '') {
    throw new Error('KNOWLEDGE_STORE_OWNERSHIP_INVALID');
  }
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new Error('KNOWLEDGE_STORE_OWNERSHIP_INVALID');
  const ttl = input.ttlMs ?? OWNERSHIP_TTL_MS;
  const lockPath = `${input.storePath}.owner`;
  const payload = JSON.stringify({ owner: input.owner, heartbeatAt: input.now });
  try {
    const fd = openSync(lockPath, 'wx');
    try { writeSync(fd, payload); } finally { closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const current = readOwner(lockPath);
    const previous = current === undefined ? '' : String(current.owner ?? '');
    const heartbeatMs = current === undefined ? Number.NaN : Date.parse(String(current.heartbeatAt ?? ''));
    const fresh = Number.isFinite(heartbeatMs) && heartbeatMs + ttl > nowMs;
    const alive = input.isOwnerAlive?.(previous) ?? defaultOwnerAlive(previous);
    if (previous !== input.owner && fresh && alive) {
      throw new Error(`KNOWLEDGE_STORE_OWNERSHIP_CONFLICT:${previous}`);
    }
    writeFileSync(lockPath, payload);
  }
  return { storeId: input.storePath, owner: input.owner, heartbeatAt: input.now };
}

/** 读归属登记；未登记返回 undefined。只读。 */
export function knowledgeStoreOwner(storePath: string): KnowledgeStoreOwnership | undefined {
  const current = readOwner(`${storePath}.owner`);
  if (current === undefined) return undefined;
  return { storeId: storePath, owner: String(current.owner ?? ''), heartbeatAt: String(current.heartbeatAt ?? '') };
}

/** 释放写权：仅当 owner 匹配时删除 sidecar，避免误删新 owner。 */
export function releaseKnowledgeStoreOwnership(storePath: string, owner: string): void {
  const current = readOwner(`${storePath}.owner`);
  if (current !== undefined && String(current.owner ?? '') === owner) {
    try { unlinkSync(`${storePath}.owner`); } catch { /* best effort */ }
  }
}

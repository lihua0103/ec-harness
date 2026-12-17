'use strict';
// 主机级统一锁（W1 wrapper 前置）：隔离 PG 每轮启动前必须持有基目录下的固定名锁文件 wx。
// 原则：锁被占用（他人持有 / 崩溃残留）或内容被篡改时绝不抢锁、绝不扫描清理任何历史目录；
// 只有持有者本人复核「文件身份 + token 一致」且「本轮 run 目录已消失」，才允许解锁（删锁文件）；
// 文件身份靠同目录锚硬链接 wx.held 三侧同体比对（引用号复用/创建时间隧道/ino 精度丢失都骗不过）；
// 对超过保留期的陈旧残留锁，仅当五条安全条件全满足（见 tryReclaimStaleLock）才自动回收删锁，绝不按 pid 存活判断。
// 全同步实现；锁内容为随机 token + pid + runId，不含任何敏感信息。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LOCK_FILE_NAME = 'wx';
const HELD_LINK_SUFFIX = '.held'; // 锚硬链接保留名：给锁文件多钉一个名字，释放前复核「路径文件仍是原文件」
const LOCK_OWNER = 'scripts/lib/pg-host-lease.cjs';
const RUN_ID_PATTERN = /^[0-9a-f]{12}$/;
const RUN_DIR_NAME_PATTERN = /^run-([0-9a-f]{12})$/; // 与 isolated-pg 的 RUN_DIR_PATTERN 一致
const RUN_DIR_PREFIX = 'run-';
const UNLINK_RETRIES = 5;
const UNLINK_RETRY_DELAY_MS = 50;
/** 陈旧主机锁保留期：落锁超过该时长且归属可验证、run 目录已消失，才允许自动回收（对齐 isolated-pg）。 */
const STALE_LOCK_RETENTION_MS = 24 * 60 * 60_000;

/** runId 守卫：只认 12 位小写 hex（与 isolated-pg 的 randomHex(12)/RUN_DIR_PATTERN 一致）。 */
function assertValidRunId(runId) {
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
    throw new Error(`非法 runId：${String(runId)}（须为 12 位小写 hex）`);
  }
  return runId;
}

/** 基目录守卫：必须真实存在、是目录、且不是符号链接/junction（不在链接路径上落锁）。 */
function assertRealBaseDir(baseDir) {
  const resolved = path.resolve(String(baseDir));
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    throw new Error(`基目录不存在或不可访问：${resolved}`);
  }
  if (stat.isSymbolicLink()) throw new Error(`基目录是符号链接，拒绝落锁：${resolved}`);
  if (!stat.isDirectory()) throw new Error(`基目录不是目录，拒绝落锁：${resolved}`);
  return resolved;
}

/** 锁文件路径：固定名 wx，直接落在基目录下（每盘每基目录一把）。 */
function lockFilePathFor(baseDir) {
  return path.join(baseDir, LOCK_FILE_NAME);
}

/** 本轮 run 目录（run-<runId>）：解锁前必须确认它已消失（isolated-pg 确认停止并删净后才会消失）。 */
function runDirFor(baseDir, runId) {
  return path.join(baseDir, `${RUN_DIR_PREFIX}${runId}`);
}

/** 锁内容：随机 token + pid + runId；token 是解锁复核的唯一凭据。 */
function buildLockPayload(runId) {
  return {
    owner: LOCK_OWNER,
    token: crypto.randomBytes(16).toString('hex'),
    pid: process.pid,
    runId,
    createdAt: new Date().toISOString(),
  };
}

/** 宽松读取锁内容：缺失/损坏一律返回 null，由调用方按篡改处理，绝不在读取侧做部分信任。 */
function readLockPayload(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    return null;
  }
}

/** 身份复核：路径上的锁文件是否仍是落锁时的同一个文件。返回 'ok' | 'gone' | 'replaced'。
 *  不能只比 dev/ino：Windows 上 ino 超过 Number.MAX_SAFE_INTEGER 后双精度取整会把引用号相邻的
 *  不同文件判成同号；NTFS 还会复用文件引用号、删后同名重建会隧道继承创建时间，bigint/创建时间也可能撞车。
 *  所以有锚链接（heldPath，NTFS/ReFS 支持）时要求「句柄、锚链接、路径」三侧同体——新文件永远拿不到
 *  仍存活对象的引用号（句柄和锚链接钉着它）；不支持硬链接的卷退化为 bigint dev/ino 比对。 */
function checkLockIdentity(fd, lockPath, heldPath) {
  let handleStat;
  try {
    handleStat = fs.fstatSync(fd, { bigint: true });
  } catch {
    return 'gone'; // 句柄已失效：按锁已不在处理（不删任何路径上的文件）
  }
  let pathStat;
  try {
    pathStat = fs.statSync(lockPath, { bigint: true });
  } catch (error) {
    return error.code === 'ENOENT' ? 'gone' : 'replaced'; // 其它读取失败一律从严按被替换处理
  }
  const sameAsPath = (other) => other.dev === pathStat.dev && other.ino === pathStat.ino;
  if (!heldPath) return sameAsPath(handleStat) ? 'ok' : 'replaced';
  let anchorStat;
  try {
    anchorStat = fs.statSync(heldPath, { bigint: true });
  } catch {
    return 'replaced'; // 锚链接丢失/拒访问：从严按被替换处理（宁可不解锁）
  }
  return sameAsPath(handleStat) && sameAsPath(anchorStat) ? 'ok' : 'replaced';
}

/** run 目录是否确认消失：只接受 lstat 的 ENOENT；悬空链接、拒访问等一律按仍在处理（宁可不解锁）。 */
function isRunDirGone(runDir) {
  try {
    fs.lstatSync(runDir);
    return false; // lstat 能看到（含悬空链接/junction）：按仍在处理
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

/** 同步小睡（重试删锁之间让杀软/索引器松手）。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 删锁：Windows 下文件句柄可能短暂被占用，少量重试；重试耗尽即抛错保留现场，绝不强删。 */
function unlinkWithRetry(lockPath) {
  let lastError;
  for (let attempt = 0; attempt < UNLINK_RETRIES; attempt += 1) {
    try {
      fs.unlinkSync(lockPath);
      return;
    } catch (error) {
      lastError = error;
      sleepSync(UNLINK_RETRY_DELAY_MS);
    }
  }
  throw new Error(`删除锁文件失败（${lastError.code ?? lastError.message}），锁保留待人工排查：${lockPath}`);
}

/** 摘除锚链接：失败不抛（锁文件本体才是守卫目标），残留由下次 acquire 的保留名清理兜底。 */
function unlinkQuietly(linkPath) {
  if (!linkPath) return;
  try {
    fs.unlinkSync(linkPath);
  } catch {
    // 已不存在/暂不可删：无需阻断
  }
}

/** 锚链接与句柄是否同一对象（bigint 文件号比对）：删锚前的最后复核。 */
function anchorMatchesHandle(fd, heldPath) {
  let handleStat;
  let anchorStat;
  try {
    handleStat = fs.fstatSync(fd, { bigint: true });
    anchorStat = fs.statSync(heldPath, { bigint: true });
  } catch {
    return false; // 任一侧读不到：无法证明是自己的锚，一律不删
  }
  return handleStat.dev === anchorStat.dev && handleStat.ino === anchorStat.ino;
}

/** 解锁：幂等；仅当「文件身份（句柄/锚链接/路径三侧同体）+ token 仍是本轮持有者」且「本轮 run 目录已消失」时删锁文件。
 *  复核不过（run 目录仍在 / token 被改 / 文件被替换）直接抛错：不删除、不改写、绝不抢锁。 */
function releaseLease(state) {
  if (state.released) return 'already';
  const identity = checkLockIdentity(state.fd, state.lockPath, state.heldPath);
  if (identity === 'gone') {
    // 锁路径已不在。摘锚前必须核对该锚仍是本次句柄钉住的原对象：外部可能已删旧锁、且新进程
    // 已在同一保留名上建了自己的锚——不核对就会删掉别人的锚。核不过按身份不符处理，不动任何文件。
    if (state.heldPath && !anchorMatchesHandle(state.fd, state.heldPath)) {
      throw new Error(`锁文件身份不符（已被删除重建/替换），拒绝解锁：${state.lockPath}`);
    }
    // 摘掉自己的锚链接（否则它钉着的原文件对象永不释放）、关句柄并按已释放收尾
    // （绝不重建、绝不删路径上的新文件——该分支只有路径 ENOENT 才会进入）
    unlinkQuietly(state.heldPath);
    closeQuietly(state);
    state.released = true;
    return 'gone';
  }
  if (identity === 'replaced') {
    // 锚链接保留不动（它还钉着原文件对象，是现场证据）：不删除、不改写路径上的任何文件
    throw new Error(`锁文件身份不符（已被删除重建/替换），拒绝解锁：${state.lockPath}`);
  }
  const payload = readLockPayload(state.lockPath);
  if (!payload || payload.token !== state.token) {
    throw new Error(`锁内容被篡改（token 不符），拒绝解锁：${state.lockPath}`);
  }
  const runDir = runDirFor(state.baseDir, state.runId);
  if (!isRunDirGone(runDir)) {
    throw new Error(`本轮 run 目录仍在（${runDir}），不允许解锁`);
  }
  if (state.heldPath) unlinkWithRetry(state.heldPath); // 先摘锚链接（失败则锁整体保留待重试）
  unlinkWithRetry(state.lockPath); // 句柄开着即可删（Node 以共享删除打开）；失败保留锁待重试
  closeQuietly(state);
  state.released = true;
  return 'released';
}

function closeQuietly(state) {
  try {
    fs.closeSync(state.fd);
  } catch {
    // 句柄已关/已失效：无需处理
  }
  state.fd = null;
}

/**
 * 陈旧主机锁的安全自动回收（不依赖 pid 探测）：先打开当前锁文件句柄钉住对象，仅当五条全满足才认领回收——
 * (a) owner 是本仓库锁；(b) 锁内 runId 推出的目录名 run-<runId> 形态合法；(c) 该 run 目录已消失；
 * (d) 落锁已超过 STALE_LOCK_RETENTION_MS；(e) token 存在且非空。任一不满足一律不动锁（按占用拒绝）；
 * 认领用原子改名（wx → wx.reclaiming-<本轮runId>），改不到即被抢先、按未回收处理；改名后复核隔离文件
 * 与句柄仍是同一对象才删隔离名放行建锁；复核不符说明挪走的是别人新建的合法锁，用硬链接原样放回
 * （目标已存在会失败，绝不覆盖），放回失败报 lease-reclaim-restore-conflict 并保留隔离文件。
 * 绝不扫描/清理任何历史目录，也绝不按 pid 存活判断。返回是否已回收（调用方仅在 true 后排他建锁）。
 */
function tryReclaimStaleLock(baseDir, lockPath, runId) {
  let fd;
  try {
    fd = fs.openSync(lockPath, 'r'); // 先钉住当前锁对象：五条件评估与后续认领复核都针对同一对象
  } catch {
    return false; // 锁刚消失/不可读：按占用拒绝，绝不强来
  }
  try {
    let payload = null;
    try {
      payload = JSON.parse(fs.readFileSync(fd, 'utf8')); // 只信句柄上的内容，不重走路径
    } catch {
      payload = null;
    }
    if (!payload || payload.owner !== LOCK_OWNER) return false;
    const dirName = `${RUN_DIR_PREFIX}${payload.runId}`;
    if (!RUN_DIR_NAME_PATTERN.test(dirName)) return false;
    if (!isRunDirGone(runDirFor(baseDir, payload.runId))) return false;
    const createdAtMs = Date.parse(payload.createdAt);
    if (!Number.isFinite(createdAtMs) || Date.now() - createdAtMs < STALE_LOCK_RETENTION_MS) return false;
    if (typeof payload.token !== 'string' || payload.token.length === 0) return false;
    const reclaimingPath = `${lockPath}.reclaiming-${runId}`;
    try {
      fs.renameSync(lockPath, reclaimingPath); // 原子认领：目标名已存在/路径已不在都会失败
    } catch {
      return false; // 别人已抢先认领或路径已变：未回收，调用方按占用拒绝
    }
    let handleStat = null;
    let isolatedStat = null;
    try {
      handleStat = fs.fstatSync(fd, { bigint: true });
      isolatedStat = fs.statSync(reclaimingPath, { bigint: true });
    } catch {
      // 任一侧读不到：无法证明是同一对象，按「挪走了别人的锁」处理（放回或保留现场）
    }
    if (handleStat && isolatedStat && handleStat.dev === isolatedStat.dev && handleStat.ino === isolatedStat.ino) {
      unlinkWithRetry(reclaimingPath); // 确是评估过的旧锁：删隔离名，放行调用方排他建锁
      console.error(`[isolated-pg] stale host lease reclaimed runId=${payload.runId} createdAt=${payload.createdAt}`);
      return true;
    }
    // 挪走的是别人刚落的合法新锁：必须原样放回（硬链接回原名；目标已存在会失败，绝不覆盖）
    try {
      fs.linkSync(reclaimingPath, lockPath);
    } catch (restoreError) {
      console.error(`[isolated-pg] lease-reclaim-restore-conflict 合法锁放回失败，隔离文件保留待人工排查：${reclaimingPath}（${restoreError.code ?? restoreError.message}）`);
      return false;
    }
    unlinkQuietly(reclaimingPath); // 放回成功后摘掉隔离名（同一对象仍由本函数句柄钉着，删名安全）
    return false;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // 句柄已失效：无需处理
    }
  }
}

/**
 * 取主机锁：acquireHostLease(baseDir, runId) → { release() }。
 * - runId 须为 12 位小写 hex，baseDir 须为真实非链接目录（不存在/是链接一律拒绝）；
 * - 固定名 wx 以排他创建（wx flag）写入随机 token + pid + runId 并持有句柄到释放为止，
 *   另建同目录锚硬链接 wx.held 供释放时复核文件身份（见 checkLockIdentity；仅卷不支持硬链接才退化并告警，
 *   残留锚清不掉或建立失败一律报 LEASE_ANCHOR_BLOCKED、先删自己刚落的锁再中止取锁）；
 * - 文件已存在（他人持有或未过保留期的残留）一律抛错；唯一例外是五条安全条件全满足的陈旧残留锁
 *   （见 tryReclaimStaleLock：原子改名认领 + 身份复核 + 误挪别人的锁原样放回），回收后仅重试 openSync('wx') 一次，
 *   再冲突仍按占用拒绝；
 *   绝不按 pid 存活判断抢锁、绝不扫描基目录里的历史目录；写锁内容失败只关自身句柄、
 *   保留不确定文件并明确报错；release() 语义见 releaseLease。writeFile 可注入，便于回归测试（缺省 fs.writeFileSync）。
 */
function acquireHostLease(baseDir, runId, { writeFile = fs.writeFileSync } = {}) {
  assertValidRunId(runId);
  const resolvedBase = assertRealBaseDir(baseDir);
  const lockPath = lockFilePathFor(resolvedBase);
  const payload = buildLockPayload(runId);
  const occupiedError = () => new Error(`主机锁已被占用（${lockPath}），本轮 run=${runId} 不启动；崩溃残留须经人工确认后手工删除`);
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!tryReclaimStaleLock(resolvedBase, lockPath, runId)) throw occupiedError();
    try {
      fd = fs.openSync(lockPath, 'wx'); // 回收成功只重试一次；再冲突按占用拒绝
    } catch {
      throw occupiedError();
    }
  }
  try {
    writeFile(fd, `${JSON.stringify(payload, null, 2)}\n`);
  } catch (error) {
    closeQuietly({ fd }); // 只关本轮自己刚开的句柄
    // 写失败后锁文件内容状态不确定（半写残留，或已被他人趁隙删换落锁）：一律保留现场、
    // 绝不 unlink（防误删别人趁隙落下的锁），明确报错交人工确认；残留由后续获取按冲突拒绝
    throw new Error(`写入锁内容失败（${error.code ?? error.message}），锁文件状态不确定、已保留待人工确认：${lockPath}`);
  }
  const state = { baseDir: resolvedBase, runId, lockPath, token: payload.token, fd, heldPath: null, released: false };
  const heldPath = `${lockPath}${HELD_LINK_SUFFIX}`;
  // 清掉上轮崩溃残留的锚链接保留名（此刻 wx 刚被本进程排他创建，任何既有 wx.held 都不可能属于它）。
  // 清不掉就中止取锁：静默降级会让身份复核退化成文件号比对，而 NTFS 文件号会复用——绝不带病上岗。
  let anchorCleaned = false;
  for (let attempt = 0; attempt < UNLINK_RETRIES; attempt += 1) {
    try {
      fs.unlinkSync(heldPath);
      anchorCleaned = true;
      break;
    } catch (error) {
      if (error.code === 'ENOENT') {
        anchorCleaned = true; // 无残留：正常
        break;
      }
      sleepSync(UNLINK_RETRY_DELAY_MS);
    }
  }
  if (!anchorCleaned) {
    closeQuietly(state);
    unlinkWithRetry(lockPath); // 只删自己刚建的锁（本轮排他创建，归属确定）
    throw new Error(`LEASE_ANCHOR_BLOCKED：锚链接保留名无法清理（${heldPath}），已删除本轮锁文件、中止取锁：${lockPath}`);
  }
  try {
    fs.linkSync(lockPath, heldPath); // 给原文件多钉一个名字：引用号复用/创建时间隧道/相同内容都骗不过同体比对
    state.heldPath = heldPath;
  } catch (error) {
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error.code)) {
      // 非卷能力问题（含 EEXIST：清完仍同名 = 有并发干扰）：先删自己刚建的锁再中止取锁
      closeQuietly(state);
      unlinkWithRetry(lockPath);
      throw new Error(`LEASE_ANCHOR_BLOCKED：锚硬链接建立失败（${error.code ?? error.message}），已删除本轮锁文件、中止取锁：${lockPath}`);
    }
    // 只有卷确实不支持硬链接才允许退化，且必须在 stderr 明确告警
    console.error(`[isolated-pg] host lease anchor degraded: 卷不支持硬链接，身份复核退化为 bigint 文件号比对：${lockPath}`);
  }
  return { release: () => releaseLease(state) };
}

module.exports = { acquireHostLease, LOCK_FILE_NAME, LOCK_OWNER, RUN_ID_PATTERN };

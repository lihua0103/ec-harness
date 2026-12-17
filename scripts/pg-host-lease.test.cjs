'use strict';
// pg-host-lease 自测：全部场景在系统临时目录里用纯文件操作 + 一个短命 node 子进程模拟，
// 绝不触碰真实 PG、不连库、不跑 verify-all。覆盖：双 Node 进程竞争、持有中崩溃残留、
// 手工放置的残留锁、锁内容篡改、锁文件被替换（含替换为内容完全相同的文件）、run 目录未清、正常释放与幂等、
// 陈旧残留锁的五条件安全自动回收（含各条件缺失被拒与全满足回收重入）。
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { acquireHostLease, LOCK_FILE_NAME, LOCK_OWNER } = require('./lib/pg-host-lease.cjs');

const TMP_ROOT = process.env.TMP || process.env.TEMP || 'D:\\tmp'; // 本机约定：测试产物放 D 盘
fs.mkdirSync(TMP_ROOT, { recursive: true }); // 根目录不存在则创建
const WORK_ROOT = fs.mkdtempSync(path.join(TMP_ROOT, 'pg-host-lease-test-'));
const outcomes = [];

function newRunId() {
  return crypto.randomBytes(6).toString('hex'); // 12 位小写 hex，与 RUN_ID_PATTERN 一致
}

function freshBase(name) {
  const dir = path.join(WORK_ROOT, name);
  fs.mkdirSync(dir);
  return dir;
}

function check(name, fn) {
  try {
    fn();
    outcomes.push(`PASS ${name}`);
  } catch (error) {
    outcomes.push(`FAIL ${name}: ${error.message}`);
  }
}

/** 断言 fn 抛错且消息含 needle 子串，并把抛错消息并进用例名便于核对。 */
function checkThrows(name, needle, fn) {
  try {
    fn();
    outcomes.push(`FAIL ${name}: 未抛错`);
  } catch (error) {
    if (String(error.message).includes(needle)) outcomes.push(`PASS ${name}`);
    else outcomes.push(`FAIL ${name}: 抛错不含「${needle}」，实际「${error.message}」`);
  }
}

function readPayload(base) {
  return JSON.parse(fs.readFileSync(path.join(base, LOCK_FILE_NAME), 'utf8'));
}

// 参数守卫：runId 必须是 12 位小写 hex
check('runId 非法（过短/大写/13位/非字符串）被拒', () => {
  const base = freshBase('guard');
  for (const bad of ['abc', 'ABCDEF123456', 'a'.repeat(13), 123456789012, null]) {
    try {
      acquireHostLease(base, bad);
      throw new Error(`非法 runId ${String(bad)} 未被拒绝`);
    } catch (error) {
      if (!/非法 runId/.test(error.message)) throw error;
    }
  }
});

// 基目录守卫：不存在 / 是文件 / 是符号链接 一律拒绝
check('基目录不存在/是文件/是链接被拒', () => {
  const base = freshBase('basedir');
  try {
    acquireHostLease(path.join(WORK_ROOT, 'no-such-dir'), newRunId());
    throw new Error('不存在的基目录未被拒绝');
  } catch (error) {
    if (!/基目录不存在/.test(error.message)) throw error;
  }
  const fileAsBase = path.join(WORK_ROOT, 'file-as-base');
  fs.writeFileSync(fileAsBase, 'x');
  try {
    acquireHostLease(fileAsBase, newRunId());
    throw new Error('文件路径当基目录未被拒绝');
  } catch (error) {
    if (!/不是目录/.test(error.message)) throw error;
  }
  const linkPath = path.join(WORK_ROOT, 'link-to-base');
  let linkMade = true;
  try {
    fs.symlinkSync(base, linkPath, 'junction');
  } catch {
    linkMade = false; // 环境不给建链接就跳过这一小项
  }
  if (linkMade) {
    try {
      acquireHostLease(linkPath, newRunId());
      throw new Error('符号链接基目录未被拒绝');
    } catch (error) {
      if (!/符号链接/.test(error.message)) throw error;
    }
    fs.rmSync(linkPath, { force: true });
  }
});

// 正常获取：wx 文件落盘，内容含随机 token + pid + runId
check('正常获取写入 token/pid/runId 并持有', () => {
  const base = freshBase('acquire');
  const runId = newRunId();
  const lease = acquireHostLease(base, runId);
  const payload = readPayload(base);
  if (payload.runId !== runId) throw new Error(`runId 不符：${payload.runId}`);
  if (payload.pid !== process.pid) throw new Error(`pid 不符：${payload.pid}`);
  if (!/^[0-9a-f]{32}$/.test(payload.token)) throw new Error(`token 非法：${payload.token}`);
  fs.mkdirSync(path.join(base, `run-${runId}`));
  fs.rmSync(path.join(base, `run-${runId}`), { recursive: true });
  lease.release();
});

// 进程内二次获取冲突：绝不抢锁、绝不覆盖
check('同基目录二次获取冲突被拒且原锁不变', () => {
  const base = freshBase('conflict');
  const first = newRunId();
  acquireHostLease(base, first);
  const before = fs.readFileSync(path.join(base, LOCK_FILE_NAME), 'utf8');
  checkThrows('第二次获取', '已被占用', () => acquireHostLease(base, newRunId()));
  const after = fs.readFileSync(path.join(base, LOCK_FILE_NAME), 'utf8');
  if (before !== after) throw new Error('冲突时原锁内容被改写');
});

// 双 Node 进程竞争 + 崩溃残留：子进程持锁后不 release 直接退出，父进程绝不抢、锁原样保留
check('双进程竞争：子进程崩溃残留后父进程被拒且锁未被抢', () => {
  const base = freshBase('crash');
  const childRunId = newRunId();
  const marker = path.join(base, 'child-held.marker');
  const childScript = [
    "const fs = require('node:fs');",
    `const { acquireHostLease } = require(${JSON.stringify(require.resolve('./lib/pg-host-lease.cjs'))});`,
    'acquireHostLease(process.argv[1], process.argv[2]);',
    "fs.writeFileSync(process.argv[3], 'held');",
    'setTimeout(() => process.exit(7), 1200); // 模拟崩溃：不 release 直接退出，锁文件残留',
  ].join('\n');
  const child = spawnSync(process.execPath, ['-e', childScript, base, childRunId, marker], { timeout: 30_000, windowsHide: true });
  if (child.error) throw new Error(`子进程启动失败：${child.error.message}`);
  if (!fs.existsSync(marker)) throw new Error(`子进程未成功持锁（exit ${child.status}）：${String(child.stderr).slice(0, 200)}`);
  const before = fs.readFileSync(path.join(base, LOCK_FILE_NAME), 'utf8');
  checkThrows('父进程对崩溃残留锁获取', '已被占用', () => acquireHostLease(base, newRunId()));
  const after = fs.readFileSync(path.join(base, LOCK_FILE_NAME), 'utf8');
  if (before !== after) throw new Error('崩溃残留锁被父进程改写（抢锁）');
  if (JSON.parse(after).runId !== childRunId) throw new Error('残留锁归属与子进程不符');
});

// 手工放置的残留外来锁：同样拒绝且一字不改
check('手工残留锁被拒且一字不改', () => {
  const base = freshBase('leftover');
  const lockPath = path.join(base, LOCK_FILE_NAME);
  const foreign = '{"owner":"someone-else","token":"deadbeef"}\n';
  fs.writeFileSync(lockPath, foreign);
  checkThrows('对外来锁获取', '已被占用', () => acquireHostLease(base, newRunId()));
  if (fs.readFileSync(lockPath, 'utf8') !== foreign) throw new Error('外来锁内容被改动');
});

// 写锁内容失败：只关自身句柄，保留半写残留并明确报错；残留由后续获取按冲突拒入
check('写失败残留：保留现场报错且后续拒入', () => {
  const base = freshBase('write-fail');
  const lockPath = path.join(base, LOCK_FILE_NAME);
  const failWrite = () => {
    throw Object.assign(new Error('simulated EIO'), { code: 'EIO' });
  };
  checkThrows('写失败获取', '锁文件状态不确定', () => acquireHostLease(base, newRunId(), { writeFile: failWrite }));
  if (!fs.existsSync(lockPath)) throw new Error('写失败后半写残留被删了');
  checkThrows('残留拒入', '已被占用', () => acquireHostLease(base, newRunId()));
});

// 写失败窗口被人趁隙替换：绝不误删别人的锁，替换内容原样保留且后续拒入
check('写失败窗口被替换：不误删他人锁且拒入', () => {
  const base = freshBase('write-fail-replace');
  const lockPath = path.join(base, LOCK_FILE_NAME);
  const foreign = '{"owner":"someone-else","token":"replaced-during-write"}\n';
  const hostileWrite = (fd) => {
    fs.closeSync(fd); // 模拟他人趁写失败窗口删掉半写文件、落下自己的锁
    fs.rmSync(lockPath, { force: true });
    fs.writeFileSync(lockPath, foreign);
    throw Object.assign(new Error('simulated EIO'), { code: 'EIO' });
  };
  checkThrows('写失败（期间被替换）', '锁文件状态不确定', () => acquireHostLease(base, newRunId(), { writeFile: hostileWrite }));
  if (fs.readFileSync(lockPath, 'utf8') !== foreign) throw new Error('他人趁隙落下的锁被改动/删除（误删抢锁）');
  checkThrows('替换后拒入', '已被占用', () => acquireHostLease(base, newRunId()));
});

// 释放守卫：run 目录仍在 / token 被篡改 / 文件被替换，一律拒绝且绝不删文件
check('释放复核：run 目录在/篡改/替换均拒删', () => {
  const base = freshBase('release-guard');
  const runId = newRunId();
  const lockPath = path.join(base, LOCK_FILE_NAME);
  const lease = acquireHostLease(base, runId);
  const runDir = path.join(base, `run-${runId}`);
  fs.mkdirSync(runDir);
  checkThrows('run 目录仍在时释放', 'run 目录仍在', () => lease.release());
  if (!fs.existsSync(lockPath)) throw new Error('run 目录在时锁被删了');
  const original = readPayload(base);
  fs.writeFileSync(lockPath, `${JSON.stringify({ ...original, token: 'tampered-token' }, null, 2)}\n`);
  checkThrows('token 被篡改后释放', '篡改', () => lease.release());
  if (!fs.existsSync(lockPath)) throw new Error('篡改后锁被删了');
  fs.rmSync(lockPath, { force: true });
  fs.writeFileSync(lockPath, 'foreign-replaced');
  checkThrows('锁文件被替换后释放', '身份不符', () => lease.release());
  if (fs.readFileSync(lockPath, 'utf8') !== 'foreign-replaced') throw new Error('替换后的他人文件被删');
});

// 释放守卫补强：锁文件被删后用「原样字节」重建（内容完全相同，token 也一致）同样必须按身份不符拒绝；
// 这种替换下 NTFS 引用号复用、创建时间隧道、ino 双精度取整都可能让 stat 比对撞车，全靠锚链接识破
check('锁文件被替换为内容完全相同的文件后释放拒删且保留', () => {
  const base = freshBase('release-identical');
  const runId = newRunId();
  const lockPath = path.join(base, LOCK_FILE_NAME);
  const lease = acquireHostLease(base, runId);
  const originalText = fs.readFileSync(lockPath, 'utf8');
  const runDir = path.join(base, `run-${runId}`);
  fs.mkdirSync(runDir);
  fs.rmSync(runDir, { recursive: true }); // run 目录已清：若身份误判 'ok'，释放会直接删掉重建的文件
  fs.rmSync(lockPath, { force: true });
  fs.writeFileSync(lockPath, originalText);
  checkThrows('相同内容重建后释放', '身份不符', () => lease.release());
  if (fs.readFileSync(lockPath, 'utf8') !== originalText) throw new Error('重建的他人文件被删/被改');
});

// 正常释放：本轮 run 目录消失（先建后删模拟 isolated-pg 清理完）才解锁，且幂等
check('run 目录消失后释放成功且幂等', () => {
  const base = freshBase('release-ok');
  const runId = newRunId();
  const lockPath = path.join(base, LOCK_FILE_NAME);
  const lease = acquireHostLease(base, runId);
  const runDir = path.join(base, `run-${runId}`);
  fs.mkdirSync(runDir);
  checkThrows('run 目录未清就释放', 'run 目录仍在', () => lease.release());
  fs.rmSync(runDir, { recursive: true, force: true });
  lease.release();
  if (fs.existsSync(lockPath)) throw new Error('释放后锁文件仍在');
  lease.release(); // 幂等：再次释放不抛错、无副作用
});

// run 目录是悬空链接：lstat 仍能看到（existsSync 看不到），按仍在处理，拒绝解锁
check('run 目录为悬空链接时拒绝解锁', () => {
  const base = freshBase('release-dangling');
  const runId = newRunId();
  const lockPath = path.join(base, LOCK_FILE_NAME);
  const lease = acquireHostLease(base, runId);
  const linkPath = path.join(base, `run-${runId}`);
  const target = path.join(base, 'gone-target');
  fs.mkdirSync(target);
  let linkMade = true;
  try {
    fs.symlinkSync(target, linkPath, 'junction');
  } catch {
    linkMade = false; // 环境不给建链接就跳过这一小项
  }
  if (linkMade) {
    fs.rmSync(target, { recursive: true, force: true }); // 只留悬空链接
    if (fs.existsSync(linkPath)) throw new Error('前置失败：本环境悬空链接 existsSync 可见，覆盖不到该缺陷');
    checkThrows('悬空链接 run 目录释放', 'run 目录仍在', () => lease.release());
    if (!fs.existsSync(lockPath)) throw new Error('悬空链接场景锁被删了');
  }
  fs.rmSync(linkPath, { force: true });
  lease.release(); // 链接清掉后正常释放
});

// 外部把锁文件整个删掉后再释放：按「已无锁」收尾，不重建、不删路径上的新文件
check('锁被外部删除后释放按已无锁收尾', () => {
  const base = freshBase('release-gone');
  const lockPath = path.join(base, LOCK_FILE_NAME);
  const lease = acquireHostLease(base, newRunId());
  fs.rmSync(lockPath, { force: true });
  lease.release();
  if (fs.existsSync(lockPath)) throw new Error('不该重建锁文件');
  lease.release(); // 幂等
});

// ---- 陈旧主机锁的安全自动回收（不依赖 pid 探测）----
const STALE_LOCK_RETENTION_MS = 24 * 60 * 60_000; // 与 lib 内常量对齐

/** 手工落一枚陈旧残留锁：字段可逐项覆盖，用于五条件组合；默认五条全满足。 */
function plantStaleLock(base, overrides = {}) {
  const runId = overrides.runId ?? newRunId();
  const payload = {
    owner: overrides.owner ?? LOCK_OWNER,
    token: overrides.token ?? 'a'.repeat(64),
    pid: 999999,
    runId,
    createdAt: overrides.createdAt ?? new Date(Date.now() - STALE_LOCK_RETENTION_MS - 60_000).toISOString(),
  };
  fs.writeFileSync(path.join(base, LOCK_FILE_NAME), `${JSON.stringify(payload, null, 2)}\n`);
  return runId;
}

function readLockText(base) {
  return fs.readFileSync(path.join(base, LOCK_FILE_NAME), 'utf8');
}

// (a) owner 非本仓库：(其余四条全满足)仍拒绝且锁原样
check('陈旧锁回收条件(a)：owner 非本仓库被拒', () => {
  const base = freshBase('reclaim-owner');
  plantStaleLock(base, { owner: 'someone-else' });
  const before = readLockText(base);
  checkThrows('owner 不符的陈旧锁', '已被占用', () => acquireHostLease(base, newRunId()));
  if (readLockText(base) !== before) throw new Error('拒绝后锁内容被改动');
});

// (b) runId 形态非法（run-<runId> 不匹配 ^run-([0-9a-f]{12})$）：仍拒绝且锁原样
check('陈旧锁回收条件(b)：runId 形态非法被拒', () => {
  const base = freshBase('reclaim-runid');
  plantStaleLock(base, { runId: 'zz-not-hex' });
  const before = readLockText(base);
  checkThrows('runId 非法的陈旧锁', '已被占用', () => acquireHostLease(base, newRunId()));
  if (readLockText(base) !== before) throw new Error('拒绝后锁内容被改动');
});

// (c) run 目录仍在：仍拒绝，且绝不碰该 run 目录
check('陈旧锁回收条件(c)：run 目录仍在被拒且 run 目录不被清理', () => {
  const base = freshBase('reclaim-rundir');
  const runId = plantStaleLock(base);
  const runDir = path.join(base, `run-${runId}`);
  fs.mkdirSync(runDir);
  const before = readLockText(base);
  checkThrows('run 目录仍在的陈旧锁', '已被占用', () => acquireHostLease(base, newRunId()));
  if (!fs.existsSync(runDir)) throw new Error('run 目录被扫描清理了');
  if (readLockText(base) !== before) throw new Error('拒绝后锁内容被改动');
});

// (d) 落锁未超过保留期（含 createdAt 不可解析）：仍拒绝且锁原样（即「双进程竞争」用例的场景）
check('陈旧锁回收条件(d)：未过保留期被拒', () => {
  const base = freshBase('reclaim-fresh');
  plantStaleLock(base, { createdAt: new Date(Date.now() - 60_000).toISOString() });
  const before = readLockText(base);
  checkThrows('未过保留期的残留锁', '已被占用', () => acquireHostLease(base, newRunId()));
  if (readLockText(base) !== before) throw new Error('拒绝后锁内容被改动');
  const badTime = freshBase('reclaim-badtime');
  plantStaleLock(badTime, { createdAt: 'not-a-time' });
  checkThrows('createdAt 不可解析的陈旧锁', '已被占用', () => acquireHostLease(badTime, newRunId()));
});

// (e) token 缺失/为空：仍拒绝且锁原样
check('陈旧锁回收条件(e)：token 缺失/为空被拒', () => {
  const base = freshBase('reclaim-token');
  plantStaleLock(base, { token: '' });
  const before = readLockText(base);
  checkThrows('token 为空的陈旧锁', '已被占用', () => acquireHostLease(base, newRunId()));
  if (readLockText(base) !== before) throw new Error('拒绝后锁内容被改动');
  const missing = freshBase('reclaim-token-missing');
  plantStaleLock(missing);
  const payload = JSON.parse(readLockText(missing));
  delete payload.token;
  fs.writeFileSync(path.join(missing, LOCK_FILE_NAME), `${JSON.stringify(payload, null, 2)}\n`);
  checkThrows('token 缺失的陈旧锁', '已被占用', () => acquireHostLease(missing, newRunId()));
});

// 非本仓库 owner 的陈旧锁：即使其余全满足也拒绝（锁一字不改）
check('非本仓库 owner 的陈旧锁即使其余全满足也拒绝', () => {
  const base = freshBase('reclaim-foreign');
  plantStaleLock(base, { owner: 'other-repo/scripts/lib/pg-host-lease.cjs' });
  const before = readLockText(base);
  checkThrows('外来仓库的陈旧锁', '已被占用', () => acquireHostLease(base, newRunId()));
  if (readLockText(base) !== before) throw new Error('外来锁内容被改动');
});

// 锁内容被篡改（token 不匹配为空/缺失已覆盖；JSON 坏）：读不出 payload 一律按篡改拒绝
check('锁内容 JSON 损坏的陈旧锁被拒且原样保留', () => {
  const base = freshBase('reclaim-badjson');
  const broken = `{"owner":"${LOCK_OWNER}","broken`;
  fs.writeFileSync(path.join(base, LOCK_FILE_NAME), broken);
  checkThrows('JSON 损坏的陈旧锁', '已被占用', () => acquireHostLease(base, newRunId()));
  if (readLockText(base) !== broken) throw new Error('损坏锁内容被改动');
});

// 回收竞态：两个进程同基于一把旧锁通过五条件，先到者认领删旧、排他建新锁；后到者认领改名时
// 若把别人刚落的「合法新锁」挪进隔离名，必须复核出身份不符并原样放回——否则会误删合法锁并自己落锁，
// 双方同时持锁。这里在 fs.renameSync 上包一层：真正改名前把路径换成一把合法新锁（模拟抢先者已建新锁）。
check('陈旧锁回收竞态：认领挪走的是合法新锁时放回且不误删', () => {
  const base = freshBase('reclaim-race');
  const staleRunId = plantStaleLock(base);
  fs.mkdirSync(path.join(base, `run-${staleRunId}`));
  fs.rmSync(path.join(base, `run-${staleRunId}`), { recursive: true }); // 旧锁满足五条件
  const acquiringRunId = newRunId();
  const lockPath = path.resolve(path.join(base, LOCK_FILE_NAME));
  const legalText = `${JSON.stringify({ owner: LOCK_OWNER, token: 'b'.repeat(64), pid: 424242, runId: newRunId(), createdAt: new Date().toISOString() }, null, 2)}\n`;
  const reclaimingPath = path.resolve(`${lockPath}.reclaiming-${acquiringRunId}`);
  const realRename = fs.renameSync;
  let swapped = false;
  fs.renameSync = (from, to, ...rest) => {
    if (!swapped && path.resolve(String(to)) === reclaimingPath) {
      swapped = true;
      // 模拟抢先者：删掉旧锁（旧对象仍被回收方句柄钉着，删的是名字）并落一把全新合法锁
      fs.rmSync(lockPath, { force: true });
      fs.writeFileSync(lockPath, legalText);
    }
    return realRename.call(fs, from, to, ...rest);
  };
  let occupied = false;
  try {
    acquireHostLease(base, acquiringRunId);
  } catch (error) {
    if (!/已被占用/.test(error.message)) throw error;
    occupied = true;
  } finally {
    fs.renameSync = realRename;
  }
  if (!occupied) throw new Error('合法锁放回后未按占用拒绝（可能双方同时持锁）');
  if (fs.readFileSync(lockPath, 'utf8') !== legalText) throw new Error('合法新锁被误删/被改');
  if (fs.existsSync(reclaimingPath)) throw new Error('隔离名残留未清理');
  const leftovers = fs.readdirSync(base).filter((name) => name !== LOCK_FILE_NAME && !name.startsWith('run-'));
  if (leftovers.length > 0) throw new Error(`基目录出现意外残留：${leftovers.join(',')}`);
});

// 五条件全满足：陈旧锁被自动回收（记日志），随后重入成功拿到新锁
check('五条件全满足：陈旧锁被回收并重入成功且记日志', () => {
  const base = freshBase('reclaim-ok');
  const staleRunId = plantStaleLock(base);
  fs.mkdirSync(path.join(base, `run-${staleRunId}`));
  fs.rmSync(path.join(base, `run-${staleRunId}`), { recursive: true }); // 模拟 isolated-pg 已清完
  const lines = [];
  const originalError = console.error;
  console.error = (line) => lines.push(String(line));
  let lease;
  try {
    lease = acquireHostLease(base, newRunId());
  } finally {
    console.error = originalError;
  }
  const reclaimed = lines.find((line) => line.startsWith('[isolated-pg] stale host lease reclaimed runId='));
  if (!reclaimed) throw new Error(`未记录回收日志：${JSON.stringify(lines)}`);
  if (!reclaimed.includes(`runId=${staleRunId}`)) throw new Error(`回收日志 runId 不符：${reclaimed}`);
  if (readPayload(base).runId === staleRunId) throw new Error('重入后锁内容仍是旧 runId');
  if (fs.existsSync(path.join(base, `run-${staleRunId}`))) throw new Error('回收不该重建旧 run 目录');
  lease.release();
});

try {
  fs.rmSync(WORK_ROOT, { recursive: true, force: true });
} catch (error) {
  outcomes.push(`NOTE 临时目录清理失败（不影响判定）：${error.message}`);
}

const failures = outcomes.filter((line) => line.startsWith('FAIL'));
for (const line of outcomes) console.log(line);
console.log(`\n${outcomes.length - failures.length}/${outcomes.filter((line) => !line.startsWith('NOTE')).length} 通过`);
if (failures.length > 0) process.exitCode = 1;

// 测试临时目录助手：裸跑（不经 isolated runner）的测试入口用这里把 TMP 钉到 D 盘，
// 并提供带自动清理的临时目录创建（node:test 的 after 钩子）与非 test 脚本的手动清理。
// 隔离运行器（scripts/lib/isolated-pg-env.cjs）自己接管 TMP，经它启动的进程不做二次钉盘。
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 来源落在 C 盘（或不存在）时的兜底临时根，与 isolated-pg 的 D 盘根约定一致。
const FALLBACK_ROOT = 'D:/ec-isolated-pg/tmp';

function isOnCDrive(candidate, platform) {
  if (platform !== 'win32') return false;
  return /^[cC]:/.test(path.resolve(candidate).slice(0, 2));
}

// 解析测试临时根：优先 EC_TEST_TMP_ROOT，其次 TMP/TEMP/TMPDIR/os.tmpdir()；
// win32 下落在 C 盘（盘符大小写不敏感）或路径不存在时回落 D 盘根，并保证目录存在。
export function resolveTestTempRoot(env = process.env, platform = process.platform) {
  const requested = env.EC_TEST_TMP_ROOT || env.TMP || env.TEMP || env.TMPDIR || os.tmpdir();
  let root = path.resolve(requested);
  if (isOnCDrive(root, platform) || !existsSync(root)) {
    root = path.resolve(FALLBACK_ROOT);
  }
  mkdirSync(root, { recursive: true });
  return root;
}

// 返回测试进程应使用的 env：已在隔离运行器内（EC_TEST_PG_RUN）原样返回，
// 否则把 TMP/TEMP/TMPDIR 统一钉到临时根。
export function pinTestTmpEnv(env = process.env, platform = process.platform) {
  if (env.EC_TEST_PG_RUN) return env;
  const root = resolveTestTempRoot(env, platform);
  return { ...env, TMP: root, TEMP: root, TMPDIR: root };
}

// 仅创建临时目录，不注册清理；调用方自行负责 cleanupTempDir。
export function createTempDir(prefix = 'tmp-') {
  return mkdtempSync(path.join(resolveTestTempRoot(), prefix));
}

// node:test 用例内创建临时目录并注册 after 自动清理；t 必须是带 after 的 TestContext。
export function makeTempDir(t, prefix = 'tmp-') {
  if (!t || typeof t.after !== 'function') {
    throw new TypeError('makeTempDir 需要 node:test 的 TestContext（带 after 钩子）才能注册自动清理，非用例脚本请改用 createTempDir 并自行清理');
  }
  const dir = createTempDir(prefix);
  t.after(() => cleanupTempDir(dir));
  return dir;
}

// 幂等删除临时目录（不存在也安全）。
export function cleanupTempDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

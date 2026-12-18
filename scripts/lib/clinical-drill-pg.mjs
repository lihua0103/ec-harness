// 仅供 H05-02、H07-01 与存储合同合成演练。常规路径服从现有隔离器。
// 独立 Linux 演练只能使用为本轮创建的临时进程，不提供正式运行标记，也不为子工具代签。
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import isolation from './isolated-pg-env.cjs';

function matchesScratchServer(env, data) {
  if (process.platform !== 'linux' || !env.PG_BIN || !data || env.PGUSER !== 'k_smoke' ||
      env.PGDATABASE !== 'postgres' || env.PGHOST !== '127.0.0.1' ||
      !/^[a-f0-9]{52}$/.test(env.PGPASSWORD ?? '') || !/^[0-9]{5}$/.test(env.PGPORT ?? '') ||
      Number(env.PGPORT) < 20000 || Number(env.PGPORT) > 65535) return false;
  const recipe = 'postgresql://' + env.PGUSER + ':' + env.PGPASSWORD + '@127.0.0.1:' + env.PGPORT + '/postgres';
  if (env.KNOWLEDGE_PG_URL !== recipe || env.EC_CLINICAL_PG_URL !== undefined ||
      env.DATABASE_URL !== undefined || Object.keys(env).some(key => /^PG(TEST_|HOSTADDR|SERVICE|PASSFILE|SSL|OPTIONS|_TEST_)/i.test(key)))
    return false;
  const parent = dirname(data);
  if (dirname(parent) !== realpathSync(tmpdir()) || !/^dsh-newdb\.[a-zA-Z0-9]{6}$/.test(basename(parent)) ||
      basename(data) !== 'data' || realpathSync(data) !== data) return false;
  for (const directory of [parent, data]) {
    const stat = statSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) return false;
  }
  const lines = readFileSync(join(data, 'postmaster.pid'), 'utf8').split(/\r?\n/);
  if (!/^[1-9]\d*$/.test(lines[0]) || lines[1] !== data || lines[3] !== env.PGPORT ||
      lines[5] !== '127.0.0.1' || lines[7]?.trim() !== 'ready') return false;
  const proc = '/proc/' + lines[0];
  return statSync(proc).uid === process.getuid() && realpathSync(join(proc, 'cwd')) === data &&
    realpathSync(join(proc, 'exe')) === realpathSync(join(env.PG_BIN, 'postgres'));
}

export function requireDrillPg(env = process.env) {
  try {
    if (env.KNOWLEDGE_PG_DB_MAP !== undefined || env.NODE_ENV === 'production') throw new Error();
    if (env.CLINICAL_DRILL_PG_DATA === undefined) {
      isolation.requireIsolatedPgEnv(env);
      return 'ISOLATED_RUNNER';
    }
    if (env.EC_TEST_PG_RUN === undefined && matchesScratchServer(env, env.CLINICAL_DRILL_PG_DATA))
      return 'LOCAL_SYNTHETIC_ONLY';
  } catch { /* 不把环境变量、路径或服务连接信息带到证据中。 */ }
  throw new Error('CLINICAL_DRILL_ISOLATED_PG_REQUIRED');
}

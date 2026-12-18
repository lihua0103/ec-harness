// Engineering only. No authority to mint or stand in for EC_TEST_PG_RUN.
// Validate the owning launcher, its own postmaster and a fresh SQL response.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
export const MODES = Object.freeze(['control', 'knowledge', 'upgrade', 'rollback', 'golden', 'qc', 'qc-isolation', 'scenarios', 'selfcheck']);
export const LIFETIME = 15 * 60 * 1000;
function check(ok) {
  if (!ok) throw new Error('LINUX_DRILL_PG_IDENTITY_REQUIRED');
}
export function privateId(path, directory = true) {
  const file = lstatSync(path);
  check((directory ? file.isDirectory() : file.isFile() && file.nlink === 1)
    && file.uid === process.getuid() && !(file.mode & 0o077) && realpathSync(path) === path);
  return file.dev + ':' + file.ino;
}
export function task(pid) {
  check(Number.isSafeInteger(pid) && pid > 0);
  const path = '/proc/' + pid;
  check(statSync(path).uid === process.getuid());
  const row = readFileSync(join(path, 'stat'), 'utf8');
  const fields = row.slice(row.lastIndexOf(')') + 2).split(' ');
  check(!['Z', 'X', 'x'].includes(fields[0]) && /^\d+$/.test(fields[19]));
  return { pid, ppid: Number(fields[1]), group: Number(fields[2]), start: fields[19] };
}
function ownership(lease, data, env) {
  const { owner, daemon } = lease;
  // Child workers and tsx wrappers are allowed only within this live command tree.
  let pid = process.pid;
  for (let i = 0; i < 64 && pid !== owner.pid; i++) pid = task(pid).ppid;
  check(pid === owner.pid && task(pid).start === owner.start);
  const proc = '/proc/' + pid;
  const argv = readFileSync(join(proc, 'cmdline'), 'utf8').split('\0').filter(Boolean);
  check(argv.length === 3 && resolve(ROOT, argv[1]) === join(ROOT, 'scripts/linux-pg-drill.mjs') &&
    argv[2] === lease.mode && MODES.includes(lease.mode) && realpathSync(join(proc, 'cwd')) === ROOT &&
    realpathSync(join(proc, 'exe')) === realpathSync(process.execPath));
  const server = task(daemon.pid);
  check(server.start === daemon.start && server.ppid === pid && server.group === server.pid);
  check(realpathSync('/proc/' + server.pid + '/cwd') === data &&
    realpathSync('/proc/' + server.pid + '/exe') === join(env.PG_BIN, 'postgres'));
  const file = join(data, 'postmaster.pid');
  privateId(file, false);
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  check(lines[0] === String(server.pid) && lines[1] === data && lines[2] === lease.pgStarted &&
    lines[3] === env.PGPORT && lines[4] === '' && lines[5] === '127.0.0.1' && lines[7]?.trim() === 'ready');
}

export function passwordDigest(password) {
  return createHash('sha256').update(password).digest('hex');
}

// psql gets a clean libpq environment and read-only fixed SQL, no URL on argv.
export function databaseIdentity(env) {
  const sql = `SELECT json_build_object(
    'id',system_identifier::text, 'directory',current_setting('data_directory'),
    'address',host(inet_server_addr()), 'port',inet_server_port(), 'user',current_user,
    'database',current_database(), 'loopback',current_setting('listen_addresses'),
    'cluster',current_setting('cluster_name'), 'start',extract(epoch from pg_postmaster_start_time())::bigint
    ) FROM pg_control_system()`;
  const { PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE } = env;
  const answer = spawnSync(join(env.PG_BIN, 'psql'), ['-X', '-w', '-Atq', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
    env: { PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE, PGCONNECT_TIMEOUT: '3', LC_ALL: 'C' },
    encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 8192,
  });
  check(answer.status === 0);
  return JSON.parse(answer.stdout);
}

export function requireLinuxDrillPg(env = process.env) {
  try {
    const data = env.CLINICAL_DRILL_PG_DATA;
    const out = env.CLINICAL_DRILL_OUT;
    const runId = env.CLINICAL_DRILL_LEASE_ID;
    check(process.platform === 'linux' && process.getuid() !== 0 && env.NODE_ENV !== 'production' &&
      /^\/tmp\/dsh-newdb\.[A-Za-z0-9]{6}\/data$/.test(data) && /^[a-f0-9]{12}$/.test(runId) &&
      /^linux-drill-[A-Za-z0-9]{6}$/.test(out));
    const allowed = ['PGHOST', 'PGUSER', 'PGPORT', 'PGPASSWORD', 'PGDATABASE', 'PG_BIN', 'PGCONNECT_TIMEOUT'];
    check(!Object.keys(env).some(k => (/^PG/i.test(k) && !allowed.includes(k)) ||
      /^(EC_TEST_PG_RUN|EC_CLINICAL_PG_URL|KNOWLEDGE_PG_DB_MAP|NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH)$|DATABASE_URL$/i.test(k)));
    const { PGHOST: host, PGPORT: port, PGUSER: user, PGPASSWORD: password, PGDATABASE: database } = env;
    check(host === '127.0.0.1' && user === 'k_smoke' && database === 'postgres' &&
      /^[a-f0-9]{52}$/.test(password) && /^[0-9]{5}$/.test(port) && Number(port) >= 20000 && Number(port) <= 65535);
    const url = 'postgresql://' + user + ':' + password + '@' + host + ':' + port + '/postgres';
    check(env.KNOWLEDGE_PG_URL === url);
    const folder = dirname(data);
    const file = join(folder, 'lease.json');
    const parentId = privateId(folder);
    privateId(file, false);
    const lease = JSON.parse(readFileSync(file, 'utf8'));
    const now = Date.now();
    check(lease.version === 1 && lease.runId === runId && lease.created <= now && now < lease.created + LIFETIME &&
      Number.isSafeInteger(lease.created) && lease.port === port && lease.digest === passwordDigest(password) &&
      lease.parentId === parentId && lease.dataId === privateId(data) && lease.data === data &&
      lease.out === out && lease.outId === privateId(join(ROOT, out)) &&
      lease.bin === env.PG_BIN && realpathSync(env.PG_BIN) === env.PG_BIN && env.PSQL_BIN === join(env.PG_BIN, 'psql'));
    ownership(lease, data, env);
    const db = databaseIdentity(env);
    check(db.id === lease.systemId && /^\d+$/.test(db.id) && db.directory === data && db.user === user &&
      db.database === database && db.address === host && String(db.port) === port && db.loopback === host &&
      db.cluster === 'dsh_' + runId && Math.abs(db.start - Number(lease.pgStarted)) <= 3);
    ownership(lease, data, env);
    return Object.freeze({ mode: 'LINUX_ENGINEERING_ONLY', operation: lease.mode, host, port, user, password, database,
      adminDatabase: database, url, adminUrl: url, runId, dataDir: data });
  } catch {
    throw new Error('LINUX_DRILL_PG_IDENTITY_REQUIRED');
  }
}

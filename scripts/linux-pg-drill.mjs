// Dedicated Linux-only evidence runner. Never emits official receipts or runs a caller's command.
// From the repository root: PG_BIN=/absolute/pg/bin node scripts/linux-pg-drill.mjs selfcheck
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { waitForOwnedClose } from './lib/linux-drill-close.mjs';
import group from './lib/owned-linux-process-group.cjs';
import { databaseIdentity, LIFETIME, MODES, passwordDigest, privateId, requireLinuxDrillPg, ROOT, task } from './lib/linux-drill-pg.mjs';

const mode = process.argv[2];
const secret = randomBytes(26).toString('hex');
const runId = randomBytes(6).toString('hex');
const create = (file, contents) => writeFileSync(file, contents, { flag: 'wx', mode: 0o600 });
function required(condition, reason) {
  if (!condition) throw new Error(reason);
}
function free() {
  const fs = statfsSync('/tmp');
  return fs.bavail * fs.bsize;
}
function portNumber() {
  return new Promise((accept, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => accept(String(port)));
    });
  });
}
function argv(out) {
  if (mode === 'scenarios') return ['scripts/lib/linux-scenario-suite.mjs'];
  if (mode === 'selfcheck') return ['scripts/lib/linux-drill-selfcheck.mjs'];
  if (mode === 'golden') return ['scripts/verify-knowledge-golden.mjs', '--linux-drill'];
  if (mode === 'qc' || mode === 'qc-isolation') return ['scripts/clinical-qc-readiness.mjs', '--linux-drill',
    '--evidence', out + '/qc', ...(mode === 'qc-isolation' ? ['--skip-tools'] : [])];
  if (mode === 'control' || mode === 'knowledge') return ['scripts/storage-contract/run.mjs',
    '--adapter', mode + '-pg', '--engineering-pg', '--out', out + '/' + mode + '.json'];
  required(mode === 'upgrade' || mode === 'rollback', 'MODE');
  return ['scripts/upgrade-gate.mjs', '--engineering-pg', '--receipt', out + '/' + mode + '.json',
    ...(mode === 'rollback' ? ['--rollback-contract'] : [])];
}
function start(exe, args, env, output) {
  const child = spawn(exe, args, { detached: true, env, stdio: output ? ['ignore', 'pipe', 'pipe'] : 'ignore' });
  const done = waitForOwnedClose(child);
  const tracked = group.trackOwnedGroup(child);
  if (output) {
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', line => {
        console.log(line.replaceAll(secret, '[redacted]').replace(/postgres(?:ql)?:\/\/\S+/gi, '[connection]'));
      });
    }
  }
  return { child, tracked, done };
}
async function stop(postmaster) {
  if (!postmaster) return true;
  const { child, tracked, done } = postmaster;
  if (tracked.isCurrent()) child.kill('SIGINT'); // PostgreSQL fast shutdown, only the direct child.
  let timeout = false;
  const timer = setTimeout(() => { timeout = true; tracked.terminate(); }, 12_000);
  try {
    const code = await done;
    return !timeout && code === 0;
  } finally { clearTimeout(timer); }
}
async function run() {
  required(process.platform === 'linux' && process.getuid() !== 0 && process.cwd() === ROOT &&
    process.argv.length === 3 && MODES.includes(mode), 'MODE');
  required(process.env.NODE_ENV !== 'production' && !Object.keys(process.env).some(key =>
    (key !== 'PG_BIN' && /^PG/i.test(key)) ||
    /^(EC_TEST_PG_RUN|EC_CLINICAL_PG_URL|KNOWLEDGE_PG_|CLINICAL_DRILL_|NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH)|DATABASE_URL$/i.test(key)),
    'INHERITED_DATABASE_OR_RUNTIME');
  const bin = realpathSync(process.env.PG_BIN || '/invalid/pg-bin');
  required(bin === process.env.PG_BIN && ['initdb', 'psql', 'postgres'].every(name =>
    realpathSync(join(bin, name)) === join(bin, name)), 'PG_BIN');
  required(free() >= 1024 ** 3, 'DISK');
  const port = await portNumber();
  required(Number(port) >= 20000 && Number(port) <= 65535, 'PORT');
  process.umask(0o077);
  const out = basename(mkdtempSync(join(ROOT, 'linux-drill-')));
  const outId = privateId(join(ROOT, out));
  const folder = mkdtempSync('/tmp/dsh-newdb.');
  const parentId = privateId(folder);
  const data = join(folder, 'data');
  const created = Date.now();
  const meta = { engineeringOnly: true, officialApproval: false, mode, runId, workspace: basename(folder) };
  console.log('LINUX_DRILL_OUT=' + out);
  let server, tool, stopped, aborted, lostPipes = false, code = 1;
  function abort() {
    aborted = true;
    if (tool) tool.tracked.terminate();
  }
  process.on('SIGTERM', abort);
  process.on('SIGINT', abort);
  const timer = setInterval(() => {
    try { if (Date.now() >= created + LIFETIME || free() < 512 * 1024 ** 2) abort(); } catch { abort(); }
  }, 750);
  try {
    const base = { PATH: [dirname(process.execPath), bin, '/usr/bin', '/bin'].join(':'), LC_ALL: 'C', HOME: folder };
    const env = { ...base, PG_BIN: bin, PSQL_BIN: join(bin, 'psql'), PGUSER: 'k_smoke', PGHOST: '127.0.0.1',
      PGPORT: port, PGPASSWORD: secret, PGDATABASE: 'postgres', PGCONNECT_TIMEOUT: '5',
      CLINICAL_DRILL_PG_DATA: data, CLINICAL_DRILL_LEASE_ID: runId, CLINICAL_DRILL_OUT: out,
      KNOWLEDGE_PG_URL: 'postgresql://k_smoke:' + secret + '@127.0.0.1:' + port + '/postgres' };
    const pw = join(folder, 'initial');
    create(pw, secret + '\n');
    const init = spawnSync(join(bin, 'initdb'), ['-D', data, '-U', env.PGUSER, '--auth=scram-sha-256',
      '--no-locale', '--encoding=UTF8', '--pwfile=' + pw], { env: base, timeout: 30000, killSignal: 'SIGKILL' });
    unlinkSync(pw);
    required(init.status === 0, 'INIT');
    server = start(join(bin, 'postgres'), ['-D', data, '-p', port, '-h', env.PGHOST, '-c', 'unix_socket_directories=',
      '-c', 'jit=off', '-c', 'cluster_name=dsh_' + runId], base, false);
    const pidFile = join(data, 'postmaster.pid');
    let lines;
    for (let i = 0; i < 300; i++) {
      required(!aborted && server.tracked.isCurrent(), 'SERVER_OWNER');
      if (existsSync(pidFile)) {
        lines = readFileSync(pidFile, 'utf8').split('\n');
        if (lines[7]?.trim() === 'ready') break;
      }
      await delay(60);
    }
    required(lines?.[7]?.trim() === 'ready' && lines[0] === String(server.child.pid), 'READY');
    const db = databaseIdentity(env);
    create(join(folder, 'lease.json'), JSON.stringify({ version: 1, runId, mode, port, created, bin, out, outId, parentId,
      data, dataId: privateId(data), owner: task(process.pid), daemon: task(server.child.pid), pgStarted: lines[2],
      systemId: db.id, digest: passwordDigest(secret) }));
    requireLinuxDrillPg(env);
    required(!aborted, 'ABORTED');
    const command = argv(out);
    required(realpathSync(command[0]) === join(ROOT, command[0]), 'ENTRY');
    tool = start(process.execPath, command, env, true);
    required(tool.tracked.isCurrent(), 'COMMAND_OWNER');
    const status = await tool.done;
    lostPipes = status === null;
    code = status ?? 1;
    if (lostPipes) console.error('Child output did not close after exit. Possible live descendant.');
    tool = undefined;
    requireLinuxDrillPg(env);
    required(!aborted && privateId(join(ROOT, out)) === outId, 'ABORTED');
  } catch (err) {
    code = 1;
    const key = /^[A-Z_]{1,50}$/.test(err.message) ? err.message : 'RUNTIME';
    console.error('Linux PG engineering drill refused (' + key + ')');
  } finally {
    clearInterval(timer);
    if (tool) tool.tracked.terminate();
    stopped = await stop(server);
    const clean = !lostPipes && stopped && privateId(folder) === parentId && !existsSync(join(data, 'postmaster.pid'));
    if (clean) rmSync(folder, { recursive: true, force: false });
    else console.error('Unconfirmed shutdown. Scratch directory retained: ' + basename(folder));
    if (!clean || aborted) code = 1;
    required(privateId(join(ROOT, out)) === outId, 'OUT');
    create(join(ROOT, out, 'result.json'), JSON.stringify({ ...meta, exitCode: code, cleaned: clean }, null, 2) + '\n');
    process.exitCode = code;
    process.off('SIGTERM', abort);
    process.off('SIGINT', abort);
  }
}
run().catch(error => {
  const reason = ['MODE', 'INHERITED_DATABASE_OR_RUNTIME', 'PG_BIN', 'DISK', 'PORT'].includes(error.message)
    ? error.message : 'RUNTIME';
  console.error('Linux PG engineering drill requires a clean Linux test environment, absolute PG_BIN and one registered mode (' + reason + ').');
  process.exitCode = 2;
});

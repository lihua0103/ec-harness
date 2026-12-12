// psql 作为 PG 访问层的语义验证：把事务/回滚/唯一冲突/行锁/并发认领做成可重复脚本，末尾打 PASS/FAIL。
// 用法：PGPASSWORD=123456 node scripts/pg-adapter/probe-psql-semantics.mjs
// 依赖：本机 PostgreSQL 18 的 psql.exe（路径可用 PSQL_BIN 覆盖）。
// 会在 PG 里自建测试库 ecpsql_probe（若不存在），只动该库内自建表。
import { spawnSync } from 'node:child_process';
import { runQuery, runScript, parsePgError, __internals } from './psql-exec.mjs';

const PSQL = __internals.PSQL_BIN;
const HOST = 'localhost';
const PORT = '5432';
const USER = 'postgres';
const DB = 'ecpsql_probe';
const results = [];

function record(name, pass, evidence) {
  results.push({ name, pass, evidence });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${evidence ? `  —  ${evidence}` : ''}`);
}

/** 同步跑 psql（仅用于建库这种单发命令）。 */
function psqlSync(args, stdin) {
  return spawnSync(PSQL, args, {
    env: { ...process.env, PGOPTIONS: '-c lc_messages=C' },
    input: stdin,
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
  });
}

function ensureDatabase() {
  const probe = psqlSync(['-X', '-q', '-A', '-t', '-h', HOST, '-p', PORT, '-U', USER, '-d', 'postgres', '-c', `select 1 from pg_database where datname='${DB}'`]);
  if (probe.stdout.trim() !== '1') {
    const created = psqlSync(['-X', '-q', '-A', '-t', '-h', HOST, '-p', PORT, '-U', USER, '-d', 'postgres', '-c', `create database ${DB}`]);
    if (created.status !== 0) throw new Error(`建库失败：${created.stderr}`);
  }
}

const conn = { host: HOST, port: Number(PORT), user: USER, database: DB, password: process.env.PGPASSWORD ?? '' };

async function resetSchema() {
  await runScript(`
drop table if exists probe_lock;
drop table if exists probe_claim;
create table probe_lock(id int primary key, v int);
insert into probe_lock values (1, 0);
create table probe_claim(id bigserial primary key, claim_key text unique, owner text);
`, conn);
}

async function testTransactionAndRollback() {
  await runScript('BEGIN; insert into probe_lock values (2, 0); ROLLBACK;', conn);
  const rows = await runQuery('select coalesce(json_agg(row_to_json(x)), \'[]\') from (select id from probe_lock order by id) x;', {}, conn);
  const ids = rows.map((r) => r.id);
  record('事务提交/回滚：ROLLBACK 后数据不落库', JSON.stringify(ids) === '[1]', `ids=${JSON.stringify(ids)}`);

  const script = await runScript(`
BEGIN;
SAVEPOINT sp1;
insert into probe_lock values (3, 0);
ROLLBACK TO SAVEPOINT sp1;
insert into probe_lock values (4, 0);
COMMIT;
`, conn);
  const after = await runQuery('select coalesce(json_agg(row_to_json(x)), \'[]\') from (select id from probe_lock order by id) x;', {}, conn);
  const afterIds = after.map((r) => r.id);
  record('嵌套 savepoint：回滚到 sp1 后继续提交', script.code === 0 && JSON.stringify(afterIds) === '[1,4]', `code=${script.code} ids=${JSON.stringify(afterIds)}`);
}

async function testUniqueViolation() {
  let caught;
  try {
    await runQuery("insert into probe_lock values (1, 0);", {}, conn);
  } catch (error) {
    caught = error;
  }
  const parsed = caught ? { sqlState: caught.code, constraint: caught.constraint } : parsePgError('');
  const ok = caught?.code === '23505' && caught?.constraint === 'probe_lock_pkey';
  record('唯一约束冲突：SQLSTATE=23505 且能取到约束名', ok, `sqlState=${parsed.sqlState} constraint=${parsed.constraint}`);
}

async function testRowLock() {
  // A 会话持锁 1.5s，B 会话同时抢同一行，测 B 的阻塞时长。
  const holder = runScript(`
BEGIN;
select id from probe_lock where id=1 for update;
select pg_sleep(1.5);
COMMIT;
`, conn);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const start = Date.now();
  const waiter = await runScript('BEGIN; select id from probe_lock where id=1 for update; COMMIT;', conn);
  const blockedMs = Date.now() - start;
  const held = await holder;
  const ok = waiter.code === 0 && held.code === 0 && blockedMs >= 800;
  record('SELECT FOR UPDATE 行锁：第二会话被阻塞到持锁者提交', ok, `blockedMs=${blockedMs} waiterCode=${waiter.code}`);
}

async function testConcurrentClaim() {
  // 4 个真实子进程同时抢同一 claim_key，期望恰 1 个拿到 id。
  // 用 stdin 脚本模式，因为 psql `-c` 不做变量替换。
  const sql = "insert into probe_claim(claim_key, owner) values('K1', :'owner') on conflict (claim_key) do nothing returning id;\n";
  const workers = Array.from({ length: 4 }, (_, index) => {
    const owner = `w${index + 1}`;
    return new Promise((resolve) => {
      const child = spawnSync(PSQL, [
        '-X', '-q', '-A', '-t', '-h', HOST, '-p', PORT, '-U', USER, '-d', DB,
        '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-v', `owner=${owner}`,
        '-f', '-',
      ], { env: { ...process.env, PGOPTIONS: '-c lc_messages=C' }, input: sql, encoding: 'utf8', timeout: 120000, windowsHide: true });
      resolve({ owner, status: child.status, stdout: child.stdout.trim(), stderr: child.stderr });
    });
  });
  const outcomes = await Promise.all(workers);
  const winners = outcomes.filter((outcome) => outcome.status === 0 && outcome.stdout.length > 0);
  const count = await runQuery('select coalesce(json_agg(row_to_json(x)), \'[]\') from (select count(*)::int as n from probe_claim) x;', {}, conn);
  const total = count[0]?.n;
  const ok = winners.length === 1 && total === 1;
  record('4 进程并发认领互斥：恰 1 个拿到 id', ok, `winners=${winners.length}(${winners.map((w) => w.owner).join(',')}) rows=${total}`);
}

async function testReturningAndCas() {
  const inserted = await runScript("insert into probe_lock values (5, 7) returning id, v;", conn);
  const casHit = await runScript('update probe_lock set v=v+1 where id=5 and v=7 returning id, v;', conn);
  const casMiss = await runScript('update probe_lock set v=v+1 where id=5 and v=999 returning id, v;', conn);
  const ok = inserted.rows.length === 1 && casHit.rows.length === 1 && casMiss.rows.length === 0;
  record('RETURNING 与 CAS 更新：命中/未命中可区分', ok,
    `insert=${JSON.stringify(inserted.rows)} casHit=${JSON.stringify(casHit.rows)} casMiss=${JSON.stringify(casMiss.rows)}`);
}

async function main() {
  if (!process.env.PGPASSWORD) {
    console.error('需要 PGPASSWORD 环境变量');
    return 1;
  }
  ensureDatabase();
  await resetSchema();
  await testTransactionAndRollback();
  await testUniqueViolation();
  await testRowLock();
  await testConcurrentClaim();
  await testReturningAndCas();

  const failed = results.filter((item) => !item.pass);
  console.log(`\n汇总：${results.length - failed.length}/${results.length} PASS`);
  for (const item of failed) console.log(`  失败：${item.name}`);
  return failed.length === 0 ? 0 : 1;
}

main().then((code) => process.exit(code)).catch((error) => {
  console.error(`probe 异常：${error?.message ?? error}`);
  process.exit(2);
});

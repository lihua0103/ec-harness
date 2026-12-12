// pg_dump 双摘要自测：临时库 → 备份 → 校验通过 → 再备份（内容摘要可跨 dump 比对）
// → 篡改 dump 1 字节 → 校验 exit 1 → 清理临时库。
// 数据全为合成值；需要本机 PostgreSQL（PGHOST/PGPORT/PGUSER/PGPASSWORD 可覆盖），
// 不可用时整组 skip 并打印原因。客户端二进制解析与 pg-dump-backup.mjs 保持一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./pg-dump-backup.mjs', import.meta.url));
const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);

function pgBinDir() {
  for (const configured of [process.env.EC_CLINICAL_PG_BIN, process.env.PG_BIN]) {
    if (configured && existsSync(join(configured, exe('pg_dump')))) return configured;
  }
  if (spawnSync(exe('pg_dump'), ['--version'], { stdio: 'ignore' }).status === 0) return '';
  if (process.platform === 'win32') {
    const root = 'C:/Program Files/PostgreSQL';
    if (existsSync(root)) {
      const versions = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
      for (const version of versions) {
        const candidate = join(root, version, 'bin');
        if (existsSync(join(candidate, exe('pg_dump')))) return candidate;
      }
    }
  }
  return null;
}

const BIN = pgBinDir();
const tool = (name) => (BIN === null ? exe(name) : join(BIN, exe(name)));

function psql(database, sql) {
  return spawnSync(
    tool('psql'),
    [
      '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1',
      '-h', process.env.PGHOST ?? '127.0.0.1',
      '-p', String(process.env.PGPORT ?? 5432),
      '-U', process.env.PGUSER ?? 'postgres',
      '-d', database,
      '-c', sql,
    ],
    { encoding: 'utf8', env: process.env, timeout: 30000 },
  );
}

const available = (() => {
  if (BIN === null) return false;
  try {
    return psql('postgres', 'SELECT 1;').status === 0;
  } catch {
    return false;
  }
})();

function runBackup(db, out) {
  return spawnSync(process.execPath, [SCRIPT, '--db', db, '--out', out], {
    encoding: 'utf8',
    env: process.env,
    timeout: 120000,
  });
}

function runVerify(dir) {
  return spawnSync(process.execPath, [SCRIPT, '--verify', dir], {
    encoding: 'utf8',
    env: process.env,
    timeout: 120000,
  });
}

const suffix = Math.random().toString(36).slice(2, 10);
const TEST_DB = `pgdumptest_${suffix}`;

test('pg_dump 双摘要：备份→校验→篡改拒绝', { skip: available ? false : '本机 PostgreSQL 不可用（PGHOST/PGPORT/PGUSER/PGPASSWORD）' }, (t) => {
  const dirs = [];
  t.after(() => {
    psql('postgres', `DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE);`);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  const created = psql('postgres', `CREATE DATABASE "${TEST_DB}";`);
  assert.equal(created.status, 0, created.stderr);
  const seeded = psql(TEST_DB, 'CREATE TABLE probe_rows(id integer PRIMARY KEY, label text NOT NULL); INSERT INTO probe_rows VALUES (1, \'alpha\'), (2, \'beta\');');
  assert.equal(seeded.status, 0, seeded.stderr);

  const out1 = mkdtempSync(join(tmpdir(), 'pg-dump-backup-'));
  const out2 = mkdtempSync(join(tmpdir(), 'pg-dump-backup-'));
  dirs.push(out1, out2);

  const first = runBackup(TEST_DB, out1);
  assert.equal(first.status, 0, first.stderr);
  const dumpFile = `${TEST_DB}.pgdump`;
  for (const name of [dumpFile, `${dumpFile}.sha256`, `${dumpFile}.content.sha256`, 'manifest.json']) {
    assert.ok(existsSync(join(out1, name)), `${name} 应存在`);
  }
  const manifest = JSON.parse(readFileSync(join(out1, 'manifest.json'), 'utf8'));
  assert.match(manifest.dump.sha256, /^[a-f0-9]{64}$/);
  assert.match(manifest.content.sha256, /^[a-f0-9]{64}$/);

  const verified = runVerify(out1);
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /PASS/);

  // custom 格式的字节不可复现，但内容摘要必须跨两次 dump 相等（迁移前后比对的前提）。
  const second = runBackup(TEST_DB, out2);
  assert.equal(second.status, 0, second.stderr);
  const manifest2 = JSON.parse(readFileSync(join(out2, 'manifest.json'), 'utf8'));
  assert.equal(manifest2.content.sha256, manifest.content.sha256, '同一库两次 dump 的内容摘要应相等');

  // 篡改归档 1 字节：文件摘要必失配，verify 必须 exit 1。
  const dumpPath = join(out1, dumpFile);
  const bytes = readFileSync(dumpPath);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  writeFileSync(dumpPath, bytes);
  const tampered = runVerify(out1);
  assert.notEqual(tampered.status, 0, '篡改后 verify 应失败');
  assert.match(`${tampered.stdout}${tampered.stderr}`, /FAIL/);
});

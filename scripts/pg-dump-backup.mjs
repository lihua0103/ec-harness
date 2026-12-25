#!/usr/bin/env node
// pg_dump 双摘要备份与校验（ADR-0007 §8.3）。
//
// 用法：
//   备份：node scripts/pg-dump-backup.mjs --db <库名> --out <目录>
//   校验：node scripts/pg-dump-backup.mjs --verify <目录>
//
// 产物（备份目录内）：
//   <库名>.pgdump                 pg_dump -Fc 归档
//   <库名>.pgdump.sha256          文件摘要（归档字节的 sha256）
//   <库名>.pgdump.content.sha256  内容摘要（归档解压出的 SQL 逻辑内容 sha256）
//   manifest.json                 库名、时间、大小与两个摘要
//
// 两个摘要的用途不同：
//   - 文件摘要用于篡改检测：归档里翻转 1 字节即失配，verify exit 1。
//   - 内容摘要在 dump 字节不可复现（custom 格式内嵌时间戳与 TOC 号）的前提下，
//     给出可跨两次 dump 比较的库级逻辑内容证据：解压 SQL 后去掉 pg_dump 18 每次
//     随机生成的 `\restrict`/`\unrestrict` 行，其余逐字节进 sha256。同一库两次
//     dump 的内容摘要相等，迁移前后各取一次即可比对。
//
// 连接参数只从环境变量读取（PGHOST/PGPORT/PGUSER/PGPASSWORD），不写进代码与产物；
// 客户端二进制按 EC_CLINICAL_PG_BIN > PG_BIN > PATH > Windows 默认安装目录解析。
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const FORMAT = 'pg-dump-backup/v1';
const RESTRICT_PREFIXES = ['\\restrict ', '\\unrestrict '];

function fail(message, code = 1) {
  console.error(`pg-dump-backup: ${message}`);
  process.exit(code);
}

function usage() {
  console.error('用法：node scripts/pg-dump-backup.mjs --db <库名> --out <目录>');
  console.error('      node scripts/pg-dump-backup.mjs --verify <目录>');
  process.exit(2);
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db') options.db = argv[++i];
    else if (arg === '--out') options.out = argv[++i];
    else if (arg === '--verify') options.verify = argv[++i];
    else if (arg === '--help' || arg === '-h') usage();
    else fail(`未知参数 ${arg}`, 2);
  }
  return options;
}

/** 解析 pg_dump/pg_restore/psql 所在目录：显式配置优先，其次 PATH，最后 Windows 默认安装根。 */
function pgBinDir() {
  const exe = process.platform === 'win32' ? 'pg_dump.exe' : 'pg_dump';
  for (const configured of [process.env.EC_CLINICAL_PG_BIN, process.env.PG_BIN]) {
    if (configured && existsSync(join(configured, exe))) return configured;
  }
  if (spawnSync(exe, ['--version'], { stdio: 'ignore' }).status === 0) return '';
  if (process.platform === 'win32') {
    const root = 'C:/Program Files/PostgreSQL';
    if (existsSync(root)) {
      const versions = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
      for (const version of versions) {
        const candidate = join(root, version, 'bin');
        if (existsSync(join(candidate, exe))) return candidate;
      }
    }
  }
  return null;
}

const BIN_DIR = pgBinDir();

function pgTool(name) {
  if (BIN_DIR === null) fail(`找不到 ${name}；设置 EC_CLINICAL_PG_BIN 指向 PostgreSQL bin 目录`);
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  return BIN_DIR === '' ? exe : join(BIN_DIR, exe);
}

function connectionArgs(database) {
  const args = ['-h', process.env.PGHOST ?? '127.0.0.1', '-p', String(process.env.PGPORT ?? 5432), '-U', process.env.PGUSER ?? 'postgres'];
  if (database) args.push('-d', database);
  return args;
}

function toolVersion(name) {
  const result = spawnSync(pgTool(name), ['--version'], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : 'unknown';
}

function serverVersion() {
  const result = spawnSync(pgTool('psql'), [...connectionArgs(undefined), '-X', '-A', '-t', '-c', 'show server_version'], {
    encoding: 'utf8',
    env: process.env,
  });
  return result.status === 0 ? result.stdout.trim() : 'unknown';
}

function sha256File(path) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

/** 内容摘要：pg_restore 把归档还原成 SQL 文本，逐行过滤随机 `\restrict`/`\unrestrict` 后 sha256。 */
function sha256DumpContent(path) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(pgTool('pg_restore'), ['--no-owner', '--no-privileges', '-f', '-', path], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const hash = createHash('sha256');
    let pending = Buffer.alloc(0);
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      let newline;
      while ((newline = pending.indexOf(0x0a)) >= 0) {
        const line = pending.subarray(0, newline + 1);
        pending = pending.subarray(newline + 1);
        const text = line.toString('utf8');
        if (RESTRICT_PREFIXES.some((prefix) => text.startsWith(prefix))) continue;
        hash.update(line);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`pg_restore 解压失败（exit ${code}）：${stderr.trim()}`));
        return;
      }
      if (pending.length > 0) hash.update(pending);
      resolvePromise(hash.digest('hex'));
    });
  });
}

function writeSidecar(path, digest, file) {
  writeFileSync(path, `${digest}  ${file}\n`);
}

function readSidecar(path) {
  const match = /^([a-f0-9]{64})\b/m.exec(readFileSync(path, 'utf8'));
  return match ? match[1] : null;
}

function runDump(database, outFile) {
  const result = spawnSync(
    pgTool('pg_dump'),
    ['--format=custom', '--no-owner', '--no-privileges', '--no-password', ...connectionArgs(database), '--file', outFile],
    { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, env: process.env },
  );
  if (result.status !== 0) {
    const stderr = (result.stderr ?? '').toString().trim();
    fail(`pg_dump ${database} 失败（exit ${result.status}）：${stderr}`);
  }
}

async function backup(options) {
  if (!options.db || !options.out) usage();
  // S-13：--db 只允许单个数据库名，禁止路径成分被拼进 dump 文件名造成输出目录逃逸。
  const database = String(options.db);
  if (database !== basename(database) || database.startsWith('.')) fail(`--db 必须是单个数据库名（不含路径成分）：${database}`);
  const outDir = resolve(options.out);
  const dumpFile = `${database}.pgdump`;
  const dumpPath = join(outDir, dumpFile);
  if (existsSync(join(outDir, 'manifest.json'))) fail(`目标目录已有 manifest.json，拒绝覆盖：${outDir}`);
  mkdirSync(outDir, { recursive: true });
  runDump(options.db, dumpPath);
  const bytes = statSync(dumpPath).size;
  const fileDigest = await sha256File(dumpPath);
  let contentDigest;
  try {
    contentDigest = await sha256DumpContent(dumpPath);
  } catch (error) {
    fail(`内容摘要计算失败：${error instanceof Error ? error.message : String(error)}`);
  }
  writeSidecar(join(outDir, `${dumpFile}.sha256`), fileDigest, dumpFile);
  writeSidecar(join(outDir, `${dumpFile}.content.sha256`), contentDigest, dumpFile);
  const manifest = {
    format: FORMAT,
    database: options.db,
    createdAt: new Date().toISOString(),
    serverVersion: serverVersion(),
    pgDumpVersion: toolVersion('pg_dump'),
    dump: { file: dumpFile, bytes, sha256: fileDigest },
    content: {
      file: `${dumpFile}.content.sha256`,
      sha256: contentDigest,
      algorithm: 'sha256(pg_restore SQL, \\restrict/\\unrestrict lines removed)',
    },
  };
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`backup ${options.db}: ${dumpPath}`);
  console.log(`  bytes          ${bytes}`);
  console.log(`  file sha256    ${fileDigest}`);
  console.log(`  content sha256 ${contentDigest}`);
}

async function verify(options) {
  if (!options.verify) usage();
  const dir = resolve(options.verify);
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) fail(`缺少 manifest.json：${manifestPath}`);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    fail(`manifest.json 不可解析：${error instanceof Error ? error.message : String(error)}`);
  }
  if (manifest.format !== FORMAT) fail(`manifest 格式不支持：${String(manifest.format)}`);
  // S-13：manifest 的文件字段必须是备份目录内的单个文件名（形状 + 包含校验），防穿越读/替换任意文件。
  const manifestFile = (value, label) => {
    if (typeof value !== 'string' || value.length === 0 || value !== basename(value) || value.startsWith('.'))
      fail(`${label} 必须是备份目录内的单个文件名：${value === undefined ? '缺失' : JSON.stringify(value)}`);
    return value;
  };
  const dumpFile = manifestFile(manifest.dump?.file, 'manifest.dump.file');
  const contentFile = manifestFile(manifest.content?.file, 'manifest.content.file');
  const dumpPath = join(dir, dumpFile);
  const problems = [];
  if (!existsSync(dumpPath)) {
    fail(`dump 缺失：${dumpPath}`);
  }
  const bytes = statSync(dumpPath).size;
  if (bytes !== manifest.dump.bytes) problems.push(`BYTES_MISMATCH:${bytes}!=${manifest.dump.bytes}`);
  const fileDigest = await sha256File(dumpPath);
  if (fileDigest !== manifest.dump.sha256) problems.push('FILE_DIGEST_MISMATCH');
  const fileSidecar = join(dir, `${basename(dumpPath)}.sha256`);
  if (!existsSync(fileSidecar)) problems.push('FILE_SIDECAR_MISSING');
  else if (readSidecar(fileSidecar) !== fileDigest) problems.push('FILE_SIDECAR_MISMATCH');
  let contentDigest = null;
  try {
    contentDigest = await sha256DumpContent(dumpPath);
  } catch (error) {
    problems.push(`CONTENT_UNREADABLE:${error instanceof Error ? error.message : String(error)}`);
  }
  if (contentDigest !== null) {
    if (contentDigest !== manifest.content.sha256) problems.push('CONTENT_DIGEST_MISMATCH');
    const contentSidecar = join(dir, contentFile);
    if (!existsSync(contentSidecar)) problems.push('CONTENT_SIDECAR_MISSING');
    else if (readSidecar(contentSidecar) !== contentDigest) problems.push('CONTENT_SIDECAR_MISMATCH');
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`verify ${manifest.database}: FAIL ${problem}`);
    process.exit(1);
  }
  console.log(`verify ${manifest.database}: file sha256 OK (${fileDigest})`);
  console.log(`verify ${manifest.database}: content sha256 OK (${contentDigest})`);
  console.log(`verify ${manifest.database}: PASS`);
}

const options = parseArgs(process.argv.slice(2));
if (options.verify !== undefined) {
  await verify(options);
} else {
  await backup(options);
}

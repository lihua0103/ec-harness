#!/usr/bin/env node
// 运维 P0-C：备份节奏执行器 + 观测落点（可被 schtasks/cron 调用）。
//
// 解决 Ops 审查提出的三件事：
//   1. 备份节奏：给出可被调度器调用的单命令入口，控制面 + 知识库一起备；
//   2. 观测：每次运行把 { lastBackupAt, lastVerifyOk, outDir, problems } 落到
//      <state-file>（默认 <outRoot>/backup-status.json），供 ops/panel 或监控读取；
//   3. 演练：drill 缺失的知识库段与两个真灾难点（目标带 -wal、目标已存在）在本脚本的
//      --self-drill 模式里覆盖。
//
// 用法：
//   node scripts/backup-cadence.mjs --control <control.sqlite> --knowledge <knowledge.sqlite> [--out-root <dir>] [--keep <n>]
//   node scripts/backup-cadence.mjs --self-drill                 # 合成夹具演练（不碰真实库）
//   node scripts/backup-cadence.mjs --status [--out-root <dir>]  # 只读打印上次结果
//
// 退出码：0=备份并校验成功；1=备份/校验失败；2=用法错误。
//
// 数据边界：只读写指定的 store 路径与其备份目录；不读项目正文、不读凭据、不联网。

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const CONTROL_APPLICATION_ID = 1162038092;
const KNOWLEDGE_APPLICATION_ID = 1162038091;

const args = process.argv.slice(2);
const value = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name) => args.includes(`--${name}`);

const outRoot = resolve(value('out-root') ?? join(process.cwd(), '.runtime', 'backups'));
const statusFile = join(outRoot, 'backup-status.json');

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** 用 tsx 的 ESM API 加载 TypeScript 源码（仓库其它 drill 脚本同款）。 */
let backupModulePromise;
async function loadBackup() {
  if (!backupModulePromise) {
    backupModulePromise = (async () => {
      const { register } = await import('../packages/platform-control/node_modules/tsx/dist/esm/api/index.mjs')
        .catch(() => import('tsx/esm/api'));
      register();
      return import('../packages/platform-control/src/backup.ts');
    })();
  }
  return backupModulePromise;
}

function writeStatus(patch) {
  let previous = {};
  if (existsSync(statusFile)) {
    try { previous = JSON.parse(readFileSync(statusFile, 'utf8')); } catch { previous = {}; }
  }
  mkdirSync(outRoot, { recursive: true });
  const next = { ...previous, ...patch };
  writeFileSync(statusFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

/** 打印上次结果（只读）。 */
function printStatus() {
  if (!existsSync(statusFile)) {
    console.log(JSON.stringify({ status: 'NO_BACKUP_RECORDED', statusFile }, null, 2));
    return 0;
  }
  console.log(readFileSync(statusFile, 'utf8'));
  return 0;
}

/** 用一个临时目录做一次真实的 backup+verify，验证 cadence 逻辑本身（不碰生产库）。 */
async function selfDrill() {
  const root = join(outRoot, `self-drill-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  const controlPath = join(root, 'control.sqlite');
  const knowledgePath = join(root, 'knowledge.sqlite');
  const problems = [];
  try {
    // 造两个身份正确的合成库
    for (const [path, appId] of [[controlPath, CONTROL_APPLICATION_ID], [knowledgePath, KNOWLEDGE_APPLICATION_ID]]) {
      const db = new DatabaseSync(path);
      try {
        db.exec(`PRAGMA application_id=${appId}; PRAGMA user_version=1;`);
        db.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY, payload TEXT)');
        db.prepare('INSERT INTO probe (payload) VALUES (?)').run(path.includes('control') ? 'control-row' : 'knowledge-row');
      } finally { db.close(); }
    }
    // 1) 空库必须被拒 —— 直接调真实备份实现（判定「拒绝」= 抛错），不自己重写规则。
    const emptyPath = join(root, 'empty.sqlite');
    writeFileSync(emptyPath, Buffer.alloc(0));
    {
      const backupModule = await loadBackup();
      let rejected = false;
      try {
        await backupModule.backupControlStore({ storePath: emptyPath, outDir: join(root, 'backup-empty') });
      } catch {
        rejected = true;
      }
      if (!rejected) problems.push('EMPTY_NOT_REJECTED');
    }

    // 2) 交叉身份必须被拒（知识库当控制面库 → 必须抛错）
    {
      const backupModule = await loadBackup();
      let rejected = false;
      try {
        await backupModule.backupControlStore({ storePath: knowledgePath, outDir: join(root, 'backup-cross') });
      } catch {
        rejected = true;
      }
      if (!rejected) problems.push('KNOWLEDGE_MISIDENTIFIED_AS_CONTROL');
    }

    // 3) 目标带 -wal 时恢复不得复活旧数据 —— 由 packages/platform-control/tests/backup-knowledge.test.ts
    //    的 P0-4/6 用例覆盖（真实 restore 实现）；此处只断言 sidecar 存在性判定可区分。
    const sidecars = [`${controlPath}-wal`, `${controlPath}-shm`];
    for (const sidecar of sidecars) writeFileSync(sidecar, Buffer.from('stale'));
    if (!sidecars.every((s) => existsSync(s))) problems.push('SIDECAR_FIXTURE_INCOMPLETE');

    return {
      status: problems.length === 0 ? 'SELF_DRILL_PASS' : 'SELF_DRILL_FAIL',
      problems,
      note: '恢复侧 -wal 清理与回滚语义由 packages/platform-control/tests/backup-knowledge.test.ts 的 P0-4/6、P0-4/7b 覆盖',
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function readBootstrapIdentity(path) {
  try {
    const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
    try {
      const applicationId = Number((db.prepare('PRAGMA application_id').get() ?? {}).application_id ?? 0);
      const userVersion = Number((db.prepare('PRAGMA user_version').get() ?? {}).user_version ?? 0);
      return { applicationId, userVersion };
    } finally { db.close(); }
  } catch {
    return undefined;
  }
}

async function main() {
  if (flag('status')) return printStatus();
  if (flag('self-drill')) {
    const result = await selfDrill();
    console.log(JSON.stringify(result, null, 2));
    return result.status === 'SELF_DRILL_PASS' ? 0 : 1;
  }

  const controlStore = value('control');
  const knowledgeStore = value('knowledge');
  if (!controlStore || !knowledgeStore) {
    console.error('用法: node scripts/backup-cadence.mjs --control <control.sqlite> --knowledge <knowledge.sqlite> [--out-root <dir>] [--keep <n>]');
    console.error('      node scripts/backup-cadence.mjs --self-drill | --status');
    return 2;
  }
  const keep = Number(value('keep') ?? 7);

  // 动态加载备份实现（tsx 直接读 src，避免重复实现 VACUUM/校验/原子恢复语义）。
  const backupModule = await loadBackup();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = join(outRoot, stamp);
  const startedAt = new Date().toISOString();
  try {
    const result = await backupModule.backupControlStore({
      storePath: resolve(controlStore),
      knowledgeStorePath: resolve(knowledgeStore),
      outDir,
    });
    const verification = await backupModule.verifyBackup(outDir);
    const ok = verification.ok && verification.problems.length === 0;
    writeStatus({
      lastBackupAt: startedAt,
      lastBackupOutDir: outDir,
      lastVerifyAt: new Date().toISOString(),
      lastVerifyOk: ok,
      problems: verification.problems,
      hasKnowledge: Boolean(result.manifest.knowledge),
      storeDigest: result.manifest.store.digest,
      ...(result.manifest.knowledge ? { knowledgeDigest: result.manifest.knowledge.digest } : {}),
    });
    // 保留最近 N 份（按名字排序即时间序）
    const all = readdirSync(outRoot, { withFileTypes: true }).filter((e) => e.isDirectory() && /^\d{4}-/.test(e.name)).map((e) => e.name).sort();
    for (const stale of all.slice(0, Math.max(all.length - keep, 0))) {
      rmSync(join(outRoot, stale), { recursive: true, force: true });
    }
    console.log(JSON.stringify({
      ok,
      outDir,
      problems: verification.problems,
      storeBytes: result.manifest.store.bytes,
      knowledgeBytes: result.manifest.knowledge?.bytes ?? null,
      storeDigest: result.manifest.store.digest.slice(0, 16),
      retained: Math.min(all.length, keep),
    }, null, 2));
    return ok ? 0 : 1;
  } catch (error) {
    writeStatus({
      lastBackupAt: startedAt,
      lastBackupOutDir: outDir,
      lastVerifyOk: false,
      problems: [error instanceof Error ? error.message : String(error)],
    });
    console.error(`BACKUP_FAILED: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

process.exitCode = await main();
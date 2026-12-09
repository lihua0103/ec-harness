#!/usr/bin/env node
/**
 * D27 · 备份恢复合成演练脚本（可复跑）
 *
 * 在临时目录对合成 store 完整执行：
 *   backup → 逐项校验 → （篡改一个字节）→ verify 拒绝 → restore 被阻止 →
 *   从干净备份 restore → store/产物摘要与数据逐项核对 → 死信重放授权负测
 * 全程记录带时间戳的时间线（timeline.ndjson）与授权审计（audit.ndjson）。
 *
 * 用法：
 *   node scripts/drill-backup-restore.cjs                 # 退出码即结论，详见下表
 *   node scripts/drill-backup-restore.cjs --keep          # 保留临时目录便于查看
 *   node scripts/drill-backup-restore.cjs --evidence <dir># 指定证据输出目录
 *
 * 退出码：
 *   0 = 全部检查通过（演练全绿）
 *   1 = 有断言未通过（演练失败，打印失败步骤）
 *   2 = 环境/脚本级异常（例如加载 TS 源码失败）
 *
 * 说明：脚本通过 tsx 的 CJS 钩子直接加载 packages/platform-control/src 的 TypeScript 源码，
 * 复用的是生产同款 backupControlStore / verifyBackup / restoreBackup 与 authorizeOpsReplay，
 * 不是另写一份逻辑。真实目标环境的备份/恢复演练不在本脚本内（见 docs/DEV-D27-DRILL.md 的 NOT_RUN）。
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');

const repoRoot = path.resolve(__dirname, '..');
const pkgRequire = createRequire(path.join(repoRoot, 'packages', 'platform-control', 'package.json'));

// ── 通过 tsx 注册 TS 加载钩子，直接 require .ts 源码 ──
let backupMod;
let policyMod;
try {
  pkgRequire('tsx/cjs/api').register();
  backupMod = require(path.join(repoRoot, 'packages', 'platform-control', 'src', 'backup.ts'));
  policyMod = require(path.join(repoRoot, 'packages', 'platform-control', 'src', 'policy.ts'));
} catch (error) {
  console.error('[D27] 无法加载平台源码（需要 packages/platform-control 下的 tsx）:', error);
  process.exit(2);
}
const { backupControlStore, verifyBackup, restoreBackup, authorizeOpsReplay } = backupMod;
const { LocalOperatorPolicy } = policyMod;
const { DatabaseSync } = require('node:sqlite');

const args = process.argv.slice(2);
const keep = args.includes('--keep');
const evidenceFlag = args.indexOf('--evidence');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const existsSync = (p) => fs.existsSync(p);

const timeline = [];
const audit = [];
const failures = [];

function record(step, status, detail) {
  const entry = { at: new Date().toISOString(), step, status, ...(detail === undefined ? {} : { detail }) };
  timeline.push(entry);
  const tag = status === 'PASS' ? '✔' : status === 'FAIL' ? '✖' : '•';
  console.log(`${tag} [D27] ${step}${detail === undefined ? '' : ' — ' + JSON.stringify(detail)}`);
}
function check(condition, step, detail) {
  if (condition) {
    record(step, 'PASS', detail);
    return true;
  }
  record(step, 'FAIL', detail);
  failures.push(step);
  return false;
}

function seedSyntheticStore(storePath) {
  const db = new DatabaseSync(storePath);
  try {
    // 备份入口（P0-1）只接受带平台身份的库：application_id/user_version 全 0 会被拒绝。
    // 这里是合成控制面库，因此写入控制面自己的身份，而不是绕过校验。
    db.exec('PRAGMA application_id=1162038092; PRAGMA user_version=1;');
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('CREATE TABLE works (work_id TEXT PRIMARY KEY, title TEXT)');
    db.exec('CREATE TABLE runs (run_id TEXT PRIMARY KEY, work_id TEXT, state TEXT, goal TEXT)');
    const insertWork = db.prepare('INSERT INTO works (work_id, title) VALUES (?, ?)');
    const insertRun = db.prepare('INSERT INTO runs (run_id, work_id, state, goal) VALUES (?, ?, ?, ?)');
    insertWork.run('work-001', 'D27 合成工作');
    insertRun.run('run-001', 'work-001', 'SUCCEEDED', '演练目标一');
    insertRun.run('run-002', 'work-001', 'QUEUED', '演练目标二');
  } finally {
    db.close();
  }
}

function readRows(storePath) {
  const db = new DatabaseSync(storePath);
  try {
    const works = db.prepare('SELECT work_id, title FROM works ORDER BY work_id').all();
    const runs = db.prepare('SELECT run_id, work_id, state, goal FROM runs ORDER BY run_id').all();
    return { works, runs };
  } finally {
    db.close();
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd27-drill-'));
  const evidenceDir = evidenceFlag >= 0 && args[evidenceFlag + 1]
    ? path.resolve(args[evidenceFlag + 1])
    : path.join(root, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });

  try {
    // ── 0. 合成 store 与产物 ──
    const storePath = path.join(root, 'control.sqlite');
    const artifactsRoot = path.join(root, 'artifacts');
    fs.mkdirSync(artifactsRoot, { recursive: true });
    const artifactA = Buffer.from('sealed artifact payload — D27');
    fs.writeFileSync(path.join(artifactsRoot, 'a.bin'), artifactA);
    fs.writeFileSync(path.join(artifactsRoot, 'b.txt'), 'second artifact');
    seedSyntheticStore(storePath);
    const originalRows = readRows(storePath);
    record('00 合成 store 就绪', 'PASS', {
      works: originalRows.works.length,
      runs: originalRows.runs.length,
      storeSha256: sha256(fs.readFileSync(storePath)),
    });

    // ── 1. 备份 ──
    const cleanDir = path.join(root, 'backup-clean');
    const backup = await backupControlStore({ storePath, artifactsRoot, outDir: cleanDir });
    record('01 备份完成', 'PASS', {
      manifest: backup.manifestPath,
      storeBytes: backup.manifest.store.bytes,
      storeDigest: backup.manifest.store.digest,
      artifactFiles: backup.manifest.artifacts ? backup.manifest.artifacts.files : 0,
    });

    // ── 2. 校验干净备份 ──
    const verifiedClean = await verifyBackup(cleanDir);
    check(verifiedClean.ok === true && verifiedClean.problems.length === 0, '02 干净备份校验通过', {
      ok: verifiedClean.ok,
      problems: verifiedClean.problems,
    });

    // ── 3. 复制并篡改一个字节 ──
    const tamperedDir = path.join(root, 'backup-tampered');
    fs.cpSync(cleanDir, tamperedDir, { recursive: true });
    const tamperedStoreFile = path.join(tamperedDir, backup.manifest.store.file);
    const tamperedBytes = fs.readFileSync(tamperedStoreFile);
    const flipAt = Math.floor(tamperedBytes.length / 2);
    const before = tamperedBytes[flipAt];
    tamperedBytes[flipAt] = before ^ 0xff;
    fs.writeFileSync(tamperedStoreFile, tamperedBytes);
    record('03 篡改备份内 store 一个字节', 'PASS', { offset: flipAt, before, after: tamperedBytes[flipAt] });

    // ── 4. 校验被篡改备份必须被拒绝 ──
    const verifiedTampered = await verifyBackup(tamperedDir);
    check(
      verifiedTampered.ok === false && verifiedTampered.problems.includes('STORE_DIGEST_MISMATCH'),
      '04 篡改备份校验被拒绝',
      { ok: verifiedTampered.ok, problems: verifiedTampered.problems },
    );

    // ── 5. 从被篡改备份恢复必须被阻止，且目标不落盘 ──
    const tamperedTarget = path.join(root, 'restore-from-tampered', 'control.sqlite');
    let tamperRestoreBlocked = false;
    let tamperRestoreCode = '';
    try {
      await restoreBackup({ backupDir: tamperedDir, targetStorePath: tamperedTarget });
    } catch (error) {
      tamperRestoreBlocked = true;
      tamperRestoreCode = error && error.code ? String(error.code) : 'THROWN';
    }
    check(
      tamperRestoreBlocked && tamperRestoreCode === 'BACKUP_VERIFY_FAILED' && !existsSync(tamperedTarget),
      '05 篡改备份恢复被阻止且目标不落盘',
      { blocked: tamperRestoreBlocked, code: tamperRestoreCode, targetExists: existsSync(tamperedTarget) },
    );

    // ── 6. 从干净备份恢复并逐项核对摘要 ──
    const restoredStore = path.join(root, 'restore-clean', 'control.sqlite');
    const restoredArtifacts = path.join(root, 'restore-clean', 'artifacts');
    const restored = await restoreBackup({
      backupDir: cleanDir,
      targetStorePath: restoredStore,
      targetArtifactsRoot: restoredArtifacts,
    });
    check(restored.ok === true, '06 干净备份恢复成功', { ok: restored.ok });
    check(
      sha256(fs.readFileSync(restoredStore)) === backup.manifest.store.digest,
      '07 恢复 store 字节摘要与清单一致',
      { restoredDigest: sha256(fs.readFileSync(restoredStore)), manifestDigest: backup.manifest.store.digest },
    );
    const restoredArtifactA = fs.readFileSync(path.join(restoredArtifacts, 'a.bin'));
    check(
      restoredArtifactA.equals(artifactA) && fs.readFileSync(path.join(restoredArtifacts, 'b.txt'), 'utf8') === 'second artifact',
      '08 恢复产物字节逐项一致',
      { aBinDigest: sha256(restoredArtifactA), aBinExpected: sha256(artifactA) },
    );

    // ── 7. 数据逐项核对 ──
    const restoredRows = readRows(restoredStore);
    check(
      JSON.stringify(restoredRows) === JSON.stringify(originalRows),
      '09 恢复库数据行与原始逐项相等',
      { works: restoredRows.works.length, runs: restoredRows.runs.length },
    );

    // ── 8. 死信重放授权负测：操作者放行、服务主体拒绝，均留审计 ──
    const policy = new LocalOperatorPolicy();
    const operatorPrincipal = { actorId: 'session:d27-drill', kind: 'operator' };
    const servicePrincipal = { actorId: 'service:d27-drill', kind: 'service' };
    const auditSink = (event) => {
      audit.push(event);
      record(`08/审计 ${event.action}`, 'INFO', { actorId: event.actorId, kind: event.kind, allowed: event.allowed, reason: event.reason });
    };
    let operatorAllowed = false;
    try {
      const granted = authorizeOpsReplay(policy, operatorPrincipal, auditSink);
      operatorAllowed = granted.actorId === 'session:d27-drill';
    } catch {
      operatorAllowed = false;
    }
    let serviceDenied = false;
    let serviceDenyCode = '';
    try {
      authorizeOpsReplay(policy, servicePrincipal, auditSink);
    } catch (error) {
      serviceDenied = true;
      serviceDenyCode = error && error.code ? String(error.code) : 'THROWN';
    }
    check(
      operatorAllowed && serviceDenied && serviceDenyCode === 'PLATFORM_AUTHORIZATION_DENIED' && audit.length === 2,
      '10 死信重放授权：操作者放行、非操作者拒绝且两类尝试均留审计',
      { operatorAllowed, serviceDenied, serviceDenyCode, auditEvents: audit.length },
    );

    // ── 证据落盘 ──
    fs.writeFileSync(path.join(evidenceDir, 'timeline.ndjson'), timeline.map((e) => JSON.stringify(e)).join('\n') + '\n');
    fs.writeFileSync(path.join(evidenceDir, 'audit.ndjson'), audit.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const summary = {
      ok: failures.length === 0,
      steps: timeline.filter((e) => e.status === 'PASS' || e.status === 'FAIL').length,
      passed: timeline.filter((e) => e.status === 'PASS').length,
      failed: failures,
      auditEvents: audit.length,
      evidenceDir,
      storeDigest: backup.manifest.store.digest,
      artifactFiles: backup.manifest.artifacts ? backup.manifest.artifacts.files : 0,
    };
    fs.writeFileSync(path.join(evidenceDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    console.log('\n[D27] 演练摘要:', JSON.stringify(summary, null, 2));
    console.log(`[D27] 证据: ${evidenceDir}`);

    if (!keep) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    process.exit(failures.length === 0 ? 0 : 1);
  } catch (error) {
    record('99 未捕获异常', 'FAIL', { error: error instanceof Error ? error.message : String(error) });
    console.error('[D27] 演练异常:', error);
    try {
      fs.writeFileSync(path.join(evidenceDir, 'timeline.ndjson'), timeline.map((e) => JSON.stringify(e)).join('\n') + '\n');
    } catch {
      /* ignore */
    }
    if (!keep) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    process.exit(2);
  }
}

main();

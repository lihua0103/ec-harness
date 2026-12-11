#!/usr/bin/env node
/**
 * D27 · 备份恢复合成演练脚本（可复跑）
 *
 * 在临时目录对合成 store 完整执行：
 *   backup → 逐项校验 → （篡改一个字节）→ verify 拒绝 → restore 被阻止 →
 *   从干净备份 restore → store/产物摘要与数据逐项核对 →
 *   恢复代次栅栏（旧外发物作废、旧回执只作对账、代次倒退拒绝、旧命令重达不可 claim）→
 *   审计锚点重设基线（知识库与库外锚点文件备份 → 时间点恢复后锚点领先 → 经批准 rebaseline → 再落锚点不触发回放）→
 *   死信重放授权负测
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
let storeMod;
let fenceMod;
let epochMod;
let knowledgeMod;
let anchorFileMod;
try {
  pkgRequire('tsx/cjs/api').register();
  backupMod = require(path.join(repoRoot, 'packages', 'platform-control', 'src', 'backup.ts'));
  policyMod = require(path.join(repoRoot, 'packages', 'platform-control', 'src', 'policy.ts'));
  storeMod = require(path.join(repoRoot, 'packages', 'platform-control', 'src', 'store.ts'));
  fenceMod = require(path.join(repoRoot, 'packages', 'platform-control', 'src', 'recovery', 'epoch-fence.ts'));
  epochMod = require(path.join(repoRoot, 'packages', 'platform-control', 'src', 'recovery', 'recovery-epoch.ts'));
  // TC-NFR-19 ⑤：知识库与库外锚点同用生产源码（不另写一份锚点逻辑）。
  knowledgeMod = require(path.join(repoRoot, 'packages', 'platform-knowledge', 'src', 'store.ts'));
  anchorFileMod = require(path.join(repoRoot, 'packages', 'platform-knowledge', 'src', 'audit-anchor-file.ts'));
} catch (error) {
  console.error('[D27] 无法加载平台源码（需要 packages/platform-control 下的 tsx）:', error);
  process.exit(2);
}
const { backupControlStore, verifyBackup, restoreBackup, authorizeOpsReplay } = backupMod;
const { LocalOperatorPolicy } = policyMod;
const { PlatformStore } = storeMod;
const { installRecoveryFence, readRecoveryFence, recoveryPermitVerdict } = fenceMod;
const { advanceRecoveryEpoch, readRecoveryEpoch } = epochMod;
const { KnowledgeStore } = knowledgeMod;
const { FileAuditAnchorSink } = anchorFileMod;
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

/** 演练用的操作者主体与「恢复前在途」合成行身份（同一个合成 Run）。 */
const DRILL_ACTOR = 'session:d27-drill';
const IN_FLIGHT = {
  runId: 'run-002',
  messageId: 'dispatch-run-002',
  permitId: 'permit-d27-001',
  launchId: 'launch-d27-001',
};
/** 完成屏障的最小形状：本演练不推进 Run 状态，只要求记录体可被正规写口接受。 */
const EMPTY_BARRIER = { inputsSettled: false, descendantsDone: false, artifactsRegistered: false, cleanedUp: false };

/** 恢复代次栅栏一步的各断言名（09b-a…f），导出给自测核对步骤清单。 */
const FENCE_STEPS = {
  install: '09b-a 恢复后安装栅栏：作废范围覆盖恢复前在途 Run',
  supersede: '09b-b 旧代次外发物作废：outbox 转 DEAD、许可转 REVOKED（旧许可不能再外发）',
  receipt: '09b-c 旧代次回执判定为只作对账证据',
  regress: '09b-d 代次倒退拒绝安装',
  redelivery: '09b-e 旧命令重达不可 claim：旧外发消息仍是 DEAD',
  idempotent: '09b-f 同一代次重复安装零计数（幂等）',
};

/** TC-NFR-19 ⑤ 审计锚点重设基线一步的各断言名（09c-a…c）。 */
const ANCHOR_STEPS = {
  backup: '09c-a 知识库与库外审计锚点文件纳入备份并记摘要',
  rebaseline: '09c-b 时间点恢复后经批准重设锚点基线：head/total 与恢复库一致且无库外锚点问题',
  reland: '09c-c 重设基线后再落锚点不触发回放守卫（库外锚点文件续写、链仍有效）',
};

/** 演练合成凭据：重设基线必须带非空批准凭据引用（生产口径只记标识、不记正文）。 */
const ANCHOR_TICKET = 'DRILL-TC-NFR-19-20261211';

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

/** 最小 Run 记录：满足 runs 行约束即可，状态由调用方指定。 */
function runRecord(runId, state, at) {
  return {
    runId,
    workId: 'work-001',
    appId: 'app-d27',
    appVersion: '1.0.0',
    releaseDigest: 'digest-d27',
    planDigest: 'plan-d27',
    inputDigest: 'input-d27',
    input: {},
    model: null,
    dispatchedThrough: null,
    result: null,
    snapshot: { runId, state, revision: 1, cancelRequested: false, fencingToken: 0, barrier: EMPTY_BARRIER },
    createdAt: at,
    updatedAt: at,
  };
}

/** 用 PlatformStore 的正规写口建合成 store：Work/Run 行与三条「恢复前在途」行
 *  （同属 run-002、代次均为缺省 0），不写裸 SQL。 */
function seedSyntheticStore(storePath, at) {
  const store = new PlatformStore(storePath);
  try {
    store.workInsert({
      workId: 'work-001',
      projectId: 'project-d27',
      appId: 'app-d27',
      appVersion: '1.0.0',
      title: 'D27 合成工作',
      createdBy: DRILL_ACTOR,
      state: 'ACTIVE',
      createdAt: at,
      updatedAt: at,
    });
    store.runInsert(runRecord('run-001', 'SUCCEEDED', at));
    store.runInsert(runRecord(IN_FLIGHT.runId, 'QUEUED', at));
    // 三条在途行：待发外发消息、未消费许可、在跑 launch，都在恢复前第 0 代。
    store.outboxEnqueue(IN_FLIGHT.runId, at);
    store.spawnPermitGrant({
      permitId: IN_FLIGHT.permitId,
      runId: IN_FLIGHT.runId,
      launchId: IN_FLIGHT.launchId,
      fencingToken: 1,
      grantedAt: at,
    });
    store.attemptInsert({
      launchId: IN_FLIGHT.launchId,
      runId: IN_FLIGHT.runId,
      fencingToken: 1,
      state: 'RUNNING',
      startedAt: at,
    });
  } finally {
    store.close();
  }
}

/** 恢复前的库内状态：已采纳第 0 代栅栏、从未恢复过。恢复后推进旁车代次，
 *  安装才会走 RECOVERY 分支（旧代次在途外发物作废）而不是首装盖章。 */
function adoptFenceAtZero(storePath, at) {
  const db = new DatabaseSync(storePath);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    return installRecoveryFence(db, { authorityEpoch: 0, actor: DRILL_ACTOR, now: at, reason: 'DRILL_SEED_ADOPT' });
  } finally {
    db.close();
  }
}

/** TC-NFR-19 ⑤：合成知识库 + 库外锚点文件（照 seedSyntheticStore 的做法，走生产写口）。
 *  锚点文件落在知识库目录**之外**（root/anchor-store/），与生产「库外受控位置」一致；
 *  先写两条审计事件再落两个锚点，作为「备份时点」的锚点面状态。 */
function seedSyntheticKnowledge(knowledgePath, anchorPath) {
  const store = new KnowledgeStore(knowledgePath);
  try {
    store.setExternalAuditAnchorSink(new FileAuditAnchorSink(anchorPath));
    store.event('kn-evt-001', 1, 'KNOWLEDGE_REGISTERED', { note: 'drill seed 1' });
    store.event('kn-evt-002', 1, 'KNOWLEDGE_REGISTERED', { note: 'drill seed 2' });
    store.recordAuditAnchor('drill-seed-anchor-1');
    store.recordAuditAnchor('drill-seed-anchor-2');
  } finally {
    store.close();
  }
}

/** 备份之后知识库继续前进：库外锚点文件已见证更多锚点，而备份里的库仍停在备份时点。
 *  时间点恢复后即「库外锚点领先库内」——正是需要经批准重设基线的场景。 */
function driftKnowledgeAfterBackup(knowledgePath, anchorPath) {
  const store = new KnowledgeStore(knowledgePath);
  try {
    store.setExternalAuditAnchorSink(new FileAuditAnchorSink(anchorPath));
    store.event('kn-evt-003', 1, 'KNOWLEDGE_REGISTERED', { note: 'drill post-backup 3' });
    store.event('kn-evt-004', 1, 'KNOWLEDGE_REGISTERED', { note: 'drill post-backup 4' });
    store.recordAuditAnchor('drill-post-backup-anchor-1');
    store.recordAuditAnchor('drill-post-backup-anchor-2');
  } finally {
    store.close();
  }
}

function readRows(storePath) {
  const db = new DatabaseSync(storePath);
  try {
    const works = db.prepare('SELECT work_id, state FROM works ORDER BY work_id').all();
    const runs = db.prepare('SELECT run_id, work_id, state FROM runs ORDER BY run_id').all();
    const outbox = db.prepare('SELECT message_id, state, last_error FROM outbox_messages ORDER BY message_id').all();
    const permits = db.prepare('SELECT permit_id, state FROM spawn_permits ORDER BY permit_id').all();
    const attempts = db.prepare('SELECT launch_id, state FROM launch_attempts ORDER BY launch_id').all();
    return { works, runs, outbox, permits, attempts };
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
    const seedAt = new Date().toISOString();
    seedSyntheticStore(storePath, seedAt);
    // 备份前先让库采纳第 0 代栅栏：库内已有栅栏行，恢复后的安装才会走 RECOVERY 分支。
    adoptFenceAtZero(storePath, seedAt);
    const originalRows = readRows(storePath);
    record('00 合成 store 就绪', 'PASS', {
      works: originalRows.works.length,
      runs: originalRows.runs.length,
      inFlight: {
        outbox: originalRows.outbox.map((row) => `${row.message_id}:${row.state}`),
        permits: originalRows.permits.map((row) => `${row.permit_id}:${row.state}`),
        attempts: originalRows.attempts.map((row) => `${row.launch_id}:${row.state}`),
      },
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

    // ── 9b. 恢复代次栅栏：旧外发物作废、旧回执只作对账、代次倒退拒绝、旧命令重达不可 claim ──
    const fenceNow = new Date().toISOString();
    const fenceDb = new DatabaseSync(restoredStore);
    let liveStore;
    try {
      fenceDb.exec('PRAGMA busy_timeout=5000');
      const fenceBefore = readRecoveryFence(fenceDb);
      // 旁车代次在库外：恢复只换库文件，因此恢复库的旁车仍是备份时的 0 代，推进一次得到新权威代次。
      const epochBefore = readRecoveryEpoch(restoredStore).epoch;
      advanceRecoveryEpoch(restoredStore, { reason: 'DRILL_POST_RESTORE', actor: DRILL_ACTOR, at: fenceNow });
      const authorityEpoch = readRecoveryEpoch(restoredStore).epoch;
      const installReport = installRecoveryFence(fenceDb, {
        authorityEpoch,
        actor: DRILL_ACTOR,
        now: fenceNow,
        reason: 'DRILL_POST_RESTORE',
      });
      // 库内已有栅栏行（备份前已采纳第 0 代）→ 权威代次更大即 RECOVERY；从未装过才是首装。
      const expectedKind = fenceBefore ? 'RECOVERY' : 'FIRST_ADOPTION';
      check(
        installReport.kind === expectedKind && installReport.supersededRunIds.includes(IN_FLIGHT.runId),
        FENCE_STEPS.install,
        {
          fenceBeforeEpoch: fenceBefore ? fenceBefore.installedEpoch : null,
          sidecarEpochBefore: epochBefore,
          authorityEpoch,
          kind: installReport.kind,
          expectedKind,
          fromEpoch: installReport.fromEpoch,
          toEpoch: installReport.toEpoch,
          supersededRunIds: installReport.supersededRunIds,
        },
      );

      // b/e 走生产读口：旧外发消息与许可的终态、以及「旧命令重达」时能否被 claim。
      liveStore = new PlatformStore(restoredStore);
      const deadOutbox = liveStore.outboxGet(IN_FLIGHT.messageId);
      const revokedPermit = liveStore.spawnPermit(IN_FLIGHT.launchId);
      check(
        deadOutbox !== undefined
          && deadOutbox.state === 'DEAD'
          && deadOutbox.lastError === 'RECOVERY_EPOCH_SUPERSEDED'
          && revokedPermit !== undefined
          && revokedPermit.state === 'REVOKED',
        FENCE_STEPS.supersede,
        {
          outbox: deadOutbox ? { messageId: deadOutbox.messageId, state: deadOutbox.state, lastError: deadOutbox.lastError } : null,
          permit: revokedPermit ? { permitId: revokedPermit.permitId, state: revokedPermit.state, reason: revokedPermit.reason } : null,
          outboxSuperseded: installReport.outbox.superseded,
          permitsSuperseded: installReport.permits.superseded,
        },
      );

      const receiptVerdict = recoveryPermitVerdict(readRecoveryFence(fenceDb), 0, 'receipt');
      check(receiptVerdict === 'RECONCILE_ONLY', FENCE_STEPS.receipt, {
        installedEpoch: readRecoveryFence(fenceDb).installedEpoch,
        itemEpoch: 0,
        kind: 'receipt',
        verdict: receiptVerdict,
      });

      let regressedCode = '';
      try {
        installRecoveryFence(fenceDb, { authorityEpoch: authorityEpoch - 1, actor: DRILL_ACTOR, now: fenceNow });
      } catch (error) {
        regressedCode = error && error.code ? String(error.code) : 'THROWN';
      }
      check(regressedCode === 'RECOVERY_EPOCH_REGRESSED', FENCE_STEPS.regress, {
        attemptedEpoch: authorityEpoch - 1,
        installedEpoch: readRecoveryFence(fenceDb).installedEpoch,
        code: regressedCode,
      });

      // 旧命令重达：按生产的 claim 口实际试一次，旧消息不得被领走，状态仍是 DEAD。
      const claimedAfterRecovery = liveStore.outboxClaim('d27-drill-redelivery', fenceNow, 10, 30_000);
      const redeliveredOutbox = liveStore.outboxGet(IN_FLIGHT.messageId);
      check(
        !claimedAfterRecovery.some((message) => message.messageId === IN_FLIGHT.messageId)
          && redeliveredOutbox !== undefined
          && redeliveredOutbox.state === 'DEAD',
        FENCE_STEPS.redelivery,
        {
          claimedMessageIds: claimedAfterRecovery.map((message) => message.messageId),
          outboxState: redeliveredOutbox ? redeliveredOutbox.state : null,
        },
      );

      // 同一代次重复安装：不写任何行、不作废任何东西（幂等）。
      const idleReport = installRecoveryFence(fenceDb, { authorityEpoch, actor: DRILL_ACTOR, now: fenceNow });
      check(
        idleReport.fromEpoch === authorityEpoch
          && idleReport.toEpoch === authorityEpoch
          && idleReport.outbox.superseded === 0
          && idleReport.permits.superseded === 0
          && idleReport.outbox.stamped === 0
          && idleReport.permits.stamped === 0
          && idleReport.openLaunches.stamped === 0
          && idleReport.openLaunches.supersededLaunchIds.length === 0
          && idleReport.supersededRunIds.length === 0,
        FENCE_STEPS.idempotent,
        {
          kind: idleReport.kind,
          fromEpoch: idleReport.fromEpoch,
          toEpoch: idleReport.toEpoch,
          outbox: idleReport.outbox,
          permits: idleReport.permits,
          openLaunches: idleReport.openLaunches,
          supersededRunIds: idleReport.supersededRunIds,
        },
      );
    } finally {
      if (liveStore) liveStore.close();
      fenceDb.close();
    }

    // ── 9c. TC-NFR-19 ⑤：审计锚点重设基线（知识库 + 库外锚点文件的时间点恢复） ──
    //   架构 01:640「锚点文件纳入备份清单；从时间点恢复之后要按经批准重设基线流程对齐，
    //   否则下一次落锚点会因回放检测而失败关闭」；需求 OPS-03 / STG-07。
    //   演练不依赖运行中的知识服务：直接加载生产 KnowledgeStore / FileAuditAnchorSink，
    //   调同一个 auditAnchorRebaseline（与 HTTP /audit/anchor/rebaseline 同实现）。
    const knowledgePath = path.join(root, 'knowledge-live', 'knowledge.sqlite');
    const anchorPath = path.join(root, 'anchor-store', 'audit-anchor.jsonl');
    fs.mkdirSync(path.dirname(knowledgePath), { recursive: true });
    fs.mkdirSync(path.dirname(anchorPath), { recursive: true });
    seedSyntheticKnowledge(knowledgePath, anchorPath);
    const anchorDigestAtBackup = sha256(fs.readFileSync(anchorPath));

    // 备份：知识库走生产 backupControlStore 的 knowledgeStorePath（进 manifest.knowledge），
    // 库外锚点文件不在该清单内 → 演练脚本单独复制进同一备份目录并记摘要（对齐 STG-07）。
    const knowledgeBackupDir = path.join(root, 'backup-knowledge');
    const knowledgeBackup = await backupControlStore({
      storePath,
      knowledgeStorePath: knowledgePath,
      outDir: knowledgeBackupDir,
    });
    fs.copyFileSync(anchorPath, path.join(knowledgeBackupDir, 'audit-anchor.jsonl'));
    const anchorBackupDigest = sha256(fs.readFileSync(path.join(knowledgeBackupDir, 'audit-anchor.jsonl')));

    // 备份之后库外锚点继续前进（时间点恢复的真实形态：库被回滚，库外受控文件保留全部见证）。
    driftKnowledgeAfterBackup(knowledgePath, anchorPath);
    const anchorDigestAfterDrift = sha256(fs.readFileSync(anchorPath));

    // 恢复：只把知识库恢复到备份时点；库外锚点文件留在受控位置不动。
    const knowledgeRestoreRoot = path.join(root, 'restore-knowledge');
    await restoreBackup({
      backupDir: knowledgeBackupDir,
      targetStorePath: path.join(knowledgeRestoreRoot, 'control.sqlite'),
      targetKnowledgePath: path.join(knowledgeRestoreRoot, 'knowledge.sqlite'),
    });
    const restoredKnowledgePath = path.join(knowledgeRestoreRoot, 'knowledge.sqlite');
    check(
      knowledgeBackup.manifest.knowledge !== undefined
        && sha256(fs.readFileSync(restoredKnowledgePath)) === knowledgeBackup.manifest.knowledge.digest
        && anchorBackupDigest === anchorDigestAtBackup,
      ANCHOR_STEPS.backup,
      {
        knowledgeManifestDigest: knowledgeBackup.manifest.knowledge ? knowledgeBackup.manifest.knowledge.digest : null,
        knowledgeBackupBytes: knowledgeBackup.manifest.knowledge ? knowledgeBackup.manifest.knowledge.bytes : null,
        anchorBackupDigest,
        anchorDigestAtBackup,
        anchorDigestAfterDrift,
        anchorBackupFile: 'audit-anchor.jsonl',
      },
    );

    // 恢复库 + 未回滚的锚点文件：库外已见证、库内缺失 → 校验必须失败关闭（重设基线的前置事实）。
    const restoredKnowledge = new KnowledgeStore(restoredKnowledgePath);
    let rebaselineReport;
    let preRebaselineProblems = [];
    let preRebaselineHead = { headSequence: 0, total: 0 };
    let postRebaselineProblems = [];
    try {
      restoredKnowledge.setExternalAuditAnchorSink(new FileAuditAnchorSink(anchorPath));
      const preVerdict = restoredKnowledge.verifyAuditChain();
      preRebaselineProblems = preVerdict.problems;
      preRebaselineHead = { headSequence: preVerdict.headSequence, total: preVerdict.total };
      rebaselineReport = restoredKnowledge.auditAnchorRebaseline('DRILL_TC_NFR_19 时间点恢复后重设审计锚点基线', ANCHOR_TICKET);
      postRebaselineProblems = restoredKnowledge.verifyAuditChain().problems;
    } finally {
      restoredKnowledge.close();
    }
    const externalProblemsAfter = postRebaselineProblems.filter(
      (code) => code.startsWith('EXTERNAL_ANCHOR_') || code === 'TRUNCATED_BELOW_EXTERNAL_ANCHOR',
    );
    check(
      preRebaselineProblems.includes('EXTERNAL_ANCHOR_MISSING_IN_DB')
        && rebaselineReport.superseded.length > 0
        && rebaselineReport.head.headSequence === preRebaselineHead.headSequence
        && rebaselineReport.head.total === preRebaselineHead.total
        && rebaselineReport.fileEntries > preRebaselineHead.total
        && externalProblemsAfter.length === 0,
      ANCHOR_STEPS.rebaseline,
      {
        preRebaselineProblems,
        superseded: rebaselineReport.superseded,
        head: rebaselineReport.head,
        restoredHead: preRebaselineHead,
        fileEntries: rebaselineReport.fileEntries,
        ticket: ANCHOR_TICKET,
        postRebaselineProblems,
      },
    );

    // 重设基线后再落锚点：库内 anchor_id 已越过锚点文件里的最大 id，回放守卫不应触发。
    const relanded = new KnowledgeStore(restoredKnowledgePath);
    let relandError = '';
    let relandAnchorId = null;
    let relandChainValid = false;
    let relandExternalLive = 0;
    try {
      relanded.setExternalAuditAnchorSink(new FileAuditAnchorSink(anchorPath));
      try {
        relandAnchorId = relanded.recordAuditAnchor('drill-post-rebaseline-anchor').anchorId;
      } catch (error) {
        relandError = error instanceof Error ? error.message : String(error);
      }
      const verdict = relanded.verifyAuditChain();
      relandChainValid = verdict.chainValid === true;
      relandExternalLive = verdict.external ? verdict.external.live : 0;
    } finally {
      relanded.close();
    }
    check(
      relandError === ''
        && typeof relandAnchorId === 'number'
        && relandAnchorId > Math.max(0, ...rebaselineReport.superseded)
        && relandChainValid
        && relandExternalLive > 0,
      ANCHOR_STEPS.reland,
      {
        relandedAnchorId: relandAnchorId,
        supersededMax: Math.max(0, ...rebaselineReport.superseded),
        relandError,
        chainValid: relandChainValid,
        externalLive: relandExternalLive,
        anchorFileEntries: fs.readFileSync(anchorPath, 'utf8').split('\n').filter((line) => line.length > 0).length,
      },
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
      knowledgeDigest: knowledgeBackup.manifest.knowledge ? knowledgeBackup.manifest.knowledge.digest : null,
      anchorFileDigest: anchorBackupDigest,
      anchorRebaseline: {
        ticket: ANCHOR_TICKET,
        superseded: rebaselineReport.superseded,
        head: rebaselineReport.head,
        fileEntries: rebaselineReport.fileEntries,
      },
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

// 直接运行才演练；被自测 require 时只导出步骤清单与入口。
if (require.main === module) main();

module.exports = { main, FENCE_STEPS, ANCHOR_STEPS, IN_FLIGHT };

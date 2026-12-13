#!/usr/bin/env node
// ENT-08 本机合成演练：旧客户端/旧 Run 与新版本并存下一次升级、灰度停止与回滚。
// 使用本机临时 PostgreSQL 库（ent08_<随机>，结束即删）与内存 SQLite 默认指针；
// 数据全部为合成夹具，不读真实项目数据、.runtime、生产库或凭据。
// 用法：node scripts/ent-08-upgrade-rollback-drill.mjs [--out <json 路径>]
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const opt = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : undefined;
};
const outPath = opt('--out') ? resolve(process.cwd(), opt('--out')) : null;

createRequire(join(REPO, 'packages', 'platform-control', 'package.json'))('tsx/esm/api').register();
const load = (relative) => import(pathToFileURL(join(REPO, 'packages', 'platform-control', 'src', relative)).href);
const { PgConnection } = await load('pg/pg-connection.ts');
const compat = await load('enterprise/release-compat-window.ts');
const { decideUpgradeGate } = await load('release/upgrade-gate.ts');
const pointer = await load('release/default-pointer.ts');
const { applyDefaultPointerSchema } = await load('release/default-pointer-schema.ts');
const { EmergencyBanRegistry } = await load('release/emergency-ban.ts');

const HOST = process.env.PG_TEST_HOST ?? 'localhost';
const PORT = process.env.PG_TEST_PORT ?? '5432';
const USER = process.env.PG_TEST_USER ?? 'postgres';
const PASSWORD = process.env.PG_TEST_PASSWORD ?? '123456';
const url = (database) => `postgresql://${USER}:${PASSWORD}@${HOST}:${PORT}/${database}`;
const DB = `ent08_${randomBytes(4).toString('hex')}`;
const NOW = '2026-12-13T00:00:00.000Z';
const APP = 'app-x';
const V1 = '1.0.0';
const V2 = '2.0.0';
const RELEASE_V2 = `${APP}:${V2}`;
const RELEASE_V1 = `${APP}:${V1}`;
const DIGEST_V2 = 'sha256:fixture-release-v2';

const results = [];
const failures = [];
function check(name, expected, actual) {
  const ok = JSON.stringify(expected) === JSON.stringify(actual);
  results.push({ name, expected, actual, ok });
  if (!ok) failures.push(name);
  return ok;
}
const admin = (sql) => {
  const client = new PgConnection(url('postgres'));
  try {
    client.exec(sql);
  } finally {
    client.close();
  }
};

let conn;
const sqlite = new DatabaseSync(':memory:');
applyDefaultPointerSchema(sqlite);
const audit = [];
const bans = new EmergencyBanRegistry((record) => audit.push(record));

try {
  admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  admin(`CREATE DATABASE ${DB}`);
  conn = new PgConnection(url(DB));
  compat.applyReleaseCompatSchema(conn);

  // ── 1. 兼容窗：窗内旧版可读，窗过期与撤销都立即拒读 ───────────────────────
  const frozenRefs = JSON.stringify(['run-old-1', `release:${APP}:${V1}`]);
  const window = compat.compatWindowRegister(conn, {
    releaseId: RELEASE_V2,
    currentVersion: V2,
    previousVersion: V1,
    opensAt: '2026-12-01T00:00:00.000Z',
    closesAt: '2026-12-31T00:00:00.000Z',
    frozenRefs,
  }, NOW);
  check('兼容窗初始 OPEN', 'OPEN', window.status);
  check('窗内旧客户端可读', true, compat.compatWindowAllows(window, '2026-12-13T00:00:00.000Z'));
  check('窗外旧客户端拒读', false, compat.compatWindowAllows(window, '2027-01-01T00:00:00.000Z'));
  check('窗口未开时拒读', false, compat.compatWindowAllows(window, '2026-11-30T00:00:00.000Z'));
  check('冻结引用原文可回读', ['run-old-1', `release:${APP}:${V1}`], JSON.parse(compat.readCompatWindow(conn, RELEASE_V2).frozenRefs));

  // ── 2. 升级门禁：回归 + 30 天内可回退演练才放行 ───────────────────────────
  const gateInput = {
    appId: APP,
    fromVersion: V1,
    toVersion: V2,
    releaseDigest: DIGEST_V2,
    regression: {
      runs: [{
        runId: 'reg-1', appId: APP, appVersion: V2, releaseDigest: DIGEST_V2,
        passed: true, executedAt: '2026-12-10T00:00:00.000Z',
      }],
    },
    rollbackDrill: {
      records: [{
        drillId: 'rb-1', appId: APP, appVersion: V2, rollbackTarget: V1,
        passed: true, evidenceRef: 'evidence/s6/ent-08-upgrade-rollback-20261213.json',
        executedAt: '2026-12-11T00:00:00.000Z',
      }],
    },
    now: NOW,
  };
  check('升级门禁放行', true, decideUpgradeGate(gateInput).passed);
  check('缺回退演练被拒', 'APP_UPGRADE_GATE_BLOCKED', decideUpgradeGate({
    ...gateInput, rollbackDrill: { records: [] },
  }).code);
  check('回退演练过期被拒', ['rollback-drill:ROLLBACK_DRILL_STALE'], decideUpgradeGate({
    ...gateInput,
    rollbackDrill: {
      records: [{ ...gateInput.rollbackDrill.records[0], executedAt: '2026-10-01T00:00:00.000Z' }],
    },
  }).failures.map((failure) => `${failure.gateId}:${failure.reason}`));
  check('摘要不一致被拒', ['regression:REGRESSION_RUN_NOT_PASSED'], decideUpgradeGate({
    ...gateInput, releaseDigest: 'sha256:other',
  }).failures.map((failure) => `${failure.gateId}:${failure.reason}`));

  // ── 3. 默认指针升级到 v2，再回滚到 v1 ─────────────────────────────────────
  const gateResults = [{ gateId: 'regression', ok: true }, { gateId: 'compat-window', ok: true }];
  const upgrade = pointer.promoteDefaultPointer({
    gateResults,
    releaseId: RELEASE_V2,
    currentPointer: null,
    promotedAt: NOW,
    upgradeGate: {
      appId: APP,
      fromVersion: V1,
      toVersion: V2,
      releaseDigest: DIGEST_V2,
      regressionRuns: gateInput.regression.runs,
      rollbackDrills: gateInput.rollbackDrill.records,
      now: NOW,
    },
  });
  check('升级置指针成功', true, upgrade.promoted);
  pointer.applyDefaultPointer(sqlite, upgrade);
  check('升级后指针为 v2', RELEASE_V2, pointer.readDefaultPointer(sqlite, 'default')?.releaseId);
  check('升级缺门禁被拒', 'RELEASE_POINTER_GATES_FAILED', pointer.promoteDefaultPointer({
    gateResults: [{ gateId: 'compat-window', ok: false }], releaseId: RELEASE_V2, currentPointer: RELEASE_V1,
  }).refusal);

  // ── 4. 灰度逐级：越线暂停、预算不足回滚、观察期未满不扩量 ─────────────────
  const stage = compat.rolloutStageRegister(conn, {
    releaseId: RELEASE_V2, stage: 1, targetPercent: 10, observationMs: 60000,
    errorBudgetFloor: 0.2, latencyP95Ms: 800, errorRateCeiling: 0.01,
  }, NOW);
  check('灰度初始 PENDING', 'PENDING', stage.state);
  compat.rolloutStageSetState(conn, RELEASE_V2, 1, 'ACTIVE', NOW);
  const good = { latencyP95Ms: 700, errorRate: 0.005, errorBudgetRemaining: 0.3, observedMs: 60000 };
  check('指标达标可扩量', { advance: true, action: 'ADVANCE' }, compat.rolloutDecisionOf(stage, good));
  check('延迟越线暂停', { advance: false, action: 'PAUSE', refusal: 'RELEASE_ROLLOUT_LATENCY_OVER_TARGET' },
    compat.rolloutDecisionOf(stage, { ...good, latencyP95Ms: 900 }));
  check('错误率越线暂停', { advance: false, action: 'PAUSE', refusal: 'RELEASE_ROLLOUT_ERROR_RATE_OVER_CEILING' },
    compat.rolloutDecisionOf(stage, { ...good, errorRate: 0.02 }));
  check('错误预算不足回滚', { advance: false, action: 'ROLLBACK', refusal: 'RELEASE_ROLLOUT_ERROR_BUDGET_EXHAUSTED' },
    compat.rolloutDecisionOf(stage, { ...good, errorBudgetRemaining: 0.1 }));
  check('观察期未满不扩量', { advance: false, action: 'HOLD', refusal: 'RELEASE_ROLLOUT_OBSERVATION_PENDING' },
    compat.rolloutDecisionOf(stage, { ...good, observedMs: 1000 }));
  compat.rolloutStageSetState(conn, RELEASE_V2, 1, 'PAUSED', NOW);
  check('灰度停止状态落库', 'PAUSED', compat.readRolloutStage(conn, RELEASE_V2, 1)?.state);
  compat.rolloutStageSetState(conn, RELEASE_V2, 1, 'ROLLED_BACK', NOW);
  check('回滚状态落库', 'ROLLED_BACK', compat.readRolloutStage(conn, RELEASE_V2, 1)?.state);

  // 回滚默认指针到 v1（回退不依赖升级门禁证据，但仍需普通门禁全过）。
  const rollback = pointer.promoteDefaultPointer({
    gateResults,
    releaseId: RELEASE_V1,
    currentPointer: RELEASE_V2,
    promotedAt: '2026-12-13T01:00:00.000Z',
  });
  check('回滚置指针成功', true, rollback.promoted);
  pointer.applyDefaultPointer(sqlite, rollback);
  check('回滚后指针为 v1', RELEASE_V1, pointer.readDefaultPointer(sqlite, 'default')?.releaseId);

  // ── 5. 回滚不改写 PG 新事实（兼容窗/灰度台账原样保留）────────────────────
  const windowAfter = compat.readCompatWindow(conn, RELEASE_V2);
  const stageAfter = compat.readRolloutStage(conn, RELEASE_V2, 1);
  check('兼容窗状态未被回滚覆盖', 'OPEN', windowAfter?.status);
  check('兼容窗冻结引用未被回滚覆盖', frozenRefs, windowAfter?.frozenRefs);
  check('灰度回滚状态未被回滚覆盖', 'ROLLED_BACK', stageAfter?.state);
  check('灰度阈值未被回滚覆盖', [10, 60000, 0.2], [stageAfter?.targetPercent, stageAfter?.observationMs, stageAfter?.errorBudgetFloor]);

  // ── 6. 紧急封禁：安全级封禁即时阻断全部请求类型，旧版不受影响 ─────────────
  bans.ban({
    appId: APP, appVersion: V2, level: 'safety', reason: 'drill-safety-hold',
    actor: 'release-manager', at: NOW,
  });
  const kinds = ['read', 'dispatch', 'release', 'download', 'input', 'answer'];
  check('安全级封禁阻断全部请求类型', [true, true, true, true, true, true], kinds.map((kind) => bans.blocked(APP, V2, kind)));
  check('封禁只命中被禁版本', false, bans.blocked(APP, V1, 'read'));
  check('封禁写审计一条', 1, audit.length);
  check('封禁记录原因与操作者', ['drill-safety-hold', 'release-manager'],
    [audit[0]?.reason, audit[0]?.actor]);

  // ── 7. 旧客户端/旧 Run 并存：窗内兼容，撤销兼容窗即拒读 ───────────────────
  check('旧 Run 冻结引用仍可读（窗内）', true, compat.compatWindowAllows(windowAfter, '2026-12-20T00:00:00.000Z'));
  conn.prepare("UPDATE release_compat_window SET status='REVOKED',updated_at=? WHERE release_id=?").run(NOW, RELEASE_V2);
  check('撤销兼容窗后旧客户端拒读', false, compat.compatWindowAllows(compat.readCompatWindow(conn, RELEASE_V2), '2026-12-20T00:00:00.000Z'));
  check('撤销后新版本仍为回滚目标 v1', RELEASE_V1, pointer.readDefaultPointer(sqlite, 'default')?.releaseId);
} finally {
  try { conn?.close(); } catch { /* 已关闭 */ }
  try { sqlite.close(); } catch { /* 已关闭 */ }
  try { admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); } catch { /* 清理失败不掩盖演练结论 */ }
}

const passed = results.filter((entry) => entry.ok).length;
const evidence = {
  schema: 'dsh.ent-08.upgrade-rollback-drill/1',
  capturedAt: '2026-12-13',
  scope: '本机合成演练：旧客户端/旧 Run 与新版本并存下的升级、灰度停止与回滚；临时 PG 库，非目标环境，不能替代 ENT-08 的环境取证。',
  synthetic: true,
  fixture: {
    app: APP,
    fromVersion: V1,
    toVersion: V2,
    releaseDigest: DIGEST_V2,
    frozenRefs: ['run-old-1', `release:${APP}:${V1}`],
    database: 'ent08_<random>（演练后删除）',
    defaultPointer: 'node:sqlite :memory:',
  },
  totals: { checks: results.length, passed, failed: results.length - passed },
  checks: results,
  targetEnv: {
    status: 'ENV_BLOCKED',
    reason: '缺获准试点受众与真实旧客户端/旧 Run 流量：真实切换需在目标环境用真实客户端并存演练，并由发布负责人批准受众。',
    requires: ['获准试点受众', '真实旧客户端与在途旧 Run', '目标环境发布台账与观测指标', '紧急封禁的重启后持久化台账'],
  },
};

console.log(JSON.stringify({ totals: evidence.totals, failed: failures }, null, 2));
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`ENT-08_EVIDENCE_WRITTEN=${outPath}`);
}
console.log(`ENT-08_DRILL_EXIT=${passed === results.length ? 0 : 1}`);
process.exitCode = passed === results.length ? 0 : 1;

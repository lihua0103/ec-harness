/** ENG-08 升级回归门禁 + 回退演练：新版本置 ACTIVE/默认指针前，必须有同 releaseDigest 的回归通过
 *  记录与 30 天内、目标版本可回退的演练记录；缺一即拒（APP_UPGRADE_GATE_BLOCKED）。覆盖：
 *  ①缺回归拒 ②缺演练拒 ③两者齐全放行 ④演练超 30 天拒 ⑤默认指针被拒不改指针且写审计
 *  ⑥HTTP 记录路由写台账与审计 ⑦CLI 退出码 0/2。全部合成数据，不碰真实项目目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage } from 'node:http';
import {
  assertUpgradeGatePassed,
  createUpgradeGateLedger,
  decideUpgradeGate,
  type RegressionRunRecord,
  type RollbackDrillRecord,
  type UpgradeGateInput,
} from '../src/release/upgrade-gate.js';
import { PlatformError } from '../src/registry.js';
import { promoteDefaultPointerWithUpgradeGate } from '../src/release/default-pointer.js';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');
const NOW = '2026-12-12T00:00:00.000Z';
const DIGEST = 'a'.repeat(64);
const APP = 'app-eng-08';
const FROM = '1.0.0';
const TO = '2.0.0';

const regressionRun: RegressionRunRecord = {
  runId: 'reg-1',
  appId: APP,
  appVersion: TO,
  releaseDigest: DIGEST,
  passed: true,
  executedAt: '2026-12-11T00:00:00.000Z',
};
const rollbackDrill: RollbackDrillRecord = {
  drillId: 'drill-1',
  appId: APP,
  appVersion: TO,
  rollbackTarget: FROM,
  passed: true,
  evidenceRef: 'evidence/eng-08/drill.json',
  executedAt: '2026-12-10T00:00:00.000Z',
};

const gateInput = (): UpgradeGateInput => ({
  appId: APP,
  fromVersion: FROM,
  toVersion: TO,
  releaseDigest: DIGEST,
  regression: { runs: [regressionRun] },
  rollbackDrill: { records: [rollbackDrill] },
  now: NOW,
});

test('缺回归通过记录即拒（APP_UPGRADE_GATE_BLOCKED）', () => {
  const decision = decideUpgradeGate({ ...gateInput(), regression: { runs: [] } });
  assert.equal(decision.passed, false);
  assert.equal(decision.code, 'APP_UPGRADE_GATE_BLOCKED');
  assert.deepEqual(decision.failures.map((item) => item.reason), ['REGRESSION_RUN_MISSING']);
  assert.throws(
    () => assertUpgradeGatePassed(decision),
    (error: unknown) => error instanceof PlatformError && error.code === 'APP_UPGRADE_GATE_BLOCKED',
  );
});

test('回归记录 releaseDigest 不同也按未通过拒', () => {
  const decision = decideUpgradeGate({
    ...gateInput(),
    regression: { runs: [{ ...regressionRun, releaseDigest: 'b'.repeat(64) }] },
  });
  assert.equal(decision.passed, false);
  assert.deepEqual(decision.failures.map((item) => item.reason), ['REGRESSION_RUN_NOT_PASSED']);
});

test('缺回退演练记录即拒', () => {
  const decision = decideUpgradeGate({ ...gateInput(), rollbackDrill: { records: [] } });
  assert.equal(decision.passed, false);
  assert.equal(decision.code, 'APP_UPGRADE_GATE_BLOCKED');
  assert.deepEqual(decision.failures.map((item) => item.reason), ['ROLLBACK_DRILL_MISSING']);
});

test('回归与 30 天内可回退演练齐全时放行', () => {
  const decision = decideUpgradeGate(gateInput());
  assert.equal(decision.passed, true);
  assert.equal(decision.code, undefined);
  assert.deepEqual(decision.failures, []);
});

test('回退演练超过 30 天即拒', () => {
  const decision = decideUpgradeGate({
    ...gateInput(),
    rollbackDrill: { records: [{ ...rollbackDrill, executedAt: '2026-10-01T00:00:00.000Z' }] },
  });
  assert.equal(decision.passed, false);
  assert.deepEqual(decision.failures.map((item) => item.reason), ['ROLLBACK_DRILL_STALE']);
});

test('默认指针：升级门禁被拒时不改指针并写审计，证据齐全才放行', () => {
  const audit: Array<{ action: string; target: string; details: Record<string, unknown> }> = [];
  const sink = (action: string, target: string, details: Record<string, unknown>) => audit.push({ action, target, details });
  const base = {
    gateResults: [{ gateId: 'release-admission', ok: true }],
    releaseId: `${APP}@${TO}`,
    currentPointer: `${APP}@${FROM}`,
    promotedAt: NOW,
  };
  const blocked = promoteDefaultPointerWithUpgradeGate({
    ...base,
    upgradeGate: {
      appId: APP,
      fromVersion: FROM,
      toVersion: TO,
      releaseDigest: DIGEST,
      regressionRuns: [],
      rollbackDrills: [rollbackDrill],
      now: NOW,
    },
  }, sink);
  assert.equal(blocked.promoted, false);
  assert.equal(blocked.refusal, 'APP_UPGRADE_GATE_BLOCKED');
  assert.equal(blocked.pointer, undefined);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, 'APP_DEFAULT_POINTER_UPGRADE_GATE_BLOCKED');
  assert.equal(audit[0].target, `${APP}@${TO}`);
  const allowed = promoteDefaultPointerWithUpgradeGate({
    ...base,
    upgradeGate: {
      appId: APP,
      fromVersion: FROM,
      toVersion: TO,
      releaseDigest: DIGEST,
      regressionRuns: [regressionRun],
      rollbackDrills: [rollbackDrill],
      now: NOW,
    },
  }, sink);
  assert.equal(allowed.promoted, true);
  assert.equal(audit.length, 1, '放行不写拒绝审计');
});

test('HTTP 记录路由：回归与回退演练写入台账并各写一条审计', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-eng08-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  const operator: Principal = { actorId: 'dev:eng-08-operator', kind: 'operator' };
  const audit: Array<{ action: string; target: string; details: Record<string, unknown> }> = [];
  const ledger = createUpgradeGateLedger((action, target, details) => audit.push({ action, target, details }));
  const api: RunningWorkbenchApi = await startWorkbenchServer({
    service,
    authenticate: (_req: IncomingMessage) => operator,
    upgradeGate: ledger,
  });
  const call = async (path: string, body: unknown) => {
    const response = await fetch(`${api.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
  };
  try {
    const run = await call(`/api/apps/${APP}/${TO}/regression-runs`, {
      runId: 'reg-route', releaseDigest: DIGEST, passed: true, executedAt: NOW,
    });
    assert.equal(run.status, 200);
    assert.equal((run.body?.run as Record<string, unknown>).appId, APP);
    const drill = await call(`/api/apps/${APP}/${TO}/rollback-drills`, {
      drillId: 'drill-route', rollbackTarget: FROM, passed: true,
      evidenceRef: 'evidence/eng-08/drill-route.json', executedAt: NOW,
    });
    assert.equal(drill.status, 200);
    assert.equal((drill.body?.drill as Record<string, unknown>).rollbackTarget, FROM);
    assert.equal(ledger.listRegressionRuns(APP, TO).length, 1);
    assert.equal(ledger.listRollbackDrills(APP, TO).length, 1);
    assert.deepEqual(audit.map((item) => item.action), ['APP_REGRESSION_RUN_RECORDED', 'APP_ROLLBACK_DRILL_RECORDED']);
  } finally {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('CLI：证据齐全退出 0，缺回归退出 2', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eng08-cli-'));
  const script = join(ROOT, 'scripts', 'upgrade-gate.mjs');
  const runCli = (file: string) => spawnSync(process.execPath, [script, '--app-upgrade', file], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  });
  try {
    const passingFile = join(dir, 'passing.json');
    await writeFile(passingFile, JSON.stringify(gateInput()), 'utf8');
    const passing = runCli(passingFile);
    assert.equal(passing.status, 0, `stdout=${passing.stdout} stderr=${passing.stderr}`);
    assert.match(passing.stdout, /app-upgrade PASS/);

    const blockedFile = join(dir, 'blocked.json');
    await writeFile(blockedFile, JSON.stringify({ ...gateInput(), regression: { runs: [] } }), 'utf8');
    const blocked = runCli(blockedFile);
    assert.equal(blocked.status, 2, `stdout=${blocked.stdout} stderr=${blocked.stderr}`);
    assert.match(blocked.stdout, /app-upgrade BLOCKED/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

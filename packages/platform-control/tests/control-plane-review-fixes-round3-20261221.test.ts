// 控制面 2026-12-21 复审第三批修复的 PG-free 定向回归：视图 grant 硬编码 public. 根因、
// DEV-HMAC 存量 sha256 记录迁移、CR-01b 空白串密钥告警、DEV-01b/DEV-03b 错误码映射。
// CR-06b 存量去重与视图 grant 的落库行为需真 PG（隔离 PG 门禁，主控单独验收），此处沿用
// schema-ladder.test.ts 的静态断言口径做 DDL 文本回归。
// 注意：CR-01b 用例必须是本文件第一个触发 digestOf 的用例（进程级只告警一次），置于首位。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { PlatformError } from '../src/registry.js';
import { errorStatus } from '../src/http.js';
import {
  advanceRecoveryEpoch,
  readRecoveryEpoch,
  recoveryEpochPath,
  verifyRecoveryEpochLogText,
  RECOVERY_EPOCH_HMAC_KEY_ENV,
  type RecoveryEpochRecord,
} from '../src/recovery/recovery-epoch.js';
import {
  DELIVERY_FACTS_SCAN_PAGES_MAX,
  deliveryFactsScanBudgetExceeded,
} from '../src/delivery/delivery-facts-service.js';

const sqlOf = (file: string): string => readFileSync(new URL(`../pg/${file}`, import.meta.url), 'utf8');

/** 与「密钥化之前」的落盘格式逐位一致：无 digestAlgo 字段、digest=sha256(prevDigest+body)。 */
const legacyRecord = (epoch: number, at: string, prevDigest: string, reason = 'legacy-restore'): RecoveryEpochRecord => {
  const body = JSON.stringify({ epoch, at, reason, actor: 'ops', prevDigest });
  return { epoch, at, reason, actor: 'ops', prevDigest, digest: createHash('sha256').update(prevDigest + body, 'utf8').digest('hex') };
};

const expectChainInvalid = (verdict: { ok: boolean; code?: string; detail?: string }): void => {
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'RECOVERY_EPOCH_CHAIN_INVALID');
};

test('CR-01b：生产环境空白串密钥视同未注入——仍发缺钥告警且摘要走退化键', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-re-round3-'));
  const storePath = join(dir, 'control.sqlite');
  const warnings: string[] = [];
  const previousKey = process.env[RECOVERY_EPOCH_HMAC_KEY_ENV];
  const previousNodeEnv = process.env.NODE_ENV;
  const previousEmit = process.emitWarning;
  process.emitWarning = ((warning: string | Error) => { warnings.push(String(warning)); }) as typeof process.emitWarning;
  try {
    process.env[RECOVERY_EPOCH_HMAC_KEY_ENV] = '   ';
    process.env.NODE_ENV = 'production';
    const record = advanceRecoveryEpoch(storePath, { reason: 'blank-key', actor: 'ops', at: '2026-01-01T00:00:00.000Z' });
    const fallbackDigest = createHmac('sha256', 'dsh-recovery-epoch-hmac-fallback-v1')
      .update(record.prevDigest + JSON.stringify({
        epoch: record.epoch, at: record.at, reason: record.reason, actor: record.actor,
        prevDigest: record.prevDigest, digestAlgo: 'hmac-sha256',
      }), 'utf8').digest('hex');
    assert.equal(record.digestAlgo, 'hmac-sha256');
    assert.equal(record.digest, fallbackDigest, '空白串密钥必须视同未注入（走退化键），不得静默变成别的键');
    assert.equal(warnings.length, 1, '空白串密钥也必须发一次生产缺钥告警');
    assert.match(warnings[0], /DSH_RECOVERY_EPOCH_HMAC_KEY/);
  } finally {
    process.emitWarning = previousEmit;
    if (previousKey === undefined) delete process.env[RECOVERY_EPOCH_HMAC_KEY_ENV];
    else process.env[RECOVERY_EPOCH_HMAC_KEY_ENV] = previousKey;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DEV-HMAC：存量无 digestAlgo 记录按 sha256 复核，两行链验证通过', () => {
  const one = legacyRecord(1, '2026-01-01T00:00:00.000Z', '0'.repeat(64));
  const two = legacyRecord(2, '2026-01-02T00:00:00.000Z', one.digest);
  const text = `${JSON.stringify(one)}\n${JSON.stringify(two)}\n`;
  assert.deepEqual(verifyRecoveryEpochLogText(text), { ok: true, epoch: 2 });
});

test('DEV-HMAC：存量记录被篡改仍拒绝（sha256 复核生效，不因 legacy 放宽校验）', () => {
  const one = legacyRecord(1, '2026-01-01T00:00:00.000Z', '0'.repeat(64));
  const tampered = { ...legacyRecord(2, '2026-01-02T00:00:00.000Z', one.digest), reason: 'evil-edit' };
  expectChainInvalid(verifyRecoveryEpochLogText(`${JSON.stringify(one)}\n${JSON.stringify(tampered)}\n`));
});

test('DEV-HMAC：legacy 记录之后新推进的记录带 digestAlgo=hmac-sha256，混合链可验证', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-re-round3-'));
  const storePath = join(dir, 'control.sqlite');
  try {
    const legacy = legacyRecord(1, '2026-01-01T00:00:00.000Z', '0'.repeat(64));
    writeFileSync(recoveryEpochPath(storePath), `${JSON.stringify(legacy)}\n`, 'utf8');
    const advanced = advanceRecoveryEpoch(storePath, { reason: 'restore-2', actor: 'ops', at: '2026-01-02T00:00:00.000Z' });
    assert.equal(advanced.digestAlgo, 'hmac-sha256');
    assert.equal(advanced.epoch, 2);
    const text = readFileSync(recoveryEpochPath(storePath), 'utf8');
    assert.deepEqual(verifyRecoveryEpochLogText(text), { ok: true, epoch: 2 });
    assert.equal(readRecoveryEpoch(storePath).epoch, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DEV-HMAC：未知 digestAlgo 取值按形状错误拒绝（fail-closed）', () => {
  const one = legacyRecord(1, '2026-01-01T00:00:00.000Z', '0'.repeat(64));
  const two = legacyRecord(2, '2026-01-02T00:00:00.000Z', one.digest);
  const bad = { ...two, digestAlgo: 'sha1' as unknown as RecoveryEpochRecord['digestAlgo'] };
  expectChainInvalid(verifyRecoveryEpochLogText(`${JSON.stringify(one)}\n${JSON.stringify(bad)}\n`));
});

test('DEV-01b/DEV-03b：错误码映射——鉴权拒绝 403、扫描预算护栏 503、既有映射不回退', () => {
  assert.equal(errorStatus(new PlatformError('READINESS_SCOPE_UNKNOWN', 'appId=app-x')), 403);
  assert.equal(errorStatus(new PlatformError('DELIVERY_FACTS_SCAN_LIMIT', 'axis=qc scanned=10000')), 503);
  assert.equal(errorStatus(new PlatformError('DELIVERY_PACKAGE_SCOPE_UNKNOWN', 'pkg-1')), 400, '未列入本批口径的既有映射保持不变');
  assert.equal(errorStatus(new PlatformError('WORK_NOT_FOUND', 'w-1')), 404, '后缀规则不受本批新增特判影响');
});

test('DEV-03b：扫描预算纯函数边界（达到 50 页即拒）', () => {
  assert.equal(deliveryFactsScanBudgetExceeded(0), false);
  assert.equal(deliveryFactsScanBudgetExceeded(DELIVERY_FACTS_SCAN_PAGES_MAX - 1), false);
  assert.equal(deliveryFactsScanBudgetExceeded(DELIVERY_FACTS_SCAN_PAGES_MAX), true);
});

test('根因修复：三个 DDL 文件的视图授权不再硬编码 public.（随 search_path 解析）', () => {
  for (const file of ['control-schema.sql', 'schema-ladder.sql', 'rls-policies.sql'] as const) {
    const sql = sqlOf(file);
    assert.doesNotMatch(sql, /grant select on public\.recall_request_due_tenants/i, `${file} 仍硬编码 public. 前缀`);
    assert.doesNotMatch(sql, /grant select on public\.run_command_due_orgs/i, `${file} 仍硬编码 public. 前缀`);
    assert.match(sql, /grant select on recall_request_due_tenants to ec_app/, `${file} 缺少无前缀授权`);
    assert.match(sql, /grant select on run_command_due_orgs to ec_control_writer/, `${file} 缺少无前缀授权`);
  }
});

test('CR-06b：两份 DDL 的部分唯一索引前都有幂等存量去重（保留最新、其余降级 REJECTED）', () => {
  for (const file of ['control-schema.sql', 'schema-ladder.sql'] as const) {
    const sql = sqlOf(file);
    const indexAt = sql.indexOf('defect_patterns_candidate_natural_key');
    assert.ok(indexAt > 0, `${file} 缺少候选自然键部分唯一索引`);
    const head = sql.slice(Math.max(0, indexAt - 1600), indexAt);
    assert.match(head, /update defect_patterns p/, `${file} 索引前缺存量去重 do 块`);
    assert.match(head, /state = 'REJECTED'/, `${file} 去重必须显式降级为 REJECTED`);
    assert.match(head, /\(q\.proposed_at, q\.pattern_id\) > \(p\.proposed_at, p\.pattern_id\)/, `${file} 去重须保留 proposed_at 最新一行`);
  }
});

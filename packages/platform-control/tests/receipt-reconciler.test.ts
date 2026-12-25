import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformError } from '../src/registry.js';
import {
  createFsDiskDigestReader,
  ReceiptReconciler,
  type DiskDigestReader,
} from '../src/delivery/receipt-reconciler.js';

const isPlatformError = (code: string) => (error: unknown) =>
  error instanceof PlatformError && error.code === code;

const CONTENT = Buffer.from('final artifact bytes\n', 'utf8');
const CONTENT_SHA = createHash('sha256').update(CONTENT).digest('hex');
const OTHER_SHA = 'f'.repeat(64);
const NOW = '2026-12-22T03:00:00.000Z';

const identityOf = (revision = 1) => ({
  tenantId: 'tenant-1',
  projectId: 'proj-1',
  artifactId: 'artifact-1',
  revision,
});

const requestOf = (trustedDigest: { sha256: string; sizeBytes: number } | null | undefined, path = 'workspace/run-1/final.csv') => ({
  identity: identityOf(),
  artifactPath: path,
  trustedDigest,
  fenceToken: 'fence-1',
});

test('崩溃后可信预存摘要与磁盘一致：仅补记写账事实，绝不补签回执', () => {
  const withFile = mkdtempSync(join(tmpdir(), 'el03-reconcile-'));
  try {
    mkdirSync(join(withFile, 'workspace/run-1'), { recursive: true });
    writeFileSync(join(withFile, 'workspace/run-1/final.csv'), CONTENT);
    const reconciler = new ReceiptReconciler({
      readDiskDigest: createFsDiskDigestReader(withFile),
      now: () => NOW,
    });
    const outcome = reconciler.reconcile(requestOf({ sha256: CONTENT_SHA, sizeBytes: CONTENT.length }));
    assert.equal(outcome.status, 'WRITE_FACT_RECORDED');
    assert.equal(outcome.receiptIssued, false);
    assert.equal(outcome.targetOverwritten, false);
    assert.equal(outcome.uncertain, null);
    assert.ok(outcome.fact);
    assert.equal(outcome.fact.kind, 'WRITE_FACT');
    assert.equal(outcome.fact.status, 'RECONCILED_AFTER_CRASH');
    assert.equal(outcome.fact.receiptIssued, false);
    assert.equal(outcome.fact.sha256, CONTENT_SHA);
    assert.equal(outcome.fact.sizeBytes, CONTENT.length);
    assert.equal(outcome.fact.recordedAt, NOW);
    assert.equal(outcome.fact.fenceToken, 'fence-1');
    assert.equal(reconciler.facts().length, 1);
    assert.equal(reconciler.uncertainties().length, 0);
    // 不产生任何回执字段。
    assert.equal('receiptId' in (outcome.fact as unknown as Record<string, unknown>), false);
    // 同一身份重放：幂等返回已记录事实，不重复补记。
    const replay = reconciler.reconcile(requestOf({ sha256: OTHER_SHA, sizeBytes: 1 }));
    assert.equal(replay.status, 'ALREADY_RECORDED');
    assert.equal(replay.receiptIssued, false);
    assert.equal(reconciler.facts().length, 1);
  } finally {
    rmSync(withFile, { recursive: true, force: true });
  }
});

test('可信预存摘要不明或缺失：标 WRITE_RECONCILE_UNCERTAIN 隔离，不补记、不补签、不触碰目标', () => {
  const reads: string[] = [];
  const reader: DiskDigestReader = (path) => {
    reads.push(path);
    return { sha256: CONTENT_SHA, sizeBytes: CONTENT.length };
  };
  const reconciler = new ReceiptReconciler({ readDiskDigest: reader, now: () => NOW });
  const missing = reconciler.reconcile(requestOf(null));
  assert.equal(missing.status, 'WRITE_RECONCILE_UNCERTAIN');
  assert.equal(missing.receiptIssued, false);
  assert.equal(missing.targetOverwritten, false);
  assert.equal(missing.fact, null);
  assert.equal(missing.uncertain?.reasonCode, 'TRUSTED_DIGEST_MISSING');
  assert.equal(missing.uncertain?.status, 'WRITE_RECONCILE_UNCERTAIN');
  // 可信摘要非法（形状不对）同样不确定。
  const malformed = reconciler.reconcile(requestOf({ sha256: 'not-hex', sizeBytes: 1 }));
  assert.equal(malformed.status, 'WRITE_RECONCILE_UNCERTAIN');
  assert.equal(malformed.uncertain?.reasonCode, 'TRUSTED_DIGEST_MISSING');
  assert.equal(reconciler.facts().length, 0);
  assert.equal(reconciler.uncertainties().length, 2);
  assert.equal(reads.length, 0, '摘要不明时不应读取目标');
});

test('摘要不一致或目标缺失：隔离且不覆盖目标文件内容', () => {
  const root = mkdtempSync(join(tmpdir(), 'el03-reconcile-mismatch-'));
  try {
    const rel = 'workspace/run-1/final.csv';
    mkdirSync(join(root, 'workspace/run-1'), { recursive: true });
    const target = join(root, rel);
    writeFileSync(target, CONTENT);
    const reconciler = new ReceiptReconciler({
      readDiskDigest: createFsDiskDigestReader(root),
      now: () => NOW,
    });
    const mismatch = reconciler.reconcile(requestOf({ sha256: OTHER_SHA, sizeBytes: CONTENT.length }, rel));
    assert.equal(mismatch.status, 'WRITE_RECONCILE_UNCERTAIN');
    assert.equal(mismatch.receiptIssued, false);
    assert.equal(mismatch.targetOverwritten, false);
    assert.equal(mismatch.uncertain?.reasonCode, 'DIGEST_MISMATCH');
    assert.equal(mismatch.uncertain?.trustedDigest?.sha256, OTHER_SHA);
    assert.equal(mismatch.uncertain?.diskDigest?.sha256, CONTENT_SHA);
    // 目标文件内容与字节数保持原样（未被覆盖）。
    assert.deepEqual(readFileSync(target), CONTENT);
    // 大小不一致同判摘要不符。
    const sizeMismatch = reconciler.reconcile(requestOf({ sha256: CONTENT_SHA, sizeBytes: CONTENT.length + 1 }, rel));
    assert.equal(sizeMismatch.status, 'WRITE_RECONCILE_UNCERTAIN');
    assert.equal(sizeMismatch.uncertain?.reasonCode, 'DIGEST_MISMATCH');
    // 目标缺失：不确定隔离。
    const missingTarget = reconciler.reconcile(requestOf({ sha256: CONTENT_SHA, sizeBytes: CONTENT.length }, 'workspace/run-1/missing.csv'));
    assert.equal(missingTarget.status, 'WRITE_RECONCILE_UNCERTAIN');
    assert.equal(missingTarget.uncertain?.reasonCode, 'DISK_TARGET_MISSING');
    assert.equal(reconciler.facts().length, 0);
    assert.equal(reconciler.uncertainties().length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('越界/绝对路径在参数边界即被拒 FINAL_RECEIPT_INVALID', () => {
  const reconciler = new ReceiptReconciler({
    readDiskDigest: () => ({ sha256: CONTENT_SHA, sizeBytes: CONTENT.length }),
    now: () => NOW,
  });
  assert.throws(() => reconciler.reconcile(requestOf({ sha256: CONTENT_SHA, sizeBytes: CONTENT.length }, '../outside.csv')), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => reconciler.reconcile(requestOf({ sha256: CONTENT_SHA, sizeBytes: CONTENT.length }, '/abs/final.csv')), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.throws(() => reconciler.reconcile(requestOf({ sha256: CONTENT_SHA, sizeBytes: CONTENT.length }, 'C:/abs/final.csv')), isPlatformError('FINAL_RECEIPT_INVALID'));
  assert.equal(reconciler.facts().length, 0);
  assert.equal(reconciler.uncertainties().length, 0);
});

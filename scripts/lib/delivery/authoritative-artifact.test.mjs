import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertComparableVersions,
  evaluateFinalReceipt,
  resolveAuthoritativeArtifact,
  scoringReceiptAuthorityEnabled,
  sha256File,
} from './authoritative-artifact.mjs';
import { guardLearningFormalInput } from '../dvp-learning-round/resolve.mjs';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const withTempDir = async (fn) => {
  const base = join(repoRoot, '.runtime', 'tmp');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'artifact-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

function buildFixture(dir, { consumer = null, artifactPath = null } = {}) {
  const workspaceDir = join(dir, 'workspace');
  const relativePath = artifactPath ?? '4-DVP/revisions/1/dvp.xlsx';
  const target = join(workspaceDir, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  const content = 'synthetic-dvp-bytes-v1';
  writeFileSync(target, content);
  const digest = createHash('sha256').update(content).digest('hex');
  const receipt = {
    schemaVersion: 'final-receipt/v1',
    receiptId: 'rcpt-final-1',
    receiptType: 'final',
    state: 'ACTIVE',
    terminalState: 'COMPLETE',
    revision: 1,
    artifactId: 'artifact-1',
    identity: { tenantId: 't1', projectId: 'p1', artifactId: 'artifact-1', revision: 1 },
    producerRunId: 'run-lead-1',
    formationId: 'formation-1',
    reviewAttemptId: 'review-1',
    scope: { orgId: 'org-1', regionId: 'cn', projectId: 'p1' },
    eligibility: { state: 'ELIGIBLE', snapshotDigest: 'k'.repeat(64) },
    digests: { knowledgeManifest: 'k'.repeat(64) },
    artifact: { path: relativePath, sha256: digest },
    consumer: consumer ?? { consumerRunId: null, purpose: 'scoring', authorized: false },
  };
  const receiptPath = join(workspaceDir, '4-DVP', 'receipts', 'R1', 'final-receipt.json');
  mkdirSync(dirname(receiptPath), { recursive: true });
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
  return { workspaceDir, receiptPath, receipt, digest, target };
}

test('EL-05 正向：权威回执 + 实际摘要一致通过', async () => {
  await withTempDir(async (dir) => {
    const { workspaceDir, receiptPath, digest } = buildFixture(dir);
    const resolved = resolveAuthoritativeArtifact({ workspaceDir, receiptPath, expectedDigest: digest });
    assert.equal(resolved.sha256, digest);
    assert.equal(resolved.receiptId, 'rcpt-final-1');
    assert.equal(resolved.revision, 1);
    assert.equal(resolved.path, join(workspaceDir, '4-DVP', 'revisions', '1', 'dvp.xlsx'));
  });
});

test('EL-05 正向：授权且来源链完整的异 run 消费通过', async () => {
  await withTempDir(async (dir) => {
    const receipt = {
      consumerRunId: 'run-eval-9', purpose: 'evaluation', authorized: true,
    };
    const { workspaceDir, receiptPath } = buildFixture(dir, { consumer: receipt });
    const resolved = resolveAuthoritativeArtifact({
      workspaceDir,
      receiptPath,
      consumer: { consumerRunId: 'run-eval-9', purpose: 'evaluation', authorized: true },
    });
    assert.equal(resolved.revision, 1);
    const rejected = evaluateFinalReceipt(resolved.receipt, {
      actualDigest: resolved.sha256,
      consumer: { consumerRunId: 'run-eval-9', purpose: 'evaluation', authorized: false },
    });
    assert.ok(rejected.includes('CONSUMER_NOT_AUTHORIZED'));
    const wrongPurpose = evaluateFinalReceipt(resolved.receipt, {
      actualDigest: resolved.sha256,
      consumer: { consumerRunId: 'run-eval-9', purpose: 'learning', authorized: true },
    });
    assert.ok(wrongPurpose.includes('CONSUMER_PURPOSE_MISMATCH'));
  });
});

test('EL-05 反向：文件被改、回执缺失、非 final/ACTIVE、路径越界均拒绝', async () => {
  await withTempDir(async (dir) => {
    const { workspaceDir, receiptPath, target } = buildFixture(dir);
    assert.throws(() => resolveAuthoritativeArtifact({
      workspaceDir, receiptPath: join(dir, 'missing.json'),
    }), /FINAL_RECEIPT_INVALID/);
    // 文件被改 → 摘要不符
    writeFileSync(target, 'tampered-bytes');
    assert.throws(() => resolveAuthoritativeArtifact({ workspaceDir, receiptPath }), /ARTIFACT_DIGEST_MISMATCH/);
    // 越界/绝对路径
    for (const badPath of ['../escape.xlsx', 'C:\\tmp\\x.xlsx', '/etc/passwd']) {
      writeFileSync(join(receiptPath), JSON.stringify({ ...JSON.parse(JSON.stringify(buildFixture(dir).receipt)), artifact: { path: badPath, sha256: 'a'.repeat(64) } }));
      assert.throws(() => resolveAuthoritativeArtifact({ workspaceDir, receiptPath, receipt: undefined }), /FINAL_RECEIPT_INVALID/);
    }
  });
});

test('EL-05 反向：回执状态、资格、终态不满足即拒绝', () => {
  const base = {
    schemaVersion: 'final-receipt/v1', receiptId: 'r', receiptType: 'final', state: 'ACTIVE', terminalState: 'COMPLETE',
    revision: 2, artifactId: 'a1', identity: { tenantId: 't', projectId: 'p', artifactId: 'a1', revision: 2 },
    producerRunId: 'run-1', formationId: 'f1', reviewAttemptId: 'ra1',
    eligibility: { state: 'ELIGIBLE', snapshotDigest: 's' }, digests: { knowledgeManifest: 's' },
    artifact: { path: 'x.xlsx', sha256: 'a'.repeat(64) },
  };
  const digest = 'a'.repeat(64);
  assert.deepEqual(evaluateFinalReceipt(base, { actualDigest: digest }), []);
  assert.ok(evaluateFinalReceipt({ ...base, state: 'REVOKED' }, { actualDigest: digest }).includes('FINAL_RECEIPT_NOT_ACTIVE'));
  assert.ok(evaluateFinalReceipt({ ...base, receiptType: 'draft' }, { actualDigest: digest }).includes('RECEIPT_TYPE_NOT_FINAL'));
  assert.ok(evaluateFinalReceipt({ ...base, terminalState: 'PARTIAL' }, { actualDigest: digest }).includes('RECEIPT_TERMINAL_NOT_COMPLETE'));
  assert.ok(evaluateFinalReceipt({ ...base, eligibility: { state: 'FROZEN' } }, { actualDigest: digest }).includes('ELIGIBILITY_NOT_ELIGIBLE'));
  assert.ok(evaluateFinalReceipt({ ...base, schemaVersion: 'v0' }, { actualDigest: digest }).includes('SCHEMA_VERSION_UNSUPPORTED'));
  assert.ok(evaluateFinalReceipt({ ...base, revision: 3 }, { actualDigest: digest }).includes('REVISION_MISMATCH'));
});

test('EL-05 跨版本对比拒绝与开关默认关', () => {
  assert.throws(() => assertComparableVersions(
    { appVersion: '0.3.41', knowledgeSnapshotDigest: 'a', inputDigest: 'i1' },
    { appVersion: '0.3.42', knowledgeSnapshotDigest: 'b', inputDigest: 'i2' },
  ), /INCOMPARABLE_VERSION/);
  assert.equal(assertComparableVersions(
    { appVersion: '0.3.42', knowledgeSnapshotDigest: 'a', inputDigest: 'i1' },
    { appVersion: '0.3.42', knowledgeSnapshotDigest: 'a', inputDigest: 'i1' },
  ).comparable, true);
  assert.equal(scoringReceiptAuthorityEnabled({}), false);
  assert.equal(scoringReceiptAuthorityEnabled({ SCORING_RECEIPT_AUTHORITY: 'true' }), true);
});

test('EL-05 学习入口守卫：开关关闭回退 legacy，开启后只认权威回执', async () => {
  const { guardLearningFormalInput } = await import('../dvp-learning-round/resolve.mjs');
  await withTempDir(async (dir) => {
    const { workspaceDir, digest, receipt } = buildFixture(dir);
    // 固定 generatedPath 与权威回执路径不同（EL-04 修订路径布局），守卫必须改用 authoritative.path 算摘要。
    const locations = {
      workspaceDir,
      generatedPath: join(workspaceDir, '4-DVP', 'P1_DVP_R1_TemplateMatched.xlsx'),
    };
    const legacy = guardLearningFormalInput({ locations, roundId: 'R1', env: {} });
    assert.equal(legacy.mode, 'legacy');
    const guarded = guardLearningFormalInput({
      locations,
      roundId: 'R1',
      runId: receipt.producerRunId,
      expectedDigest: digest,
      env: { SCORING_RECEIPT_AUTHORITY: '1' },
    });
    assert.equal(guarded.mode, 'authoritative');
    assert.equal(guarded.receiptId, 'rcpt-final-1');
    assert.equal(guarded.sha256, digest);
    assert.equal(sha256File(guarded.path), digest);
    assert.equal(guarded.path, join(workspaceDir, '4-DVP', 'revisions', '1', 'dvp.xlsx'));
    assert.notEqual(guarded.path, locations.generatedPath);
  });
});

test('r2-A 自证消除：control-plane 模式只认控制面回执，本地伪造/漂移拒绝', async () => {
  await withTempDir(async (dir) => {
    const { workspaceDir, receiptPath, receipt, digest } = buildFixture(dir);
    // control-plane 模式：本地回执与服务器一致时不判漂移，以服务器回执判定通过。
    const resolved = resolveAuthoritativeArtifact({
      workspaceDir, roundId: 'R1', expectedDigest: digest, receiptSource: 'control-plane',
      receipt: { ...receipt, consumer: { consumerRunId: 'run-eval-9', purpose: 'learning', authorized: true } },
      consumer: { consumerRunId: 'run-eval-9', purpose: 'learning', authorized: true },
    });
    assert.equal(resolved.receiptId, 'rcpt-final-1');
    assert.equal(resolved.sha256, digest);
    // 本地伪造一份假回执（假 receiptId + 假 sha）→ 与控制面 receiptId 漂移即拒绝（不以本地文件放行）。
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, receiptId: 'forged', artifact: { ...receipt.artifact, sha256: '0'.repeat(64) } }));
    assert.throws(() => resolveAuthoritativeArtifact({
      workspaceDir, roundId: 'R1', expectedDigest: digest, receiptSource: 'control-plane',
      receipt: { ...receipt, receiptId: 'rcpt-server-2' },
    }), /FINAL_RECEIPT_CONFLICT/);
    // control-plane 模式不给服务器回执 → 拒绝（不回退磁盘自证）。
    assert.throws(() => resolveAuthoritativeArtifact({
      workspaceDir, roundId: 'R1', receiptSource: 'control-plane',
    }), /FINAL_RECEIPT_INVALID/);
    // 守卫不再自证（用干净夹具，避免上面伪造件干扰磁盘模式）：
    const fresh = buildFixture(join(dir, 'guard-case'));
    const locations = { workspaceDir: fresh.workspaceDir };
    assert.throws(() => guardLearningFormalInput({
      locations, roundId: 'R1', runId: 'run-learning-1',
      env: { SCORING_RECEIPT_AUTHORITY: '1' },
    }), /MISSING_DIGEST|FINAL_RECEIPT_INVALID/);
    assert.throws(() => guardLearningFormalInput({
      locations, roundId: 'R1', expectedDigest: fresh.digest,
      env: { SCORING_RECEIPT_AUTHORITY: '1' },
    }), /FINAL_RECEIPT_INVALID/);
    // 撤回（服务器回执 state=REVOKED）→ 拒绝消费（先恢复本地与服务器一致的回执，避免漂移先行）。
    writeFileSync(receiptPath, JSON.stringify(receipt));
    assert.throws(() => resolveAuthoritativeArtifact({
      workspaceDir, roundId: 'R1', expectedDigest: digest, receiptSource: 'control-plane',
      receipt: { ...receipt, state: 'REVOKED' },
    }), /FINAL_RECEIPT_INVALID/);
  });
});

test('r2-A receipt-client：无控制面/非 2xx fail-closed，2xx 返回回执', async () => {
  const { fetchAuthoritativeReceipt, controlBaseFromEnv } = await import('./receipt-client.mjs');
  assert.equal(controlBaseFromEnv({}), null);
  assert.equal(controlBaseFromEnv({ DSH_CONTROL_BASE: 'http://127.0.0.1:8123/' }), 'http://127.0.0.1:8123');
  await assert.rejects(() => fetchAuthoritativeReceipt({
    controlBase: null, tenantId: 't', projectId: 'p', artifactId: 'a', purpose: 'learning',
  }), /RECEIPT_SOURCE_UNAVAILABLE/);
  await assert.rejects(() => fetchAuthoritativeReceipt({
    controlBase: 'http://cp', tenantId: 't', projectId: 'p', artifactId: 'a', purpose: 'learning',
    fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }),
  }), /RECEIPT_SOURCE_UNAVAILABLE/);
  await assert.rejects(() => fetchAuthoritativeReceipt({
    controlBase: 'http://cp', tenantId: 't', projectId: 'p', artifactId: 'a', purpose: 'learning',
    fetchImpl: async () => { throw new Error('boom'); },
  }), /RECEIPT_SOURCE_UNAVAILABLE/);
  const serverReceipt = {
    schemaVersion: 'final-receipt/v1', receiptId: 'r1', state: 'ACTIVE',
    identity: { artifactId: 'a', revision: 2 },
    artifact: { sha256: SHA_A },
  };
  const okSeal = { artifactId: 'a', revision: 2, sha256: SHA_A };
  const ok = await fetchAuthoritativeReceipt({
    controlBase: 'http://cp', tenantId: 't', projectId: 'p', artifactId: 'a', purpose: 'learning',
    consumerRunId: 'run-eval-9',
    fetchImpl: async (url) => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({
        receipt: serverReceipt,
        verdict: { authorized: true, consumerRunId: 'run-eval-9' },
        verifiedArtifact: okSeal,
      }),
      requestedUrl: String(url),
    }),
  });
  assert.equal(ok.receipt.receiptId, 'r1');
  assert.equal(ok.verdict.authorized, true);
  assert.equal(ok.verifiedArtifact.sha256, SHA_A);
  // D-CR02：缺 verdict、authorized!==true、consumerRunId 不一致均拒绝。
  await assert.rejects(() => fetchAuthoritativeReceipt({
    controlBase: 'http://cp', tenantId: 't', projectId: 'p', artifactId: 'a', purpose: 'learning',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ receipt: serverReceipt, verdict: null }) }),
  }), /FINAL_RECEIPT_INVALID/);
  await assert.rejects(() => fetchAuthoritativeReceipt({
    controlBase: 'http://cp', tenantId: 't', projectId: 'p', artifactId: 'a', purpose: 'learning',
    consumerRunId: 'run-eval-9',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ receipt: serverReceipt, verdict: { authorized: false, consumerRunId: 'run-eval-9' }, verifiedArtifact: okSeal }) }),
  }), /FINAL_RECEIPT_INVALID/);
  await assert.rejects(() => fetchAuthoritativeReceipt({
    controlBase: 'http://cp', tenantId: 't', projectId: 'p', artifactId: 'a', purpose: 'learning',
    consumerRunId: 'run-eval-9',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ receipt: serverReceipt, verdict: { authorized: true, consumerRunId: 'run-eval-other' }, verifiedArtifact: okSeal }) }),
  }), /FINAL_RECEIPT_INVALID/);
  // CR-R02：verifiedArtifact 缺失或与回执身份/摘要不一致均拒绝（QC 封存不可用回执自证）。
  await assert.rejects(() => fetchAuthoritativeReceipt({
    controlBase: 'http://cp', tenantId: 't', projectId: 'p', artifactId: 'a', purpose: 'learning',
    consumerRunId: 'run-eval-9',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ receipt: serverReceipt, verdict: { authorized: true, consumerRunId: 'run-eval-9' } }) }),
  }), /FINAL_RECEIPT_INVALID/);
  await assert.rejects(() => fetchAuthoritativeReceipt({
    controlBase: 'http://cp', tenantId: 't', projectId: 'p', artifactId: 'a', purpose: 'learning',
    consumerRunId: 'run-eval-9',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ receipt: serverReceipt, verdict: { authorized: true, consumerRunId: 'run-eval-9' }, verifiedArtifact: { artifactId: 'a', revision: 1, sha256: SHA_A } }) }),
  }), /FINAL_RECEIPT_INVALID/);
  await assert.rejects(() => fetchAuthoritativeReceipt({
    controlBase: 'http://cp', tenantId: 't', projectId: 'p', artifactId: 'a', purpose: 'learning',
    consumerRunId: 'run-eval-9',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ receipt: serverReceipt, verdict: { authorized: true, consumerRunId: 'run-eval-9' }, verifiedArtifact: { artifactId: 'a', revision: 2, sha256: SHA_B } }) }),
  }), /FINAL_RECEIPT_INVALID/);
  // 可选身份参数不猜：tenantId/artifactId 缺省时仅 projectId/purpose 入查询。
  const ok2 = await fetchAuthoritativeReceipt({
    controlBase: 'http://cp', projectId: 'p', purpose: 'scoring', runId: 'run-lead-1', roundId: 'R1',
    fetchImpl: async (url) => {
      const requestedUrl = String(url);
      assert.ok(requestedUrl.includes('runId=run-lead-1'), requestedUrl);
      assert.ok(!requestedUrl.includes('tenantId='), requestedUrl);
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ receipt: serverReceipt, verdict: { authorized: true }, verifiedArtifact: okSeal }),
      };
    },
  });
  assert.equal(ok2.verifiedArtifact.revision, 2);
});

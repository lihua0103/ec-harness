/** EL-05 权威终稿证据（FinalReceipt v1）的脚本侧复验：评分与学习入口只认权威回执引用的
 *  确切版本与实际摘要；禁止按目录扫描/文件名含 final/最新 mtime/列表首条挑稿。
 *  与控制面 packages/platform-control/src/delivery/final-receipt.ts 共用同一契约字段与错误码。 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { codedError, errorCodeOf } from '../dvp-learning-round/errors.mjs';

export const FINAL_RECEIPT_SCHEMA = 'final-receipt/v1';

/** 开关 SCORING_RECEIPT_AUTHORITY 默认关；打开后才启用正式回执复验（影子/回滚时不放行旧件）。 */
export function scoringReceiptAuthorityEnabled(env = process.env) {
  const raw = String(env?.SCORING_RECEIPT_AUTHORITY ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on';
}

function isSha256(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

export function sha256File(path) {
  try {
    if (!statSync(path).isFile()) return null;
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

/** 相对路径约束：拒绝绝对路径与 .. 越界，且必须落在工作区目录内。 */
function resolveInsideWorkspace(workspaceDir, artifactPath) {
  if (typeof artifactPath !== 'string' || !artifactPath.trim()) return null;
  if (/^[A-Za-z]:[\\/]/.test(artifactPath) || artifactPath.startsWith('/') || artifactPath.startsWith('\\')) return null;
  if (artifactPath.split(/[\\/]/).some((segment) => segment === '..')) return null;
  const root = resolve(workspaceDir);
  const target = resolve(root, artifactPath);
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..')) return null;
  return target;
}

export function defaultReceiptPath({ workspaceDir, roundId }) {
  return resolve(workspaceDir, '4-DVP', 'receipts', String(roundId ?? ''), 'final-receipt.json');
}

/** 读回执文件；缺失/不可解析返回明确错误，不静默当无回执继续。 */
export function loadFinalReceipt(receiptPath) {
  if (!receiptPath || !existsSync(receiptPath)) throw codedError('FINAL_RECEIPT_INVALID', 'FinalReceipt 缺失');
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(receiptPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw codedError('FINAL_RECEIPT_INVALID', `FinalReceipt 解析失败：${errorCodeOf(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw codedError('FINAL_RECEIPT_INVALID', 'FinalReceipt 不是对象');
  }
  return parsed;
}

/** 回执契约校验：schemaVersion/身份/状态/资格/来源链/用途；返回拒绝原因数组。 */
export function evaluateFinalReceipt(receipt, { actualDigest = null, expectedDigest = null, consumer = null } = {}) {
  const reasons = [];
  if (!receipt || typeof receipt !== 'object') return ['RECEIPT_MISSING'];
  if (receipt.schemaVersion !== FINAL_RECEIPT_SCHEMA) reasons.push('SCHEMA_VERSION_UNSUPPORTED');
  if (typeof receipt.receiptId !== 'string' || !receipt.receiptId) reasons.push('RECEIPT_ID_MISSING');
  if (receipt.state !== 'ACTIVE') reasons.push('FINAL_RECEIPT_NOT_ACTIVE');
  if (receipt.terminalState !== 'COMPLETE') reasons.push('RECEIPT_TERMINAL_NOT_COMPLETE');
  if (receipt.receiptType !== 'final') reasons.push('RECEIPT_TYPE_NOT_FINAL');
  const identity = receipt.identity ?? {};
  for (const key of ['tenantId', 'projectId', 'artifactId']) {
    if (typeof identity[key] !== 'string' || !identity[key]) reasons.push(`IDENTITY_${key.toUpperCase()}_MISSING`);
  }
  if (!Number.isInteger(identity.revision) || identity.revision < 1) reasons.push('IDENTITY_REVISION_INVALID');
  if (receipt.revision !== identity.revision) reasons.push('REVISION_MISMATCH');
  if (receipt.artifactId !== identity.artifactId) reasons.push('ARTIFACT_ID_MISMATCH');
  if (!receipt.producerRunId) reasons.push('PRODUCER_RUN_MISSING');
  if (!receipt.formationId) reasons.push('FORMATION_ID_MISSING');
  if (!receipt.reviewAttemptId) reasons.push('REVIEW_ATTEMPT_ID_MISSING');
  if (!receipt.eligibility || receipt.eligibility.state !== 'ELIGIBLE') reasons.push('ELIGIBILITY_NOT_ELIGIBLE');
  if (receipt.eligibility?.snapshotDigest && receipt.digests?.knowledgeManifest
    && receipt.eligibility.snapshotDigest !== receipt.digests.knowledgeManifest) {
    reasons.push('ELIGIBILITY_SNAPSHOT_MISMATCH');
  }
  const receiptSha = typeof receipt.artifact?.sha256 === 'string' ? receipt.artifact.sha256.toLowerCase() : null;
  if (!isSha256(receiptSha)) reasons.push('RECEIPT_ARTIFACT_DIGEST_MISSING');
  if (isSha256(actualDigest) && receiptSha && receiptSha !== actualDigest.toLowerCase()) reasons.push('ARTIFACT_DIGEST_MISMATCH');
  if (isSha256(expectedDigest) && receiptSha && receiptSha !== expectedDigest.toLowerCase()) reasons.push('ARTIFACT_DIGEST_MISMATCH');
  if (!isSha256(actualDigest)) reasons.push('ACTUAL_DIGEST_MISSING');
  // 来源链与消费：consumerRunId 可与 producerRunId 不同，但必须授权；伪造/跨租户跨项目由控制面签发时保证。
  const consumerRunId = consumer?.consumerRunId ?? receipt.consumer?.consumerRunId ?? null;
  const authorized = consumer?.authorized ?? receipt.consumer?.authorized ?? false;
  if (consumerRunId && receipt.producerRunId && consumerRunId !== receipt.producerRunId && authorized !== true) {
    reasons.push('CONSUMER_NOT_AUTHORIZED');
  }
  if (consumer?.purpose && receipt.consumer?.purpose && consumer.purpose !== receipt.consumer.purpose) {
    reasons.push('CONSUMER_PURPOSE_MISMATCH');
  }
  if (consumer?.scope && receipt.scope) {
    for (const key of ['orgId', 'regionId', 'projectId']) {
      if (consumer.scope[key] !== undefined && receipt.scope[key] !== undefined && consumer.scope[key] !== receipt.scope[key]) {
        reasons.push('CONSUMER_SCOPE_MISMATCH');
      }
    }
  }
  return [...new Set(reasons)];
}

/** 解析并复验权威终稿：回执 ACTIVE + COMPLETE + final + 资格有效 + 磁盘实际 sha256 与回执一致。
 *  receiptSource='control-plane' 时（REV-DSH r2-A 消除自证）：必须传入控制面拉取的回执
 *  （receipt-client.fetchAuthoritativeReceipt），本地 receipts/*.json 不作为判定依据；
 *  本地文件若存在且 receiptId/sha256 与控制面不一致即判漂移拒绝（FINAL_RECEIPT_CONFLICT），
 *  本地缺失不算错误。不传 receiptSource 保持磁盘模式（legacy，仅诊断用途）。 */
export function resolveAuthoritativeArtifact({
  workspaceDir,
  receiptPath,
  roundId,
  expectedDigest = null,
  consumer = null,
  receipt: providedReceipt = null,
  receiptSource = 'disk',
} = {}) {
  let receipt;
  if (receiptSource === 'control-plane') {
    if (!providedReceipt) {
      throw codedError('FINAL_RECEIPT_INVALID', 'control-plane 模式必须提供控制面回执（不得回退本地磁盘自证）');
    }
    receipt = providedReceipt;
    const localPath = receiptPath ?? (roundId !== undefined ? defaultReceiptPath({ workspaceDir, roundId }) : null);
    if (localPath && existsSync(localPath)) {
      const local = loadFinalReceipt(localPath);
      if (local.receiptId !== receipt.receiptId
        || String(local.artifact?.sha256 ?? '').toLowerCase() !== String(receipt.artifact?.sha256 ?? '').toLowerCase()) {
        throw codedError('FINAL_RECEIPT_CONFLICT', '本地回执与控制面权威回执漂移（不得以本地文件放行）');
      }
    }
  } else {
    const path = receiptPath ?? (roundId !== undefined ? defaultReceiptPath({ workspaceDir, roundId }) : null);
    receipt = providedReceipt ?? loadFinalReceipt(path);
  }
  const target = resolveInsideWorkspace(workspaceDir, receipt.artifact?.path);
  if (!target) {
    throw codedError('FINAL_RECEIPT_INVALID', '回执工件路径必须为工作区相对路径且不得越界');
  }
  const actualDigest = sha256File(target);
  if (!actualDigest) throw codedError('ARTIFACT_DIGEST_MISMATCH', '权威工件不可读或缺失');
  const reasons = evaluateFinalReceipt(receipt, { actualDigest, expectedDigest, consumer });
  if (reasons.length > 0) {
    const code = reasons.includes('ARTIFACT_DIGEST_MISMATCH')
      ? 'ARTIFACT_DIGEST_MISMATCH'
      : (reasons.includes('CONSUMER_NOT_AUTHORIZED') ? 'FINAL_RECEIPT_INVALID' : 'FINAL_RECEIPT_INVALID');
    throw codedError(code, `权威回执复验拒绝：${reasons.join(',')}`);
  }
  return {
    path: target,
    sha256: actualDigest,
    receiptId: receipt.receiptId,
    revision: receipt.identity.revision,
    artifactId: receipt.identity.artifactId,
    receipt,
  };
}

/** 跨版本对比拒绝：冻结版本标识不同即 INCOMPARABLE_VERSION，不给数值差。 */
export function assertComparableVersions(left, right) {
  const normalize = (value) => ({
    appVersion: value?.appVersion ?? null,
    knowledgeSnapshotDigest: value?.knowledgeSnapshotDigest ?? null,
    roleVersionsDigest: value?.roleVersionsDigest ?? null,
    inputDigest: value?.inputDigest ?? null,
    scenarioId: value?.scenarioId ?? null,
  });
  const a = normalize(left);
  const b = normalize(right);
  const differences = Object.keys(a).filter((key) => a[key] !== b[key]);
  if (differences.length > 0) {
    throw codedError('INCOMPARABLE_VERSION', `版本标识不一致（${differences.join(',')}），不得给出数值差`);
  }
  return { comparable: true };
}

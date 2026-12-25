/** EL-12 受信激活上下文（撤回历史 revokedHistory 与有效模式 activePatterns）查询：
 *  两条学习入口激活前即时查询，错误/不可用一律 fail-closed（不当空、不静默放行）。
 *  服务端契约（packages/platform-knowledge/src/http.ts:1655 鉴权 GET，主体租户取自鉴权主体）：
 *  GET {DSH_KNOWLEDGE_BASE}/knowledge/feedback/activation-context?knowledgeId=…&runId=…
 *  → 200 {ok:true,result:{knowledgeId,runId,
 *  revokedHistory:[{knowledgeId,revision,state,auditSequence?,withdrawnAt?}],
 *  activePatterns:[{patternId,topic?,state,scope,condition,conflictsWith}]}}
 *  AP17g：activePatterns 仅覆盖本项目（服务列表按 orgId+regionId+projectId 过滤）；候选 scope.shared===true
 *  时共享域他项目条目不可见，消费方路由须保守 HOLD（不采信自报覆盖完整）。
 *  正式认证契约（CR01/D8）：凭据只经既有 operator 通道头（Authorization + x-dsh-subject/kind/org/region）
 *  发送到已配置受信知识端点；不转发控制面令牌、拒绝重定向/跨源响应；缺可信知识凭据在客户端
 *  本地拒绝且零请求（不放行测试旁路），401/403 同样拒绝激活。 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { codedError } from '../dvp-learning-round/errors.mjs';
import { buildOperatorHeaders } from '../dvp-learning-round/client.mjs';
import { sha256File } from '../delivery/authoritative-artifact.mjs';
import { activePatternStateValid } from './evidence-binder.mjs';

export const ACTIVATION_CONTEXT_PATH = '/knowledge/feedback/activation-context';
export const KNOWLEDGE_TOKEN_ENV = 'DSH_KNOWLEDGE_OPERATOR_TOKEN';

/** 解析受信知识服务基址：仅接受显式配置的 http(s) 绝对地址，拒绝凭据/查询串/锚点。 */
export function knowledgeBaseFromEnv(env = process.env) {
  const raw = env?.DSH_KNOWLEDGE_BASE;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let parsed;
  try {
    parsed = new URL(raw.trim().replace(/\/+$/, ''));
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`;
}

/** 受信知识端点认证凭据解析：只取知识 operator 通道凭据（显式参数或 DSH_KNOWLEDGE_OPERATOR_TOKEN），
 *  绝不读取/转发控制面令牌。返回 null 表示未配置凭据，调用方必须在发请求前本地拒绝。 */
export function knowledgeOperatorToken({ env = process.env, token = null, knowledgeToken = null } = {}) {
  for (const candidate of [knowledgeToken, token, env?.[KNOWLEDGE_TOKEN_ENV]]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

/** 构造知识端点认证头：复用既有 operator 通道契约（buildOperatorHeaders），含主体/受众头。 */
export function knowledgeAuthHeaders(options = {}) {
  const token = knowledgeOperatorToken(options);
  return token === null ? null : buildOperatorHeaders(token);
}

/** 受众/来源校验（CR01）：目标 origin 必须等于已配置受信知识端点；若配置了
 *  DSH_KNOWLEDGE_AUDIENCE_ORIGIN 则必须与其一致，否则不发送任何凭据直接拒绝。 */
export function assertTrustedKnowledgeAudience(url, env = process.env) {
  const base = knowledgeBaseFromEnv(env);
  if (!base) {
    throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', 'DSH_KNOWLEDGE_BASE 未配置或非法，激活上下文不可得（不得当空放行）');
  }
  let target;
  let trusted;
  try {
    target = new URL(url);
    trusted = new URL(base);
  } catch {
    throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', 'activation-context 目标地址非法');
  }
  if (target.origin !== trusted.origin) {
    throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', 'activation-context 目标与受信知识端点不一致，拒绝转发凭据');
  }
  const audience = env?.DSH_KNOWLEDGE_AUDIENCE_ORIGIN;
  if (typeof audience === 'string' && audience.trim()) {
    let expected;
    try {
      expected = new URL(audience.trim());
    } catch {
      throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', 'DSH_KNOWLEDGE_AUDIENCE_ORIGIN 非法');
    }
    if (expected.origin !== target.origin) {
      throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', 'activation-context 受众与配置不一致，拒绝发送凭据');
    }
  }
  return target.origin;
}

/** 控制面端点受众校验（CR01）：不向未受信/非法 URL 转发控制面令牌。 */
export function assertTrustedControlAudience(base, env = process.env) {
  if (typeof base !== 'string' || !base.trim()) {
    throw codedError('RECEIPT_SOURCE_UNAVAILABLE', 'DSH_CONTROL_BASE 未配置，正式链不得回退本地回执');
  }
  let parsed;
  try {
    parsed = new URL(base.trim());
  } catch {
    throw codedError('RECEIPT_SOURCE_UNAVAILABLE', 'DSH_CONTROL_BASE 非法');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw codedError('RECEIPT_SOURCE_UNAVAILABLE', 'DSH_CONTROL_BASE 非法');
  }
  const audience = env?.DSH_CONTROL_AUDIENCE_ORIGIN;
  if (typeof audience === 'string' && audience.trim()) {
    let expected;
    try {
      expected = new URL(audience.trim());
    } catch {
      throw codedError('RECEIPT_SOURCE_UNAVAILABLE', 'DSH_CONTROL_AUDIENCE_ORIGIN 非法');
    }
    if (expected.origin !== parsed.origin) {
      throw codedError('RECEIPT_SOURCE_UNAVAILABLE', '控制面端点受众与配置不一致，拒绝发送凭据');
    }
  }
  return parsed.origin;
}

const isSha256 = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** CR04：权威消费身份与独立摘要登记（不取自回执）。expectedDigest 优先显式登记摘要
 *  （DSH_EXPECTED_DIGEST），否则取实际冻结产物文件摘要（DSH_FREEZE_ARTIFACT 路径）。 */
export function authorityIdentityFromEnv(env = process.env) {
  const explicit = isSha256(typeof env?.DSH_EXPECTED_DIGEST === 'string' ? env.DSH_EXPECTED_DIGEST.toLowerCase() : null)
    ? env.DSH_EXPECTED_DIGEST.toLowerCase()
    : null;
  const freezeArtifactPath = typeof env?.DSH_FREEZE_ARTIFACT === 'string' && env.DSH_FREEZE_ARTIFACT.trim()
    ? env.DSH_FREEZE_ARTIFACT.trim()
    : null;
  return {
    tenantId: typeof env?.DSH_TENANT_ID === 'string' && env.DSH_TENANT_ID.trim() ? env.DSH_TENANT_ID.trim() : null,
    artifactId: typeof env?.DSH_ARTIFACT_ID === 'string' && env.DSH_ARTIFACT_ID.trim() ? env.DSH_ARTIFACT_ID.trim() : null,
    expectedDigest: explicit,
    expectedDigestSource: explicit ? 'env:DSH_EXPECTED_DIGEST' : (freezeArtifactPath ? 'env:DSH_FREEZE_ARTIFACT' : null),
    freezeArtifactPath,
  };
}

/** 上下文形状校验（纯函数）：knowledgeId/runId 必须与查询一致，两类数组形状非法即拒绝。 */
export function parseActivationContext(payload, { knowledgeId, runId } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw codedError('ACTIVATION_CONTEXT_INVALID', '激活上下文不是对象');
  }
  if (String(payload.knowledgeId ?? '') !== String(knowledgeId ?? '')) {
    throw codedError('ACTIVATION_CONTEXT_INVALID', 'knowledgeId 与查询不一致');
  }
  if (String(payload.runId ?? '') !== String(runId ?? '')) {
    throw codedError('ACTIVATION_CONTEXT_INVALID', 'runId 与查询不一致');
  }
  for (const key of ['revokedHistory', 'activePatterns']) {
    if (!Array.isArray(payload[key])) throw codedError('ACTIVATION_CONTEXT_INVALID', `${key} 缺失或非数组`);
  }
  // G13：撤回历史只含真实字段（knowledgeId/revision/state/auditSequence?/withdrawnAt?）；
  // 不接受旧 receiptId 自证，可选审计事实按真实类型校验（序号正整数、时刻可解析）。
  const REVOKED_STATES = ['REVOKED', 'SUPERSEDED', 'CONFLICT'];
  for (const record of payload.revokedHistory) {
    if (!record || typeof record !== 'object' || Array.isArray(record)
      || typeof record.knowledgeId !== 'string' || record.knowledgeId.trim().length === 0
      || !Number.isSafeInteger(record.revision) || record.revision < 1
      || !REVOKED_STATES.includes(record.state)) {
      throw codedError('ACTIVATION_CONTEXT_INVALID', 'revokedHistory 记录形状非法');
    }
    if (record.auditSequence !== undefined && record.auditSequence !== null
      && (!Number.isSafeInteger(record.auditSequence) || record.auditSequence < 1)) {
      throw codedError('ACTIVATION_CONTEXT_INVALID', 'revokedHistory.auditSequence 非法（应为正整数）');
    }
    if (record.withdrawnAt !== undefined && record.withdrawnAt !== null
      && (typeof record.withdrawnAt !== 'string' || !Number.isFinite(Date.parse(record.withdrawnAt)))) {
      throw codedError('ACTIVATION_CONTEXT_INVALID', 'revokedHistory.withdrawnAt 非法（应为可解析时刻字符串）');
    }
    if (record.receiptId !== undefined && record.receiptId !== null) {
      throw codedError('ACTIVATION_CONTEXT_INVALID', 'revokedHistory 不接受旧 receiptId 字段（重评只认审计事实）');
    }
  }
  const scopeToken = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value);
  const validScope = (scope) => Boolean(scope) && typeof scope === 'object' && !Array.isArray(scope)
    && scopeToken(scope.orgId) && scopeToken(scope.regionId) && scopeToken(scope.projectId)
    && typeof scope.shared === 'boolean' && scopeToken(scope.sceneId)
    && Array.isArray(scope.roleScope) && scope.roleScope.length > 0
    && scope.roleScope.every((role) => scopeToken(role));
  const conflictRefValid = (ref) => Boolean(ref) && typeof ref === 'object' && !Array.isArray(ref)
    && scopeToken(ref.patternId)
    && Number.isSafeInteger(ref.revision) && ref.revision >= 1;
  for (const pattern of payload.activePatterns) {
    if (!pattern || typeof pattern !== 'object' || typeof pattern.patternId !== 'string' || !pattern.patternId) {
      throw codedError('ACTIVATION_CONTEXT_INVALID', 'activePatterns 记录形状非法');
    }
    // AP14/CR01：activePatterns 每项必须带合法 scope（对齐 pattern-v1.ts PatternScope）；
    // 缺/非法 scope 无法判定同域，显式拒绝（不可按空域放过，也不可进入 AUTO）。
    if (!validScope(pattern.scope)) {
      throw codedError('ACTIVATION_CONTEXT_INVALID', 'activePatterns 项缺/非法 scope，无法判定同域，拒绝激活上下文');
    }
    // AP17d/CR：activePatterns 项状态显式校验（与 evidence-binder 共用）：仅接受自有 state 或 status 严格 ACTIVE；
    // 缺失/null/矛盾/未知/非 ACTIVE 一律拒绝，不得静默跳过或按 AUTO 放行。
    if (!activePatternStateValid(pattern)) {
      throw codedError('ACTIVATION_CONTEXT_INVALID', 'activePatterns 项缺/非法/矛盾 state/status（仅接受严格 ACTIVE）');
    }
    // AP17a/QA01：三层一致（对齐 AP15 服务端投影契约），ACTIVE 必须带合法 revision 与冲突清单；
    // 缺/null/非法一律拒绝，不得按缺省 [] 静默放行（旧源漏判）。
    if (!Number.isSafeInteger(pattern.revision) || pattern.revision < 1) {
      throw codedError('ACTIVATION_CONTEXT_INVALID', 'activePatterns.revision 缺/非法（应为正整数）');
    }
    if (!Array.isArray(pattern.conflictsWith) || !pattern.conflictsWith.every(conflictRefValid)) {
      throw codedError('ACTIVATION_CONTEXT_INVALID', 'activePatterns.conflictsWith 缺/非法（须为数组且每项含 patternId 与正整数 revision）');
    }
  }
  return { revokedHistory: payload.revokedHistory, activePatterns: payload.activePatterns };
}

/** CR04/AP9C：读取两种实际摘要登记（generation-round-* 与 edc-build-round-*，均支持
 *  {projects:[...]} 与数组两种形状），按项目匹配 authoritativeIdentity。
 *  只认 AP9C 新格式：auditedRevision=R、revision=R、serialRevision=流水、parentReceiptId、sha256；
 *  旧格式/缺审定版/自相冲突一律拒绝（不静默回退、不造 ctx）。 */
export function loadRegisteredIdentity({ root, roundId, projectName } = {}) {
  if (!root || !roundId) throw codedError('IDENTITY_SOURCE_MISSING', 'root/roundId 缺失');
  const names = [
    `generation-round-${roundId}-summary.json`,
    `edc-build-round-${roundId}-summary.json`,
  ];
  const files = names
    .map((name) => join(root, '.runtime', 'train-20261218', 'SUMMARY', name))
    .filter((path) => existsSync(path));
  if (files.length === 0) throw codedError('IDENTITY_SOURCE_MISSING', `生成登记缺失：generation-round-${roundId}`);
  const matched = [];
  for (const path of files) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      throw codedError('IDENTITY_SOURCE_INVALID', '生成登记 JSON 解析失败');
    }
    const records = Array.isArray(parsed?.projects) ? parsed.projects : (Array.isArray(parsed) ? parsed : []);
    matched.push(...records.filter((record) => {
      if (!record || typeof record !== 'object' || !record.authoritativeIdentity) return false;
      if (!projectName) return true;
      return record.project === projectName || record.shortName === projectName;
    }));
  }
  if (matched.length === 0) throw codedError('IDENTITY_SOURCE_MISSING', '生成登记无匹配 authoritativeIdentity');
  const identities = matched.map((record) => record.authoritativeIdentity);
  for (const identity of identities) {
    if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
      throw codedError('IDENTITY_SOURCE_INVALID', 'authoritativeIdentity 形状非法');
    }
    for (const key of ['tenantId', 'artifactId']) {
      if (typeof identity[key] !== 'string' || !identity[key]) {
        throw codedError('IDENTITY_SOURCE_INVALID', `authoritativeIdentity.${key} 缺失`);
      }
    }
    // 旧登记（AP8 前仅 revision）无审定版/流水/父ID/sha，不猜不补，直接拒绝。
    const legacyShape = identity.auditedRevision === undefined && identity.serialRevision === undefined
      && identity.parentReceiptId === undefined && identity.sha256 === undefined;
    if (legacyShape) {
      throw codedError('IDENTITY_SOURCE_LEGACY', '生成登记为旧格式（缺审定版 auditedRevision/serialRevision/parentReceiptId/sha256），拒绝按流水当审定版');
    }
    if (identity.auditedRevision === undefined || identity.auditedRevision === null) {
      throw codedError('IDENTITY_AUDITED_MISSING', '生成登记缺 auditedRevision（审定版本 R 缺失）');
    }
    if (!Number.isSafeInteger(identity.auditedRevision) || identity.auditedRevision < 1) {
      throw codedError('IDENTITY_SOURCE_INVALID', 'authoritativeIdentity.auditedRevision 非法');
    }
    if (!Number.isSafeInteger(identity.revision) || identity.revision < 1) {
      throw codedError('IDENTITY_SOURCE_INVALID', 'authoritativeIdentity.revision 非法');
    }
    if (identity.revision !== identity.auditedRevision) {
      throw codedError('IDENTITY_SOURCE_CONFLICT', `authoritativeIdentity.revision=${identity.revision} 与 auditedRevision=${identity.auditedRevision} 不一致（R 与流水混用）`);
    }
    if (!Number.isSafeInteger(identity.serialRevision) || identity.serialRevision < 1) {
      throw codedError('IDENTITY_SOURCE_INVALID', 'authoritativeIdentity.serialRevision 非法（存储流水缺失）');
    }
    if (typeof identity.parentReceiptId !== 'string' || !identity.parentReceiptId.trim()) {
      throw codedError('IDENTITY_SOURCE_INVALID', 'authoritativeIdentity.parentReceiptId 缺失（审定材料父ID缺失）');
    }
    const sha = typeof identity.sha256 === 'string' ? identity.sha256.toLowerCase() : '';
    if (!isSha256(sha)) {
      throw codedError('IDENTITY_SOURCE_INVALID', 'authoritativeIdentity.sha256 非法（审定版摘要缺失）');
    }
  }
  const distinct = new Set(identities.map((item) => [
    item.tenantId, item.artifactId, item.auditedRevision, item.serialRevision,
    item.parentReceiptId, String(item.sha256).toLowerCase(),
    typeof item.receiptId === 'string' ? item.receiptId : '',
  ].join('|')));
  if (distinct.size > 1) {
    throw codedError('IDENTITY_SOURCE_AMBIGUOUS', `匹配登记存在 ${distinct.size} 种身份，跨身份歧义拒绝取首条`);
  }
  const first = identities[0];
  return {
    tenantId: first.tenantId,
    artifactId: first.artifactId,
    revision: first.auditedRevision,
    auditedRevision: first.auditedRevision,
    serialRevision: first.serialRevision,
    parentReceiptId: first.parentReceiptId,
    sha256: first.sha256.toLowerCase(),
    receiptId: typeof first.receiptId === 'string' ? first.receiptId : null,
    source: 'generation-summary',
  };
}

/** AP9C：从受信服务端回执与 verifiedArtifact 解析审定绑定：verifiedArtifact.revision=R（审定版），
 *  receipt.identity.revision/receipt.revision=存储流水，receipt.parentReceiptId=审定材料父ID，sha=QC 封存摘要。
 *  任一缺失/非法/互相不一致一律 FINAL_RECEIPT_INVALID（缺版/错父/错sha 拒绝，不改写回执）。 */
export function auditedBindingOf({ receipt, verifiedArtifact } = {}) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    throw codedError('FINAL_RECEIPT_INVALID', '权威回执缺失');
  }
  if (!verifiedArtifact || typeof verifiedArtifact !== 'object' || Array.isArray(verifiedArtifact)) {
    throw codedError('FINAL_RECEIPT_INVALID', 'verifiedArtifact 缺失（审定版本缺失，不得以回执流水自证）');
  }
  const auditedRevision = Number(verifiedArtifact.revision);
  if (!Number.isSafeInteger(auditedRevision) || auditedRevision < 1) {
    throw codedError('FINAL_RECEIPT_INVALID', `verifiedArtifact.revision 非法（审定版本 R 缺失）：${String(verifiedArtifact.revision)}`);
  }
  const serialRevision = receipt.identity?.revision;
  if (!Number.isSafeInteger(serialRevision) || serialRevision < 1) {
    throw codedError('FINAL_RECEIPT_INVALID', '回执缺存储流水 identity.revision');
  }
  if (!Number.isSafeInteger(receipt.revision) || receipt.revision !== serialRevision) {
    throw codedError('FINAL_RECEIPT_INVALID', 'receipt.revision 与 identity.revision（存储流水）不一致');
  }
  // AP10/PC：parentReceiptId 必须非空字符串且等于审定材料回执号；缺父/空父一律拒绝（无 null 容免）。
  const parentReceiptId = receipt.parentReceiptId;
  if (typeof parentReceiptId !== 'string' || !parentReceiptId.trim()) {
    throw codedError('FINAL_RECEIPT_INVALID', '回执缺 parentReceiptId（审定材料父ID缺失）');
  }
  const sha256 = String(verifiedArtifact.sha256 ?? '').toLowerCase();
  if (!isSha256(sha256)) throw codedError('FINAL_RECEIPT_INVALID', 'verifiedArtifact.sha256 非法（审定摘要缺失）');
  // CR01：回执工件摘要必须有真值且与审定封存摘要精确一致（缺值/空串/非 sha 一律拒绝）。
  const receiptSha = typeof receipt.artifact?.sha256 === 'string' ? receipt.artifact.sha256.toLowerCase() : '';
  if (!isSha256(receiptSha)) throw codedError('FINAL_RECEIPT_INVALID', 'receipt.artifact.sha256 缺失或非法（审定摘要缺失）');
  if (sha256 !== receiptSha) {
    throw codedError('FINAL_RECEIPT_INVALID', 'verifiedArtifact.sha256 与回执 artifact.sha256 不一致');
  }
  const artifactId = receipt.identity?.artifactId;
  if (typeof artifactId !== 'string' || !artifactId.trim()) {
    throw codedError('FINAL_RECEIPT_INVALID', '回执缺 identity.artifactId（审定制品身份缺失）');
  }
  if (verifiedArtifact.artifactId !== artifactId) {
    throw codedError('FINAL_RECEIPT_INVALID', 'verifiedArtifact.artifactId 与回执 identity.artifactId 不一致');
  }
  return {
    tenantId: typeof receipt.identity?.tenantId === 'string' ? receipt.identity.tenantId : null,
    artifactId: receipt.identity.artifactId,
    revision: auditedRevision,
    auditedRevision,
    serialRevision,
    parentReceiptId,
    sha256,
    receiptId: typeof receipt.receiptId === 'string' ? receipt.receiptId : null,
  };
}

/** AP9C：已有登记与受信服务端审定版逐项双核（R、流水、父ID、sha、身份）；冲突即拒。 */
export function assertRegisteredIdentityMatches(registered, binding) {
  if (!registered || typeof registered !== 'object' || !binding || typeof binding !== 'object') {
    throw codedError('IDENTITY_SOURCE_INVALID', '登记或审定绑定缺失');
  }
  const reasons = [];
  if (registered.auditedRevision !== binding.auditedRevision) reasons.push(`auditedRevision:${registered.auditedRevision}!=${binding.auditedRevision}`);
  if (registered.serialRevision !== binding.serialRevision) reasons.push(`serialRevision:${registered.serialRevision}!=${binding.serialRevision}`);
  if (registered.parentReceiptId !== binding.parentReceiptId) reasons.push('parentReceiptId');
  if (String(registered.sha256).toLowerCase() !== binding.sha256) reasons.push('sha256');
  if (registered.tenantId && binding.tenantId && registered.tenantId !== binding.tenantId) reasons.push('tenantId');
  if (registered.artifactId !== binding.artifactId) reasons.push('artifactId');
  if (reasons.length > 0) {
    throw codedError('IDENTITY_SOURCE_CONFLICT', `已有登记与受信服务端审定版冲突：${reasons.join(',')}`);
  }
  return true;
}

/** CR04：独立摘要显式解析（受信来源仅两类：env 显式登记摘要 / 冻结产物文件实算）；
 *  两源并存且不一致或冻结产物不可读即拒绝，不取回执自报 sha、freezeDigest、leadSha。 */
export function resolveIndependentDigest({ identity = {}, sha256FileImpl = sha256File } = {}) {
  const explicit = isSha256(identity?.expectedDigest) ? identity.expectedDigest.toLowerCase() : null;
  const freezePath = typeof identity?.freezeArtifactPath === 'string' && identity.freezeArtifactPath.trim()
    ? identity.freezeArtifactPath.trim()
    : null;
  let fileDigest = null;
  if (freezePath) {
    fileDigest = sha256FileImpl(freezePath);
    if (!isSha256(fileDigest)) throw codedError('EXPECTED_DIGEST_SOURCE_INVALID', '冻结产物不可读，独立摘要来源无效');
  }
  if (explicit && fileDigest && explicit !== fileDigest.toLowerCase()) {
    throw codedError('EXPECTED_DIGEST_SOURCE_CONFLICT', '显式登记摘要与冻结产物文件摘要不一致');
  }
  if (explicit) return { digest: explicit, source: 'env:DSH_EXPECTED_DIGEST' };
  if (fileDigest) return { digest: fileDigest.toLowerCase(), source: 'env:DSH_FREEZE_ARTIFACT' };
  return { digest: null, source: null };
}

/** CR02/CR04：合并受信身份（生成登记优先、env 兜底显式补缺），跨身份冲突拒绝；
 *  同时显式解析独立摘要来源返回，供调用方写入摘要/证据审计。 */
export function resolveAuthorityIdentity({ root, roundId, projectName, env = process.env, sha256FileImpl } = {}) {
  let registered = null;
  try {
    registered = loadRegisteredIdentity({ root, roundId, projectName });
  } catch (error) {
    if (error?.code !== 'IDENTITY_SOURCE_MISSING') throw error;
  }
  const fromEnv = authorityIdentityFromEnv(env);
  for (const key of ['tenantId', 'artifactId']) {
    if (fromEnv[key] && registered?.[key] && fromEnv[key] !== registered[key]) {
      throw codedError('IDENTITY_SOURCE_AMBIGUOUS', `env 登记与生成登记的 ${key} 不一致`);
    }
  }
  const identity = { ...fromEnv, ...(registered ?? {}) };
  const { digest, source } = resolveIndependentDigest({
    identity,
    ...(sha256FileImpl ? { sha256FileImpl } : {}),
  });
  // CR02：显式返回真实登记原件（无登记为 null），供入口逐项与受信服务端审定绑定双核（父/sha/流水/审定）。
  return { identity, registered: registered ?? null, expectedDigest: digest, expectedDigestSource: source };
}

/** 查询受信激活上下文：端点/认证/受众/来源/形状任一失败都抛 ACTIVATION_CONTEXT_UNAVAILABLE，
 *  调用方不得把失败当空历史继续。token/knowledgeToken 只能来自知识 operator 通道凭据。 */
export async function loadActivationContext({
  knowledgeId,
  runId,
  fetchImpl = globalThis.fetch,
  env = process.env,
  timeoutMs = 10_000,
  token = null,
  knowledgeToken = null,
} = {}) {
  if (knowledgeId === null || knowledgeId === undefined || String(knowledgeId).length === 0) {
    throw codedError('ACTIVATION_CONTEXT_INVALID', 'knowledgeId 缺失');
  }
  if (!runId || typeof runId !== 'string' || !runId.trim() || runId === 'scoring') {
    throw codedError('ACTIVATION_CONTEXT_INVALID', 'runId 缺失或占位');
  }
  const base = knowledgeBaseFromEnv(env);
  if (!base) throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', 'DSH_KNOWLEDGE_BASE 未配置或非法，激活上下文不可得（不得当空放行）');
  const url = `${base}${ACTIVATION_CONTEXT_PATH}?knowledgeId=${encodeURIComponent(String(knowledgeId))}&runId=${encodeURIComponent(runId)}`;
  const expectedOrigin = assertTrustedKnowledgeAudience(url, env);
  const resolvedToken = knowledgeOperatorToken({ env, token, knowledgeToken });
  if (resolvedToken === null) {
    // D8：缺可信知识身份/凭据客户端本地拒绝，绝不发起无认证请求（不为单测留放行旁路）。
    throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', '知识端点 operator 凭据缺失，拒绝发起激活上下文请求');
  }
  const headers = { Accept: 'application/json', ...buildOperatorHeaders(resolvedToken) };
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', `activation-context unreachable: ${error?.name ?? 'error'}`);
  }
  if (response?.redirected === true) {
    throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', 'activation-context 拒绝重定向响应');
  }
  if (typeof response?.url === 'string' && response.url) {
    let finalOrigin = null;
    try {
      finalOrigin = new URL(response.url).origin;
    } catch {
      finalOrigin = null;
    }
    if (finalOrigin !== expectedOrigin) {
      throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', 'activation-context 响应来源与受信知识端点不一致');
    }
  }
  let text = '';
  try {
    text = typeof response.text === 'function' ? await response.text() : '';
  } catch {
    text = '';
  }
  if (response.status === 401 || response.status === 403) {
    throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', `activation-context 认证被拒（status ${response.status}）`);
  }
  if (!response.ok) throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', `activation-context status ${response.status}`);
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', 'activation-context 响应不是 JSON');
  }
  if (json && typeof json === 'object' && json.ok === false) {
    throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', 'activation-context 响应 ok=false');
  }
  const payload = json && typeof json === 'object' && 'result' in json ? json.result : json;
  try {
    return parseActivationContext(payload, { knowledgeId, runId });
  } catch (error) {
    if (error?.code === 'ACTIVATION_CONTEXT_INVALID') throw codedError('ACTIVATION_CONTEXT_UNAVAILABLE', error.message);
    throw error;
  }
}

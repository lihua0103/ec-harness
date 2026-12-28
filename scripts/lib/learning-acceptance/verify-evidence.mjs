/** EL-12 学习验收证据贯穿与撤回复核：两条真实学习验收入口（dvp-learning-round 与
 *  edc-learning-round）在激活前共用本模块，把验收结论与权威 FinalReceipt（EL-05，A 路
 *  guardLearningFormalInput 产物）、DecisionEvidence v1（EL-09）、ExperiencePattern v1
 *  （EL-10）与纠错记录一致性绑定，并按当前库内状态做撤回复核。
 *  口径：权威口径（SCORING_RECEIPT_AUTHORITY）开启时无凭据、撤回、错版、错 run 一律拒绝，
 *  不回退旧口径；关闭时仅诊断、不得正式学习/激活（不设旧路径旁路），两态均保留实时撤回拒绝。
 *  按 ADR-0015：
 *  仅 LOW 风险且证据受信完整可进自动验证队列；重评生成新记录与新证据，不原地改旧结论。 */
import {
  assertEvidenceBinding,
  bindAcceptanceEvidence,
  bindTrustedPatternEvidence,
  resolveTrustedEvidencePort,
  routeActivation,
  trustedEvidencePortIssues,
  validateActivePatternEntry,
  validateActivePatternsContainer,
} from './evidence-binder.mjs';
import { codedError, errorCodeOf } from '../dvp-learning-round/errors.mjs';
import { scoringReceiptAuthorityEnabled } from '../delivery/authoritative-artifact.mjs';
import { controlBaseFromEnv, fetchAuthoritativeReceipt } from '../delivery/receipt-client.mjs';
import {
  assertRegisteredIdentityMatches,
  assertTrustedControlAudience,
  auditedBindingOf,
  loadActivationContext,
} from './authority-context.mjs';

/** EL-12 G11：只加载平台知识包正式构建产物 lib/feedback/withdrawal-public.js（package.json
 *  exports "./withdrawal-public" 指向同一入口产物；与 D9 pattern-public 同一加载方式），
 *  不直读 TS 源码、不注册全局 Node 解析钩子、不复制规则。产物缺失/非法时重评校验不可用，
 *  明确拒绝（fail-closed），绝无 TS 直读旁路。 */
const WITHDRAWAL_PUBLIC_URL = new URL('../../../packages/platform-knowledge/lib/feedback/withdrawal-public.js', import.meta.url);

async function loadWithdrawalPublic() {
  try {
    const mod = await import(WITHDRAWAL_PUBLIC_URL.href);
    return typeof mod.reEvaluationPathOf === 'function' ? mod : null;
  } catch {
    return null;
  }
}

const WITHDRAWAL_PUBLIC = await loadWithdrawalPublic();

const isPlainRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const hash256 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);

/** 重评纯校验：只用 lib/feedback/withdrawal-public.js 公开导出，不自写影子规则。
 *  缺文件/缺导出/旧版（仍带已淘汰 sameVersion 契约或不支持三轴+verifiedArtifact）一律明确拒绝。
 *  revocationValidator 为显式依赖注入（仅供测试稳定覆盖）：undefined=未注入走产物默认，
 *  null=显式不可用；其余非合同值一律 BLOCKED（fail-closed），绝不回退 TS 直读或全局态。 */
const resolveRevocationValidator = (injected) => injected === undefined ? WITHDRAWAL_PUBLIC : injected;

export function reEvaluationPathOf(input, { revocationValidator } = {}) {
  const validator = resolveRevocationValidator(revocationValidator);
  const blockers = validator?.REVOCATION_BLOCKERS;
  const oldVersion = isPlainRecord(blockers) && Object.prototype.hasOwnProperty.call(blockers, "sameVersion");
  if (validator === null || !isPlainRecord(validator)
    || typeof validator.reEvaluationPathOf !== "function"
    || !isPlainRecord(blockers) || oldVersion) {
    return {
      ok: false,
      path: "BLOCKED",
      blockers: ["REEVALUATION_VALIDATOR_UNAVAILABLE"],
      withdrawalHistory: [],
      reVerification: null,
    };
  }
  return validator.reEvaluationPathOf(input);
}

/** EL-10/D9：只加载平台知识包正式构建产物 lib/experience/pattern-public.js（package.json
 *  exports "./experience-pattern" 指向同一入口产物），不注册全局 Node 解析钩子、不直接读 TS、
 *  不复制规则。lib 未统一构建时返回 null，校验按 PATTERN_VALIDATOR_UNAVAILABLE fail-closed。 */
const BUILT_PATTERN_SCHEMA_URL = new URL('../../../packages/platform-knowledge/lib/experience/pattern-public.js', import.meta.url);

async function loadAuthoritativePatternSchema() {
  try {
    const mod = await import(BUILT_PATTERN_SCHEMA_URL.href);
    if (typeof mod.parseExperiencePatternV1 !== 'function' || typeof mod.isEligibleForValidation !== 'function' || typeof mod.candidateEvidenceDigest !== 'function' || typeof mod.canonicalEvidenceContent !== 'function' || typeof mod.samePatternDomain !== 'function') return null;
    return {
      parse: mod.parseExperiencePatternV1,
      isEligible: mod.isEligibleForValidation,
      unsupportedCode: mod.PATTERN_SCHEMA_UNSUPPORTED ?? 'PATTERN_SCHEMA_UNSUPPORTED',
    };
  } catch {
    return null;
  }
}

const PATTERN_SCHEMA = await loadAuthoritativePatternSchema();

/** 权威封闭校验（纯函数）：未知键/缺反例/缺条件/伪造版本一律拒绝；返回 { ok, pattern, blockers }。 */
export function validateAcceptancePattern(pattern) {
  if (PATTERN_SCHEMA === null) return { ok: false, pattern: null, blockers: ['PATTERN_VALIDATOR_UNAVAILABLE'] };
  if (pattern === null || pattern === undefined) return { ok: false, pattern: null, blockers: ['PATTERN_SCHEMA_INVALID'] };
  let parsed;
  try {
    parsed = PATTERN_SCHEMA.parse(pattern);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return {
      ok: false,
      pattern: null,
      blockers: [message === PATTERN_SCHEMA.unsupportedCode ? 'PATTERN_SCHEMA_UNSUPPORTED' : 'PATTERN_SCHEMA_INVALID'],
    };
  }
  const eligibility = PATTERN_SCHEMA.isEligible(parsed);
  if (eligibility?.eligible !== true) {
    const reasons = Array.isArray(eligibility?.reasons) && eligibility.reasons.length > 0
      ? eligibility.reasons.map((reason) => String(reason))
      : ['PATTERN_INELIGIBLE'];
    return { ok: false, pattern: parsed, blockers: reasons };
  }
  return { ok: true, pattern: parsed, blockers: [] };
}

/** 撤回/替代/冲突终态：命中任一即不得复用旧记录激活（撤回后版本不复用）。 */
export const REVOKED_STATES = ['REVOKED', 'SUPERSEDED', 'CONFLICT'];


/** 两条学习验收入口共用的权威回执接线（REV-DSH r2-D）：权威口径开启时必须走控制面
 *  消费复验（await fetchAuthoritativeReceipt），控制面不可达、身份缺失、判定拒绝、
 *  回执非 ACTIVE 或 expectedDigest 缺失一律 fail-closed，不得回退本地磁盘自证；
 *  关闭时仅返回 diagnostic（不设 legacy 旧路径旁路）。控制面令牌只发往已配置且通过
 *  受众校验的控制面端点。guard 由调用方传入 A 路 guardLearningFormalInput
 *  （不在本模块硬依赖，锁归 A）。 */
export async function loadEntryFormalInput({
  guardLearningFormalInput: guard,
  locations,
  roundId,
  runId,
  expectedDigest = null,
  tenantId = null,
  projectId = null,
  artifactId = null,
  revision = null,
  registeredIdentity = null,
  purpose = 'learning',
  token = null,
  fetchImpl,
  env = process.env,
} = {}) {
  // 关态仅诊断：不发起控制面消费复验、不进入正式学习/激活（硬规则，不设旧路径旁路）。
  if (!scoringReceiptAuthorityEnabled(env)) {
    return { mode: 'diagnostic', switch: 'SCORING_RECEIPT_AUTHORITY', code: 'SCORING_RECEIPT_AUTHORITY_DISABLED' };
  }
  if (typeof guard !== 'function') throw codedError('ACCEPTANCE_FORMAL_INPUT_MISSING', 'guardLearningFormalInput 未接线');
  // 无权威消费者（学习 runId 缺失或占位）不得发起消费复验；expectedDigest 由调用方独立提供，禁止从回执自取。
  if (!runId || typeof runId !== 'string' || !runId.trim() || runId === 'scoring') {
    throw codedError('CONSUMER_RUN_INVALID', `学习消费者 runId 无效：${String(runId ?? '')}`);
  }
  const controlBase = controlBaseFromEnv(env) ?? controlBaseFromEnv(process.env);
  // CR01：不向任意/未受信 URL 转发控制面令牌（受众校验失败即拒绝，不发起请求）。
  assertTrustedControlAudience(controlBase, env ?? process.env);
  const consumed = await fetchAuthoritativeReceipt({
    controlBase,
    tenantId, projectId, artifactId, revision, purpose, consumerRunId: runId,
    token, fetchImpl,
  });
  // CR02：判定缺失与 authorized=false 同罪；授权消费者必须存在且与学习 run 严格相等。
  if (consumed?.verdict?.authorized !== true) {
    throw codedError('CONSUMER_NOT_AUTHORIZED', `控制面消费判定缺失或未授权（authorized=${String(consumed?.verdict?.authorized)}`);
  }
  if (consumed.verdict.consumerRunId == null || String(consumed.verdict.consumerRunId) !== String(runId)) {
    throw codedError('CONSUMER_RUN_MISMATCH', `授权消费者 ${String(consumed.verdict.consumerRunId ?? '缺失')} 与学习 run 不一致`);
  }
  const receipt = consumed?.receipt ?? null;
  if (!receipt || receipt.state !== 'ACTIVE') {
    throw codedError('FINAL_RECEIPT_NOT_ACTIVE', `控制面回执状态 ${receipt?.state ?? 'missing'}`);
  }
  // AP9C：学习校验绑定服务端 verifiedArtifact 审定版（R），流水/父ID/sha 保留原值；
  // 初次无预期 R 以受信服务端审定版为准；已有登记显式传 R 双核，错版/缺版/错父/错 sha 拒绝。
  const verifiedArtifact = consumed?.verifiedArtifact ?? null;
  const binding = auditedBindingOf({ receipt, verifiedArtifact });
  let registeredReceiptId = null;
  // CR02：已有真实生成登记必须完整传齐并逐项双核（审定 R/存储流水/父ID/sha/租户/制品），
  // 仅传 revision 会漏核父/sha/流水；复用 assertRegisteredIdentityMatches 与受信服务端审定绑定比对。
  if (registeredIdentity !== null && registeredIdentity !== undefined) {
    if (!isPlainRecord(registeredIdentity)) {
      throw codedError('IDENTITY_SOURCE_INVALID', '已有登记身份形状非法（需完整登记对象）');
    }
    for (const key of ['tenantId', 'artifactId', 'parentReceiptId']) {
      if (typeof registeredIdentity[key] !== 'string' || !registeredIdentity[key].trim()) {
        throw codedError('IDENTITY_SOURCE_INVALID', `已有登记身份缺 ${key}（不得仅传 revision）`);
      }
    }
    if (!Number.isSafeInteger(registeredIdentity.auditedRevision) || registeredIdentity.auditedRevision < 1
      || !Number.isSafeInteger(registeredIdentity.serialRevision) || registeredIdentity.serialRevision < 1
      || !hash256(registeredIdentity.sha256)) {
      throw codedError('IDENTITY_SOURCE_INVALID', '已有登记身份缺/非法审定 R、存储流水或摘要（不得仅传 revision）');
    }
    if (registeredIdentity.revision !== undefined && registeredIdentity.revision !== registeredIdentity.auditedRevision) {
      throw codedError('IDENTITY_SOURCE_CONFLICT', '已有登记 revision 与 auditedRevision 不一致（R 与流水混用）');
    }
    assertRegisteredIdentityMatches(registeredIdentity, binding);
    // CR05：正式回执绑定走权威登记真实关系（不在 schema 内发明 receiptId 字段）。
    if (registeredIdentity.receiptId !== undefined && registeredIdentity.receiptId !== null) {
      if (typeof registeredIdentity.receiptId !== 'string' || !registeredIdentity.receiptId.trim()
        || receipt.receiptId !== registeredIdentity.receiptId) {
        throw codedError('IDENTITY_SOURCE_CONFLICT', '已有登记 receiptId 与受信回执不一致');
      }
      registeredReceiptId = registeredIdentity.receiptId;
    }
    if (tenantId !== null && tenantId !== undefined && tenantId !== registeredIdentity.tenantId) {
      throw codedError('IDENTITY_SOURCE_CONFLICT', '调用预期 tenantId 与已有登记身份不一致');
    }
    if (artifactId !== null && artifactId !== undefined && artifactId !== registeredIdentity.artifactId) {
      throw codedError('IDENTITY_SOURCE_CONFLICT', '调用预期 artifactId 与已有登记身份不一致');
    }
    if (revision !== null && revision !== undefined && Number(revision) !== registeredIdentity.auditedRevision) {
      throw codedError('FINAL_RECEIPT_INVALID', `预期审定版本 R=${String(revision)} 与已有登记 R=${registeredIdentity.auditedRevision} 不一致`);
    }
  }
  if (revision !== null && revision !== undefined) {
    const expectedRevision = Number(revision);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw codedError('FINAL_RECEIPT_INVALID', `预期审定版本 R 非法：${String(revision)}`);
    }
    if (expectedRevision !== binding.auditedRevision) {
      throw codedError('FINAL_RECEIPT_INVALID', `预期审定版本 R=${expectedRevision} 与服务端审定版 R=${binding.auditedRevision} 不一致`);
    }
  }
  const guarded = guard({
    locations, roundId, runId: runId ?? null, expectedDigest, receipt, receiptSource: 'control-plane', env,
  });
  return {
    ...(guarded && typeof guarded === 'object' ? guarded : {}),
    revision: binding.auditedRevision,
    auditedRevision: binding.auditedRevision,
    serialRevision: binding.serialRevision,
    parentReceiptId: binding.parentReceiptId,
    auditedSha256: binding.sha256,
    registeredReceiptId,
    verifiedArtifact,
    receipt,
  };
}


const isSha256 = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** 撤回复核（EL-12 G9）：委托真实撤回事实+新修订权威重验证回执判定（reEvaluationPathOf）。
 *  - 库内当前状态被撤回/替代/冲突 → ACCEPTANCE_RECORD_REVOKED；
 *  - 同知识撤回修订 ≥ 候选修订（同版/再撤回/版本不复用）→ ACCEPTANCE_RECORD_REVOKED；
 *  - 低修订旧撤回只认真实撤回审计事实（auditSequence+withdrawnAt），不再要求不存在的旧
 *    receiptId；新修订须有权威重验证回执（同作用域/同知识/新版本/摘要一致/先后正确/ACTIVE），
 *    缺源、同版、错版、再撤回一律拒绝。绝不接受自证或借验证回执作撤回。返回 blocker 数组，不抛错。 */
export function revocationBlockers({ candidateContent, revision, revokedHistory = [], formalInput = null, revocationValidator } = {}) {
  const blockers = [];
  const liveState = typeof candidateContent?.state === 'string' ? candidateContent.state.toUpperCase() : null;
  if (liveState !== null && REVOKED_STATES.includes(liveState)) blockers.push('ACCEPTANCE_RECORD_REVOKED');
  const decision = reEvaluationPathOf({
    candidateKnowledgeId: typeof candidateContent?.knowledgeId === 'string' ? candidateContent.knowledgeId : '',
    candidateRevision: Number.isInteger(revision) ? revision : null,
    candidateContent,
    revokedHistory,
    formalInput,
  }, { revocationValidator });
  blockers.push(...decision.blockers);
  return [...new Set(blockers)];
}

/** 从权威回执与评审判断装配四类证据（纯函数，缺项交由 binder 判 blocker，不编造）。 */
export function assembleAcceptanceEvidenceBundle({
  formalInput,
  reviewRun,
  candidate,
  candidateContent,
  corrections = [],
} = {}) {
  const knowledgeId = candidateContent?.knowledgeId ?? candidate?.knowledgeId ?? null;
  const revision = candidateContent?.revision ?? candidate?.revision ?? null;
  const runId = typeof reviewRun?.runId === 'string' && reviewRun.runId.trim() && reviewRun.runId !== 'scoring'
    ? reviewRun.runId
    : null;
  const authoritative = formalInput?.mode === 'authoritative' ? formalInput : null;
  // AP10：DecisionEvidence 目标严格绑定审定版 auditedRevision/auditedSha256，无旧字段 fallback。
  const auditedRevision = Number.isInteger(authoritative?.auditedRevision) && authoritative.auditedRevision >= 1
    ? authoritative.auditedRevision
    : null;
  const auditedSha = isSha256(authoritative?.auditedSha256) ? authoritative.auditedSha256.toLowerCase() : null;
  // AP12：候选内容只提供引用（pattern.evidenceRefs）；DecisionEvidence 必须经受信独立读端口核真实落账记录，
  // 普通 JSON（含候选自报 decisionEvidence）不得冒充权威，装配阶段不再放任何证据对象。
  const evidence = null;
  // EL-10：模式必须来自候选侧提供的 ExperiencePattern v1，由权威封闭 schema 校验；
  // 脚本不再自拼 v1、不补默认共享字段、不静默接收未知键或伪造版本。
  const pattern = candidateContent?.pattern ?? null;
  const evidenceId = null;
  return {
    receipt: authoritative?.receipt ?? null,
    evidence,
    pattern,
    corrections: Array.isArray(corrections) ? corrections : [],
    meta: {
      evidenceId,
      evidenceIds: [],
      receiptId: authoritative?.receiptId ?? null,
      mode: authoritative ? 'authoritative' : 'legacy',
      expectedDigestSource: formalInput?.expectedDigestSource ?? null,
      auditedRevision: authoritative ? auditedRevision : null,
      serialRevision: authoritative?.serialRevision ?? null,
      parentReceiptId: authoritative?.parentReceiptId ?? null,
      auditedSha256: authoritative ? auditedSha : null,
    },
  };
}

/** 单候选验收证据门：绑定四类证据 + 撤回复核 + ADR-0015 路由；缺权威回执（无凭据）或
 *  任一 blocker 命中即 { ok:false }，路由非 AUTO_VALIDATION 也不得自动激活。不抛错。 */
export function verifyAcceptanceEvidence({
  formalInput,
  reviewRun,
  candidate,
  candidateContent,
  corrections = [],
  revokedHistory = [],
  activePatterns = [],
  revocationValidator,
  trustedEvidencePort = null,
} = {}) {
  const blockers = [];
  if (candidate && candidateContent && typeof candidate.knowledgeId === 'string'
    && typeof candidateContent.knowledgeId === 'string' && candidate.knowledgeId !== candidateContent.knowledgeId) {
    // 同知识：候选登记与读库内容必须是同一知识条目（重评/撤回判定按候选内容知识）。
    blockers.push('ACCEPTANCE_KNOWLEDGE_MISMATCH');
  }
  if (formalInput?.mode !== 'authoritative') {
    // 无凭据不回退旧口径：权威口径开启而调用方未接权威 FinalReceipt 时显式拒绝。
    blockers.push('ACCEPTANCE_FORMAL_INPUT_MISSING');
  } else {
    const receipt = formalInput.receipt ?? null;
    // AP10：authoritative 必须显式携带审定版 R 与审定摘要，缺任一严格拒绝、无旧 fallback。
    if (formalInput.auditedRevision === undefined || formalInput.auditedRevision === null) {
      blockers.push('ACCEPTANCE_AUDITED_VERSION_MISSING');
    } else if (!Number.isInteger(formalInput.auditedRevision) || formalInput.auditedRevision < 1) {
      blockers.push('ACCEPTANCE_AUDITED_VERSION_INVALID');
    } else if (formalInput.revision !== undefined && formalInput.revision !== null
      && formalInput.revision !== formalInput.auditedRevision) {
      blockers.push('ACCEPTANCE_AUDITED_VERSION_MISMATCH');
    }
    const auditedSha = isSha256(formalInput.auditedSha256) ? formalInput.auditedSha256.toLowerCase() : null;
    // CR01：回执工件摘要与审定摘要必须有真值且彼此一致；缺/非法摘要不得放行。
    const receiptSha = isSha256(receipt?.artifact?.sha256) ? receipt.artifact.sha256.toLowerCase() : null;
    if (receiptSha === null) blockers.push('ACCEPTANCE_DIGEST_MISSING');
    if (formalInput.auditedSha256 === undefined || formalInput.auditedSha256 === null) {
      blockers.push('ACCEPTANCE_AUDITED_SHA_MISSING');
    } else if (auditedSha === null) {
      blockers.push('ACCEPTANCE_AUDITED_SHA_INVALID');
    } else if (receiptSha !== null && auditedSha !== receiptSha) {
      blockers.push('ACCEPTANCE_DIGEST_MISMATCH');
    }
    if (formalInput.sha256 !== undefined && formalInput.sha256 !== null) {
      if (!isSha256(formalInput.sha256)) blockers.push('ACCEPTANCE_DIGEST_MISSING');
      else if (receiptSha !== null && formalInput.sha256.toLowerCase() !== receiptSha) {
        blockers.push('ACCEPTANCE_DIGEST_MISMATCH');
      }
    }
    // AP10/PC：父ID 必须非空且与回执 parentReceiptId 精确一致（缺父/空父/不符拒）。
    if (typeof formalInput.parentReceiptId !== 'string' || !formalInput.parentReceiptId.trim()) {
      blockers.push('ACCEPTANCE_PARENT_MISSING');
    } else if (typeof receipt?.parentReceiptId !== 'string' || !receipt.parentReceiptId.trim()
      || receipt.parentReceiptId !== formalInput.parentReceiptId) {
      blockers.push('ACCEPTANCE_PARENT_MISMATCH');
    }
    // 审定 R 与回执存储流水/身份流水独立核对；R 不与知识修订比较。
    if (!Number.isSafeInteger(formalInput.serialRevision) || formalInput.serialRevision < 1) {
      blockers.push('ACCEPTANCE_SERIAL_MISSING');
    } else if (receipt?.identity?.revision !== formalInput.serialRevision
      || receipt?.revision !== formalInput.serialRevision) {
      blockers.push('ACCEPTANCE_SERIAL_MISMATCH');
    }
    // CR01：独立 QC 封存 verifiedArtifact 必带（缺失不再放行），审定 R/制品/摘要须与回执及审定绑定一致。
    const seal = formalInput.verifiedArtifact;
    const receiptArtifactId = typeof receipt?.identity?.artifactId === 'string' && receipt.identity.artifactId.trim()
      ? receipt.identity.artifactId : null;
    if (formalInput.registeredReceiptId !== undefined && formalInput.registeredReceiptId !== null) {
      const regId = formalInput.registeredReceiptId;
      if (typeof regId !== 'string' || !regId.trim() || receipt?.receiptId !== regId
        || formalInput.receiptId !== regId) blockers.push('ACCEPTANCE_RECEIPT_REGISTRATION_MISMATCH');
    }
    if (seal === undefined || seal === null) {
      blockers.push('ACCEPTANCE_VERIFIED_MISSING');
    } else if (typeof seal !== 'object' || Array.isArray(seal)
      || !Number.isInteger(seal.revision) || seal.revision !== formalInput.auditedRevision
      || receiptArtifactId === null || seal.artifactId !== receiptArtifactId
      || !isSha256(seal.sha256) || auditedSha === null
      || seal.sha256.toLowerCase() !== auditedSha
      || receiptSha === null || seal.sha256.toLowerCase() !== receiptSha) {
      blockers.push('ACCEPTANCE_VERIFIED_MISMATCH');
    }
  }
  const bundle = assembleAcceptanceEvidenceBundle({ formalInput, reviewRun, candidate, candidateContent, corrections });
  if (typeof reviewRun?.runId !== 'string' || !reviewRun.runId.trim() || reviewRun.runId === 'scoring') {
    blockers.push('DECISION_EVIDENCE_RUN_INVALID');
  }
  // 本轮评审未成功结束不得作为采纳/次轮已验证依据（不再由脚本按同轮成功自拼 PASSED 掩盖）。
  if (reviewRun?.state !== 'SUCCEEDED') blockers.push('NEXT_ROUND_CHECK_NOT_PASSED');
  // EL-10：先过权威 ExperiencePattern v1 封闭校验（未知键/缺反例/缺条件/伪造版本拒绝）再绑定。
  const patternCheck = validateAcceptancePattern(bundle.pattern);
  bundle.pattern = patternCheck.pattern;
  if (!patternCheck.ok) blockers.push(...patternCheck.blockers);
  const trustedPort = resolveTrustedEvidencePort({ trustedEvidencePort, formalInput });
  const portIssues = trustedEvidencePortIssues(trustedPort);
  if (portIssues.length > 0) blockers.push(...portIssues);
  let trustedBinding = null;
  if (portIssues.length === 0 && patternCheck.ok && isPlainRecord(bundle.pattern)) {
    trustedBinding = bindTrustedPatternEvidence({
      pattern: bundle.pattern,
      trustedPort,
      candidateKnowledgeId: candidateContent?.knowledgeId ?? candidate?.knowledgeId ?? null,
      candidateRevision: Number.isInteger(candidateContent?.revision) ? candidateContent.revision : null,
      reviewRunId: typeof reviewRun?.runId === "string" ? reviewRun.runId : null,
      currentRoundId: typeof formalInput?.currentRoundId === "string" ? formalInput.currentRoundId : null,
      receiptId: formalInput?.mode === "authoritative" ? (formalInput.receiptId ?? null) : null,
      registeredReceiptId: formalInput?.registeredReceiptId ?? null,
      auditedRevision: formalInput?.mode === "authoritative" && Number.isInteger(formalInput.auditedRevision) ? formalInput.auditedRevision : null,
      auditedSha: formalInput?.mode === "authoritative" && isSha256(formalInput.auditedSha256) ? formalInput.auditedSha256.toLowerCase() : null,
    });
    blockers.push(...trustedBinding.blockers);
    bundle.evidence = trustedBinding.primaryEvidence;
  }
  blockers.push(...bindAcceptanceEvidence(bundle).blockers);
  // AP14/CR01/CR03/AP17a/AP17c/AP17d：activePatterns 容器与每项先做共用前置校验（容器/scope/state/status/revision/conflictsWith），
  // 非数组容器（null/对象/字符串）直接 blocker，缺省仅保留原允许路径；每项缺/非法/矛盾状态一律显式 blocker（ACTIVE_PATTERN_STATE_INVALID），
  // 不被跨域/同版/无候选跳过，也不默认 []；官方入口明确给出 blocker 码。
  // 可信证据编号仅在下方全通过（无 blocker 且路由成功）后回填，失败结果不带已验证 ID。
  let actives = [];
  try {
    actives = validateActivePatternsContainer(activePatterns);
  } catch (error) {
    blockers.push(errorCodeOf(error));
  }
  for (const active of actives) {
    try {
      validateActivePatternEntry(active);
    } catch (error) {
      blockers.push(errorCodeOf(error));
    }
  }
  if (isPlainRecord(bundle.pattern) && isPlainRecord(bundle.evidence)) {
    try {
      assertEvidenceBinding({
        pattern: bundle.pattern,
        evidence: bundle.evidence,
        digest: trustedBinding?.primaryDigest ?? null,
        boundRefs: trustedBinding?.boundRefs ?? null,
      });
    } catch (error) {
      blockers.push(errorCodeOf(error));
    }
  }
  if (blockers.length === 0 || !blockers.includes("ACCEPTANCE_FORMAL_INPUT_MISSING")) {
    // 仅在四类证据齐备时做双绑与撤回复核，避免用缺证结果掩盖撤回事实。
    blockers.push(...revocationBlockers({ candidateContent, revision: candidateContent?.revision ?? candidate?.revision ?? null, revokedHistory, formalInput, revocationValidator }));
  }
  if (blockers.length > 0) {
    const code = blockers.includes('ACCEPTANCE_RECORD_REVOKED') ? 'ACCEPTANCE_RECORD_REVOKED'
      : blockers.includes('ACCEPTANCE_FORMAL_INPUT_MISSING') ? 'ACCEPTANCE_FORMAL_INPUT_MISSING'
        : blockers[0];
    return { ok: false, code, blockers: [...new Set(blockers)], meta: bundle.meta };
  }
  let route;
  try {
    route = routeActivation({ ...bundle, activePatterns });
  } catch (error) {
    return { ok: false, code: errorCodeOf(error), blockers: [errorCodeOf(error)], meta: bundle.meta };
  }
  // AP17g/AP17h：共享域候选在服务仅本项目投影下覆盖不足，routeActivation 已保守返回 HOLD_CANDIDATE
  // （event/reason=SHARED_DOMAIN_COVERAGE_INCOMPLETE）；仅受控码原样透传 reason，未知原因不泄露、
  // 不放行、不升级为 AUTO、不返回他项目详情。
  // CR03：仅全通过才写 evidenceId 与完整去重 evidenceIds；失败返回保持装配默认（null/[]）。
  const evidenceIds = trustedBinding?.boundRefs ? [...new Set(trustedBinding.boundRefs.keys())] : [];
  bundle.meta.evidenceId = trustedBinding?.primaryEvidence?.evidenceId ?? null;
  bundle.meta.evidenceIds = evidenceIds;
  const verdict = { ok: true, route: route.route, event: route.event, meta: bundle.meta };
  if (sharedCoverageIncompleteOf(route)) verdict.reason = SHARED_DOMAIN_COVERAGE_INCOMPLETE;
  return verdict;
}

/** AP17h §9：受控共享覆盖不足码与激活扣留封装。仅识别受控 SHARED_DOMAIN_COVERAGE_INCOMPLETE；
 *  与真冲突 ACTIVATION_CONFLICT_HELD 分开；未知原因不泄露原值且仍按扣留风险拒绝（fail-closed）。 */
const SHARED_DOMAIN_COVERAGE_INCOMPLETE = 'SHARED_DOMAIN_COVERAGE_INCOMPLETE';

function sharedCoverageIncompleteOf(verdict) {
  if (!isPlainRecord(verdict)) return false;
  return verdict.event === SHARED_DOMAIN_COVERAGE_INCOMPLETE || verdict.reason === SHARED_DOMAIN_COVERAGE_INCOMPLETE;
}

export function withheldActivationOutcome(verdict) {
  if (sharedCoverageIncompleteOf(verdict)) {
    return { code: SHARED_DOMAIN_COVERAGE_INCOMPLETE, event: SHARED_DOMAIN_COVERAGE_INCOMPLETE, reason: SHARED_DOMAIN_COVERAGE_INCOMPLETE };
  }
  if (isPlainRecord(verdict) && verdict.route === 'HOLD_CANDIDATE' && verdict.event === 'KNOWLEDGE_CONFLICT_SUSPECTED') {
    return { code: 'ACTIVATION_CONFLICT_HELD', event: 'KNOWLEDGE_CONFLICT_SUSPECTED' };
  }
  if (isPlainRecord(verdict) && verdict.event === 'AUTO_VALIDATION_WITHHELD_RISK') {
    return { code: 'ACTIVATION_WITHHELD_RISK', event: 'AUTO_VALIDATION_WITHHELD_RISK' };
  }
  return { code: 'ACTIVATION_WITHHELD_RISK' };
}

/** 权威模式候选描述：只取本次受信 readKnowledge 内容（一次读取），不采信 spec/调用方自报；
 *  字段缺失/不一致抛错，由快照 fail-closed 为 CANDIDATE_SNAPSHOT_READER_FAILED。 */
function authoritativeCandidateDescriptor({ content, locator, reviewRun }) {
  const knowledgeId = content?.knowledgeId;
  const revision = content?.revision;
  const contentDigest = content?.contentDigest;
  const pattern = content?.pattern;
  if (typeof knowledgeId !== 'string' || knowledgeId !== locator.knowledgeId
    || !Number.isInteger(revision) || revision !== locator.revision
    || typeof contentDigest !== 'string' || !/^[a-f0-9]{64}$/i.test(contentDigest)
    || typeof reviewRun?.runId !== 'string' || !reviewRun.runId.trim() || reviewRun.runId === 'scoring'
    || !isPlainRecord(pattern) || !isPlainRecord(pattern.scope)
    || typeof pattern.scope.projectId !== 'string' || !pattern.scope.projectId
    || typeof pattern.scope.sceneId !== 'string' || !pattern.scope.sceneId
    || !Array.isArray(pattern.evidenceRefs)) {
    throw new Error('CANDIDATE_DESCRIPTOR_INVALID');
  }
  return {
    knowledgeId,
    revision,
    contentDigest: contentDigest.toLowerCase(),
    runId: reviewRun.runId,
    projectId: pattern.scope.projectId,
    scenarioId: pattern.scope.sceneId,
    evidenceRefs: pattern.evidenceRefs.map((ref) => ({ evidenceId: ref?.evidenceId, digest: ref?.digest })),
  };
}

/** 快照异常收敛为固定 blocker 码（不回显原异常值，不降级绕过）。 */
function snapshotBlockerOf(error) {
  const message = error instanceof Error ? error.message : '';
  return /^CANDIDATE_SNAPSHOT_[A-Z_]+$/.test(message) ? message : 'ACCEPTANCE_SNAPSHOT_FAILED';
}

/** 逐候选激活前证据门（EDC 入口接线用）：即时查受信激活上下文（CR01，失败不当空）→
 *  读库内候选内容 → 权威模式经真实快照预取五口并回调内同步 verifyAcceptanceEvidence；
 *  通过且路由为 AUTO_VALIDATION 才保留，其余移入 rejected 并带 blocker/事件，不静默放行。 */
export async function gateEndorseActivation({
  client,
  endorse,
  pluginId,
  formalInput,
  reviewRun,
  fetchImpl,
  token = null,
  knowledgeToken = null,
  trustedEvidencePort = null,
  env = process.env,
} = {}) {
  const verified = [];
  const rejected = [];
  for (const candidate of Array.isArray(endorse) ? endorse : []) {
    if (!candidate || typeof candidate !== 'object') {
      rejected.push({ knowledgeId: null, revision: null, code: 'CANDIDATE_INVALID', blockers: ['CANDIDATE_INVALID'] });
      continue;
    }
    if (formalInput?.mode !== 'authoritative') {
      rejected.push({
        knowledgeId: candidate.knowledgeId, revision: candidate.revision,
        code: 'ACCEPTANCE_FORMAL_INPUT_MISSING', blockers: ['ACCEPTANCE_FORMAL_INPUT_MISSING'],
      });
      continue;
    }
    let context;
    try {
      context = await loadActivationContext({
        knowledgeId: candidate.knowledgeId, runId: reviewRun?.runId ?? null, fetchImpl, token, knowledgeToken, env,
      });
    } catch (error) {
      rejected.push({
        knowledgeId: candidate.knowledgeId, revision: candidate.revision,
        code: 'ACCEPTANCE_CONTEXT_UNAVAILABLE', blockers: [errorCodeOf(error)],
      });
      continue;
    }
    let content = null;
    try {
      const read = await client.readKnowledge({ pluginId, knowledgeId: candidate.knowledgeId, revision: candidate.revision });
      content = read?.json && typeof read.json === 'object' && 'result' in read.json ? read.json.result : read?.json;
      if (!content || typeof content !== 'object' || read.status >= 300 || read.json?.ok === false) {
        throw new Error('ACCEPTANCE_CONTENT_READ_FAILED');
      }
    } catch (error) {
      rejected.push({
        knowledgeId: candidate.knowledgeId, revision: candidate.revision,
        code: errorCodeOf(error), blockers: ['ACCEPTANCE_CONTENT_READ_FAILED'],
      });
      continue;
    }
    let verdict;
    if (formalInput?.mode === 'authoritative') {
      // 权威模式：候选仅来自本次受信 readKnowledge（一次读取），经受信快照预取五口，
      // 回调内同步复核；快照/端口/绑定任一失败即拒绝，不回退旧路径、不开放证据枚举。
      const locator = { knowledgeId: candidate.knowledgeId, revision: candidate.revision };
      try {
        const { withCandidateEvidenceSnapshot } = await import('./candidate-evidence-snapshot.mjs');
        verdict = await withCandidateEvidenceSnapshot(
          {
            trustedReader: async (requested) => {
              if (!isPlainRecord(requested) || requested.knowledgeId !== locator.knowledgeId
                || requested.revision !== locator.revision) throw new Error('CANDIDATE_DESCRIPTOR_INVALID');
              return authoritativeCandidateDescriptor({ content, locator, reviewRun });
            },
            candidateLocator: locator,
            trustedPort: trustedEvidencePort,
          },
          (port) => verifyAcceptanceEvidence({
            formalInput, reviewRun, candidate, candidateContent: content,
            revokedHistory: context.revokedHistory, activePatterns: context.activePatterns,
            trustedEvidencePort: port,
          }),
        );
      } catch (error) {
        const blocker = snapshotBlockerOf(error);
        rejected.push({ knowledgeId: candidate.knowledgeId, revision: candidate.revision, code: blocker, blockers: [blocker] });
        continue;
      }
    } else {
      verdict = verifyAcceptanceEvidence({
        formalInput, reviewRun, candidate, candidateContent: content,
        revokedHistory: context.revokedHistory, activePatterns: context.activePatterns,
        trustedEvidencePort,
      });
    }
    if (!verdict.ok) {
      rejected.push({ knowledgeId: candidate.knowledgeId, revision: candidate.revision, code: verdict.code, blockers: verdict.blockers });
    } else if (verdict.route !== 'AUTO_VALIDATION') {
      rejected.push({
        knowledgeId: candidate.knowledgeId, revision: candidate.revision,
        ...withheldActivationOutcome(verdict),
        blockers: [], route: verdict.route,
      });
    } else {
      verified.push(candidate);
    }
  }
  return { verified, rejected };
}

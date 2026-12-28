/** 候选内容读取与 operator 验收激活（edc-build）：check 的 claim 必须逐字来自库内存储的 claims；
 *  evidence.documents 带评审 Run 判断与对照差异文件路径。
 *  EL-12/CR03：权威口径开启时即时查受信激活上下文并绑定四类证据（无凭据/撤回/错版/错 run 拒绝，
 *  不回退旧口径）；开关关闭时仅诊断、不得正式学习/激活（不设旧路径旁路），两态均即时查受信
 *  撤回上下文（带 operator 认证，失败/撤回拒绝）且零正式 POST。 */
import { codedError, errorCodeOf } from '../dvp-learning-round/errors.mjs';
import { scoringReceiptAuthorityEnabled } from '../delivery/authoritative-artifact.mjs';
import { reEvaluationPathOf, revocationBlockers, verifyAcceptanceEvidence, withheldActivationOutcome } from '../learning-acceptance/verify-evidence.mjs';
import { loadActivationContext } from '../learning-acceptance/authority-context.mjs';
import { PLUGIN_ID } from './args.mjs';

function resultOf(response) {
  return response?.json && typeof response.json === 'object' && 'result' in response.json
    ? response.json.result
    : response?.json;
}

function requireEndorseJudgment(judgment, candidateContent) {
  const knowledgeId = candidateContent?.knowledgeId;
  const revision = candidateContent?.revision;
  const key = `${knowledgeId}@${revision}`;
  if (!judgment || typeof judgment !== 'object') throw codedError('ENDORSE_JUDGMENT_MISSING', key);
  if (String(judgment.knowledgeId) !== String(knowledgeId) || String(judgment.revision) !== String(revision)) {
    throw codedError('ENDORSE_JUDGMENT_MISMATCH', key);
  }
  if (judgment.marker !== 'ENDORSE') {
    throw codedError('ENDORSE_JUDGMENT_INVALID', key);
  }
  return judgment;
}

/** 构造 acceptance spec 与 evidence（纯函数，便于测试 claim 逐字一致）。 */
export function buildAcceptanceSpec({ candidateContent, reviewRun, judgment: judgmentInput, artifacts }) {
  const claims = Array.isArray(candidateContent?.claims)
    ? candidateContent.claims.filter((claim) => typeof claim === 'string' && claim.length > 0)
    : [];
  if (claims.length === 0) throw codedError('CANDIDATE_NO_CLAIMS', candidateContent?.knowledgeId ?? 'unknown');
  const judgment = requireEndorseJudgment(judgmentInput, candidateContent);
  const knowledgeId = candidateContent.knowledgeId;
  const revision = candidateContent.revision;
  const specs = artifacts && typeof artifacts === 'object' ? artifacts : {};
  const documents = {
    'review-judgment.json': {
      runId: reviewRun?.runId ?? null,
      workId: reviewRun?.workId ?? null,
      roleId: reviewRun?.roleId ?? 'clinical.qc',
      verdict: judgment.verdict,
      judgmentPath: specs.reviewJudgmentPath ?? null,
      reviewRunPath: `/api/runs/${reviewRun?.runId ?? ''}/clinical-judgments`,
      endorsed: judgment.marker === 'ENDORSE',
      claims: [...claims],
      provenance: { isCandidate: false },
      stats: { claims: claims.length },
    },
    'diff-artifact.json': {
      roundId: specs.roundId ?? null,
      buildRound: specs.buildRound ?? null,
      projectId: specs.projectId ?? null,
      baselinePath: specs.baselinePath ?? null,
      generatedPath: specs.generatedPath ?? null,
      diffManifestPath: specs.diffManifestPath ?? null,
      attributionPath: specs.attributionPath ?? null,
      t2ManifestPath: specs.t2ManifestPath ?? null,
      reviewJudgmentPath: specs.reviewJudgmentPath ?? null,
    },
  };
  const suiteSuffix = `${String(knowledgeId).replace(/[^A-Za-z0-9._:/-]/g, '-')}.r${revision}`.slice(0, 120);
  const spec = {
    suiteId: `accept.edc.distill.${suiteSuffix}`,
    suiteVersion: '1.0.0',
    checks: claims.map((claim) => ({
      claim,
      evidence: 'review-judgment.json',
      pointer: '/endorsed',
      op: 'eq',
      value: true,
    })),
    guards: [
      {
        id: 'evidence-not-candidate',
        group: 'negative',
        evidence: 'review-judgment.json',
        pointer: '/provenance/isCandidate',
        op: 'eq',
        value: false,
      },
      {
        id: 'claims-nonzero',
        group: 'boundary',
        evidence: 'review-judgment.json',
        pointer: '/stats/claims',
        op: 'gt',
        value: 0,
      },
    ],
  };
  return { spec, evidence: { documents } };
}

async function activateOne({ client, candidate, manifestItem, judgment, reviewRun, artifacts, formalInput = null, revokedHistory = [], revocationValidator, fetchImpl, token = null, knowledgeToken = null, env = process.env }) {
  const base = {
    knowledgeId: candidate.knowledgeId,
    revision: candidate.revision,
    title: manifestItem?.title ?? '',
    roleId: manifestItem?.roleId ?? '',
  };
  // 开关关（SCORING_RECEIPT_AUTHORITY 未开）：仅诊断，不得正式学习/激活（硬规则，无旧路径旁路）；
  // 仍即时查受信撤回上下文，撤回/上下文不可得一律拒绝，且不发起任何正式 POST。
  if (!scoringReceiptAuthorityEnabled(env)) {
    let context;
    try {
      context = await loadActivationContext({ knowledgeId: candidate.knowledgeId, runId: reviewRun?.runId ?? null, fetchImpl, token, knowledgeToken, env });
    } catch (error) {
      return { ...base, outcome: 'NOT_ACTIVATED', code: 'ACCEPTANCE_CONTEXT_UNAVAILABLE', evidence: { mode: 'diagnostic', blockers: [errorCodeOf(error)] } };
    }
    const revoked = revocationBlockers({ candidateContent: { knowledgeId: candidate.knowledgeId }, revision: candidate.revision, revokedHistory: context.revokedHistory, formalInput, revocationValidator });
    if (revoked.length > 0) {
      return { ...base, outcome: 'NOT_ACTIVATED', code: 'ACCEPTANCE_RECORD_REVOKED', evidence: { mode: 'diagnostic', blockers: revoked } };
    }
    return { ...base, outcome: 'NOT_ACTIVATED', code: 'SCORING_RECEIPT_AUTHORITY_DISABLED', evidence: { mode: 'diagnostic', blockers: ['SCORING_RECEIPT_AUTHORITY_DISABLED'] } };
  }
  let content;
  try {
    const read = await client.readKnowledge({
      pluginId: PLUGIN_ID,
      knowledgeId: candidate.knowledgeId,
      revision: candidate.revision,
    });
    content = resultOf(read);
    if (read.status >= 300 || read.json?.ok === false || !content || typeof content !== 'object') {
      return { ...base, outcome: 'READ_FAILED', code: read.json?.error ?? `HTTP_${read.status}` };
    }
  } catch (error) {
    return { ...base, outcome: 'READ_FAILED', code: errorCodeOf(error) };
  }
  // EL-12/QA01：真实激活前一律即时查受信撤回历史（同 run 知识上下文）；缺历史源拒绝。
  let context;
  try {
    context = await loadActivationContext({ knowledgeId: candidate.knowledgeId, runId: reviewRun?.runId ?? null, fetchImpl, token, knowledgeToken, env });
  } catch (error) {
    return { ...base, outcome: 'NOT_ACTIVATED', code: 'ACCEPTANCE_CONTEXT_UNAVAILABLE', evidence: { mode: 'authoritative', blockers: [errorCodeOf(error)] } };
  }
  if (formalInput?.mode !== 'authoritative') {
    // 无凭据不得跳过校验或回退旧路径：未接线权威回执时显式拒绝。
    return { ...base, outcome: 'NOT_ACTIVATED', code: 'ACCEPTANCE_FORMAL_INPUT_MISSING', evidence: { mode: 'authoritative', blockers: ['ACCEPTANCE_FORMAL_INPUT_MISSING'] } };
  }
  const verdict = verifyAcceptanceEvidence({ formalInput, reviewRun, candidate, candidateContent: content, revokedHistory: context.revokedHistory, activePatterns: context.activePatterns, revocationValidator });
  if (!verdict.ok) {
    return {
      ...base, outcome: 'NOT_ACTIVATED', code: verdict.code ?? 'ACCEPTANCE_EVIDENCE_INCOMPLETE',
      evidence: { mode: 'authoritative', blockers: verdict.blockers, receiptId: verdict.meta?.receiptId ?? null },
    };
  }
  if (verdict.route !== 'AUTO_VALIDATION') {
    // AP17i：复用 §9 受控封装，共享覆盖不足与真冲突分开透传 code/受控 event/reason；未知原因不透传、不放行。
    const withheld = withheldActivationOutcome(verdict);
    return {
      ...base, outcome: 'NOT_ACTIVATED',
      code: withheld.code,
      evidence: {
        mode: 'authoritative', route: verdict.route, event: withheld.event ?? null,
        ...(withheld.reason ? { reason: withheld.reason } : {}),
        receiptId: verdict.meta?.receiptId ?? null, evidenceId: verdict.meta?.evidenceId ?? null,
        evidenceIds: Array.isArray(verdict.meta?.evidenceIds) ? [...verdict.meta.evidenceIds] : [],
      },
    };
  }
  // AP14/CR03：成功报告写完整去重 evidenceIds（不再只写单 id）；失败分支不带已验证 ID。
  const evidenceAudit = {
    mode: 'authoritative', route: verdict.route,
    receiptId: verdict.meta?.receiptId ?? null, evidenceId: verdict.meta?.evidenceId ?? null,
    evidenceIds: Array.isArray(verdict.meta?.evidenceIds) ? [...verdict.meta.evidenceIds] : [],
  };
  // G9（正式激活前再核）：撤回事实+新修订权威重验证回执按同一请求上下文再判一次，不通过不得进入激活。
  const recheck = reEvaluationPathOf({
    candidateKnowledgeId: content.knowledgeId ?? candidate.knowledgeId,
    candidateRevision: content.revision ?? candidate.revision,
    candidateContent: content,
    revokedHistory: context.revokedHistory,
    formalInput,
  }, { revocationValidator });
  if (!recheck.ok) {
    return {
      ...base, outcome: 'NOT_ACTIVATED', code: recheck.blockers[0] ?? 'ACCEPTANCE_RECORD_REVOKED',
      evidence: { ...evidenceAudit, blockers: recheck.blockers },
    };
  }
  let spec;
  let evidence;
  try {
    const combined = {
      ...content,
      knowledgeId: content.knowledgeId ?? candidate.knowledgeId,
      revision: content.revision ?? candidate.revision,
    };
    ({ spec, evidence } = buildAcceptanceSpec({ candidateContent: combined, reviewRun, judgment, artifacts }));
  } catch (error) {
    return { ...base, outcome: 'SPEC_FAILED', code: errorCodeOf(error), evidence: evidenceAudit };
  }
  try {
    const accepted = await client.acceptOperator({
      pluginId: PLUGIN_ID,
      knowledgeId: candidate.knowledgeId,
      revision: candidate.revision,
      spec,
      evidence,
    });
    if (accepted.status >= 300 || accepted.json?.ok === false) {
      return { ...base, outcome: 'NOT_ACTIVATED', code: accepted.json?.error ?? `HTTP_${accepted.status}`, evidence: evidenceAudit };
    }
    const outcome = resultOf(accepted)?.outcome ?? null;
    return { ...base, outcome: outcome === 'ACTIVATED' ? 'ACTIVATED' : 'NOT_ACTIVATED', evidence: evidenceAudit };
  } catch (error) {
    return { ...base, outcome: 'ACCEPTANCE_FAILED', code: errorCodeOf(error), evidence: evidenceAudit };
  }
}

/** 逐个 ENDORSE 候选激活：核对 manifest 与逐条判断 → 读库内候选内容 → 构造 spec/evidence → POST /acceptance/operator。 */
export async function activateCandidates({ client, endorse, manifestItems, reviewRun, artifacts, formalInput = null, revokedHistory = [], revocationValidator, fetchImpl, token = null, knowledgeToken = null, env = process.env }) {
  const manifestByKey = new Map((Array.isArray(manifestItems) ? manifestItems : [])
    .map((item) => [`${item.knowledgeId}@${item.revision}`, item]));
  const judgmentByKey = new Map();
  for (const item of Array.isArray(endorse) ? endorse : []) {
    if (!item || typeof item !== 'object') continue;
    const key = `${item.knowledgeId}@${item.revision}`;
    const list = judgmentByKey.get(key) ?? [];
    list.push(item);
    judgmentByKey.set(key, list);
  }
  const results = [];
  for (const candidate of Array.isArray(endorse) ? endorse : []) {
    if (!candidate || typeof candidate !== 'object') continue;
    const key = `${candidate.knowledgeId}@${candidate.revision}`;
    const manifestItem = manifestByKey.get(key) ?? null;
    const base = {
      knowledgeId: candidate.knowledgeId,
      revision: candidate.revision,
      title: manifestItem?.title ?? '',
      roleId: manifestItem?.roleId ?? '',
    };
    if (manifestItem === null) {
      results.push({ ...base, outcome: 'MANIFEST_ITEM_MISSING', code: 'CANDIDATES_ITEM_MISSING' });
      continue;
    }
    const endorseItems = (judgmentByKey.get(key) ?? [])
      .filter((item) => item.marker === 'ENDORSE');
    if (endorseItems.length < 1) {
      results.push({ ...base, outcome: 'ENDORSE_JUDGMENT_MISSING', code: 'ENDORSE_JUDGMENT_MISSING' });
      continue;
    }
    results.push(await activateOne({
      client, candidate, manifestItem, judgment: endorseItems[0], reviewRun, artifacts, formalInput, revokedHistory, revocationValidator, fetchImpl, token, knowledgeToken, env,
    }));
  }
  return results;
}

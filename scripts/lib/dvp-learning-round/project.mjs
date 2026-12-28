/** 单个项目的学习轮驱动：定位文件 → 基线登记 → 建工作/发队形 → 等终态 → 读评审结论
 *  → 读候选清单/对照/归因 → 激活 ENDORSE 候选 → 写单项目摘要。入口只负责调用与汇总。 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_ID, DEFAULT_APP_VERSION, PLUGIN_ID, SCENARIO_ID, resolveAppVersion } from './args.mjs';
import { codedError, errorCodeOf } from './errors.mjs';
import { guardLearningFormalInput, locateProjectFiles } from './resolve.mjs';
import { buildGoalText } from './goal.mjs';
import { waitFormationTerminal, findReviewStepRun, summarizeFormationFailure } from './formation.mjs';
import { guardPlannedFeedDegradation, judgeFormationContributionEvidence } from './contribution-guard.mjs';
import { classifyJudgments, judgmentFailureDetail } from './judgments.mjs';
import {
  countCandidatesByRole,
  normalizeAttributionTotals,
  readAttributionTotals,
  readCandidateManifest,
  readCompareManifest,
} from './candidates.mjs';
import { activateCandidates } from './acceptance.mjs';
import { loadEntryFormalInput } from '../learning-acceptance/verify-evidence.mjs';
import { resolveAuthorityIdentity } from '../learning-acceptance/authority-context.mjs';
import { scoringReceiptAuthorityEnabled } from '../delivery/authoritative-artifact.mjs';
import { writeProjectSummary } from './summary.mjs';

const titleOf = (project, roundId) => `${project.shortName} DVP ${roundId} 经验学习`;

function dryRunLines({ project, roundId, appVersion, locations, goalText }) {
  const { outputDir } = locations;
  return [
    `[${project.dir}] 1) 只读人工基线（不登记为模板；统一知识库设计 9.1）`,
    `[${project.dir}] 2) POST /works 建工作：title='${titleOf(project, roundId)}'，appId='${APP_ID}'，appVersion='${appVersion}'，goal=下方目标文本`,
    `[${project.dir}] 3) POST /works/<workId>/formation 发起队形：scenarioId='${SCENARIO_ID}'`,
    `[${project.dir}] 4) 每 20 秒轮询 GET /works/<workId>/formation，直到全部步骤终态或超时`,
    `[${project.dir}] 5) 找评审步骤（roleId='clinical.qc'）Run，GET /runs/<runId>/clinical-judgments 解析 [ENDORSE]/[CONCERN]/[OBJECT]`,
    `[${project.dir}] 6) 对每个 ENDORSE 候选 POST /knowledge/read 读候选内容，构造 spec/evidence 后 POST /acceptance/operator`,
    `[${project.dir}] 7) 写 ${outputDir}/learning-round-summary.json，并合并 .runtime/train-20261218/SUMMARY/learning-round-${roundId}-summary.json`,
    `----- [${project.dir}] 目标文本 -----`,
    goalText,
  ];
}

function buildArtifacts(project, roundId, locations) {
  const judgmentPath = join(locations.outputDir, `round-${roundId}-review-judgment.json`);
  return {
    roundId,
    projectId: project.projectId,
    baselinePath: locations.baselinePath,
    generatedPath: locations.generatedPath,
    reviewJudgmentPath: judgmentPath,
    diffManifestPath: join(locations.outputDir, `round-${roundId}-diff.json`),
    attributionPath: join(locations.outputDir, `round-${roundId}-attribution.json`),
    t2ManifestPath: join(locations.outputDir, `round-${roundId}-diff.t2.json`),
  };
}

/** A8R1 回合级缺件门：候选清单/对照/归因三份共同材料读取结果必须存在且 error===null，
 *  任一缺件或非法整轮不进入正式激活（缺件原码与 PARTIAL 保留）；逐候选拒绝仍由候选级隔离。 */
export function isRoundMaterialsComplete({ candidateManifest, compare, attribution }) {
  return Boolean(candidateManifest && candidateManifest.error === null
    && compare && compare.error === null
    && attribution && attribution.error === null);
}

/** 仅当三份共同材料齐全时调用 activate，原样透传 endorse 与 manifestItems（不补造、不重排）；
 *  材料不齐返回空数组，激活调用 0 次。 */
export async function activateWithRoundMaterials({ candidateManifest, compare, attribution, endorse, activate }) {
  if (!isRoundMaterialsComplete({ candidateManifest, compare, attribution })) return [];
  if (typeof activate !== 'function') throw new Error('ACTIVATE_REQUIRED');
  const results = await activate({
    endorse,
    manifestItems: Array.isArray(candidateManifest.items) ? candidateManifest.items : [],
  });
  return Array.isArray(results) ? results : [];
}

/** 开关关（SCORING_RECEIPT_AUTHORITY 未开）仅诊断：只读本地既有产物并写诊断摘要，
 *  不登记模板、不建工作、不发队形、不激活，零正式 POST（硬规则，无旧路径旁路）。 */
function diagnosticSummary({ project, roundId, title, log }) {
  const failureCodes = new Set(['SCORING_RECEIPT_AUTHORITY_DISABLED']);
  let locations = null;
  let candidateManifest = { items: [], error: null };
  let compare = { metrics: null, error: null };
  let attribution = { totals: null, error: null };
  let fatal = null;
  try {
    locations = locateProjectFiles(project.projectDir, project.shortName, roundId, project.baselineFile);
    candidateManifest = readCandidateManifest({ outputDir: locations.outputDir, roundId });
    compare = readCompareManifest({ outputDir: locations.outputDir, roundId });
    attribution = readAttributionTotals({ outputDir: locations.outputDir, roundId });
    if (attribution.totals === null && compare.metrics?.attribution) {
      attribution = { totals: normalizeAttributionTotals({ attribution: compare.metrics.attribution }), error: attribution.error };
    }
    if (candidateManifest.error) failureCodes.add(candidateManifest.error);
    if (compare.error) failureCodes.add(compare.error);
    if (attribution.error) failureCodes.add(attribution.error);
  } catch (error) {
    fatal = errorCodeOf(error);
    failureCodes.add(fatal);
  }
  log(`[${project.dir}] SCORING_RECEIPT_AUTHORITY 未开启：仅诊断，不建工作、不发队形、不激活`);
  const outputDir = locations?.outputDir ?? join(project.projectDir, 'workspace', 'learning', roundId);
  const summary = {
    roundId,
    project: project.dir,
    shortName: project.shortName,
    projectId: project.projectId,
    title,
    workId: null,
    reviewRunId: null,
    runState: null,
    baselineSha256: null,
    baselineRegistered: null,
    compare: { metrics: compare.metrics, error: compare.error },
    attribution: { totals: attribution.totals, error: attribution.error },
    candidates: { total: candidateManifest.items.length, byRole: countCandidatesByRole(candidateManifest.items) },
    judgments: { valid: false, reviewerFound: false, endorse: 0, concern: 0, object: 0, blocked: 0, endorseCandidates: [] },
    activation: { attempted: 0, activated: 0, notActivated: 0, results: [] },
    diagnostic: { mode: 'diagnostic', switch: 'SCORING_RECEIPT_AUTHORITY', code: 'SCORING_RECEIPT_AUTHORITY_DISABLED' },
    failureCodes: [...failureCodes],
    failureDetails: [],
    failureReason: null,
    status: fatal !== null ? 'FAILED' : 'PARTIAL',
    formation: null,
    summaryPath: join(outputDir, 'learning-round-summary.json'),
  };
  try {
    mkdirSync(outputDir, { recursive: true });
    writeProjectSummary({ outputDir, summary });
  } catch (error) {
    console.error(`[${project.dir}] 写摘要失败：${errorCodeOf(error)}`);
  }
  return summary;
}

async function runRealProject({ ctx, project, title, log }) {
  const roundId = ctx.roundId;
  const env = ctx.env ?? process.env;
  if (!scoringReceiptAuthorityEnabled(env)) {
    return diagnosticSummary({ project, roundId, title, log });
  }
  const failureCodes = [];
  const failureDetails = [];
  const addFailure = (code, context = {}) => {
    failureCodes.push(code);
    const message = judgmentFailureDetail(code, context);
    if (message) {
      failureDetails.push({ code, message });
      log(`[${project.dir}] ${message}`);
    }
  };
  let locations = null;
  let appVersion = null;
  let goalText = null;
  let workId = null;
  let baseline = null;
  let formationResult = null;
  let reviewRunId = null;
  let runState = null;
  let judgment = { valid: false, reviewerFound: false, endorse: [], concern: [], object: [], blocked: [] };
  let candidateManifest = { items: [], error: null };
  let compare = { metrics: null, error: null };
  let attribution = { totals: null, error: null };
  let activationResults = [];
  let formationFailureReason = null;
  let expectedDigestSource = null;
  let feedGuard = null;
  let evidenceGate = null;
  let fatal = null;

  try {
    appVersion = resolveAppVersion(ctx.appVersionOverride, project);
    locations = locateProjectFiles(project.projectDir, project.shortName, roundId, project.baselineFile);
    // CR04：权威口径复验移至激活时——消费者必须是真实获授权的评审 run（A5 显式消费者合同），
    // 建工作前尚无 run，提前复验必然以占位 run 自证，故此处只定位文件不判回执。
    goalText = buildGoalText({
      shortName: project.shortName,
      roundId,
      projectId: project.projectId,
      baselinePath: locations.baselinePath,
      generatedPath: locations.generatedPath,
      outputDir: locations.outputDir,
      candidatesPath: join(locations.outputDir, `round-${roundId}-candidates.json`),
      topics: ctx.topics ?? [],
    });
    mkdirSync(locations.outputDir, { recursive: true });
    // 复用输出目录时先清掉上一轮摘要，避免本轮评审读到旧结论。
    rmSync(join(locations.outputDir, 'learning-round-summary.json'), { force: true });
    // 统一知识库设计 9.1：训练不再自动把人工基线登记为模板；基线只作对比材料只读消费。
    log(`[${project.dir}] 读取人工基线（只读对比，不登记为模板）${locations.baselinePath}`);
    const workResponse = await ctx.client.createWork({
      projectId: project.projectId,
      appId: APP_ID,
      appVersion,
      title,
      goal: goalText,
      ...(typeof project.workspaceId === 'string' && project.workspaceId ? { workspaceId: project.workspaceId } : {}),
    });
    workId = workResponse.json?.workId ?? workResponse.json?.id ?? null;
    if (workResponse.status >= 300 || !workId) {
      throw codedError(workResponse.json?.error ?? 'WORK_CREATE_FAILED', `HTTP ${workResponse.status}`);
    }
    log(`[${project.dir}] 建工作 workId=${workId}，发起队形 scenarioId=${SCENARIO_ID}`);
    const started = await ctx.client.startFormation(workId, { scenarioId: SCENARIO_ID });
    if (started.status >= 300 || started.json?.ok === false) {
      throw codedError(started.json?.error ?? 'FORMATION_START_FAILED', `HTTP ${started.status}`);
    }
    // F1→F2：锁定首个 POST 受理的真实 formationId（§9）。受理成功响应缺 id 立即受控 PARTIAL
    // （FORMATION_ID_MISSING），不轮询、不评分、不激活、不重派；5 次查询失败契约只针对查询错误，不变。
    const acceptedFormationId = typeof started.json?.formationId === 'string' && started.json.formationId.trim().length > 0
      ? started.json.formationId
      : null;
    if (acceptedFormationId === null) {
      formationResult = { timedOut: false, queryFailed: false, failed: false, view: null, failedSteps: [], formationIdFault: 'FORMATION_ID_MISSING' };
      failureCodes.push('FORMATION_ID_MISSING');
      formationFailureReason = 'FORMATION_ID_MISSING';
      log(`[${project.dir}] FORMATION_ID_MISSING：POST 受理响应缺真实 formationId，受控失败（禁评分/激活/重派）`);
    } else {
      formationResult = await waitFormationTerminal({
        client: ctx.client,
        workId,
        expectedFormationId: acceptedFormationId,
        timeoutMs: ctx.timeoutMin * 60_000,
        pollIntervalMs: ctx.pollIntervalMs,
        now: ctx.now,
        sleep: ctx.sleep,
        onPoll: (view) => log(`[${project.dir}] 队形：${(view?.steps ?? []).map((step) => `${step.stepId}:${step.state}`).join(' ')}`),
      });
      if (formationResult.timedOut) failureCodes.push('FORMATION_TIMEOUT');
      else if (formationResult.queryFailed) {
        // AC3：查询连续失败受控失败，早于评审/激活短路，不回显底层错误。
        failureCodes.push('FORMATION_QUERY_FAILED');
        formationFailureReason = 'FORMATION_QUERY_FAILED';
        log(`[${project.dir}] 队形查询连续失败，受控失败（FORMATION_QUERY_FAILED），不进入评审/激活`);
      } else if (formationResult.formationIdFault) {
        // F1→F2：受理 id 缺失或轮询换 id 立即受控失败，不留旧 view（禁后续评分/激活/重派）。
        failureCodes.push(formationResult.formationIdFault);
        formationFailureReason = formationResult.formationIdFault;
        log(`[${project.dir}] ${formationResult.formationIdFault}：队形标识缺失或变更，受控失败（禁评分/激活/重派）`);
      } else if (formationResult.failed) {
        failureCodes.push('FORMATION_FAILED');
        formationFailureReason = summarizeFormationFailure(formationResult.failedSteps);
        log(`[${project.dir}] 队形失败：${formationFailureReason}`);
      }
    }
    const reviewStep = (formationResult.queryFailed || formationResult.formationIdFault)
      ? null
      : findReviewStepRun(formationResult.view);
    if (reviewStep && reviewStep.runId) reviewRunId = reviewStep.runId;
    else addFailure('REVIEW_RUN_MISSING', { reviewStep });

    if (reviewRunId !== null) {
      const runResponse = await ctx.client.getRun(reviewRunId);
      if (runResponse.status >= 300) failureCodes.push('RUN_DETAIL_FAILED');
      else runState = runResponse.json?.snapshot?.state ?? runResponse.json?.state ?? null;
      const judgmentResponse = await ctx.client.getClinicalJudgments(reviewRunId);
      if (judgmentResponse.status >= 300) {
        addFailure('JUDGMENT_REQUEST_FAILED');
      } else {
        const document = judgmentResponse.json?.document ?? null;
        if (document === null || document === undefined) {
          addFailure('JUDGMENT_MISSING');
        } else {
          judgment = classifyJudgments(document);
          if (!judgment.valid) addFailure('JUDGMENT_INVALID');
          else if (!judgment.reviewerFound) addFailure('REVIEWER_ROLE_MISSING');
          const artifacts = buildArtifacts(project, roundId, locations);
          writeFileSync(artifacts.reviewJudgmentPath,
            `${JSON.stringify({ runId: reviewRunId, workId, roleId: 'clinical.qc', document }, null, 2)}\n`, 'utf8');
        }
      }
    }

    candidateManifest = readCandidateManifest({ outputDir: locations.outputDir, roundId });
    if (candidateManifest.error) failureCodes.push(candidateManifest.error);
    compare = readCompareManifest({ outputDir: locations.outputDir, roundId });
    if (compare.error) failureCodes.push(compare.error);
    attribution = readAttributionTotals({ outputDir: locations.outputDir, roundId });
    if (attribution.error) failureCodes.push(attribution.error);
    if (attribution.totals === null && compare.metrics?.attribution) {
      attribution = { totals: normalizeAttributionTotals({ attribution: compare.metrics.attribution }), error: attribution.error };
    }
    const roundMaterialsComplete = isRoundMaterialsComplete({ candidateManifest, compare, attribution });
    if (!roundMaterialsComplete) {
      log(`[${project.dir}] 回合共同材料不齐：候选=${candidateManifest.error === null ? 'OK' : (candidateManifest.error ?? 'MISSING')} 对照=${compare.error === null ? 'OK' : (compare.error ?? 'MISSING')} 归因=${attribution.error === null ? 'OK' : (attribution.error ?? 'MISSING')}，不进入正式激活`);
    }

    // R1-A2：已计划医学/统计供稿降级保护。只认本轮权威队形视图内证据（degradations[].fromRoleId
    // 与 steps 的 kind/roleId/state/degradedTo），不按候选数量或 manifest 自报角色推断；
    // 阻断/证据不可信时不进入正式激活（激活 0 次、零正式 POST），逐候选待裁行写入 summary.feedGuard，
    // 评审结论与历史保留。视图缺失（如 AC3 查询失败）时既有失败码已阻断激活，本保护不重复记码。
    feedGuard = formationResult?.view ? guardPlannedFeedDegradation(formationResult.view) : null;
    if (feedGuard !== null && feedGuard.verdict !== 'PASS') {
      failureCodes.push(feedGuard.code);
      log(`[${project.dir}] ${feedGuard.code}：${feedGuard.reasons.join('；')}，本轮禁激活`);
    }

    // KENG-01：DONE≠供稿，PROPOSED 仅证存在非批准。正式供稿前置走权威端点判定（GET
    // /works/:id/formation/contribution-evidence，复用控制面同一通道）；本地降级预检保留，
    // 但本地 PASS 不单独放行——激活以 feedGuard 与 evidenceGate 同时 PASS 为前置。端点不可得/
    // 响应非法/标识不一致/未知或重复角色/不可放行行一律不得当零差异，留固定安全码；AC3 查询
    // 错误短路保持（视图缺失时不查端点，沿用既有失败码）。只透传固定码，不回显底层错误。
    evidenceGate = null;
    if (formationResult?.view) {
      let evidenceResponse = null;
      try {
        evidenceResponse = await ctx.client.getContributionEvidence(workId);
      } catch {
        evidenceResponse = null;
      }
      evidenceGate = judgeFormationContributionEvidence(evidenceResponse, { workId, view: formationResult.view });
      if (evidenceGate.verdict !== 'PASS') {
        failureCodes.push(evidenceGate.code);
        log(`[${project.dir}] ${evidenceGate.code}：${evidenceGate.reasons.join('；')}，本轮禁激活`);
      }
    }

    if (reviewRunId !== null && runState !== 'SUCCEEDED') failureCodes.push('REVIEW_RUN_NOT_SUCCEEDED');
    if (judgment.valid && judgment.reviewerFound && judgment.endorse.length > 0
      && reviewRunId !== null && runState === 'SUCCEEDED' && roundMaterialsComplete
      && (feedGuard === null || feedGuard.verdict === 'PASS')
      && evidenceGate !== null && evidenceGate.verdict === 'PASS') {
      const artifacts = buildArtifacts(project, roundId, locations);
      // A5 显式消费者合同：学习消费者必须是真实被授权的评审 run（clinical.qc），
      // 不得默认取 lead 步自授（G6：控制面按请求 consumerRunId 查授权，且须与学习 run 一致）。
      const consumerRunId = reviewRunId;
      // CR02/CR04：身份与独立摘要显式解析——生成登记优先、env 兜底；跨身份歧义/冲突拒绝；
      // 摘要只取受信独立来源（显式登记摘要或冻结产物文件实算），不取回执自报/freezeDigest/leadSha。
      const resolved = resolveAuthorityIdentity({
        root: ctx.root,
        roundId,
        projectName: project.shortName ?? project.dir,
        env: ctx.env ?? process.env,
      });
      const identity = resolved.identity;
      expectedDigestSource = resolved.expectedDigestSource;
      let formalInput = await loadEntryFormalInput({
        guardLearningFormalInput,
        locations,
        roundId,
        runId: consumerRunId,
        // CR02：完整真实登记身份整件透传（审定 R/存储流水/父ID/sha/租户/制品），不得只传 revision。
        registeredIdentity: resolved.registered ?? null,
        revision: identity.revision ?? null,
        expectedDigest: resolved.expectedDigest,
        tenantId: project.tenantId ?? identity.tenantId,
        projectId: project.projectId ?? null,
        artifactId: project.artifactId ?? identity.artifactId,
        purpose: 'learning',
        // A6 共享 receipt-client 将消费可选 token 发送鉴权头；此处只透传既有操作员配置读出的凭据（不回显不落日志）。
        token: ctx.token ?? null,
        fetchImpl: ctx.fetchImpl,
        env,
      });
      // AP12：受信独立读端口由调用方注入（生产未接=null→证据门明确 BLOCKED，测试替身不等于生产）。
      formalInput = { ...formalInput, expectedDigestSource, trustedEvidencePort: ctx.trustedEvidencePort ?? null, currentRoundId: roundId };
      activationResults = await activateWithRoundMaterials({
        candidateManifest,
        compare,
        attribution,
        endorse: judgment.endorse,
        activate: ({ endorse, manifestItems }) => activateCandidates({
          client: ctx.client,
          endorse,
          manifestItems,
          reviewRun: { runId: reviewRunId, workId, roleId: 'clinical.qc', state: runState },
          artifacts,
          formalInput,
          fetchImpl: ctx.fetchImpl,
          // CR01：知识端点认证凭据与激活前即时复查全链透传（不回显、不落日志）。
          token: ctx.token ?? null,
          env,
        }),
      });
      for (const item of activationResults) {
        if (item.outcome !== 'ACTIVATED') failureCodes.push(`ACTIVATION_${item.outcome}`);
      }
    }
  } catch (error) {
    fatal = errorCodeOf(error);
    failureCodes.push(fatal);
    log(`[${project.dir}] 失败：${fatal}`);
  }

  const outputDir = locations?.outputDir ?? join(project.projectDir, 'workspace', 'learning', roundId);
  const activated = activationResults.filter((item) => item.outcome === 'ACTIVATED').length;
  // R1-A2：逐候选待裁行的 title 只作展示元数据取自候选清单（manifest roleId 不可作角色证据，不采集）。
  const manifestByKey = new Map((Array.isArray(candidateManifest.items) ? candidateManifest.items : [])
    .map((item) => [`${item.knowledgeId}@${item.revision}`, item]));
  const summary = {
    roundId,
    project: project.dir,
    shortName: project.shortName,
    projectId: project.projectId,
    title,
    workId,
    reviewRunId,
    runState,
    baselineSha256: baseline?.sha256 ?? null,
    baselineRegistered: baseline?.registered ?? null,
    compare: { metrics: compare.metrics, error: compare.error },
    attribution: { totals: attribution.totals, error: attribution.error },
    candidates: { total: candidateManifest.items.length, byRole: countCandidatesByRole(candidateManifest.items) },
    judgments: {
      valid: judgment.valid,
      reviewerFound: judgment.reviewerFound,
      endorse: judgment.endorse.length,
      concern: judgment.concern.length,
      object: judgment.object.length,
      blocked: judgment.blocked.length,
      endorseCandidates: judgment.endorse.map((item) => ({ knowledgeId: item.knowledgeId, revision: item.revision })),
    },
    activation: {
      attempted: activationResults.length,
      activated,
      notActivated: activationResults.length - activated,
      results: activationResults,
    },
    feedGuard: {
      verdict: feedGuard?.verdict ?? 'SKIPPED',
      code: feedGuard?.code ?? null,
      blockedRoles: feedGuard?.blockedRoles ?? [],
      reasons: feedGuard?.reasons ?? [],
      candidates: feedGuard !== null && feedGuard.verdict !== 'PASS'
        ? judgment.endorse.map((item) => {
          const manifestItem = manifestByKey.get(`${item.knowledgeId}@${item.revision}`) ?? null;
          return {
            knowledgeId: item.knowledgeId,
            revision: item.revision,
            title: manifestItem?.title ?? '',
            outcome: 'NOT_ACTIVATED',
            code: feedGuard.code,
            missingRoles: [...feedGuard.blockedRoles],
          };
        })
        : [],
    },
    expectedDigestSource,
    // KENG-01：权威供稿证据门结论与逐候选待裁行；gate 未执行（如视图缺失被 AC3 短路）记 SKIPPED。
    evidence: {
      verdict: evidenceGate?.verdict ?? 'SKIPPED',
      code: evidenceGate?.code ?? null,
      blockedRoles: evidenceGate?.blockedRoles ?? [],
      reasons: evidenceGate?.reasons ?? [],
      roles: evidenceGate?.roles ?? [],
      candidates: evidenceGate !== null && evidenceGate.verdict !== 'PASS'
        ? judgment.endorse.map((item) => {
          const manifestItem = manifestByKey.get(`${item.knowledgeId}@${item.revision}`) ?? null;
          return {
            knowledgeId: item.knowledgeId,
            revision: item.revision,
            title: manifestItem?.title ?? '',
            outcome: 'NOT_ACTIVATED',
            code: evidenceGate.code,
            missingRoles: [...evidenceGate.blockedRoles],
          };
        })
        : [],
    },
    failureCodes: [...new Set(failureCodes)],
    failureDetails: failureDetails.filter((item, index) =>
      failureDetails.findIndex((other) => other.code === item.code) === index),
    failureReason: formationFailureReason,
    status: fatal !== null ? 'FAILED' : (failureCodes.length > 0 ? 'PARTIAL' : 'SUCCEEDED'),
    formation: formationResult?.view
      ? {
        timedOut: formationResult.timedOut,
        failed: formationResult.failed === true,
        failureReason: formationFailureReason,
        failedSteps: formationResult.failedSteps ?? [],
        steps: formationResult.view.steps ?? [],
      }
      : null,
    summaryPath: join(outputDir, 'learning-round-summary.json'),
  };
  try {
    writeProjectSummary({ outputDir, summary });
  } catch (error) {
    console.error(`[${project.dir}] 写摘要失败：${errorCodeOf(error)}`);
  }
  return summary;
}

export async function runProject({ ctx, project }) {
  const roundId = ctx.roundId;
  const title = titleOf(project, roundId);
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  if (ctx.dryRun === true) {
    const appVersion = resolveAppVersion(ctx.appVersionOverride, project);
    const locations = locateProjectFiles(project.projectDir, project.shortName, roundId, project.baselineFile);
    const goalText = buildGoalText({
      shortName: project.shortName,
      roundId,
      projectId: project.projectId,
      baselinePath: locations.baselinePath,
      generatedPath: locations.generatedPath,
      outputDir: locations.outputDir,
      candidatesPath: join(locations.outputDir, `round-${roundId}-candidates.json`),
      topics: ctx.topics ?? [],
    });
    for (const line of dryRunLines({ project, roundId, appVersion, locations, goalText })) log(line);
    return { dryRun: true, project: project.dir, title, goalText, appVersion, ...locations };
  }
  return runRealProject({ ctx, project, title, log });
}

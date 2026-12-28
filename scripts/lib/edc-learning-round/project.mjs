/** 单个项目的学习轮驱动：前置检查/基线登记 → 复制草稿进工作区 → 建工作/发 edc.distill 队形
 *  → 等终态 → 读评审判断 → 只激活 endorse 的 [ENDORSE] 候选 → 写单项目摘要。 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { APP_ID, DEFAULT_POLL_INTERVAL_MS, PLUGIN_ID, SCENARIO_ID, resolveAppVersion } from './args.mjs';
import { codedError, errorCodeOf } from '../dvp-learning-round/errors.mjs';
import { guardLearningFormalInput } from '../dvp-learning-round/resolve.mjs';
import { findReviewStepRun, summarizeFormationFailure, waitFormationTerminal } from '../dvp-learning-round/formation.mjs';
import { readAttributionTotals, readCandidateManifest, countCandidatesByRole } from '../dvp-learning-round/candidates.mjs';
import { formatStepStates, formationStepsSummary } from '../edc-build-round/formation.mjs';
import { scoringReceiptAuthorityEnabled } from '../delivery/authoritative-artifact.mjs';
import { gateEndorseActivation, loadEntryFormalInput } from '../learning-acceptance/verify-evidence.mjs';
import { knowledgeOperatorToken, resolveAuthorityIdentity } from '../learning-acceptance/authority-context.mjs';
import { ensureEdcBaseline } from './baseline.mjs';
import { buildGoalText } from './goal.mjs';
import { classifyJudgments, judgmentFailureDetail } from './judgments.mjs';
import { readDiffSummary } from './artifacts.mjs';
import { activateCandidates } from './acceptance.mjs';
import { locateLearningDraft, locateManualAls, prepareLearningOutput } from './resolve.mjs';
import { writeProjectSummary } from './summary.mjs';

const titleOf = (project, roundId) => `${project.shortName} EDC 构建经验学习 ${roundId}`;

/** EDC 学习入口知识凭据参数：专用显式 > 环境专用 > 仅通用兼容。
 *  通用控制令牌原样保留在 token；仅在无任何专用知识凭据时由被调按兼容口径兜底。 */
export function knowledgeAuthArgsForEntry({ ctx, env = process.env } = {}) {
  return {
    token: ctx?.token ?? null,
    knowledgeToken: knowledgeOperatorToken({ env, knowledgeToken: ctx?.knowledgeToken ?? null }),
  };
}

function pathsOf(projectDir, roundId) {
  const workspaceDir = join(projectDir, 'workspace');
  const outputDir = join(workspaceDir, 'learning', roundId);
  const candidatesPath = join(outputDir, `round-${roundId}-candidates.json`);
  return { workspaceDir, outputDir, candidatesPath, reviewJudgmentPath: join(outputDir, `round-${roundId}-review-judgment.json`) };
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

function draftPlaceholder(projectDir) {
  return join(projectDir, 'workspace-edc', '4-EDC-BUILD', 'edc-build', '<本轮草稿>.xml');
}

function dryRunLines({ project, roundId, buildRound, appVersion, paths, workspaceId, goalText }) {
  return [
    `[${project.dir}] 1) 前置：检查生成轮 ${buildRound} 草稿 xml 与 workspace/2-ALS 唯一人工 ALS；算 sha256 并查 POST /templates/by-sha，未注册才 POST /templates/register（pluginId='edc-build'）`,
    `[${project.dir}] 2) 建 ${paths.outputDir} 并把草稿 xml 复制进去（工具路径必须位于 workspace 内）`,
    `[${project.dir}] 3) POST /works 建工作：title='${titleOf(project, roundId)}'，appId='${APP_ID}'，appVersion='${appVersion}'，workspaceId='${workspaceId ?? ''}'，batch='${roundId}'，goal=下方目标文本`,
    `[${project.dir}] 4) POST /works/<workId>/formation 发起队形：scenarioId='${SCENARIO_ID}'`,
    `[${project.dir}] 5) 每 ${Math.round(DEFAULT_POLL_INTERVAL_MS / 1000)} 秒轮询 GET /works/<workId>/formation，直到全部步骤终态或超时`,
    `[${project.dir}] 6) 找评审步骤（roleId='clinical.qc'）Run，GET /runs/<runId>/clinical-judgments；只对 verdict=endorse 的 [ENDORSE] 候选 POST /acceptance/operator（pluginId='edc-build'）`,
    `[${project.dir}] 7) 写 ${paths.outputDir}/learning-round-summary.json，并合并 .runtime/train-20261218/SUMMARY/edc-learning-round-${roundId}-summary.json`,
    `----- [${project.dir}] 目标文本 -----`,
    goalText,
  ];
}

function buildArtifacts({ roundId, buildRound, project, manualAlsPath, copiedDraftPath, paths }) {
  return {
    roundId,
    buildRound,
    projectId: project.projectId,
    baselinePath: manualAlsPath,
    generatedPath: copiedDraftPath,
    reviewJudgmentPath: paths.reviewJudgmentPath,
    diffManifestPath: join(paths.outputDir, `round-${roundId}-diff.json`),
    attributionPath: join(paths.outputDir, `round-${roundId}-attribution.json`),
    t2ManifestPath: join(paths.outputDir, `round-${roundId}-diff.t2.json`),
  };
}

async function reviewJudgmentOf({ ctx, project, workId, formationResult, roundId, paths, log, addFailure }) {
  const reviewStep = findReviewStepRun(formationResult.view);
  const reviewRunId = reviewStep?.runId ?? null;
  if (!reviewRunId) {
    addFailure('REVIEW_RUN_MISSING', { reviewStep });
    return { reviewRunId: null, runState: null, judgment: { valid: false, reviewerFound: false, endorse: [], concern: [], object: [], blocked: [] } };
  }
  const runResponse = await ctx.client.getRun(reviewRunId);
  let runState = null;
  if (runResponse.status >= 300) addFailure('RUN_DETAIL_FAILED');
  else runState = runResponse.json?.snapshot?.state ?? runResponse.json?.state ?? null;
  const judgmentResponse = await ctx.client.getClinicalJudgments(reviewRunId);
  const empty = { valid: false, reviewerFound: false, endorse: [], concern: [], object: [], blocked: [] };
  if (judgmentResponse.status >= 300) {
    addFailure('JUDGMENT_REQUEST_FAILED');
    return { reviewRunId, runState, judgment: empty };
  }
  const document = judgmentResponse.json?.document ?? null;
  if (document === null || document === undefined) {
    addFailure('JUDGMENT_MISSING');
    return { reviewRunId, runState, judgment: empty };
  }
  const judgment = classifyJudgments(document);
  if (!judgment.valid) addFailure('JUDGMENT_INVALID');
  else if (!judgment.reviewerFound) addFailure('REVIEWER_ROLE_MISSING');
  writeFileSync(paths.reviewJudgmentPath,
    `${JSON.stringify({ runId: reviewRunId, workId, roleId: 'clinical.qc', document }, null, 2)}\n`, 'utf8');
  log(`[${project.dir}] 评审判断：endorse=${judgment.endorse.length} concern=${judgment.concern.length} object=${judgment.object.length}`);
  return { reviewRunId, runState, judgment };
}

/** 开关关（SCORING_RECEIPT_AUTHORITY 未开）仅诊断：只读本地既有产物并写诊断摘要，
 *  不登记模板、不复制草稿、不建工作、不发队形、不激活，零正式 POST（硬规则，无旧路径旁路）。 */
function diagnosticSummary({ project, roundId, buildRound, title, log }) {
  const paths = pathsOf(project.projectDir, roundId);
  const failureCodes = new Set(['SCORING_RECEIPT_AUTHORITY_DISABLED']);
  let manualAlsPath = null;
  let originalDraftPath = null;
  let candidateManifest = { items: [], error: null };
  let compare = { summary: null, error: null };
  let attribution = { totals: null, error: null };
  let fatal = null;
  try {
    const manual = locateManualAls(join(paths.workspaceDir, '2-ALS'));
    manualAlsPath = manual.path ?? null;
    const draftInfo = locateLearningDraft({ projectDir: project.projectDir, buildRound });
    originalDraftPath = draftInfo.path ?? null;
    candidateManifest = readCandidateManifest({ outputDir: paths.outputDir, roundId });
    compare = readDiffSummary({ outputDir: paths.outputDir, roundId });
    attribution = readAttributionTotals({ outputDir: paths.outputDir, roundId });
    if (candidateManifest.error) failureCodes.add(candidateManifest.error);
    if (compare.error) failureCodes.add(compare.error);
    if (attribution.error) failureCodes.add(attribution.error);
  } catch (error) {
    fatal = errorCodeOf(error);
    failureCodes.add(fatal);
  }
  log(`[${project.dir}] SCORING_RECEIPT_AUTHORITY 未开启：仅诊断，不建工作、不发队形、不激活`);
  const summary = {
    roundId,
    buildRound,
    project: project.dir,
    shortName: project.shortName,
    projectId: project.projectId,
    title,
    workId: null,
    scenarioId: SCENARIO_ID,
    reviewRunId: null,
    runState: null,
    baselineSha256: null,
    baselineRegistered: null,
    draftPath: null,
    originalDraftPath,
    manualAlsPath,
    compare: { manifest: compare.summary, error: compare.error },
    attribution: { totals: attribution.totals, error: attribution.error },
    candidates: { total: candidateManifest.items.length, byRole: countCandidatesByRole(candidateManifest.items) },
    judgments: { valid: false, reviewerFound: false, endorse: 0, concern: 0, object: 0, blocked: 0, endorseCandidates: [] },
    activation: { attempted: 0, activated: 0, notActivated: 0, results: [] },
    evidenceGate: null,
    diagnostic: { mode: 'diagnostic', switch: 'SCORING_RECEIPT_AUTHORITY', code: 'SCORING_RECEIPT_AUTHORITY_DISABLED' },
    failureCodes: [...failureCodes],
    failureDetails: [],
    failureReason: null,
    status: fatal !== null ? 'FAILED' : 'PARTIAL',
    formation: null,
    summaryPath: join(paths.outputDir, 'learning-round-summary.json'),
  };
  try {
    mkdirSync(paths.outputDir, { recursive: true });
    writeProjectSummary({ outputDir: paths.outputDir, summary });
  } catch (error) {
    console.error(`[${project.dir}] 写摘要失败：${errorCodeOf(error)}`);
  }
  return summary;
}

async function runRealProject({ ctx, project, roundId, buildRound, title, log }) {
  const env = ctx.env ?? process.env;
  if (!scoringReceiptAuthorityEnabled(env)) {
    return diagnosticSummary({ project, roundId, buildRound, title, log });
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
  let fatal = null;
  let workId = null;
  let baseline = null;
  let formationResult = null;
  let manualAlsPath = null;
  let copiedDraftPath = null;
  let originalDraftPath = null;
  const paths = pathsOf(project.projectDir, roundId);
  let review = { reviewRunId: null, runState: null, judgment: { valid: false, reviewerFound: false, endorse: [], concern: [], object: [], blocked: [] } };
  let candidateManifest = { items: [], error: null };
  let compare = { summary: null, error: null };
  let attribution = { totals: null, error: null };
  let activationResults = [];
  let evidenceGate = null;
  let formationFailureReason = null;
  let expectedDigestSource = null;

  try {
    const appVersion = resolveAppVersion(ctx.appVersionOverride, project);
    const manual = locateManualAls(join(paths.workspaceDir, '2-ALS'));
    if (manual.errorCode) throw codedError(manual.errorCode, join(paths.workspaceDir, '2-ALS'));
    manualAlsPath = manual.path;
    const draftInfo = locateLearningDraft({ projectDir: project.projectDir, buildRound });
    if (!draftInfo.exists || !draftInfo.path) throw codedError('LEARNING_DRAFT_NOT_FOUND', draftInfo.summaryPath ?? draftInfo.draftDir);
    originalDraftPath = draftInfo.path;
    if (typeof project.workspaceId !== 'string' || !project.workspaceId.trim()) {
      throw codedError('WORKSPACE_ID_MISSING', project.dir);
    }
    log(`[${project.dir}] 登记人工 ALS 基线 ${manualAlsPath}`);
    baseline = await ensureEdcBaseline({ client: ctx.client, baselinePath: manualAlsPath, sourceProject: project.shortName });
    const prepared = prepareLearningOutput({ workspaceDir: paths.workspaceDir, roundId, draftPath: draftInfo.path });
    copiedDraftPath = prepared.copiedDraftPath;
    // 复用输出目录时先清掉上一轮摘要，避免本轮评审读到旧结论。
    rmSync(join(paths.outputDir, 'learning-round-summary.json'), { force: true });
    const goalText = buildGoalText({
      shortName: project.shortName,
      roundId,
      buildRound,
      projectId: project.projectId,
      manualAlsPath,
      draftPath: copiedDraftPath,
      originalDraftPath: draftInfo.path,
      workspaceDir: paths.workspaceDir,
      outputDir: paths.outputDir,
      candidatesPath: paths.candidatesPath,
      topics: ctx.topics,
    });
    const workResponse = await ctx.client.createWork({
      projectId: project.projectId,
      appId: APP_ID,
      appVersion,
      title,
      workspaceId: project.workspaceId,
      goal: goalText,
      batch: roundId,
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
    formationResult = await waitFormationTerminal({
      client: ctx.client,
      workId,
      timeoutMs: ctx.timeoutMin * 60_000,
      pollIntervalMs: ctx.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      now: ctx.now,
      sleep: ctx.sleep,
      onPoll: (view) => log(`[${project.dir}] 队形：${formatStepStates(view)}`),
    });
    if (formationResult.timedOut) failureCodes.push('FORMATION_TIMEOUT');
    else if (formationResult.queryFailed) {
      // AC3：查询连续失败受控失败，早于评审/激活短路，不回显底层错误。
      failureCodes.push('FORMATION_QUERY_FAILED');
      formationFailureReason = 'FORMATION_QUERY_FAILED';
      log(`[${project.dir}] 队形查询连续失败，受控失败（FORMATION_QUERY_FAILED），不进入评审/激活`);
    } else if (formationResult.failed) {
      failureCodes.push('FORMATION_FAILED');
      formationFailureReason = summarizeFormationFailure(formationResult.failedSteps);
      log(`[${project.dir}] 队形失败：${formationFailureReason}`);
    }
    review = await reviewJudgmentOf({ ctx, project, workId, formationResult, roundId, paths, log, addFailure });

    candidateManifest = readCandidateManifest({ outputDir: paths.outputDir, roundId });
    if (candidateManifest.error) failureCodes.push(candidateManifest.error);
    compare = readDiffSummary({ outputDir: paths.outputDir, roundId });
    if (compare.error) failureCodes.push(compare.error);
    attribution = readAttributionTotals({ outputDir: paths.outputDir, roundId });
    if (attribution.error) failureCodes.push(attribution.error);
    const roundMaterialsComplete = isRoundMaterialsComplete({ candidateManifest, compare, attribution });
    if (!roundMaterialsComplete) {
      log(`[${project.dir}] 回合共同材料不齐：候选=${candidateManifest.error === null ? 'OK' : (candidateManifest.error ?? 'MISSING')} 对照=${compare.error === null ? 'OK' : (compare.error ?? 'MISSING')} 归因=${attribution.error === null ? 'OK' : (attribution.error ?? 'MISSING')}，不进入正式激活`);
    }

    if (review.reviewRunId !== null && review.runState !== 'SUCCEEDED') failureCodes.push('REVIEW_RUN_NOT_SUCCEEDED');
    let endorseForActivation = review.judgment.endorse;
    let formalInput = null;
    const knowledgeAuthArgs = knowledgeAuthArgsForEntry({ ctx, env });
    // EL-12 验收证据门：权威口径开启时激活前逐候选绑定权威 FinalReceipt/DecisionEvidence/
    // ExperiencePattern 证据并做撤回复核；被拒候选不进入激活，无凭据不回退旧口径。
    if (review.judgment.valid && review.judgment.reviewerFound && endorseForActivation.length > 0
      && review.reviewRunId !== null && review.runState === 'SUCCEEDED' && roundMaterialsComplete && scoringReceiptAuthorityEnabled(env)) {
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
      formalInput = await loadEntryFormalInput({
        guardLearningFormalInput,
        locations: {
          workspaceDir: paths.workspaceDir,
          receiptPath: join(paths.workspaceDir, '4-EDC-BUILD', 'receipts', roundId, 'final-receipt.json'),
        },
        roundId,
        runId: review.reviewRunId,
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
      evidenceGate = await gateEndorseActivation({
        client: ctx.client,
        endorse: endorseForActivation,
        pluginId: PLUGIN_ID,
        formalInput,
        reviewRun: { runId: review.reviewRunId, workId, roleId: 'clinical.qc', state: review.runState },
        trustedEvidencePort: ctx.trustedEvidencePort ?? null,
        fetchImpl: ctx.fetchImpl,
        // CR01：知识端点认证凭据与激活前即时复查全链透传（不回显、不落日志）。
        ...knowledgeAuthArgs,
        env,
      });
      if (evidenceGate.rejected.length > 0) {
        failureCodes.push('ACTIVATION_EVIDENCE_REJECTED');
        for (const item of evidenceGate.rejected) {
          log(`[${project.dir}] 证据门拒绝 ${item.knowledgeId}@${item.revision}：${item.code} ${(item.blockers ?? []).join(',')}`);
        }
      }
      endorseForActivation = evidenceGate.verified;
    }
    if (review.judgment.valid && review.judgment.reviewerFound && endorseForActivation.length > 0
      && review.reviewRunId !== null && review.runState === 'SUCCEEDED' && roundMaterialsComplete) {
      const artifacts = buildArtifacts({ roundId, buildRound, project, manualAlsPath, copiedDraftPath, paths });
      activationResults = await activateWithRoundMaterials({
        candidateManifest,
        compare,
        attribution,
        endorse: endorseForActivation,
        activate: ({ endorse, manifestItems }) => activateCandidates({
          client: ctx.client,
          endorse,
          manifestItems,
          reviewRun: { runId: review.reviewRunId, workId, roleId: 'clinical.qc', state: review.runState },
          artifacts,
          formalInput,
          fetchImpl: ctx.fetchImpl,
          // CR01：知识端点认证凭据与激活前即时复查全链透传（不回显、不落日志）。
          ...knowledgeAuthArgs,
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

  const uniqueFailureCodes = [...new Set(failureCodes)];
  const activated = activationResults.filter((item) => item.outcome === 'ACTIVATED').length;
  const summary = {
    roundId,
    buildRound,
    project: project.dir,
    shortName: project.shortName,
    projectId: project.projectId,
    title,
    workId,
    scenarioId: SCENARIO_ID,
    reviewRunId: review.reviewRunId,
    runState: review.runState,
    baselineSha256: baseline?.sha256 ?? null,
    baselineRegistered: baseline?.registered ?? null,
    draftPath: copiedDraftPath,
    originalDraftPath,
    manualAlsPath,
    compare: { manifest: compare.summary, error: compare.error },
    attribution: { totals: attribution.totals, error: attribution.error },
    candidates: { total: candidateManifest.items.length, byRole: countCandidatesByRole(candidateManifest.items) },
    judgments: {
      valid: review.judgment.valid,
      reviewerFound: review.judgment.reviewerFound,
      endorse: review.judgment.endorse.length,
      concern: review.judgment.concern.length,
      object: review.judgment.object.length,
      blocked: review.judgment.blocked.length,
      endorseCandidates: review.judgment.endorse.map((item) => ({ knowledgeId: item.knowledgeId, revision: item.revision })),
    },
    activation: {
      attempted: activationResults.length,
      activated,
      notActivated: activationResults.length - activated,
      results: activationResults,
    },
    evidenceGate: evidenceGate === null
      ? null
      : { verified: evidenceGate.verified.length, rejected: evidenceGate.rejected },
    expectedDigestSource,
    failureCodes: uniqueFailureCodes,
    failureDetails: failureDetails.filter((item, index) =>
      failureDetails.findIndex((other) => other.code === item.code) === index),
    failureReason: formationFailureReason,
    status: fatal !== null ? 'FAILED' : (uniqueFailureCodes.length > 0 ? 'PARTIAL' : 'SUCCEEDED'),
    formation: formationResult?.view
      ? {
        timedOut: formationResult.timedOut,
        failed: formationResult.failed === true,
        failureReason: formationFailureReason,
        failedSteps: formationResult.failedSteps ?? [],
        lastError: formationResult.lastError ?? null,
        steps: formationStepsSummary(formationResult.view),
      }
      : null,
    summaryPath: join(paths.outputDir, 'learning-round-summary.json'),
  };
  try {
    writeProjectSummary({ outputDir: paths.outputDir, summary });
  } catch (error) {
    console.error(`[${project.dir}] 写摘要失败：${errorCodeOf(error)}`);
  }
  return summary;
}

export async function runProject({ ctx, project }) {
  const roundId = ctx.roundId;
  const buildRound = ctx.buildRound ?? roundId;
  const title = titleOf(project, roundId);
  const paths = pathsOf(project.projectDir, roundId);
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  if (ctx.dryRun === true) {
    const appVersion = resolveAppVersion(ctx.appVersionOverride, project);
    const manual = locateManualAls(join(paths.workspaceDir, '2-ALS'));
    const manualAlsPath = manual.path ?? join(paths.workspaceDir, '2-ALS', '<人工 ALS 工作簿>');
    const draftInfo = locateLearningDraft({ projectDir: project.projectDir, buildRound });
    const original = draftInfo.path ?? draftPlaceholder(project.projectDir);
    const draftPath = join(paths.outputDir, basename(original));
    const goalText = buildGoalText({
      shortName: project.shortName,
      roundId,
      buildRound,
      projectId: project.projectId,
      manualAlsPath,
      draftPath,
      originalDraftPath: draftInfo.path,
      workspaceDir: paths.workspaceDir,
      outputDir: paths.outputDir,
      candidatesPath: paths.candidatesPath,
      topics: ctx.topics,
    });
    for (const line of dryRunLines({
      project, roundId, buildRound, appVersion, paths, workspaceId: project.workspaceId, goalText,
    })) log(line);
    return { dryRun: true, project: project.dir, title, goalText, appVersion, buildRound, outputDir: paths.outputDir };
  }
  return runRealProject({ ctx, project, roundId, buildRound, title, log });
}

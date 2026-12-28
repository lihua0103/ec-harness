/** 单个项目的生成轮驱动：准备独立工作区 → 登记/复用工作区 → 建工作/发 edc.build 队形
 *  → 等终态 → 评分侧 ALS 对照 → 写单项目摘要。入口只负责调用与汇总。 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { APP_ID, DEFAULT_POLL_INTERVAL_MS, SCENARIO_ID, resolveAppVersion, resolveControlSource } from './args.mjs';
import { codedError, errorCodeOf } from '../dvp-learning-round/errors.mjs';
import { findReviewStepRun, summarizeFormationFailure, waitFormationTerminal } from '../dvp-learning-round/formation.mjs';
import { prepareInputWorkspace, ensureInputWorkspace, inputWorkspaceName, INPUT_DIRECTORIES } from './workspace.mjs';
import { buildGoalText } from './goal.mjs';
import { formatStepStates, formationStepsSummary, pickFormationRunId } from './formation.mjs';
import { locateRoundDraft } from './resolve.mjs';
import { sha256File } from '../dvp-generation-round/formation.mjs';
import { assertFormalInput } from '../dvp-learning-round/formal-input-guard.mjs';
import { classifyTerminalState, terminalExitCode } from '../dvp-generation-round/terminal-state.mjs';
import { scoringReceiptAuthorityEnabled } from '../delivery/authoritative-artifact.mjs';
import { fetchAuthoritativeReceipt } from '../delivery/receipt-client.mjs';
import {
  assertRegisteredIdentityMatches,
  auditedBindingOf,
  loadRegisteredIdentity,
} from '../learning-acceptance/authority-context.mjs';
import { digestOf } from '../dvp-observation/run-freeze.mjs';
import { scoreBuildRound } from './scoring.mjs';
import { writeProjectSummary } from './summary.mjs';

const titleOf = (project, roundId) => `${project.shortName} EDC 构建 ${roundId}`;

/** REV-DSH r5-A：正式链受权消费 run 解析（纯函数）——只认显式按项目映射（ctx.consumerRuns[dir]，
 *  入口 --consumer-runs 传入）或 ctx.consumer.consumerRunId 注入，绝不从 producer/lead 步补；
 *  缺失返回 null，由调用方 fail-closed 记 CONSUMER_RUN_MISSING。 */
export function resolveConsumerRunId(ctx, project) {
  const mapped = ctx?.consumerRuns?.[project?.dir];
  if (typeof mapped === 'string' && mapped.trim()) return mapped.trim();
  const injected = ctx?.consumer?.consumerRunId;
  if (typeof injected === 'string' && injected.trim()) return injected.trim();
  return null;
}

/** REV-DSH r5-A：磁盘终稿与 QC 封存（verifiedArtifact）同版判定（纯函数）。
 *  摘要一致 → match；不一致 → mismatch（旧件/被覆盖）；任一缺失 → missing（缺证不放行）。 */
export function qcSealVerdict(actualDigest, sealSha) {
  const isSha = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value.trim().toLowerCase());
  if (!isSha(actualDigest ?? '')) return { status: 'missing', reason: 'ACTUAL_DIGEST_MISSING' };
  if (!isSha(sealSha ?? '')) return { status: 'missing', reason: 'QC_SEAL_MISSING' };
  return actualDigest.trim().toLowerCase() === sealSha.trim().toLowerCase()
    ? { status: 'match', reason: null }
    : { status: 'mismatch', reason: 'ARTIFACT_DIGEST_MISMATCH' };
}

/** CR05（A8）：EDC 独立输入摘要——遍历 workspace-edc 下真实输入文件（1-Protocal/3-CRF），
 *  以工作区相对路径 + 实际 sha256 排序后，与版本参数（appVersion/roundId/scenarioId）做规范化 JSON 摘要。
 *  不复制 DVP 冻结采集格式/路径，也不接受调用方自报假摘要；同一真实输入与版本必得同一摘要。 */
export function computeEdcInputDigest({ workspaceEdc, appVersion, roundId } = {}) {
  if (typeof appVersion !== 'string' || !appVersion.trim()) {
    throw codedError('APP_VERSION_MISSING', 'EDC 输入摘要缺应用版本');
  }
  const files = [];
  for (const dirName of INPUT_DIRECTORIES) {
    const root = join(workspaceEdc, dirName);
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      throw codedError('INPUT_DIR_MISSING', root);
    }
    const stack = [root];
    while (stack.length > 0) {
      const current = stack.pop();
      for (const name of readdirSync(current)) {
        const full = join(current, name);
        const stat = statSync(full);
        if (stat.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!stat.isFile()) continue;
        const sha256 = sha256File(full);
        if (!sha256) throw codedError('INPUT_DIGEST_INVALID', full);
        files.push({ path: relative(workspaceEdc, full).split(sep).join('/'), sha256 });
      }
    }
  }
  files.sort((left, right) => (left.path < right.path ? -1 : (left.path > right.path ? 1 : 0)));
  const paramsDigest = digestOf({
    appVersion: appVersion.trim(),
    roundId: typeof roundId === 'string' ? roundId : null,
    scenarioId: SCENARIO_ID,
  });
  return digestOf({ files, paramsDigest });
}

/** CR05（A8）EDC 独立输入/版本对账（纯函数）：正式评分前核对——磁盘真实输入摘要与权威回执
 *  digests.input 一致、QC 封存摘要与回执 artifact.sha256 一致、回执身份（项目/制品/修订）自洽；
 *  任一缺失或相互不一致即 ok:false（缺证不放行，不设豁免）。 */
export function reconcileEdcReceipt({ inputDigest, receipt, sealSha, projectId = null } = {}) {
  const reasons = [];
  const isSha = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
  if (!isSha(inputDigest)) reasons.push('INPUT_DIGEST_MISSING');
  const receiptInput = receipt?.digests?.input ?? null;
  if (!isSha(receiptInput)) reasons.push('RECEIPT_INPUT_DIGEST_MISSING');
  if (isSha(inputDigest) && isSha(receiptInput) && inputDigest.toLowerCase() !== receiptInput.toLowerCase()) {
    reasons.push('INPUT_RECEIPT_DIGEST_MISMATCH');
  }
  const receiptSha = receipt?.artifact?.sha256 ?? null;
  if (!isSha(receiptSha)) reasons.push('RECEIPT_ARTIFACT_DIGEST_MISSING');
  if (!isSha(sealSha)) reasons.push('QC_SEAL_MISSING');
  if (isSha(sealSha) && isSha(receiptSha) && sealSha.toLowerCase() !== receiptSha.toLowerCase()) {
    reasons.push('QC_SEAL_RECEIPT_DIGEST_MISMATCH');
  }
  const identity = receipt?.identity ?? {};
  if (!Number.isInteger(identity.revision) || identity.revision < 1) reasons.push('IDENTITY_REVISION_INVALID');
  if (identity.revision !== receipt?.revision) reasons.push('REVISION_MISMATCH');
  if (identity.artifactId !== receipt?.artifactId) reasons.push('ARTIFACT_ID_MISMATCH');
  if (typeof projectId === 'string' && projectId && identity.projectId !== projectId) reasons.push('IDENTITY_PROJECT_MISMATCH');
  return { ok: reasons.length === 0, reasons };
}

/** POST /works 请求体：按平台合同传 projectId/appId/appVersion/title/workspaceId/goal/batch；不传场景。 */
export function buildWorkBody({ project, roundId, appVersion, title, workspaceId, goal }) {
  return {
    projectId: project.projectId,
    appId: APP_ID,
    appVersion,
    title,
    workspaceId,
    goal,
    batch: roundId,
  };
}

function workspaceEdcOf(projectDir) {
  return join(projectDir, 'workspace-edc');
}

function comparisonDirOf(projectDir, roundId) {
  return join(workspaceEdcOf(projectDir), '4-EDC-BUILD', 'comparison', roundId);
}

function dryRunLines({ project, roundId, appVersion, workspace, workspaceEdc, goalText }) {
  const comparisonDir = comparisonDirOf(project.projectDir, roundId);
  return [
    `[${project.dir}] 1) 准备独立工作区 ${workspaceEdc}：只复制 workspace/1-Protocal 与 workspace/3-CRF，不复制 2-ALS`,
    `[${project.dir}] 2) GET /projects/${project.projectId}/workspaces；未登记则 POST 登记 name='${workspace.name}'，directory='${workspaceEdc}'`,
    `[${project.dir}] 3) POST /works 建工作：title='${titleOf(project, roundId)}'，appId='${APP_ID}'，appVersion='${appVersion}'，workspaceId=<登记或复用的工作区>，batch='${roundId}'，goal=下方目标文本`,
    `[${project.dir}] 4) POST /works/<workId>/formation 发起队形：scenarioId='${SCENARIO_ID}'`,
    `[${project.dir}] 5) 每 ${Math.round(DEFAULT_POLL_INTERVAL_MS / 1000)} 秒轮询 GET /works/<workId>/formation，直到全部步骤终态或超时`,
    `[${project.dir}] 6) 评分侧：取 ${workspaceEdc}/4-EDC-BUILD/edc-build 下最新 xml 与 workspace/2-ALS 下唯一人工 ALS，`
      + `调用 alsDiffRound 落盘到 ${comparisonDir}（19 维未算时在摘要注明）`,
    `[${project.dir}] 7) 写 ${comparisonDir}/build-round-summary.json，并合并 .runtime/train-20261218/SUMMARY/edc-build-round-${roundId}-summary.json`,
    `----- [${project.dir}] 目标文本 -----`,
    goalText,
  ];
}

function summaryOf({ project, roundId, title, appVersion, controlBase, workspace, workId, workspaceEdc, formationResult, scoring, reviewRunId, runId, failureCodes, fatal, terminalState = null, formalScoring = false, authoritativeReceipt = null, auditedBinding = null, inputDigest = null, inputReceiptReconciled = null, expectedDigestSource = null, failureReason = null }) {
  const uniqueFailureCodes = [...new Set(failureCodes)];
  const comparisonDir = comparisonDirOf(project.projectDir, roundId);
  const formationFailed = formationResult?.failed === true;
  const failedSteps = formationResult?.failedSteps ?? [];
  const formationFailureReason = formationFailed ? summarizeFormationFailure(failedSteps) : null;
  return {
    roundId,
    project: project.dir,
    shortName: project.shortName,
    projectId: project.projectId,
    title,
    appVersion: appVersion ?? null,
    workId,
    controlBase: controlBase ?? null,
    runId: runId ?? null,
    scenarioId: SCENARIO_ID,
    workspace: workspace
      ? { name: workspace.name, directory: workspace.directory, workspaceId: workspace.workspaceId, registered: workspace.registered }
      : { name: inputWorkspaceName(project.dir), directory: workspaceEdc, workspaceId: null, registered: false },
    formation: {
      scenarioId: SCENARIO_ID,
      timedOut: formationResult?.timedOut ?? false,
      failed: formationFailed,
      failureReason: formationFailureReason,
      failedSteps,
      lastError: formationResult?.lastError ?? null,
      reviewRunId: reviewRunId ?? null,
      runId: runId ?? null,
      steps: formationStepsSummary(formationResult?.view),
    },
    draft: scoring?.draft ?? { produced: false, path: null },
    baseline: scoring?.baseline ?? null,
    alsDiff: {
      metrics: scoring?.alsDiff?.metrics ?? null,
      files: scoring?.alsDiff?.files ?? null,
      error: scoring?.alsDiff?.error ?? null,
      ...(scoring?.alsDiff?.detail ? { detail: scoring.alsDiff.detail } : {}),
    },
    diffTotal: scoring?.diffTotal ?? null,
    benchmark19: scoring?.benchmark19 ?? { computed: false, reason: '19 维未算' },
    terminalState,
    exitCode: terminalState ? terminalExitCode(terminalState) : null,
    formalScoring,
    receiptId: authoritativeReceipt?.receiptId ?? null,
    revision: auditedBinding?.auditedRevision ?? null,
    auditedRevision: auditedBinding?.auditedRevision ?? null,
    serialRevision: auditedBinding?.serialRevision ?? null,
    expectedDigestSource,
    authoritativeIdentity: authoritativeReceipt && auditedBinding
      ? {
        tenantId: authoritativeReceipt.identity?.tenantId ?? null,
        artifactId: authoritativeReceipt.identity?.artifactId ?? null,
        revision: auditedBinding.auditedRevision,
        auditedRevision: auditedBinding.auditedRevision,
        serialRevision: auditedBinding.serialRevision,
        parentReceiptId: auditedBinding.parentReceiptId,
        sha256: auditedBinding.sha256,
        receiptId: authoritativeReceipt.receiptId ?? auditedBinding.receiptId ?? null,
      }
      : null,
    inputDigest,
    inputReceiptReconciled,
    failureCodes: uniqueFailureCodes,
    failureReason: failureReason ?? formationFailureReason,
    status: fatal !== null ? 'FAILED' : (uniqueFailureCodes.length > 0 ? 'PARTIAL' : 'SUCCEEDED'),
    summaryPath: join(comparisonDir, 'build-round-summary.json'),
  };
}

async function runRealProject({ ctx, project, workspaceEdc, title, log }) {
  const roundId = ctx.roundId;
  const formalAuthority = scoringReceiptAuthorityEnabled(ctx.env ?? process.env);
  const failureCodes = [];
  let failureReason = null;
  let fatal = null;
  let appVersion = null;
  let controlBase = null;
  let workspace = null;
  let workId = null;
  let formationResult = null;
  let scoring = null;
  let reviewRunId = null;
  let runId = null;
  let terminalState = null;
  let formalScoring = false;
  let authoritativeReceipt = null;
  let auditedBinding = null;
  let formalDraftPath = null;
  let inputDigest = null;
  let inputReceiptReconciled = null;
  let expectedDigestSource = null;

  try {
    appVersion = resolveAppVersion(ctx.appVersionOverride, project);
    // CR03（A8）：唯一可信控制面来源；--control 与 env 冲突先于任何请求/落盘拒绝。
    controlBase = resolveControlSource({ control: ctx.control, env: ctx.env ?? process.env });
    const goalText = buildGoalText({ shortName: project.shortName, roundId, projectId: project.projectId, workspaceEdc });
    prepareInputWorkspace({ projectDir: project.projectDir, workspaceEdc });
    // CR05（A8）：EDC 独立计算真实输入摘要（复制后的 1-Protocal/3-CRF 实际文件 + 版本参数），不照搬 DVP 冻结假数据。
    inputDigest = computeEdcInputDigest({ workspaceEdc, appVersion, roundId });
    workspace = await ensureInputWorkspace({
      client: ctx.client,
      projectId: project.projectId,
      name: inputWorkspaceName(project.dir),
      directory: workspaceEdc,
    });
    log(`[${project.dir}] 工作区 ${workspace.registered ? '已登记' : '复用'} workspaceId=${workspace.workspaceId}`);
    const workResponse = await ctx.client.createWork(
      buildWorkBody({ project, roundId, appVersion, title, workspaceId: workspace.workspaceId, goal: goalText }),
    );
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
    if (formationResult.timedOut) {
      failureCodes.push('FORMATION_TIMEOUT');
      failureReason = `队形未在 ${ctx.timeoutMin} 分钟内到达终态`;
    } else if (formationResult.queryFailed) {
      // AC3：查询连续失败受控失败，早于正式评分/消费短路，不回显底层错误。
      failureCodes.push('FORMATION_QUERY_FAILED');
      failureReason = '队形查询连续失败，受控失败（FORMATION_QUERY_FAILED）';
      log(`[${project.dir}] 队形查询连续失败，受控失败（FORMATION_QUERY_FAILED），不进入正式评分`);
    } else if (formationResult.failed) {
      failureCodes.push('FORMATION_FAILED');
      failureReason = summarizeFormationFailure(formationResult.failedSteps);
      log(`[${project.dir}] 队形失败：${failureReason}`);
    }
    const reviewStep = findReviewStepRun(formationResult.view);
    reviewRunId = reviewStep?.runId ?? null;
    // CR05（A8）：只取真实 lead runId，缺失/占位返回 null 由下方正式链拒绝（不再回退 workId/scoring）。
    runId = pickFormationRunId(formationResult.view);
    if (!formalAuthority) {
      // A6/CR05（EL-05 失败回退）：开关关仅诊断——不调用 scoreBuildRound，不写对照/metrics
      // 等正式评分产物；摘要如实记录终稿存在性与诊断原因，禁止旧路径发布正式分数。
      formalDraftPath = locateRoundDraft({ workspaceEdc, roundId }).path;
      failureCodes.push('SCORING_RECEIPT_AUTHORITY_DISABLED');
      log(`[${project.dir}] SCORING_RECEIPT_AUTHORITY 未开启：仅诊断，不写正式评分/对照产物`);
    } else {
      // CR-R02（REV-DSH r5-A）：正式链先验证真实终态（classifyTerminalState，与 DVP 同口径）
      // 与 QC 同版封存（磁盘终稿 sha256 = verifiedArtifact.sha256），全部通过才调用
      // scoreBuildRound 写任何评分产物；任一环节失败只诊断，不写 metrics/对照文件。
      // 受权消费 run 必须显式按项目提供（入口 --consumer-runs），缺失不取 producer/lead 补（fail-closed）。
      const consumerRunId = resolveConsumerRunId(ctx, project);
      const draftPath = locateRoundDraft({ workspaceEdc, roundId }).path;
      formalDraftPath = draftPath;
      // AP9C：首次无登记以受信服务端 verifiedArtifact 审定版为准并登记；
      // 已有登记显式传审定 R 双核（缺审定/旧格式/冲突/错父/错 sha 一律拒绝，不造 ctx）。
      let registeredIdentity = null;
      let registrationError = null;
      if (ctx.root) {
        try {
          registeredIdentity = loadRegisteredIdentity({
            root: ctx.root, roundId, projectName: project.shortName ?? project.dir,
          });
        } catch (error) {
          if (errorCodeOf(error) !== 'IDENTITY_SOURCE_MISSING') registrationError = errorCodeOf(error);
        }
      }
      if (!controlBase) {
        failureCodes.push('RECEIPT_SOURCE_UNAVAILABLE');
        failureReason = 'EDC 正式链未配置控制面来源（--control / DSH_CONTROL_BASE），不回退磁盘回执自证';
        log(`[${project.dir}] ${failureReason}`);
      } else if (!consumerRunId) {
        failureCodes.push('CONSUMER_RUN_MISSING');
        failureReason = 'EDC 正式链缺显式受权消费 run（--consumer-runs 按项目），不从 producer/lead 补';
        log(`[${project.dir}] ${failureReason}`);
      } else if (registrationError) {
        failureCodes.push(registrationError);
        failureReason = `EDC 已有生成登记不可用（${registrationError}），不发起正式消费、不造 ctx`;
        log(`[${project.dir}] ${failureReason}`);
      } else if (formationResult.timedOut || formationResult.failed || formationResult.queryFailed) {
        log(`[${project.dir}] EDC 队形非终态，正式评分跳过（仅诊断）`);
      } else if (!draftPath) {
        failureCodes.push('GENERATED_NOT_FOUND');
        failureReason = 'EDC 终稿缺失，正式评分阻断';
        log(`[${project.dir}] ${failureReason}`);
      } else if (!runId) {
        failureCodes.push('RUN_ID_INVALID');
        failureReason = 'EDC 正式链缺真实运行 runId（拒绝 workId/scoring 占位），仅诊断';
        log(`[${project.dir}] ${failureReason}`);
      } else {
        try {
          const consumed = await fetchAuthoritativeReceipt({
            controlBase,
            projectId: project.projectId,
            purpose: 'scoring',
            runId,
            roundId,
            ...(registeredIdentity ? { revision: registeredIdentity.revision } : {}),
            consumerRunId,
            token: ctx.token ?? null,
            ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
          });
          const binding = auditedBindingOf({ receipt: consumed.receipt, verifiedArtifact: consumed.verifiedArtifact });
          if (registeredIdentity) assertRegisteredIdentityMatches(registeredIdentity, binding);
          const actualDigest = sha256File(draftPath);
          const sealSha = binding.sha256;
          const digestVerdict = qcSealVerdict(actualDigest, sealSha);
          const classified = classifyTerminalState({
            timedOut: formationResult.timedOut,
            formationFailed: formationResult.failed === true,
            generatedProduced: draftPath !== null,
            steps: formationResult.view?.steps ?? [],
            shaVerdict: digestVerdict,
            receipt: consumed.receipt,
          });
          terminalState = classified.state;
          if (!classified.formalScorable) {
            failureCodes.push('FORMAL_STATE_NOT_COMPLETE');
            failureReason = `EDC 终态=${classified.state}（${classified.reasons.join(',') || '非 COMPLETE'}）仅诊断，不进入正式评分`;
            log(`[${project.dir}] EDC 正式评分已阻断：${failureReason}`);
          } else {
            // CR05（A8）：EDC 独立输入摘要与版本对账——磁盘真实输入摘要 ↔ 回执 digests.input，
            // QC 封存 ↔ 回执 artifact.sha256，身份（项目/制品/修订）自洽；缺证/不一致即拒（无豁免）。
            const currentInputDigest = computeEdcInputDigest({ workspaceEdc, appVersion, roundId });
            inputDigest = currentInputDigest;
            const reconciliation = reconcileEdcReceipt({
              inputDigest: currentInputDigest,
              receipt: consumed.receipt,
              sealSha,
              projectId: project.projectId,
            });
            inputReceiptReconciled = reconciliation.ok;
            if (!reconciliation.ok) {
              failureCodes.push('INPUT_RECEIPT_MISMATCH');
              const stale = reconciliation.reasons.some((reason) => reason.includes('MISMATCH'));
              terminalState = stale ? 'STALE_ARTIFACT' : 'MISSING_DIGEST';
              failureCodes.push('FORMAL_STATE_NOT_COMPLETE');
              failureReason = `EDC 输入/回执独立对账未通过（${reconciliation.reasons.join(',')}），不进入正式评分`;
              log(`[${project.dir}] EDC 正式评分已阻断：${failureReason}`);
            } else {
              expectedDigestSource = 'control-plane-verified-artifact';
              assertFormalInput({
                terminalState: classified.state,
                receipt: consumed.receipt,
                expectedDigest: binding.sha256,
                actualDigest,
                runId,
              });
              authoritativeReceipt = consumed.receipt;
              auditedBinding = binding;
              formalScoring = true;
              scoring = await scoreBuildRound({
                root: ctx.root,
                projectDir: project.projectDir,
                roundId,
                runId,
                workspaceEdc,
                ...(ctx.importer ? { importer: ctx.importer } : {}),
              });
              failureCodes.push(...scoring.failureCodes);
              log(`[${project.dir}] EDC 正式评分通过复验：审定R=${binding.auditedRevision} 流水=${binding.serialRevision} seal=${sealSha} `
                + `草稿=${scoring.draft.produced ? scoring.draft.path : '缺失'} 差异总数=${scoring.diffTotal ?? '-'} `
                + `对照错误=${scoring.alsDiff?.error ?? '-'}`);
            }
          }
        } catch (error) {
          failureCodes.push(errorCodeOf(error));
          if (!failureReason) failureReason = error instanceof Error ? error.message : String(error ?? '');
          log(`[${project.dir}] EDC 正式回执复验失败：${errorCodeOf(error)}（仅诊断，不入正式评分）`);
        }
      }
      // 未进入回执复验的分支（缺控制面/缺受权消费 run/队形非终态/缺终稿）仍按真实终态分类：
      // 缺证不是成功，记 FORMAL_STATE_NOT_COMPLETE 仅诊断，不触发 scoreBuildRound、不写评分产物。
      if (terminalState === null) {
        const classified = classifyTerminalState({
          timedOut: formationResult.timedOut,
          formationFailed: formationResult.failed === true,
          generatedProduced: draftPath !== null,
          steps: formationResult.view?.steps ?? [],
          shaVerdict: null,
          receipt: null,
        });
        terminalState = classified.state;
        if (!classified.formalScorable) {
          failureCodes.push('FORMAL_STATE_NOT_COMPLETE');
          if (!failureReason) failureReason = `EDC 终态=${classified.state}（${classified.reasons.join(',')}）仅诊断`;
          log(`[${project.dir}] EDC 正式评分已阻断：${failureReason}`);
        }
      }
    }
  } catch (error) {
    fatal = errorCodeOf(error);
    failureCodes.push(fatal);
    failureReason = error instanceof Error ? error.message : String(error ?? fatal);
    log(`[${project.dir}] 失败：${fatal}`);
  }

  // 正式链被阻断或开关关（仅诊断）时 scoring 保持 null：摘要仍如实记录终稿存在性与阻断原因，
  // 不虚构评分结果、不写任何正式评分产物。
  const scoringForSummary = scoring ?? {
    draft: { produced: formalDraftPath !== null, path: formalDraftPath },
    baseline: null,
    alsDiff: {
      metrics: null,
      manifest: null,
      files: null,
      error: formalAuthority ? 'FORMAL_SCORING_NOT_RUN' : 'SCORING_RECEIPT_AUTHORITY_DISABLED',
    },
    diffTotal: null,
    benchmark19: {
      computed: false,
      reason: formalAuthority
        ? '正式评分未进入（终态/授权/QC 封存复验未通过），未写对照与 metrics 产物'
        : 'SCORING_RECEIPT_AUTHORITY 未开启：仅诊断，未写对照与 metrics 产物',
    },
    failureCodes: [],
  };

  const summary = summaryOf({
    project, roundId, title, appVersion, controlBase, workspace, workId, workspaceEdc, formationResult,
    scoring: scoringForSummary, reviewRunId, runId, failureCodes, fatal,
    terminalState, formalScoring, authoritativeReceipt, auditedBinding, inputDigest, inputReceiptReconciled, expectedDigestSource,
    failureReason,
  });
  try {
    writeProjectSummary({ outputDir: comparisonDirOf(project.projectDir, roundId), summary });
  } catch (error) {
    console.error(`[${project.dir}] 写摘要失败：${errorCodeOf(error)}`);
  }
  return summary;
}

export async function runProject({ ctx, project }) {
  const roundId = ctx.roundId;
  const workspaceEdc = workspaceEdcOf(project.projectDir);
  const title = titleOf(project, roundId);
  const workspace = { name: inputWorkspaceName(project.dir), directory: workspaceEdc };
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  if (ctx.dryRun === true) {
    const appVersion = resolveAppVersion(ctx.appVersionOverride, project);
    const goalText = buildGoalText({ shortName: project.shortName, roundId, projectId: project.projectId, workspaceEdc });
    for (const line of dryRunLines({ project, roundId, appVersion, workspace, workspaceEdc, goalText })) log(line);
    return { dryRun: true, project: project.dir, title, goalText, appVersion, workspaceEdc, outputDir: comparisonDirOf(project.projectDir, roundId) };
  }
  return runRealProject({ ctx, project, workspaceEdc, title, log });
}

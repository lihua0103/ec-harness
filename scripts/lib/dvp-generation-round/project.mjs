/** 单个项目的生成轮驱动：定位输入 → 建工作/发 dvp.produce 队形 → 等终态并记录各步
 *  → 评分侧对照并另存完整对照差异 Excel → 写单项目摘要。入口只负责调用与汇总。 */
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { APP_ID, DEFAULT_POLL_INTERVAL_MS, SCENARIO_ID, resolveAppVersion, resolveControlSource } from './args.mjs';
import { codedError, errorCodeOf } from '../dvp-learning-round/errors.mjs';
import { waitFormationTerminal, summarizeFormationFailure } from '../dvp-learning-round/formation.mjs';
import { locateProjectFiles } from './resolve.mjs';
import { buildGoalText } from './goal.mjs';
import { findLeadRunId, formationStepsSummary, verifyLeadGeneratedSha, sha256File } from './formation.mjs';
import { emptyMetricsSummary, loadCompareRound, scoreProject } from './scoring.mjs';
import { writeProjectSummary } from './summary.mjs';
import { classifyTerminalState, terminalExitCode } from './terminal-state.mjs';
import { assertFormalInput } from '../dvp-learning-round/formal-input-guard.mjs';
import {
  resolveAuthoritativeArtifact,
  scoringReceiptAuthorityEnabled,
  sha256File as sha256OfFile,
} from '../delivery/authoritative-artifact.mjs';
import { fetchAuthoritativeReceipt } from '../delivery/receipt-client.mjs';
import {
  assertRegisteredIdentityMatches,
  auditedBindingOf,
  loadRegisteredIdentity,
} from '../learning-acceptance/authority-context.mjs';
import {
  FREEZE_BINDING_MISMATCH,
  buildRunFreezeBinding,
  collectRunFreeze,
  runFreezeEnabled,
  timelineSummary,
  writeRunFreeze,
} from '../dvp-observation/run-freeze.mjs';

const titleOf = (project, roundId) => `${project.shortName} DVP ${roundId} 生成`;

/** CR-R01 独立摘要对账（纯函数）：正式评分前核对——独立冻结摘要（freeze 文件 digest 与输入摘要）、
 *  控制面 verifiedArtifact（独立 QC 封存摘要，非回执自证、非主笔稿摘要）、权威回执自身
 *  artifact.sha256 与 digests.input。任一缺失或相互不一致即 ok:false（缺证不放行）。
 *  主笔稿（lead）摘要不参与阻断：整合终稿是合法新修订，lead≠终稿只作信息记录。 */
export function reconcileFreezeReceipt({ freezeDigest, freezeInputDigest, receipt, sealSha, binding = null } = {}) {
  const reasons = [];
  const isSha = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
  if (!isSha(freezeDigest)) reasons.push('FREEZE_DIGEST_MISSING');
  if (!isSha(freezeInputDigest)) reasons.push('FREEZE_INPUT_DIGEST_MISSING');
  const receiptInput = receipt?.digests?.input ?? null;
  if (!isSha(receiptInput)) reasons.push('RECEIPT_INPUT_DIGEST_MISSING');
  if (isSha(freezeInputDigest) && isSha(receiptInput) && freezeInputDigest.toLowerCase() !== receiptInput.toLowerCase()) {
    reasons.push('FREEZE_RECEIPT_INPUT_MISMATCH');
  }
  const receiptSha = receipt?.artifact?.sha256 ?? null;
  if (!isSha(receiptSha)) reasons.push('RECEIPT_ARTIFACT_DIGEST_MISSING');
  if (!isSha(sealSha)) reasons.push('QC_SEAL_MISSING');
  if (isSha(sealSha) && isSha(receiptSha) && sealSha.toLowerCase() !== receiptSha.toLowerCase()) {
    reasons.push('QC_SEAL_RECEIPT_DIGEST_MISMATCH');
  }
  // A9：冻结绑定必须与权威回执身份（租户/项目）一致，拒绝错租户/错项目绑定。
  if (binding && typeof binding === 'object') {
    const receiptTenant = receipt?.identity?.tenantId ?? null;
    const receiptProject = receipt?.identity?.projectId ?? null;
    if (typeof receiptTenant === 'string' && receiptTenant && binding.tenantId !== receiptTenant) {
      reasons.push('FREEZE_RECEIPT_TENANT_MISMATCH');
    }
    if (typeof receiptProject === 'string' && receiptProject && binding.projectId !== receiptProject) {
      reasons.push('FREEZE_RECEIPT_PROJECT_MISMATCH');
    }
  }
  return { ok: reasons.length === 0, reasons };
}

const SAFE_BINDING_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
function isSafeBindingId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && SAFE_BINDING_ID.test(value) && !value.includes('..');
}

const SAFE_ROUND_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

function comparableDir(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const normalized = resolve(value).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** A11：从已授权 run 返回的真实字段构造冻结构建——组织=run.knowledge.orgId、项目=run.workspace.projectId、
 *  lead=已授权 runId、round=服务端冻结后最小投影的 run.roundId（禁止解析 goal 或补默认值）、
 *  工作区=run.workspace.executionDirectory ?? directory；缺真实字段抛 FREEZE_BINDING_MISSING（不补 default），
 *  与本地项目/lead/round/工作区不一致抛 FREEZE_BINDING_MISMATCH。 */
export async function resolveAuthorizedRunFreezeBinding({
  client, leadRunId, project, roundId, workspaceDir, expectedTenantId = null,
} = {}) {
  if (!isSafeBindingId(leadRunId)) {
    throw codedError('FREEZE_BINDING_MISSING', '冻结绑定缺真实 lead runId');
  }
  if (typeof client?.getRun !== 'function') {
    throw codedError('FREEZE_BINDING_MISSING', '授权 run 查询接口不可用（缺 getRun）');
  }
  let response;
  try {
    response = await client.getRun(leadRunId);
  } catch (error) {
    throw codedError('FREEZE_BINDING_MISSING', `授权 run 查询失败（${errorCodeOf(error)}）`);
  }
  if (!response || response.status >= 300 || !response.json || typeof response.json !== 'object') {
    throw codedError('FREEZE_BINDING_MISSING', `授权 run 返回不可用（HTTP ${response?.status ?? 'UNKNOWN'}）`);
  }
  const run = response.json?.run && typeof response.json.run === 'object' ? response.json.run : response.json;
  const runId = run.runId ?? run.id ?? null;
  const tenantId = run.knowledge?.orgId ?? null;
  const projectId = run.workspace?.projectId ?? null;
  const rawRoundId = typeof run.roundId === 'string' ? run.roundId.trim() : '';
  const runRoundId = rawRoundId && !rawRoundId.includes('..') && SAFE_ROUND_ID.test(rawRoundId) ? rawRoundId : null;
  const workspaceRoot = run.workspace?.executionDirectory ?? run.workspace?.directory ?? null;
  const missingFields = [];
  if (!isSafeBindingId(runId)) missingFields.push('runId');
  if (!isSafeBindingId(tenantId)) missingFields.push('knowledge.orgId');
  if (!isSafeBindingId(projectId)) missingFields.push('workspace.projectId');
  if (!runRoundId) missingFields.push('roundId');
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || !isAbsolute(workspaceRoot)) {
    missingFields.push('workspace.executionDirectory|directory');
  }
  if (missingFields.length > 0) {
    throw codedError('FREEZE_BINDING_MISSING', `授权 run 缺真实字段（${missingFields.join(',')}）`);
  }
  const reasons = [];
  if (runId !== leadRunId) reasons.push(FREEZE_BINDING_MISMATCH.runId);
  if (typeof project?.projectId !== 'string' || project.projectId !== projectId) reasons.push(FREEZE_BINDING_MISMATCH.projectId);
  if (runRoundId !== roundId) reasons.push(FREEZE_BINDING_MISMATCH.roundId);
  if (typeof expectedTenantId === 'string' && expectedTenantId && expectedTenantId !== tenantId) {
    reasons.push(FREEZE_BINDING_MISMATCH.tenantId);
  }
  const left = comparableDir(workspaceDir);
  const right = comparableDir(workspaceRoot);
  if (!left || !right || left !== right) reasons.push('WORKSPACE_MISMATCH');
  if (reasons.length > 0) {
    throw codedError('FREEZE_BINDING_MISMATCH', `授权 run 与本地上下文不一致（${reasons.join(',')}）`);
  }
  return buildRunFreezeBinding({ tenantId, projectId, runId: leadRunId, roundId });
}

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

/** R1-QC AC4 §9：构造正式 QC 封存终稿判定输入（结构化对象，非裸布尔开关）。
 *  仅在控制面消费、登记一致与磁盘实算全部通过后构造；字段：当轮 lead 非空、producerRunId 精确一致、
 *  roundId 回显（若有）一致、显式 consumerRunId、控制面 verdict.authorized、登记无冲突、
 *  磁盘实算=verifiedArtifact 封存摘要、父回执号齐备；缺父/错父/错 sha 已由
 *  receipt-client/auditedBindingOf/resolveAuthoritativeArtifact 先行硬校验拒绝，不在本对象内重放。 */
function qcSealAuthorityInput({ leadRunId, roundId, receipt, verdict, consumerRunId, registrationError, authoritative, binding }) {
  if (!authoritative || !binding) return null;
  return {
    leadRunId: typeof leadRunId === 'string' ? leadRunId.trim() : '',
    producerMatch: typeof receipt?.producerRunId === 'string' && receipt.producerRunId === leadRunId,
    roundEchoMatch: receipt?.roundId === undefined || receipt?.roundId === null || receipt?.roundId === roundId,
    consumerRunId: typeof consumerRunId === 'string' ? consumerRunId.trim() : '',
    verdictAuthorized: verdict?.authorized === true,
    registeredMatch: registrationError === null,
    diskDigestMatch: typeof authoritative?.sha256 === 'string' && typeof binding?.sha256 === 'string'
      && authoritative.sha256.toLowerCase() === binding.sha256.toLowerCase(),
    parentReceiptId: typeof receipt?.parentReceiptId === 'string' ? receipt.parentReceiptId : '',
  };
}

function isRealFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function formatStepStates(view) {
  const steps = Array.isArray(view?.steps) ? view.steps : [];
  return steps.map((step) => `${step.stepId}:${step.state}`).join(' ');
}

function dryRunLines({ project, roundId, appVersion, timeoutMin, locations, goalText }) {
  const baselineNote = locations.baselinePath ?? `（未找到，评分将记 ${locations.baselineError ?? 'BASELINE_NOT_FOUND'}）`;
  return [
    `[${project.dir}] 1) 定位输入目录：方案=${locations.protocolDir}，ALS=${locations.alsDir}，CRF=${locations.crfDir}；人工 DVP（仅评分侧读取）=${baselineNote}`,
    `[${project.dir}] 2) POST /works 建工作：title='${titleOf(project, roundId)}'，appId='${APP_ID}'，appVersion='${appVersion}'，workspaceId='${project.workspaceId ?? ''}'，goal=下方目标文本（不传场景）`,
    `[${project.dir}] 3) POST /works/<workId>/formation 发起队形：scenarioId='${SCENARIO_ID}'`,
    `[${project.dir}] 4) 每 ${Math.round(DEFAULT_POLL_INTERVAL_MS / 1000)} 秒轮询 GET /works/<workId>/formation，直到全部步骤终态或 ${timeoutMin} 分钟超时，记录各步状态与 lastReason`,
    `[${project.dir}] 5) 评分侧：生成件 ${locations.generatedPath} 存在且人工 DVP 存在时调用 compareRound（roundId='${roundId}'，runId=lead 步的 runId，缺失时不进入正式评分，outDir='${locations.compareOutDir}'），并把完整对照差异 Excel 另存到 ${locations.deliverableExcelPath}；生成件缺失时记 GENERATED_NOT_FOUND`,
    `[${project.dir}] 6) 写 ${locations.projectSummaryPath}，并合并 .runtime/train-20261218/SUMMARY/generation-round-${roundId}-summary.json`,
    `----- [${project.dir}] 目标文本 -----`,
    goalText,
  ];
}

async function compareForProject({ ctx, project, locations, roundId, formationView, log, generatedPathOverride = null }) {
  const leadRunId = findLeadRunId(formationView);
  if (!locations.baselinePath) {
    return {
      failureCode: locations.baselineError ?? 'BASELINE_NOT_FOUND',
      failureReason: `人工 DVP 不可用（${locations.baselineError ?? 'BASELINE_NOT_FOUND'}）`,
      metrics: emptyMetricsSummary(),
      rawMetrics: null,
      files: null,
      deliverableExcelPath: null,
    };
  }
  try {
    const compareRound = typeof ctx.compareRound === 'function'
      ? ctx.compareRound
      : await loadCompareRound(ctx.root);
    const scoringLocations = generatedPathOverride
      ? { ...locations, generatedPath: generatedPathOverride }
      : locations;
    const scored = await scoreProject({ locations: scoringLocations, roundId, runId: leadRunId, compareRound });
    log(`[${project.dir}] 对照完成 runId=${leadRunId} 差异总数=${scored.metrics.diffTotal ?? '-'} 另存=${scored.deliverableExcelPath}`);
    return {
      failureCode: null,
      failureReason: null,
      metrics: scored.metrics,
      rawMetrics: scored.rawMetrics,
      files: scored.files,
      deliverableExcelPath: scored.deliverableExcelPath,
    };
  } catch (error) {
    const code = errorCodeOf(error);
    log(`[${project.dir}] 对照失败：${code}`);
    return {
      failureCode: code,
      failureReason: error instanceof Error ? error.message : String(error ?? code),
      metrics: emptyMetricsSummary(),
      rawMetrics: null,
      files: null,
      deliverableExcelPath: null,
    };
  }
}

async function runRealProject({ ctx, project, title, log }) {
  const roundId = ctx.roundId;
  const failureCodes = [];
  let failureReason = null;
  let fatal = null;
  let locations = null;
  let goalText = null;
  let appVersion = null;
  let controlBase = null;
  let workId = null;
  let formationView = null;
  let timedOut = false;
  let formationFailed = false;
  let formationQueryFailed = false;
  let formationFailedSteps = [];
  let formationLastError = null;
  let generatedProduced = false;
  let shaVerdict = null;
  let terminalState = null;
  let formalScoring = false;
  let receiptId = null;
  let revision = null;
  let auditedBinding = null;
  let freezeDigest = null;
  let freezeBinding = null;
  let freezeSummary = null;
  let freezeInputDigest = null;
  let authoritativeReceipt = null;
  let expectedDigestSource = null;
  let freezeReceiptReconciled = null;
  const formalAuthority = scoringReceiptAuthorityEnabled(ctx.env ?? process.env);
  let comparison = {
    failureCode: null,
    failureReason: null,
    metrics: emptyMetricsSummary(),
    rawMetrics: null,
    files: null,
    deliverableExcelPath: null,
  };

  try {
    appVersion = resolveAppVersion(ctx.appVersionOverride, project);
    // CR03（A8）：唯一可信控制面来源——入口 --control 与 env 冲突即拒绝，且同一来源贯穿客户端/下载/消费/摘要。
    controlBase = resolveControlSource({ control: ctx.control, env: ctx.env ?? process.env });
    locations = locateProjectFiles({
      projectDir: project.projectDir,
      shortName: project.shortName,
      roundId,
      baselineFile: project.baselineFile,
    });
    goalText = buildGoalText({
      shortName: project.shortName,
      roundId,
      projectId: project.projectId,
      workspaceDir: locations.workspaceDir,
      protocolDir: locations.protocolDir,
      alsDir: locations.alsDir,
      crfDir: locations.crfDir,
      baselineDir: locations.baselineDir,
      generatedPath: locations.generatedPath,
    });
    if (!existsSync(project.projectDir)) throw codedError('PROJECT_DIR_MISSING', project.projectDir);
    const workResponse = await ctx.client.createWork({
      projectId: project.projectId,
      appId: APP_ID,
      appVersion,
      title,
      ...(typeof project.workspaceId === 'string' && project.workspaceId ? { workspaceId: project.workspaceId } : {}),
      goal: goalText,
      // A11：结构化业务轮次随建单落库（服务端从已授权 Work.batch 派生校验并冻结到 Run，不从 goal 解析）。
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
    const formationResult = await waitFormationTerminal({
      client: ctx.client,
      workId,
      timeoutMs: ctx.timeoutMin * 60_000,
      pollIntervalMs: ctx.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      now: ctx.now,
      sleep: ctx.sleep,
      onPoll: (view) => log(`[${project.dir}] 队形：${formatStepStates(view)}`),
    });
    timedOut = formationResult.timedOut;
    formationFailed = formationResult.failed === true;
    formationQueryFailed = formationResult.queryFailed === true;
    formationFailedSteps = formationResult.failedSteps ?? [];
    formationView = formationResult.view;
    formationLastError = formationResult.lastError;
    if (timedOut) {
      failureCodes.push('FORMATION_TIMEOUT');
      failureReason = formationLastError
        ? `队形未在 ${ctx.timeoutMin} 分钟内到达终态：${formationLastError}`
        : `队形未在 ${ctx.timeoutMin} 分钟内到达终态`;
    } else if (formationQueryFailed) {
      // AC3：查询连续失败受控失败，早于交付校验/消费/评分短路，不回显底层错误。
      failureCodes.push('FORMATION_QUERY_FAILED');
      failureReason = '队形查询连续失败，受控失败（FORMATION_QUERY_FAILED）';
      log(`[${project.dir}] 队形查询连续失败，受控失败（FORMATION_QUERY_FAILED），不进入交付校验/评分`);
    } else if (formationFailed) {
      failureCodes.push('FORMATION_FAILED');
      failureReason = summarizeFormationFailure(formationFailedSteps);
      log(`[${project.dir}] 队形失败：${failureReason}`);
    }
    generatedProduced = isRealFile(locations.generatedPath);
    if (!generatedProduced) {
      failureCodes.push('GENERATED_NOT_FOUND');
      if (!failureReason) failureReason = `生成件不存在：${locations.generatedPath}`;
    } else if (!formationFailed && !formationQueryFailed) {
      // 交付前强校验：磁盘交付件 sha256 必须等于 lead 写簿回执；不一致说明被后续步骤覆盖，拒绝进入打分。
      shaVerdict = await verifyLeadGeneratedSha({
        workspaceDir: locations.workspaceDir,
        generatedPath: locations.generatedPath,
        formationView,
        controlBase,
        token: ctx.token ?? null,
        ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
        log: (line) => log(`[${project.dir}] ${line}`),
      });
      // CR-R01：lead 写簿校验只代表主笔稿口径；整合终稿可能是 QC 通过的合法新修订。
      // 非正式链保持旧行为（mismatch 即拒）；正式链由下方控制面 verifiedArtifact 对账定放行。
      if (shaVerdict.status === 'mismatch' && !formalAuthority) {
        throw codedError(shaVerdict.reason ?? 'GENERATED_SHA_MISMATCH', shaVerdict.message);
      }
      if (runFreezeEnabled(ctx.env ?? process.env) && locations) {
        try {
          // A9：冻结绑定只取已授权 run 返回的真实组织/项目/lead/round/工作区，缺字段或错绑定拒绝（不补 default）。
          const binding = await resolveAuthorizedRunFreezeBinding({
            client: ctx.client,
            leadRunId: findLeadRunId(formationView),
            project,
            roundId,
            workspaceDir: locations.workspaceDir,
            expectedTenantId: ctx.tenantId ?? project.tenantId ?? null,
          });
          const freeze = collectRunFreeze({
            app: ctx.freeze?.app ?? { version: appVersion, commit: ctx.commit ?? null, dirty: ctx.dirty ?? null },
            knowledge: ctx.freeze?.knowledge ?? { manifestDigest: null },
            roles: ctx.freeze?.roles ?? [],
            model: ctx.freeze?.model ?? null,
            input: ctx.freeze?.input ?? null,
            formation: { steps: formationStepsSummary(formationView) },
            timeline: {
              runStartedAt: ctx.runStartedAt ?? null,
              lastUsableAt: new Date().toISOString(),
              steps: [],
              workerTimeoutMin: ctx.timeoutMin ?? null,
              concurrency: ctx.concurrency ?? null,
              gateMode: ctx.gateMode ?? null,
              autoCuration: ctx.autoCuration ?? null,
            },
          }, { now: ctx.now ? new Date(ctx.now()).toISOString() : new Date().toISOString(), binding });
          const written = writeRunFreeze({ freeze, outDir: join(locations.workspaceDir, '4-DVP', 'freeze', binding.roundId) });
          freezeBinding = binding;
          freezeDigest = written.digest;
          freezeInputDigest = freeze?.dimensions?.input?.contentDigest ?? null;
          freezeSummary = timelineSummary(freeze);
        } catch (error) {
          const code = errorCodeOf(error);
          failureCodes.push(code);
          log(`[${project.dir}] 冻结失败：${code}（${error instanceof Error ? error.message : ''}）`);
        }
      }
      if (formalAuthority) {
        // EL-02/EL-05 + CR-R02：正式链只认控制面 consume（receipt + verdict + verifiedArtifact
        // 独立 QC 封存）；无控制面/不可达一律不回退磁盘回执自证，只诊断。
        let authoritative = null;
        let authoritativeError = null;
        let verifiedArtifact = null;
        let qcSealAuthority = null;
        // REV-DSH r5-A：正式链消费必须显式提供受权 consumerRunId（入口 --consumer-runs 按项目传递），
        // 缺失即 fail-closed 记 CONSUMER_RUN_MISSING，不得从 producer/lead 步补；控制面按该标识做授权判定。
        const consumerRunId = resolveConsumerRunId(ctx, project);
        // AC4：当轮 formation lead run 非空、且与 receipt.producerRunId 精确一致，才构成受权 QC 终稿判定。
        const qcLeadRunId = findLeadRunId(formationView);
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
          authoritativeError = 'RECEIPT_SOURCE_UNAVAILABLE';
          log(`[${project.dir}] 正式链未配置控制面来源（--control / DSH_CONTROL_BASE），不回退磁盘回执自证`);
        } else if (!consumerRunId) {
          authoritativeError = 'CONSUMER_RUN_MISSING';
          log(`[${project.dir}] 正式链缺显式受权消费 run（--consumer-runs ${project.dir}=<runId>），不从 producer/lead 补`);
        } else if (registrationError) {
          authoritativeError = registrationError;
          log(`[${project.dir}] 已有生成登记不可用（${registrationError}），不发起正式消费、不造 ctx`);
        } else if (!timedOut && !formationQueryFailed && shaVerdict?.status) {
          try {
            // AC4：正式链受权 QC 终稿判定前置硬校验——当轮 lead 缺失即拒，先于任何控制面请求（空 runId 不发消费）。
            if (!qcLeadRunId) {
              throw codedError('FINAL_RECEIPT_INVALID', '当轮 formation lead run 缺失，不得以受权回执取代主笔判定');
            }
            const consumed = await fetchAuthoritativeReceipt({
              controlBase,
              projectId: project.projectId,
              purpose: 'scoring',
              runId: qcLeadRunId,
              roundId,
              ...(registeredIdentity ? { revision: registeredIdentity.revision } : {}),
              consumerRunId,
              token: ctx.token ?? null,
              ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}),
            });
            // AC4：正式链受权 QC 终稿判定前置硬校验——producerRunId 精确一致、
            // roundId 回显（若有）必一致；任一不满足即 fail-closed 拒绝，不构造 QC 判定输入。
            if (consumed.receipt?.producerRunId !== qcLeadRunId) {
              throw codedError('FINAL_RECEIPT_INVALID', `receipt.producerRunId=${String(consumed.receipt?.producerRunId ?? '')} 与当轮 lead run=${qcLeadRunId} 不一致（跨轮/错 producer 拒绝）`);
            }
            if (consumed.receipt?.roundId !== undefined && consumed.receipt?.roundId !== null && consumed.receipt?.roundId !== roundId) {
              throw codedError('FINAL_RECEIPT_INVALID', `receipt.roundId=${String(consumed.receipt.roundId)} 与当轮 roundId=${roundId} 不一致`);
            }
            verifiedArtifact = consumed.verifiedArtifact;
            // AP9C：审定 R 取 verifiedArtifact.revision，存储流水取 receipt.identity.revision，
            // 父ID=receipt.parentReceiptId，sha=QC 封存；原回执不重写。
            const binding = auditedBindingOf({ receipt: consumed.receipt, verifiedArtifact });
            if (registeredIdentity) assertRegisteredIdentityMatches(registeredIdentity, binding);
            // expectedDigest 用 QC 封存（verifiedArtifact），不用回执自身 sha，也不用主笔稿 sha；
            // 磁盘实际摘要按回执引用路径由 resolveAuthoritativeArtifact 复算。
            authoritative = resolveAuthoritativeArtifact({
              workspaceDir: locations.workspaceDir,
              receipt: consumed.receipt,
              receiptSource: 'control-plane',
              expectedDigest: binding.sha256,
              consumer: ctx.consumer ?? null,
            });
            auditedBinding = binding;
            qcSealAuthority = qcSealAuthorityInput({
              leadRunId: qcLeadRunId,
              roundId,
              receipt: consumed.receipt,
              verdict: consumed.verdict,
              consumerRunId,
              registrationError,
              authoritative,
              binding,
            });
            if (shaVerdict?.status === 'mismatch') {
              log(`[${project.dir}] 主笔稿与整合终稿不同（lead=${shaVerdict.leadSha ?? '-'} final=${authoritative.sha256}），以 QC 封存终稿为准（审定 R=${binding.auditedRevision} 流水=${binding.serialRevision}），不阻断合法新修订`);
            }
          } catch (error) {
            authoritativeError = errorCodeOf(error);
            log(`[${project.dir}] 权威回执复验失败：${authoritativeError}`);
          }
        }
        const classified = classifyTerminalState({
          timedOut,
          formationFailed,
          formationQueryFailed,
          generatedProduced,
          steps: formationView?.steps ?? [],
          shaVerdict,
          receipt: authoritative?.receipt ?? null,
          qcSealAuthoritative: qcSealAuthority,
        });
        terminalState = classified.state;
        if (!classified.formalScorable) {
          if (authoritativeError) failureCodes.push(authoritativeError);
          failureCodes.push('FORMAL_STATE_NOT_COMPLETE');
          if (!failureReason) failureReason = `终态 ${classified.state} 仅可诊断，不进入正式评分（${classified.reasons.join(',') || '非 COMPLETE'}）`;
          log(`[${project.dir}] 正式评分已阻断：终态=${classified.state}，仅诊断留存`);
        } else {
          // CR-R01：expectedDigest 取控制面 verifiedArtifact（独立 QC 封存），
          // 不用回执自身 sha，也不用主笔稿摘要；冻结/封存对账未通过或缺证即阻断正式评分（只诊断）。
          expectedDigestSource = 'control-plane-verified-artifact';
          authoritativeReceipt = authoritative.receipt;
          const freezeCheck = reconcileFreezeReceipt({
            freezeDigest,
            freezeInputDigest,
            receipt: authoritative.receipt,
            sealSha: verifiedArtifact?.sha256 ?? null,
            binding: freezeBinding,
          });
          freezeReceiptReconciled = freezeCheck.ok;
          if (!freezeCheck.ok) {
            failureCodes.push('FREEZE_RECEIPT_MISMATCH');
            if (!failureReason) failureReason = `冻结/QC 封存独立摘要对账未通过（${freezeCheck.reasons.join(',')}），不进入正式评分`;
            log(`[${project.dir}] 正式评分已阻断：FREEZE_RECEIPT_MISMATCH（${freezeCheck.reasons.join(',')}）`);
          } else {
            assertFormalInput({
              terminalState: classified.state,
              receipt: authoritative.receipt,
              expectedDigest: auditedBinding?.sha256 ?? null,
              actualDigest: sha256OfFile(authoritative.path),
              runId: findLeadRunId(formationView),
            });
            receiptId = authoritative.receiptId;
            revision = auditedBinding?.auditedRevision ?? null;
            formalScoring = true;
            comparison = await compareForProject({
              ctx, project, locations, roundId, formationView, log, generatedPathOverride: authoritative.path,
            });
            if (comparison.failureCode) {
              failureCodes.push(comparison.failureCode);
              if (!failureReason) failureReason = comparison.failureReason;
            }
          }
        }
      } else {
        // A6/CR08（EL-05 失败回退）：开关关仅诊断——不调用 compareRound / 不另存对照 Excel，
        // 不写任何正式评分产物；摘要记录诊断原因。
        failureCodes.push('SCORING_RECEIPT_AUTHORITY_DISABLED');
        if (!failureReason) failureReason = 'SCORING_RECEIPT_AUTHORITY 未开启：仅诊断，不写正式对照/评分产物';
        log(`[${project.dir}] SCORING_RECEIPT_AUTHORITY 未开启：仅诊断，不写正式对照/评分产物`);
      }
    }
  } catch (error) {
    fatal = errorCodeOf(error);
    failureCodes.push(fatal);
    failureReason = error instanceof Error ? error.message : String(error ?? fatal);
    log(`[${project.dir}] 失败：${fatal}`);
  }

  const uniqueFailureCodes = [...new Set(failureCodes)];
  const outputDir = locations?.compareOutDir ?? join(project.projectDir, 'workspace', '4-DVP', 'comparison', roundId);
  const summary = {
    roundId,
    project: project.dir,
    shortName: project.shortName,
    projectId: project.projectId,
    title,
    workId,
    controlBase,
    scenarioId: SCENARIO_ID,
    formation: {
      scenarioId: SCENARIO_ID,
      timedOut,
      failed: formationFailed,
      failedSteps: formationFailedSteps,
      lastError: formationLastError,
      steps: formationStepsSummary(formationView),
    },
    generatedPath: locations?.generatedPath ?? null,
    generatedProduced,
    compareOutDir: locations?.compareOutDir ?? null,
    deliverableExcelPath: comparison.deliverableExcelPath,
    metrics: comparison.metrics,
    terminalState,
    exitCode: terminalState ? terminalExitCode(terminalState) : null,
    formalScoring,
    receiptId,
    revision,
    auditedRevision: auditedBinding?.auditedRevision ?? null,
    serialRevision: auditedBinding?.serialRevision ?? null,
    freezeDigest,
    freezeBinding,
    freezeReceiptReconciled,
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
    freezeTimeline: freezeSummary,
    shaVerdict: shaVerdict ? { status: shaVerdict.status, reason: shaVerdict.reason, blocking: shaVerdict.blocking === true } : null,
    failureCode: uniqueFailureCodes[0] ?? null,
    failureCodes: uniqueFailureCodes,
    failureReason,
    status: fatal !== null ? 'FAILED' : (uniqueFailureCodes.length > 0 ? 'PARTIAL' : 'SUCCEEDED'),
    summaryPath: locations?.projectSummaryPath ?? join(outputDir, 'generation-round-summary.json'),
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
    const locations = locateProjectFiles({
      projectDir: project.projectDir,
      shortName: project.shortName,
      roundId,
      baselineFile: project.baselineFile,
    });
    const goalText = buildGoalText({
      shortName: project.shortName,
      roundId,
      projectId: project.projectId,
      workspaceDir: locations.workspaceDir,
      protocolDir: locations.protocolDir,
      alsDir: locations.alsDir,
      crfDir: locations.crfDir,
      baselineDir: locations.baselineDir,
      generatedPath: locations.generatedPath,
    });
    for (const line of dryRunLines({ project, roundId, appVersion, timeoutMin: ctx.timeoutMin, locations, goalText })) log(line);
    return { dryRun: true, project: project.dir, title, goalText, appVersion, ...locations };
  }
  return runRealProject({ ctx, project, title, log });
}

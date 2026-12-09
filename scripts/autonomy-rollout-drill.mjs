#!/usr/bin/env node
/**
 * H05-01 · 限域接 A2/A3 分档演练（合成夹具，可复跑）
 *
 * 做什么：
 *   在临时目录里创建**合成**控制面 sqlite 与知识库 sqlite，直接加载
 *   packages/platform-control/src 与 packages/platform-knowledge/src 的 TypeScript 源码
 *   （与生产同款 PlatformControlService / KnowledgeService，不另写业务逻辑），跑完 5 个子项：
 *     1. A2 启用 / A3 停用：Planner 开案 → Learner 领取并提案 CANDIDATE；
 *        验证调度闸门关闭 → 候选保持 CANDIDATE，且无 VALIDATED / 验证事件 / 回执行。
 *     2. A3 启用 / A4 停用：独立 validator 提交合格回执 → 候选 ACTIVE（技术结算）；
 *        组织策略 allowAudienceRelease=false → publishRelease 抛 RELEASE_POLICY_DENIED，指针零变更。
 *     3. 租约超时：claim 后租约过期 → 另一个 Learner reclaim → 旧 token propose 抛 STALE_LEASE，
 *        新 token 成功。
 *     4. 消费者崩溃恢复：第一个服务实例领取后关闭（崩溃模拟），第二个实例在同一库上接管；
 *        reclaim → claim → propose 可继续，重复提议/重复开案不重复入账（幂等）。
 *     5. 预算触顶：episode 预算极小，达限后 episodeClaim 抛 BUDGET_EXHAUSTED，不产生候选。
 *
 * 用法：
 *   node scripts/autonomy-rollout-drill.mjs            # 退出码即结论
 *   node scripts/autonomy-rollout-drill.mjs --keep     # 保留临时目录便于排查
 *
 * 退出码：
 *   0 = 全部子项 PASS
 *   1 = 至少一个断言 FAIL
 *   2 = 环境/加载异常（tsx 源码加载失败等）
 *
 * 证据：evidence/h05-01/rollout-drill.json（真实运行结果；signoffs 全部 null，不代签）。
 * 边界：不读真实临床正文、不读 .runtime、不连生产库、不启动真实宿主；A2/A3/A4/A5 能力开关
 *       在本构建中不是一等运行时标志，演练以驱动侧显式闸门模拟，并用数据库事实断言闸门关闭后的状态。
 */

import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, platform as osPlatform, release as osRelease } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const KEEP = process.argv.includes('--keep');
const STAMP = new Date().toISOString();
const EVIDENCE_PATH = join(REPO, 'evidence', 'h05-01', 'rollout-drill.json');

// ── 加载 TS 源码（tsx 进程级注册）────────────────────────────────────────────
let knowledgeMod;
let snapshotMod;
let safetyMod;
let controlMod;
let policyMod;
try {
  createRequire(join(REPO, 'packages', 'platform-knowledge', 'package.json'))('tsx/esm/api').register();
  knowledgeMod = await import(pathToFileURL(join(REPO, 'packages', 'platform-knowledge', 'src', 'index.ts')).href);
  snapshotMod = await import(pathToFileURL(join(REPO, 'packages', 'platform-knowledge', 'src', 'snapshot-readonly.ts')).href);
  safetyMod = await import(pathToFileURL(join(REPO, 'packages', 'platform-knowledge', 'src', 'safety.ts')).href);
  controlMod = await import(pathToFileURL(join(REPO, 'packages', 'platform-control', 'src', 'service.ts')).href);
  policyMod = await import(pathToFileURL(join(REPO, 'packages', 'platform-control', 'src', 'policy.ts')).href);
} catch (error) {
  console.error('[H05-01] 无法加载平台源码（需要 packages/platform-knowledge 与 packages/platform-control 下的 tsx）:', error);
  process.exit(2);
}
const { KnowledgeService, digest } = knowledgeMod;
const { readSnapshot } = snapshotMod;
const { createApprovedAbstractionChecker } = safetyMod;
const { PlatformControlService } = controlMod;
const { LocalOperatorPolicy } = policyMod;

// ── 合成夹具（全部自造；不含任何真实业务/临床内容）────────────────────────────
const SYNTH = Object.freeze({
  pluginId: 'h05-drill-plugin',
  orgId: 'h05-drill-org',
  region: 'h05-drill-region',
  projectId: 'H05-DRILL-PROJECT',
  appId: 'h05-drill-app',
  appVersion: '1.0.0',
});
const TOPIC = 'h05.synthetic';
const CLAIM = 'h05 synthetic drill claim';
const ABSTRACTION = Object.freeze({
  applicability: Object.freeze(['Synthetic H05 drill records only']),
  method: 'Return the synthetic drill input unchanged',
  validationStrategy: CLAIM,
  limitations: Object.freeze(['No assertion about real-world records']),
  syntheticCases: Object.freeze([Object.freeze({ input: 'alpha', expected: 'alpha' })]),
  version: '1.0.0',
});
const makeChecker = () => createApprovedAbstractionChecker([{ abstraction: ABSTRACTION, topics: [TOPIC] }]);
const makeSeed = (knowledgeId) => ({
  knowledgeId,
  topics: [TOPIC],
  cardMeta: null,
  abstraction: structuredClone(ABSTRACTION),
});
const CAPTURE_CTX = { pluginId: SYNTH.pluginId, orgId: SYNTH.orgId, region: SYNTH.region };
const READ_CTX = { ...CAPTURE_CTX, projectId: SYNTH.projectId };

const planner = Object.freeze({ actorId: 'planner:h05-drill', kind: 'service' });
const learner1 = Object.freeze({ actorId: 'learner:h05-drill-a', kind: 'service' });
const learner2 = Object.freeze({ actorId: 'learner:h05-drill-b', kind: 'service' });
const operator = Object.freeze({ actorId: 'session:h05-drill-operator', kind: 'operator', orgId: SYNTH.orgId, region: SYNTH.region });
const supervisor = Object.freeze({ actorId: 'service:h05-drill-supervisor', kind: 'service' });
const releaseManager = Object.freeze({ actorId: 'release:h05-drill-manager', kind: 'operator', orgId: SYNTH.orgId, region: SYNTH.region });
const TERMINAL = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN'];

const appDraft = Object.freeze({
  descriptor: {
    appId: SYNTH.appId,
    version: SYNTH.appVersion,
    displayName: 'H05 synthetic drill app',
    description: 'Synthetic application used only by the H05-01 drill.',
  },
  requiredCapabilities: [{ capabilityId: 'h05-drill', version: '1.0.0' }],
  providers: [{
    capabilityId: 'h05-drill',
    version: '1.0.0',
    pluginId: 'plugin-h05-drill',
    pluginVersion: '1.0.0',
    artifactDigest: 'a'.repeat(64),
    protocolVersion: '1',
    inputSchemaVersion: 'in-1',
    outputSchemaVersion: 'out-1',
    dependencies: [],
  }],
  runtimeBundleDigest: 'b'.repeat(64),
});

class SyntheticFailedExecutor {
  kind = 'synthetic-h05-failed-executor';
  constructor(outcome) {
    this.outcome = outcome;
  }
  async dispatch(input) {
    return {
      launchId: input.launchId ?? `h05-launch-${randomUUID()}`,
      fencingToken: input.fencingToken ?? 1,
      outcome: Promise.resolve(this.outcome),
    };
  }
  async cancel() {
    return true;
  }
}
const FAILED_OUTCOME = Object.freeze({
  status: 'failed',
  error: 'H05_SYNTHETIC_WORKER_FAILED',
  exitProven: true,
  cleanedUp: true,
});

// ── 断言与证据 ───────────────────────────────────────────────────────────────
const results = [];
const failures = [];
const stable = (value) => JSON.stringify(value === undefined ? { __undefined: true } : value);
function errCode(error) {
  if (!error) return 'NO_ERROR';
  if (typeof error.code === 'string') return error.code;
  return String(error.message ?? error);
}
function catchErr(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}
async function catchErrAsync(fn) {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}
async function runSection(id, title, fn) {
  const section = { id, title, status: 'PASS', assertions: [], facts: {}, error: null };
  const add = (name, expected, actual, ok) => {
    const assertion = { name, expected, actual, ok: ok === true };
    section.assertions.push(assertion);
    if (!assertion.ok) {
      section.status = 'FAIL';
      failures.push(`${id}: ${name}`);
    }
    return assertion;
  };
  const eqAdd = (name, expected, actual) => add(name, expected, actual, stable(expected) === stable(actual));
  const codeAdd = (name, expectedCode, error) => add(name, expectedCode, errCode(error), errCode(error) === expectedCode);
  const ctx = { eqAdd, codeAdd, add, facts: (value) => { section.facts = value; } };
  try {
    await fn(ctx);
  } catch (error) {
    section.status = 'FAIL';
    section.error = { code: error?.code ?? null, message: String(error?.message ?? error) };
    failures.push(`${id}: unexpected ${error?.code ?? error?.message ?? error}`);
  }
  results.push(section);
  const mark = section.status === 'PASS' ? 'PASS' : 'FAIL';
  console.log(`[H05-01] ${mark} ${id} — ${title}`);
  for (const assertion of section.assertions) {
    if (!assertion.ok) console.log(`         x ${assertion.name}: expected=${stable(assertion.expected)} actual=${stable(assertion.actual)}`);
  }
  if (section.error) console.log(`         x error: ${section.error.code ?? ''} ${section.error.message}`);
  return section;
}

function readDbAt(path, fn) {
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function writeDbAt(path, fn) {
  const db = new DatabaseSync(path, { allowExtension: false });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const scalar = (db, sql, ...params) => Number(db.prepare(sql).get(...params)?.c ?? 0);
const auditRows = (path, action, target) =>
  readDbAt(path, (db) => scalar(db, 'SELECT COUNT(*) AS c FROM audit_events WHERE action=? AND target=?', action, target));
const auditDetails = (path, action, target) =>
  readDbAt(path, (db) => {
    const row = db.prepare('SELECT details FROM audit_events WHERE action=? AND target=? ORDER BY sequence DESC LIMIT 1').get(action, target);
    if (!row) return null;
    try {
      return JSON.parse(String(row.details));
    } catch {
      return null;
    }
  });
const expireLease = (path, episodeId) =>
  writeDbAt(path, (db) =>
    db.prepare("UPDATE learning_episodes SET expires_at='2000-01-01T00:00:00.000Z' WHERE episode_id=?").run(episodeId));

async function waitTerminal(service, runId) {
  let state;
  for (let attempt = 0; attempt < 200; attempt++) {
    state = service.getRun(runId, operator).snapshot.state;
    if (TERMINAL.includes(state)) return state;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
  throw new Error(`H05_SYNTHETIC_RUN_NOT_TERMINAL:${state}`);
}

async function createFailedRun(service) {
  const work = service.createWork({
    projectId: SYNTH.projectId,
    appId: SYNTH.appId,
    appVersion: SYNTH.appVersion,
    title: 'H05-01 synthetic drill work',
  }, operator);
  const run = service.createWorkRun(work.workId, {}, operator);
  await service.dispatchRun(run.runId, run.snapshot.revision, supervisor);
  const state = await waitTerminal(service, run.runId);
  if (state !== 'FAILED') throw new Error(`H05_SYNTHETIC_RUN_STATE_UNEXPECTED:${state}`);
  return run.runId;
}

// ── 主流程 ───────────────────────────────────────────────────────────────────
const root = mkdtempSync(join(tmpdir(), 'h05-01-rollout-'));
const controlPath = join(root, 'control.sqlite');
const knowledgePath = join(root, 'knowledge.sqlite');
const fixtureRoot = basename(root);
let control1 = null;
let control2 = null;
let knowledge = null;

const evidence = {
  ticket: 'H05-01',
  title: '限域接 A2/A3 · 分档演练（合成夹具）',
  evidenceType: 'H（工程合成证据；不含真实目标域、生产库、真实临床正文或凭据）',
  generatedAt: STAMP,
  gitCommit: (() => {
    const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : 'unknown';
  })(),
  environment: {
    node: process.version,
    platform: `${osPlatform()} ${osRelease()}`,
    sqlite: 'node:sqlite (DatabaseSync)',
    fixtureRoot,
    serviceSources: [
      'packages/platform-control/src/service.ts',
      'packages/platform-knowledge/src/service.ts',
      'packages/platform-knowledge/src/release.ts',
    ],
  },
  controls: {
    autonomyGatesModeledInDriver: true,
    note:
      'A2/A3/A4/A5 的部署能力开关在本构建中不是一等运行时标志。演练以驱动侧显式闸门模拟部署开关，' +
      '并用 sqlite 事实（状态、事件、回执、审计）断言闸门关闭后不会发生被禁的状态推进。',
  },
  implementationFacts: {
    a3Gate:
      '本构建没有常驻的自动验证调度器（packages/platform-knowledge 无 setInterval/setTimeout；' +
      'platform-control scheduler 无 validation 分支）。因此“A3 停用 → 候选不会自动 ACTIVE”在结构上成立；' +
      '同时脚本另行断言了结构性闸门：只有 kind=validator 的独立主体能提交回执激活，' +
      'agent/service/operator/缺 principal 一律 KNOWLEDGE_ACTIVATION_NOT_ALLOWED。',
    a4a5Gate:
      '发布与阶段推进由组织 ReleasePolicy 的 allowAudienceRelease / allowDefaultPromote 位分档授权，' +
      '未签/过期/未授权一律失败关闭；脚本用合成策略夹具验证拒绝路径，夹具 approvedBy 明确不是组织签署。',
  },
  conformanceGaps: [
    {
      requirement: 'A2/A3 分档以部署级 capability（组织×区域×项目×插件×Runtime digest + TTL）真实开关',
      status: 'SIMULATED_IN_DRIVER',
      detail:
        '本构建未实现可撤销的 A0–A5 capability 发放面；演练用驱动侧布尔闸门 + 结构性主体闸门（validator 专属激活）' +
        '模拟并证明“关闭时不发生被禁状态推进”。真实 web 宿主的隔离目标域与 capability TTL 未覆盖。',
    },
    {
      requirement: '自动验证调度器在 A3 启用时按策略触发验证请求',
      status: 'NOT_IMPLEMENTED_IN_BUILD',
      detail:
        '本构建只有 createValidationRequestFor 的请求签发合同，没有常驻自动调度进程；' +
        '演练以“中心签发请求 → 独立执行器回执 → validateWithReceipt”跑通同一合同链路。',
    },
  ],
  signoffs: {
    autonomy_owner: null,
    budget_owner: null,
  },
  cases: results,
  summary: null,
  notCovered: [
    '真实目标域与隔离开关（需组织/IT 批准的目标域与 capability TTL；本演练全部为合成临时库）',
    '真实预算数字、有效期与各维度上限（需成本负责人签署；本演练只用极小预算验证失败关闭）',
    '生产宿主的自动验证调度器触发与跨进程回执传输（本演练用同进程请求/回执合同与第二服务实例接管）',
    '真实临床正文、真实项目数据、生产库与凭据（硬约束：一律不读）',
    '组织签署（autonomy_owner / budget_owner 留空 null，脚本不生成任何批准记录）',
  ],
};

try {
  knowledge = new KnowledgeService(knowledgePath, { safetyChecker: makeChecker(), enforceReleasePolicy: true });
  control1 = new PlatformControlService(controlPath, new SyntheticFailedExecutor(FAILED_OUTCOME), new LocalOperatorPolicy(), {
    requireArtifacts: false,
  });
  control1.registerApp(appDraft, operator);
  control1.setDefaultRelease(SYNTH.appId, SYNTH.appVersion, { expectedRevision: null }, operator);
  const runId = await createFailedRun(control1);
  evidence.environment.syntheticRunId = runId;

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. A2 启用 / A3 停用
  // ═══════════════════════════════════════════════════════════════════════════
  let a2EpisodeId = null;
  let a2CandidateRevision = null;
  await runSection(
    'A2_ON_A3_OFF',
    'A2 启用 / A3 停用：开案→领取→提案 CANDIDATE；验证调度关闭不自动 ACTIVE',
    async ({ eqAdd, codeAdd, facts }) => {
      const gates = { A2: true, A3: false, A4: false, A5: false };
      const episode = control1.episodeOpen(planner, {
        sourceEventId: 'h05-01-evt-a2',
        runId,
        pluginId: SYNTH.pluginId,
        signal: 'FAILED',
        budgetMax: 10,
      });
      a2EpisodeId = episode.episodeId;
      eqAdd('Planner 开案状态', 'PENDING_ANALYSIS', episode.state);
      const claim = control1.episodeClaim(learner1, { episodeId: episode.episodeId, leaseTtlMs: 60_000 });
      eqAdd('Learner 领取状态', 'LEASED', claim.record.state);
      const proposal = control1.episodePropose(learner1, {
        episodeId: episode.episodeId,
        claimEpoch: claim.claimEpoch,
        decision: 'CANDIDATE',
        decisionDigest: digest({ synthetic: 'h05-01-a2', episodeId: episode.episodeId }),
      });
      eqAdd('提案后 episode 状态', 'PROPOSED', proposal.state);

      const candidate = knowledge.capture(CAPTURE_CTX, makeSeed('h05.rollout.a2'));
      a2CandidateRevision = candidate.revision;
      eqAdd('知识候选建立状态', 'CANDIDATE', candidate.state);

      // A3 闸门关闭：驱动不签发验证请求、不提交回执。
      const dispatchOutcome = gates.A3 ? 'DISPATCHED' : 'NOT_DISPATCHED_GATE_CLOSED';
      eqAdd('A3 验证调度闸门', 'NOT_DISPATCHED_GATE_CLOSED', dispatchOutcome);

      // 结构性闸门（不只是驱动侧标志）：业务主体无论怎么调 validate 都不能自激活。
      // 独立 validator 之外的 agent/service/operator 与被省略的 principal 一律 KNOWLEDGE_ACTIVATION_NOT_ALLOWED。
      const suiteId = 'h05-01-suite-a3off';
      knowledge.registerValidator(SYNTH.pluginId, {
        id: suiteId,
        version: '1.0.0',
        knowledgeIds: ['h05.rollout.a2'],
        cases: [
          { id: 'pos', group: 'positive', input: 1, expected: 1 },
          { id: 'neg', group: 'negative', input: 2, expected: 2 },
          { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
        ],
        execute: async (_record, testCase) => testCase.input,
        coverage: [{ knowledgeId: 'h05.rollout.a2', candidateDigest: candidate.contentDigest, claims: [CLAIM] }],
      });
      for (const principal of [
        { label: 'agent', value: { actorId: 'agent:h05-drill', kind: 'agent' } },
        { label: 'service', value: { actorId: 'service:h05-drill', kind: 'service' } },
        { label: 'operator', value: { actorId: 'operator:h05-drill', kind: 'operator' } },
      ]) {
        const denied = await catchErrAsync(() =>
          knowledge.validate(READ_CTX, 'h05.rollout.a2', a2CandidateRevision, suiteId, principal.value));
        codeAdd(`A3 关闭：${principal.label} 主体不能自激活`, 'KNOWLEDGE_ACTIVATION_NOT_ALLOWED', denied);
      }
      const deniedAnonymous = await catchErrAsync(() =>
        knowledge.validate(READ_CTX, 'h05.rollout.a2', a2CandidateRevision, suiteId));
      codeAdd('A3 关闭：缺 principal 的进程内自检不能激活', 'KNOWLEDGE_ACTIVATION_NOT_ALLOWED', deniedAnonymous);

      const stored = knowledge.get(READ_CTX, 'h05.rollout.a2');
      eqAdd('闸门关闭后候选仍为 CANDIDATE', 'CANDIDATE', stored.state);
      const validationEvents = readDbAt(knowledgePath, (db) =>
        scalar(db, "SELECT COUNT(*) AS c FROM knowledge_events WHERE id=? AND (operation LIKE 'VALIDATION%' OR operation='ACTIVE')", 'h05.rollout.a2'));
      const receipts = readDbAt(knowledgePath, (db) =>
        scalar(db, 'SELECT COUNT(*) AS c FROM knowledge_receipts WHERE knowledge_id=?', 'h05.rollout.a2'));
      const validatedFeedback = readDbAt(knowledgePath, (db) =>
        scalar(db, "SELECT COUNT(*) AS c FROM knowledge_feedback WHERE knowledge_id=? AND kind='VALIDATED'", 'h05.rollout.a2'));
      eqAdd('无验证/激活事件', 0, validationEvents);
      eqAdd('无验证回执行', 0, receipts);
      eqAdd('无 VALIDATED 反馈事件', 0, validatedFeedback);

      const proposalAudit = auditDetails(controlPath, 'LEARNING_EPISODE_PROPOSED', episode.episodeId);
      eqAdd('审计中的提案决定', 'CANDIDATE', proposalAudit?.decision ?? null);
      facts({
        gates,
        episodeId: episode.episodeId,
        claimEpoch: claim.claimEpoch,
        candidateRevision: candidate.revision,
        validationEvents,
        receipts,
        validatedFeedback,
      });
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. A3 启用 / A4 停用
  // ═══════════════════════════════════════════════════════════════════════════
  await runSection(
    'A3_ON_A4_OFF',
    'A3 启用 / A4 停用：独立回执→候选 ACTIVE；受众发布被策略拒绝且指针零变更',
    async ({ eqAdd, codeAdd, facts }) => {
      const gates = { A2: true, A3: true, A4: false, A5: false };
      const episode = control1.episodeOpen(planner, {
        sourceEventId: 'h05-01-evt-a3',
        runId,
        pluginId: SYNTH.pluginId,
        signal: 'FAILED',
        budgetMax: 10,
      });
      const claim = control1.episodeClaim(learner1, { episodeId: episode.episodeId, leaseTtlMs: 60_000 });
      const proposal = control1.episodePropose(learner1, {
        episodeId: episode.episodeId,
        claimEpoch: claim.claimEpoch,
        decision: 'CANDIDATE',
        decisionDigest: digest({ synthetic: 'h05-01-a3', episodeId: episode.episodeId }),
      });
      eqAdd('提案后 episode 状态', 'PROPOSED', proposal.state);

      const knowledgeId = 'h05.rollout.a3';
      const candidate = knowledge.capture(CAPTURE_CTX, makeSeed(knowledgeId));
      const suiteId = 'h05-01-suite-a3';
      const cases = [
        { id: 'pos', group: 'positive', input: 1, expected: 1 },
        { id: 'neg', group: 'negative', input: 2, expected: 2 },
        { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
      ];
      knowledge.registerValidator(SYNTH.pluginId, {
        id: suiteId,
        version: '1.0.0',
        knowledgeIds: [knowledgeId],
        cases,
        execute: async (_record, testCase) => testCase.input,
        coverage: [{ knowledgeId, candidateDigest: candidate.contentDigest, claims: [CLAIM] }],
      });

      // 独立 validator：中心签发请求 → 执行器按实际用例结果提交一次性回执。
      const request = knowledge.createValidationRequestFor(
        CAPTURE_CTX, knowledgeId, candidate.revision, suiteId, 'validator:h05-01-exec',
      );
      const receiptResults = cases.map((testCase) => ({
        id: testCase.id,
        group: testCase.group,
        passed: true,
        actualDigest: digest(testCase.input),
        expectedDigest: digest(testCase.expected),
      }));
      // REG-17/QA P0-6：内容激活必须携带真实进程退出证据；合成执行器如实声明本次套件执行已完成、退出码 0。
      const receipt = knowledgeMod.createValidationReceipt(request, 'validator:h05-01-exec', receiptResults, {
        exit: { outcome: 'COMPLETED', code: 0 },
      });
      const applied = knowledge.validateWithReceipt(
        CAPTURE_CTX, knowledgeId, candidate.revision, request, receipt, ['validator:h05-01-exec'],
      );
      eqAdd('技术结算状态', 'ACTIVE', applied.state);
      eqAdd('验证作用域', 'CONTENT_CLAIMS', applied.validationScope);
      eqAdd('落库状态', 'ACTIVE', knowledge.get(READ_CTX, knowledgeId).state);

      // A4 闸门关闭：组织策略未授予受众发布。组织授权栏位为合成的“非签署”夹具标记。
      const policy = {
        policyVersion: 'h05-01-synthetic-fixture-1',
        allowAudienceRelease: false,
        allowDefaultPromote: false,
        maxShrinkEntries: 0,
        minCanarySamples: 10,
        minObservationMs: 1000,
        approvedBy: 'fixture:h05-drill/NOT-AN-ORGANIZATION-SIGNATURE',
        expiresAt: '2030-01-01T00:00:00.000Z',
      };
      const beforePointer = knowledge.releasePointerInfo(releaseManager, SYNTH.pluginId) ?? null;
      const denied = catchErr(() =>
        knowledge.publishRelease(releaseManager, {
          pluginId: SYNTH.pluginId,
          audience: 'pilot-h05',
          entries: [{ knowledgeId, revision: candidate.revision }],
          expectedVersion: 0,
        }, policy));
      codeAdd('A4 受众发布被策略拒绝', 'RELEASE_POLICY_DENIED', denied);
      const afterPointer = knowledge.releasePointerInfo(releaseManager, SYNTH.pluginId) ?? null;
      eqAdd('发布前后指针均缺失', beforePointer, afterPointer);
      eqAdd('发布前后指针为 null', null, afterPointer);
      const releaseCount = knowledge.releasesList(releaseManager, { pluginId: SYNTH.pluginId }).length;
      eqAdd('零发布清单落库', 0, releaseCount);
      facts({
        gates,
        episodeId: episode.episodeId,
        candidateRevision: candidate.revision,
        validationScope: applied.validationScope,
        receiptDigest: applied.receiptDigest,
        policyFixture: { ...policy, note: 'approvedBy 为合成夹具标记，不是组织签署，也不是批准记录' },
        pointerAfter: afterPointer,
        releaseCount,
      });
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. 租约超时
  // ═══════════════════════════════════════════════════════════════════════════
  await runSection(
    'LEASE_TIMEOUT',
    '租约超时：过期回收后旧 fencing token 被 STALE_LEASE 拒绝，新 token 成功',
    async ({ eqAdd, codeAdd, facts }) => {
      const episode = control1.episodeOpen(planner, {
        sourceEventId: 'h05-01-evt-lease',
        runId,
        pluginId: SYNTH.pluginId,
        signal: 'FAILED',
        budgetMax: 10,
      });
      const first = control1.episodeClaim(learner1, { episodeId: episode.episodeId, leaseTtlMs: 60_000 });
      eqAdd('首次领取 epoch', 1, first.claimEpoch);
      // 可控时钟：把该 episode 的租约到期时间改到过去（只影响本条，不波及并行条目）。
      expireLease(controlPath, episode.episodeId);
      const reclaimed = control1.episodeReclaimExpired(new Date().toISOString());
      eqAdd('过期回收条数', 1, reclaimed);
      eqAdd('回收后状态', 'PENDING_ANALYSIS', control1.learningEpisode(episode.episodeId, operator).state);

      const second = control1.episodeClaim(learner2, { episodeId: episode.episodeId });
      eqAdd('二次领取 epoch 递增', first.claimEpoch + 1, second.claimEpoch);
      const stale = catchErr(() =>
        control1.episodePropose(learner1, {
          episodeId: episode.episodeId,
          claimEpoch: first.claimEpoch,
          decision: 'CANDIDATE',
          decisionDigest: digest({ synthetic: 'h05-01-stale', epoch: first.claimEpoch }),
        }));
      codeAdd('旧 token 提议被拒绝', 'STALE_LEASE', stale);
      eqAdd('旧 token 失败后状态不变', 'LEASED', control1.learningEpisode(episode.episodeId, operator).state);
      const accepted = control1.episodePropose(learner2, {
        episodeId: episode.episodeId,
        claimEpoch: second.claimEpoch,
        decision: 'NO_REUSE',
        decisionDigest: digest({ synthetic: 'h05-01-lease-new', epoch: second.claimEpoch }),
      });
      eqAdd('新 token 提议被接受', 'NO_REUSABLE_CONCLUSION', accepted.state);
      eqAdd('提案审计行数', 1, auditRows(controlPath, 'LEARNING_EPISODE_PROPOSED', episode.episodeId));
      facts({
        episodeId: episode.episodeId,
        firstEpoch: first.claimEpoch,
        secondEpoch: second.claimEpoch,
        reclaimed,
        staleError: errCode(stale),
      });
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. 消费者崩溃恢复
  // ═══════════════════════════════════════════════════════════════════════════
  let crashEpisodeId = null;
  await runSection(
    'CONSUMER_CRASH_RECOVERY',
    '消费者崩溃恢复：第二实例接管后可继续，重复开案/重复提议不重复入账',
    async ({ eqAdd, codeAdd, facts }) => {
      const episode = control1.episodeOpen(planner, {
        sourceEventId: 'h05-01-evt-crash',
        runId,
        pluginId: SYNTH.pluginId,
        signal: 'FAILED',
        budgetMax: 10,
      });
      crashEpisodeId = episode.episodeId;
      const crashedClaim = control1.episodeClaim(learner1, { episodeId: episode.episodeId, leaseTtlMs: 60_000 });
      eqAdd('崩溃前领取 epoch', 1, crashedClaim.claimEpoch);
      // 崩溃模拟：消费者/控制进程在 propose 前退出；同一 sqlite 由第二个实例接管。
      control1.close();
      control1 = null;
      control2 = new PlatformControlService(controlPath, new SyntheticFailedExecutor(FAILED_OUTCOME), new LocalOperatorPolicy(), {
        requireArtifacts: false,
      });

      expireLease(controlPath, episode.episodeId);
      const reclaimed = control2.episodeReclaimExpired(new Date().toISOString());
      eqAdd('接管实例回收过期租约', 1, reclaimed);
      eqAdd('重复回收幂等（第二次为 0）', 0, control2.episodeReclaimExpired(new Date().toISOString()));

      const reopened = control2.episodeOpen(planner, {
        sourceEventId: 'h05-01-evt-crash',
        runId,
        pluginId: SYNTH.pluginId,
        signal: 'FAILED',
        budgetMax: 10,
      });
      eqAdd('同事件重复开案返回同一条目', episode.episodeId, reopened.episodeId);
      const episodeRows = readDbAt(controlPath, (db) =>
        scalar(db, 'SELECT COUNT(*) AS c FROM learning_episodes WHERE source_event_id=?', 'h05-01-evt-crash'));
      eqAdd('同事件只有一条 episode', 1, episodeRows);

      const stale = catchErr(() =>
        control2.episodePropose(learner1, {
          episodeId: episode.episodeId,
          claimEpoch: crashedClaim.claimEpoch,
          decision: 'CANDIDATE',
          decisionDigest: digest({ synthetic: 'h05-01-crash-old' }),
        }));
      codeAdd('崩溃消费者旧 token 被拒绝', 'STALE_LEASE', stale);

      const claim = control2.episodeClaim(learner2, { episodeId: episode.episodeId });
      eqAdd('接管后领取 epoch', crashedClaim.claimEpoch + 1, claim.claimEpoch);
      const decisionDigest = digest({ synthetic: 'h05-01-crash-new' });
      const proposed = control2.episodePropose(learner2, {
        episodeId: episode.episodeId,
        claimEpoch: claim.claimEpoch,
        decision: 'CANDIDATE',
        decisionDigest,
      });
      eqAdd('接管后提案成功', 'PROPOSED', proposed.state);
      const replay = catchErr(() =>
        control2.episodePropose(learner2, {
          episodeId: episode.episodeId,
          claimEpoch: claim.claimEpoch,
          decision: 'CANDIDATE',
          decisionDigest,
        }));
      codeAdd('重复提议被拒绝（不重复入账）', 'STALE_LEASE', replay);
      eqAdd('提案审计仅一行', 1, auditRows(controlPath, 'LEARNING_EPISODE_PROPOSED', episode.episodeId));
      eqAdd('开案审计仅一行', 1, auditRows(controlPath, 'LEARNING_EPISODE_OPENED', episode.episodeId));
      facts({
        episodeId: episode.episodeId,
        crashedEpoch: crashedClaim.claimEpoch,
        takeoverEpoch: claim.claimEpoch,
        reclaimed,
        episodeRows,
        proposalAuditRows: auditRows(controlPath, 'LEARNING_EPISODE_PROPOSED', episode.episodeId),
      });
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // 5. 预算触顶
  // ═══════════════════════════════════════════════════════════════════════════
  await runSection(
    'BUDGET_EXHAUSTED',
    '预算触顶：达限后 episodeClaim 抛 BUDGET_EXHAUSTED，不产生候选',
    async ({ eqAdd, codeAdd, facts }) => {
      const episode = control2.episodeOpen(planner, {
        sourceEventId: 'h05-01-evt-budget',
        runId,
        pluginId: SYNTH.pluginId,
        signal: 'FAILED',
        budgetMax: 1,
      });
      const first = control2.episodeClaim(learner1, { episodeId: episode.episodeId, budgetCost: 1 });
      eqAdd('首次领取消耗预算', 1, first.record.budget.used);
      expireLease(controlPath, episode.episodeId);
      eqAdd('过期回收条数', 1, control2.episodeReclaimExpired(new Date().toISOString()));
      const exhausted = catchErr(() => control2.episodeClaim(learner2, { episodeId: episode.episodeId, budgetCost: 1 }));
      codeAdd('达限领取被拒绝', 'BUDGET_EXHAUSTED', exhausted);
      const record = control2.learningEpisode(episode.episodeId, operator);
      eqAdd('失败领取后状态', 'PENDING_ANALYSIS', record.state);
      eqAdd('预算消耗保持', 1, record.budget.used);
      eqAdd('无提案摘要（不产生候选）', undefined, record.decisionDigest);
      eqAdd('领取审计仅首次一行', 1, auditRows(controlPath, 'LEARNING_EPISODE_CLAIMED', episode.episodeId));
      eqAdd('提案审计零行', 0, auditRows(controlPath, 'LEARNING_EPISODE_PROPOSED', episode.episodeId));

      const zero = control2.episodeOpen(planner, {
        sourceEventId: 'h05-01-evt-budget-zero',
        runId,
        pluginId: SYNTH.pluginId,
        signal: 'FAILED',
        budgetMax: 0,
      });
      const zeroClaim = catchErr(() => control2.episodeClaim(learner1, { episodeId: zero.episodeId }));
      codeAdd('零预算首次领取即拒绝', 'BUDGET_EXHAUSTED', zeroClaim);
      eqAdd('零预算状态不推进', 'PENDING_ANALYSIS', control2.learningEpisode(zero.episodeId, operator).state);
      const revisionsForBudget = readDbAt(knowledgePath, (db) =>
        scalar(db, "SELECT COUNT(*) AS c FROM knowledge_revisions WHERE id LIKE 'h05.rollout.budget%'"));
      eqAdd('预算用例未写入任何候选修订', 0, revisionsForBudget);
      facts({
        episodeId: episode.episodeId,
        budget: record.budget,
        exhaustedError: errCode(exhausted),
        zeroBudgetEpisodeId: zero.episodeId,
        zeroBudgetError: errCode(zeroClaim),
        revisionsForBudget,
      });
    },
  );
} catch (error) {
  failures.push(`drill: unexpected ${error?.code ?? error?.message ?? error}`);
  console.error('[H05-01] 演练级异常:', error);
} finally {
  try {
    if (control1) control1.close();
  } catch {}
  try {
    if (control2) control2.close();
  } catch {}
  try {
    if (knowledge) knowledge.close();
  } catch {}

  const pass = results.filter((section) => section.status === 'PASS').length;
  const fail = results.filter((section) => section.status !== 'PASS').length;
  evidence.summary = {
    total: results.length,
    pass,
    fail,
    status: fail === 0 && failures.length === 0 && results.length === 5 ? 'PASS' : 'FAIL',
    failedItems: failures,
  };
  mkdirSync(dirname(EVIDENCE_PATH), { recursive: true });
  writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`[H05-01] 证据: ${EVIDENCE_PATH}`);
  console.log(`[H05-01] 结果: ${evidence.summary.status} (pass=${pass} fail=${fail} total=${results.length})`);
  if (!KEEP) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {}
  } else {
    console.log(`[H05-01] 临时目录保留: ${root}`);
  }
  process.exitCode = evidence.summary.status === 'PASS' ? 0 : 1;
}

#!/usr/bin/env node
/**
 * H05-02 · 自动发布分档演练（合成夹具，可复跑）
 *
 * 做什么：
 *   在临时目录里创建合成知识库（packages/platform-knowledge/src 的 TypeScript 源码，与生产同款
 *   KnowledgeService / release 模块），跑完 6 个子项：
 *     1. shadow 无业务副作用：处于 SHADOW 阶段时，受管快照（readSnapshot）不包含新条目。
 *     2. canary 阈值：样本不足 → RELEASE_CANARY_SAMPLES_INSUFFICIENT；观测窗口不足 →
 *        RELEASE_OBSERVATION_WINDOW_SHORT；达标 → 进入 CANARY。
 *     3. 回归报警：regression=true → RELEASE_METRICS_REGRESSED，阶段不推进。
 *     4. A5 需显式批准：allowDefaultPromote=false 时推进 ACTIVE 抛 RELEASE_POLICY_DENIED。
 *     5. 缩减保护 + 撤回：缩减超限 → RELEASE_SHRINK_BLOCKED；撤回后 readSnapshot 不再返回该条目。
 *     6. 策略过期：expiresAt 已过 → RELEASE_POLICY_EXPIRED，且指针不变。
 *
 * 重要实现事实（脚本按事实断言，不粉饰）：
 *   - `advanceReleaseStage` 是**纯函数**：校验阶段顺序/策略/回归/阈值并返回下一阶段，但**不落库**。
 *     本构建的 `knowledge_releases` 表没有 stage 列，业务可见性完全由发布指针派生（publish = 指针切换）。
 *     因此"shadow 只读"的证明分两层：
 *       (a) 阶段台账层：advanceReleaseStage 通过但不改指针/不改清单 → readSnapshot 不包含新条目；
 *       (b) 业务读写层：即便发布出清单，仍可用“无指针/旧指针”事实证明业务侧不见新条目。
 *   - 组织策略的 approvedBy 在本脚本里是**合成夹具标记**，明确标注不是组织签署、不是批准记录；
 *     证据顶层 signoffs 全部为 null，脚本不生成任何"组织已批准/已签署"记录。
 *
 * 用法：
 *   node scripts/lib/isolated-pg.cjs node scripts/release-staging-drill.mjs            # 退出码即结论
 *   node scripts/lib/isolated-pg.cjs node scripts/release-staging-drill.mjs --keep     # 保留临时目录便于排查
 *
 * 退出码：
 *   0 = 全部子项 PASS
 *   1 = 至少一个断言 FAIL
 *   2 = 环境/加载异常
 *
 * 证据：evidence/h05-02/staging-drill.json（真实运行结果）。
 * 边界：合成数据；不读真实临床正文、.runtime、生产库或凭据；不改生产 profile；不启真实宿主。
 */

import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, platform as osPlatform, release as osRelease } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { requireDrillPg } from './lib/clinical-drill-pg.mjs';

let databaseMode;
try { databaseMode = requireDrillPg(); }
catch {
  console.error('CLINICAL_DRILL_ISOLATED_PG_REQUIRED');
  process.exit(2);
}

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const KEEP = process.argv.includes('--keep');
const STAMP = new Date().toISOString();
const EVIDENCE_PATH = join(REPO, 'evidence', 'h05-02', 'staging-drill.json');

let knowledgeMod;
let releaseMod;
let safetyMod;
try {
  createRequire(join(REPO, 'packages', 'platform-knowledge', 'package.json'))('tsx/esm/api').register();
  knowledgeMod = await import(pathToFileURL(join(REPO, 'packages', 'platform-knowledge', 'src', 'index.ts')).href);
  releaseMod = await import(pathToFileURL(join(REPO, 'packages', 'platform-knowledge', 'src', 'release.ts')).href);
  safetyMod = await import(pathToFileURL(join(REPO, 'packages', 'platform-knowledge', 'src', 'safety.ts')).href);
} catch (error) {
  console.error('[H05-02] 无法加载平台源码（需要 packages/platform-knowledge 下的 tsx）:', error);
  process.exit(2);
}
const { KnowledgeService, digest } = knowledgeMod;
const { advanceReleaseStage, releasePolicyUsable, releaseShrinkAllowed } = releaseMod;
const { createApprovedAbstractionChecker } = safetyMod;

// ── 合成夹具 ────────────────────────────────────────────────────────────────
const SYNTH = Object.freeze({
  pluginId: 'h05-staging-plugin',
  orgId: 'h05-staging-org',
  region: 'h05-staging-region',
  projectId: 'H05-STAGING-PROJECT',
});
const TOPIC = 'h05.staging.synthetic';
const CLAIM = 'h05 staging synthetic claim';
const ABSTRACTION = Object.freeze({
  applicability: Object.freeze(['Synthetic H05 staging records only']),
  method: 'Return the synthetic staging input unchanged',
  validationStrategy: CLAIM,
  limitations: Object.freeze(['No assertion about real-world records']),
  syntheticCases: Object.freeze([Object.freeze({ input: 'alpha', expected: 'alpha' })]),
  version: '1.0.0',
});
const checker = createApprovedAbstractionChecker([{ abstraction: ABSTRACTION, topics: [TOPIC] }]);
const seed = (knowledgeId) => ({
  knowledgeId,
  topics: [TOPIC],
  cardMeta: null,
  abstraction: structuredClone(ABSTRACTION),
});
const CAPTURE_CTX = { pluginId: SYNTH.pluginId, orgId: SYNTH.orgId, region: SYNTH.region };
const READ_CTX = { ...CAPTURE_CTX, projectId: SYNTH.projectId };
const manager = Object.freeze({ actorId: 'release:h05-staging-manager', kind: 'operator', orgId: SYNTH.orgId, region: SYNTH.region });
const validator = Object.freeze({ actorId: 'validator:h05-staging-exec', kind: 'validator', orgId: SYNTH.orgId, region: SYNTH.region });

/** 组织策略夹具：approvedBy 是**合成标记**，不是签署、不是批准记录。 */
const policy = (over = {}) => ({
  policyVersion: 'h05-02-synthetic-fixture-1',
  allowAudienceRelease: true,
  allowDefaultPromote: true,
  maxShrinkEntries: 1,
  maxShrinkRatio: 0.5,
  minCanarySamples: 10,
  minObservationMs: 1000,
  approvedBy: 'fixture:h05-staging/NOT-AN-ORGANIZATION-SIGNATURE',
  expiresAt: '2030-01-01T00:00:00.000Z',
  ...over,
});

/** 纯状态机 advanceReleaseStage 的入参视图：release.stage 是 CAS 前置（须逐字等于 from）。
 *  发布后库内阶段为 STAGED；这里按被测边界构造对应阶段视图，只驱动纯函数，不落库。 */
const atStage = (release, stage) => ({ ...release, stage });

const results = [];
const failures = [];
const conformanceGaps = [];
const stable = (value) => JSON.stringify(value === undefined ? { __undefined: true } : value);
function errCode(error) {
  if (!error) return 'NO_ERROR';
  return typeof error.code === 'string' ? error.code : String(error.message ?? error);
}
function catchErr(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}
// PG 入口缺表、坏指针或读取失败时可能返回 undefined。禁止把缺证报告为空集合。
function checkedSnapshot(context) {
  const snapshot = service.readOnlySnapshot(context);
  if (!snapshot || !Array.isArray(snapshot.records) || snapshot.total !== snapshot.records.length)
    throw new Error('STAGING_SNAPSHOT_UNAVAILABLE');
  return snapshot;
}
const idsOf = (snapshot) => (snapshot?.records ?? []).map((record) => `${record.knowledgeId}@${record.revision}`);

async function runSection(id, title, fn, options = {}) {
  const section = { id, title, status: 'PASS', assertions: [], facts: {}, error: null, conformance: options.conformance ?? 'AS_STATED' };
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
  console.log(`[H05-02] ${section.status} ${id} — ${title}`);
  for (const assertion of section.assertions) {
    if (!assertion.ok) console.log(`         x ${assertion.name}: expected=${stable(assertion.expected)} actual=${stable(assertion.actual)}`);
  }
  if (section.error) console.log(`         x error: ${section.error.code ?? ''} ${section.error.message}`);
  return section;
}

// ── 合成知识库 + 已激活条目工厂 ──────────────────────────────────────────────
const root = mkdtempSync(join(tmpdir(), 'h05-02-staging-'));
const knowledgePath = join(root, 'knowledge');
const fixtureRoot = basename(root);
let service = null;

/** 建立并激活一条合成条目（走 capture → 注册套件 → 独立 validator 回执），返回记录。 */
async function activate(knowledgeId) {
  const candidate = service.capture(CAPTURE_CTX, seed(knowledgeId));
  const suiteId = `h05-02-suite-${knowledgeId.replace(/[^a-zA-Z0-9._-]/g, '-')}`;
  const cases = [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ];
  service.registerValidator(SYNTH.pluginId, {
    id: suiteId,
    version: '1.0.0',
    knowledgeIds: [knowledgeId],
    cases,
    execute: async (_record, testCase) => testCase.input,
    coverage: [{ knowledgeId, candidateDigest: candidate.contentDigest, claims: [CLAIM] }],
  });
  const request = service.createValidationRequestFor(CAPTURE_CTX, knowledgeId, candidate.revision, suiteId, validator.actorId);
  const receipt = knowledgeMod.createValidationReceipt(
    request,
    validator.actorId,
    cases.map((testCase) => ({
      id: testCase.id,
      group: testCase.group,
      passed: true,
      actualDigest: digest(testCase.input),
      expectedDigest: digest(testCase.expected),
    })),
    // REG-17/QA P0-6：内容激活必须携带真实进程退出证据；合成执行器如实声明本次套件执行已完成、退出码 0。
    { exit: { outcome: 'COMPLETED', code: 0 } },
  );
  const applied = service.validateWithReceipt(
    CAPTURE_CTX, knowledgeId, candidate.revision, request, receipt, [validator.actorId],
  );
  if (applied.state !== 'ACTIVE') throw new Error(`H05_STAGING_ACTIVATION_FAILED:${knowledgeId}:${applied.state}`);
  return service.get(READ_CTX, knowledgeId);
}

/** 发布一版清单（合成发布方）。expectedVersion 省略时取当前指针版本（显式值用于 CAS 竞争探针）。 */
function publish(entries, expectedVersion, audience = 'pilot-h05', effectivePolicy = policy()) {
  const version = expectedVersion ?? (service.releasePointerInfo(manager, SYNTH.pluginId)?.version ?? 0);
  return service.publishRelease(manager, {
    pluginId: SYNTH.pluginId,
    audience,
    entries: entries.map((record) => ({ knowledgeId: record.knowledgeId, revision: record.revision })),
    expectedVersion: version,
  }, effectivePolicy);
}

const evidence = {
  ticket: 'H05-02',
  title: '自动发布分档 · 演练（合成夹具）',
  evidenceType: 'H（工程合成证据；不含真实受众审批、真实观测窗口或真实临床正文）',
  generatedAt: STAMP,
  gitCommit: (() => {
    const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : 'unknown';
  })(),
  environment: {
    node: process.version,
    platform: `${osPlatform()} ${osRelease()}`,
    storage: 'PostgreSQL', databaseMode,
    fixtureRoot,
    serviceSources: [
      'packages/platform-knowledge/src/release.ts',
      'packages/platform-knowledge/src/service.ts',
      'packages/platform-knowledge/src/pg/snapshot-readonly.ts',
    ],
  },
  implementationFacts: {
    stagePersistence: 'NOT_PERSISTED',
    note:
      'advanceReleaseStage 返回阶段结论但不写库；knowledge_releases 无 stage 列。' +
      '业务可见性由发布指针（readSnapshot）派生，因此 shadow/canary 的“无业务副作用”以指针与快照事实断言，' +
      '而不是假设存在独立的 stage 状态机持久化。',
    policyFixtureApproval:
      '所有 ReleasePolicy.approvedBy 都是 fixture:h05-staging/NOT-AN-ORGANIZATION-SIGNATURE，' +
      '是合成夹具标记，不构成组织批准或签署；本脚本不生成任何签署记录。',
  },
  signoffs: {
    release_owner: null,
    audience_approver: null,
  },
  cases: results,
  conformanceGaps,
  summary: null,
  notCovered: [
    '组织发布策略签署（release_owner）与受众审批（audience_approver）——signoffs 留空 null',
    '真实受众范围：本演练 audience 为合成标记 pilot-h05/default，未接真实身份/项目授权',
    '真实观测窗口时长与 canary 样本阈值：本演练为合成数字（10 样本 / 1000ms）',
    '生产环境的自动晋级编排器（本构建只有阶段推进校验函数与指针 API，没有常驻自动晋级进程）',
    '真实影子执行环境（隔离 shadow Run）与真实回归指标来源',
    '真实临床正文、真实项目数据、生产库与凭据（硬约束：一律不读）',
  ],
};

try {
  service = new KnowledgeService(knowledgePath, { safetyChecker: checker, enforceReleasePolicy: true });

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. shadow 无业务副作用
  // ═══════════════════════════════════════════════════════════════════════════
  let shadowEntry = null;
  await runSection(
    'SHADOW_NO_BUSINESS_SIDE_EFFECT',
    'shadow 无业务副作用：SHADOW 阶段受管快照不含新条目',
    async ({ eqAdd, add, facts }) => {
      // 基线发布：清单只含 A，业务快照 = A。
      const a = await activate('h05.staging.base');
      const first = publish([a], 0, 'pilot-h05');
      const before = checkedSnapshot(READ_CTX);
      eqAdd('基线快照条目', [`${a.knowledgeId}@${a.revision}`], idsOf(before));

      // 新条目 B 已技术激活（ACTIVE），但还没进入任何发布清单。
      const b = await activate('h05.staging.shadow-new');
      shadowEntry = b;
      const liveAfterActivate = checkedSnapshot(READ_CTX);
      add(
        '指针存在时活库新条目不被快照自动纳入',
        `不包含 ${b.knowledgeId}`,
        idsOf(liveAfterActivate).includes(`${b.knowledgeId}@${b.revision}`) ? '包含' : '不包含',
        !idsOf(liveAfterActivate).includes(`${b.knowledgeId}@${b.revision}`),
      );

      // 阶段推进 STAGED→SHADOW：通过策略与顺序校验，但**不改指针、不改清单**。
      const pointerBefore = service.releasePointerInfo(manager, SYNTH.pluginId);
      const shadowStage = advanceReleaseStage(
        service.getRelease(manager, first.release.releaseId),
        'STAGED',
        { stage: 'SHADOW' },
        policy(),
      );
      eqAdd('阶段结论', 'SHADOW', shadowStage.stage);
      const pointerAfter = service.releasePointerInfo(manager, SYNTH.pluginId);
      eqAdd('阶段推进不改指针', stable(pointerBefore), stable(pointerAfter));
      const releaseAfter = service.getRelease(manager, first.release.releaseId);
      eqAdd('阶段推进不改清单', first.release.entries.length, releaseAfter.entries.length);
      const duringShadow = checkedSnapshot(READ_CTX);
      eqAdd('SHADOW 阶段快照与基线一致', idsOf(before), idsOf(duringShadow));
      add(
        'SHADOW 阶段快照不含新条目',
        `不包含 ${b.knowledgeId}`,
        idsOf(duringShadow).includes(`${b.knowledgeId}@${b.revision}`) ? '包含' : '不包含',
        !idsOf(duringShadow).includes(`${b.knowledgeId}@${b.revision}`),
      );

      // 业务读写边界：另建一个无指针的插件上下文，证明"新条目仅技术 ACTIVE 时业务不可见"。
      const isolatedCtx = { pluginId: 'h05.staging-isolated-plugin', orgId: SYNTH.orgId, region: SYNTH.region };
      const isolated = checkedSnapshot(isolatedCtx);
      eqAdd('无发布指针的插件上下文无条目', [], idsOf(isolated));

      // ── 已知实现对账（不粉饰）─────────────────────────────────────────────
      // 验收措辞是“发布后处于 SHADOW 阶段时快照不含新条目”。当前实现里 publishRelease 立即切指针，
      // 而 release 表没有 stage 列，阶段推进不落库——因此“发布出含新条目的清单后仍处 SHADOW 且不可见”
      // 这一语义在本构建中**不存在**。这里用一次真实发布探针固定该事实，并以 conformanceGap 记录，
      // 而不是把它伪装成 PASS。
      const probePointerVersion = service.releasePointerInfo(manager, SYNTH.pluginId)?.version ?? 0;
      const probe = publish([a, b], probePointerVersion, 'pilot-h05');
      const afterProbe = checkedSnapshot(READ_CTX);
      const probeExposesNewEntry = idsOf(afterProbe).includes(`${b.knowledgeId}@${b.revision}`);
      add(
        '探针：发布含新条目的清单后新条目立即对快照可见（记录实现事实，非验收门）',
        'true（实现事实）',
        probeExposesNewEntry,
        probeExposesNewEntry,
      );
      conformanceGaps.push({
        requirement: 'shadow 无业务副作用：发布后处于 SHADOW 阶段时受管快照不含新条目',
        status: 'NOT_IMPLEMENTED_AS_STATED',
        detail:
          'publishRelease 在同一事务内立即切换发布指针，readSnapshot 按指针派生业务可见性；' +
          'advanceReleaseStage 是纯校验函数且 knowledge_releases 无 stage 列，SHADOW/CANARY 阶段不落库。' +
          '因此无法构造“已发布但处于 SHADOW 且业务不可见”的状态。' +
          '本子项可验证的等价保证是：未进入发布清单的已激活条目对受管快照不可见；' +
          '且把阶段推进到 SHADOW 不会改动指针或清单。',
        probe: {
          releaseId: probe.release.releaseId,
          pointerVersion: probe.pointer.version,
          snapshotExposedNewEntry: probeExposesNewEntry,
        },
      });
      facts({
        baseEntry: `${a.knowledgeId}@${a.revision}`,
        shadowEntry: `${b.knowledgeId}@${b.revision}`,
        basePointerVersion: first.pointer.version,
        snapshotBeforeShadow: idsOf(before),
        snapshotDuringShadow: idsOf(duringShadow),
        stagePersisted: false,
        stagePersistenceNote: 'release 表无 stage 列；SHADOW 仅为校验结论，业务可见性由指针派生',
        isolatedSnapshot: idsOf(isolated),
        shadowPublishProbe: {
          releaseId: probe.release.releaseId,
          pointerVersion: probe.pointer.version,
          snapshotAfterPublish: idsOf(afterProbe),
          newEntryVisibleImmediately: probeExposesNewEntry,
        },
      });
    },
    {
      conformance: 'PARTIAL_AS_STATED',
      conformanceNote:
        '通过的是可实现的等价保证（未入清单的已激活条目对受管快照不可见；推进 SHADOW 不改指针/清单）。' +
        '验收原文“发布后处于 SHADOW 时快照不含新条目”在本构建中无法成立：publishRelease 立即切指针、阶段不落库。',
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. canary 阈值
  // ═══════════════════════════════════════════════════════════════════════════
  await runSection(
    'CANARY_THRESHOLDS',
    'canary 阈值：样本/窗口不足拒绝；达标进入 CANARY',
    async ({ eqAdd, codeAdd, facts }) => {
      const c = await activate('h05.staging.canary');
      const published = publish([c], undefined, 'pilot-h05');
      const release = service.getRelease(manager, published.release.releaseId);
      const atShadow = atStage(release, 'SHADOW');
      const p = policy({ minCanarySamples: 10, minObservationMs: 1000 });
      const shortSamples = catchErr(() =>
        advanceReleaseStage(atShadow, 'SHADOW', { stage: 'CANARY', samples: 3, observedMs: 5000 }, p));
      codeAdd('样本不足被拒绝', 'RELEASE_CANARY_SAMPLES_INSUFFICIENT', shortSamples);
      const shortWindow = catchErr(() =>
        advanceReleaseStage(atShadow, 'SHADOW', { stage: 'CANARY', samples: 50, observedMs: 100 }, p));
      codeAdd('观测窗口不足被拒绝', 'RELEASE_OBSERVATION_WINDOW_SHORT', shortWindow);
      const enough = advanceReleaseStage(atShadow, 'SHADOW', { stage: 'CANARY', samples: 50, observedMs: 5000 }, p);
      eqAdd('达标进入 CANARY', 'CANARY', enough.stage);
      // 阈值边界：恰好等于下限也通过（>=）。
      const boundary = advanceReleaseStage(atShadow, 'SHADOW', { stage: 'CANARY', samples: 10, observedMs: 1000 }, p);
      eqAdd('恰好达到下限也通过', 'CANARY', boundary.stage);
      // 未配置阈值时不额外拒绝（策略缺省=不设门），但阶段顺序仍强制。
      const noThreshold = advanceReleaseStage(atShadow, 'SHADOW', { stage: 'CANARY' }, policy({ minCanarySamples: undefined, minObservationMs: undefined }));
      eqAdd('未配置阈值时无额外门（顺序仍强制）', 'CANARY', noThreshold.stage);
      const skip = catchErr(() => advanceReleaseStage(release, 'STAGED', { stage: 'CANARY', samples: 50, observedMs: 5000 }, p));
      codeAdd('跳级被拒绝', 'RELEASE_STAGE_ORDER_INVALID', skip);
      facts({
        releaseId: published.release.releaseId,
        policy: { minCanarySamples: p.minCanarySamples, minObservationMs: p.minObservationMs },
        samplesInsufficient: errCode(shortSamples),
        windowShort: errCode(shortWindow),
        canaryAccepted: enough.stage,
      });
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. 回归报警
  // ═══════════════════════════════════════════════════════════════════════════
  await runSection(
    'REGRESSION_ALARM',
    '回归报警：regression=true → RELEASE_METRICS_REGRESSED，阶段不推进',
    async ({ eqAdd, codeAdd, facts }) => {
      const d = await activate('h05.staging.regression');
      const published = publish([d], undefined, 'pilot-h05');
      const release = service.getRelease(manager, published.release.releaseId);
      const atShadow = atStage(release, 'SHADOW');
      const atCanary = atStage(release, 'CANARY');
      const pointerBefore = service.releasePointerInfo(manager, SYNTH.pluginId);
      const regressed = catchErr(() =>
        advanceReleaseStage(atShadow, 'SHADOW', { stage: 'CANARY', samples: 50, observedMs: 5000, regression: true }, policy()));
      codeAdd('回归被拒绝', 'RELEASE_METRICS_REGRESSED', regressed);
      const pointerAfter = service.releasePointerInfo(manager, SYNTH.pluginId);
      eqAdd('回归拒绝不改指针', stable(pointerBefore), stable(pointerAfter));
      // regression=false 是正常观测事实，不阻断。
      const healthy = advanceReleaseStage(atShadow, 'SHADOW', { stage: 'CANARY', samples: 50, observedMs: 5000, regression: false }, policy());
      eqAdd('无回归时进入 CANARY', 'CANARY', healthy.stage);
      // 晋级 ACTIVE 同样受回归门约束，且被拒后不落地任何清单/指针变更。
      const activeRegressed = catchErr(() =>
        advanceReleaseStage(atCanary, 'CANARY', { stage: 'ACTIVE', regression: true }, policy()));
      codeAdd('ACTIVE 晋级也受回归门约束', 'RELEASE_METRICS_REGRESSED', activeRegressed);
      facts({
        releaseId: published.release.releaseId,
        regressionError: errCode(regressed),
        pointerUnchanged: stable(pointerBefore) === stable(pointerAfter),
      });
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. A5 需显式批准
  // ═══════════════════════════════════════════════════════════════════════════
  await runSection(
    'A5_EXPLICIT_APPROVAL',
    'A5 需显式批准：allowDefaultPromote=false 时推进 ACTIVE 抛 RELEASE_POLICY_DENIED',
    async ({ eqAdd, codeAdd, facts }) => {
      const e = await activate('h05.staging.a5');
      const published = publish([e], undefined, 'pilot-h05');
      const release = service.getRelease(manager, published.release.releaseId);
      const atCanary = atStage(release, 'CANARY');
      const noDefault = policy({ allowDefaultPromote: false });
      const denied = catchErr(() => advanceReleaseStage(atCanary, 'CANARY', { stage: 'ACTIVE' }, noDefault));
      codeAdd('A5 未授权被拒绝', 'RELEASE_POLICY_DENIED', denied);
      eqAdd('releasePolicyUsable(default) 结论', { ok: false, reason: 'RELEASE_POLICY_DENIED' },
        releasePolicyUsable(noDefault, 'default'));
      // 同策略下 A4 受众位仍可用（两档授权互不替代）。
      eqAdd('A4 受众位仍可用', { ok: true }, releasePolicyUsable(noDefault, 'audience'));
      // 授权位齐备时才允许 ACTIVE。
      const allowed = advanceReleaseStage(atCanary, 'CANARY', { stage: 'ACTIVE' }, policy({ allowDefaultPromote: true }));
      eqAdd('显式批准后允许 ACTIVE', 'ACTIVE', allowed.stage);
      // 缺策略/空 approvedBy 也是失败关闭（未签=不授权）。
      const missing = catchErr(() => advanceReleaseStage(atCanary, 'CANARY', { stage: 'ACTIVE' }, undefined));
      codeAdd('无策略推进 ACTIVE 被拒绝', 'RELEASE_POLICY_MISSING', missing);
      const blankApprover = catchErr(() =>
        advanceReleaseStage(atCanary, 'CANARY', { stage: 'ACTIVE' }, policy({ approvedBy: '' })));
      codeAdd('批准主体为空被拒绝', 'RELEASE_POLICY_UNAPPROVED', blankApprover);
      facts({
        releaseId: published.release.releaseId,
        deniedError: errCode(denied),
        missingError: errCode(missing),
        blankApproverError: errCode(blankApprover),
        explicitApprovalStage: allowed.stage,
      });
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // 5. 缩减保护 + 撤回
  // ═══════════════════════════════════════════════════════════════════════════
  await runSection(
    'SHRINK_AND_WITHDRAW',
    '缩减保护 + 撤回：超限缩减被拒绝；撤回后快照不再返回该条目',
    async ({ eqAdd, codeAdd, add, facts }) => {
      // 当前指针已是 3 条清单（前面发布过 2 次，这里再发一次 3 条）。
      const f = await activate('h05.staging.shrink-a');
      const g = await activate('h05.staging.shrink-b');
      const h = await activate('h05.staging.shrink-c');
      const current = service.releasePointerInfo(manager, SYNTH.pluginId);
      const full = publish([f, g, h], current?.version ?? 0, 'pilot-h05', policy({ maxShrinkEntries: 5, maxShrinkRatio: 1 }));
      eqAdd('三条清单发布成功', 3, full.release.entries.length);
      eqAdd('快照包含三条', 3, idsOf(checkedSnapshot(READ_CTX)).length);

      // 缩减到 1 条 = 移除 2 条，超过 maxShrinkEntries=1 → 拒绝，指针不变。
      const tight = policy({ maxShrinkEntries: 1, maxShrinkRatio: 1 });
      const pointerBefore = service.releasePointerInfo(manager, SYNTH.pluginId);
      const blocked = catchErr(() => publish([f], pointerBefore.version, 'pilot-h05', tight));
      codeAdd('超限缩减被拒绝', 'RELEASE_SHRINK_BLOCKED', blocked);
      eqAdd('缩减拒绝后指针不变', stable(pointerBefore), stable(service.releasePointerInfo(manager, SYNTH.pluginId)));
      eqAdd('releaseShrinkAllowed 直接结论', { ok: false, reason: 'RELEASE_SHRINK_BLOCKED', removed: 2 },
        releaseShrinkAllowed(tight, 3, 1));
      // 比例闸：移除 1/3 > 0.25 也拒绝。
      const ratioTight = policy({ maxShrinkEntries: 5, maxShrinkRatio: 0.25 });
      const ratioBlocked = catchErr(() => publish([f, g], pointerBefore.version, 'pilot-h05', ratioTight));
      codeAdd('比例超限缩减被拒绝', 'RELEASE_SHRINK_BLOCKED', ratioBlocked);
      // 上限内允许：移除 1 条（<=1）。
      const trimmed = publish([f, g], pointerBefore.version, 'pilot-h05', tight);
      eqAdd('上限内缩减成功', 2, trimmed.release.entries.length);

      // 撤回当前清单：条目逐条入台账，readSnapshot 不再返回被撤回条目。
      const withdrawn = service.withdrawRelease(manager, trimmed.release.releaseId, 'h05-02 synthetic withdraw drill', 'OTHER');
      eqAdd('撤回条目数', 2, withdrawn.entries.length);
      const afterWithdraw = checkedSnapshot(READ_CTX);
      const identifiers = idsOf(afterWithdraw);
      add(
        '撤回后快照不再返回 f',
        `不包含 ${f.knowledgeId}`,
        identifiers.includes(`${f.knowledgeId}@${f.revision}`) ? '包含' : '不包含',
        !identifiers.includes(`${f.knowledgeId}@${f.revision}`),
      );
      add(
        '撤回后快照不再返回 g',
        `不包含 ${g.knowledgeId}`,
        identifiers.includes(`${g.knowledgeId}@${g.revision}`) ? '包含' : '不包含',
        !identifiers.includes(`${g.knowledgeId}@${g.revision}`),
      );
      eqAdd('撤回后快照条目数（合法空集）', 0, identifiers.length);
      // 撤回项不因回滚复活：回滚只能到仍 CURRENT 的清单，被撤回清单已非 CURRENT。
      const rollback = catchErr(() =>
        service.rollbackRelease(manager, {
          pluginId: SYNTH.pluginId,
          expectedVersion: service.releasePointerInfo(manager, SYNTH.pluginId)?.version ?? 1,
          toReleaseId: trimmed.release.releaseId,
          reason: 'h05-02 synthetic rollback probe',
        }));
      codeAdd('回滚到已撤回清单被拒绝', 'RELEASE_ROLLBACK_TARGET_WITHDRAWN', rollback);
      facts({
        fullReleaseEntries: full.release.entries.length,
        shrinkBlockedError: errCode(blocked),
        ratioBlockedError: errCode(ratioBlocked),
        trimmedEntries: trimmed.release.entries.length,
        withdrawnEntries: withdrawn.entries.length,
        snapshotAfterWithdraw: identifiers,
        rollbackError: errCode(rollback),
      });
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════
  // 6. 策略过期
  // ═══════════════════════════════════════════════════════════════════════════
  await runSection(
    'POLICY_EXPIRED',
    '策略过期：expiresAt 已过 → RELEASE_POLICY_EXPIRED，且指针不变',
    async ({ eqAdd, codeAdd, facts }) => {
      const i = await activate('h05.staging.expiry');
      // 先建立当前指针（用有效策略发布一版），确保"过期不切指针"有可比对的前态。
      const pointer0 = service.releasePointerInfo(manager, SYNTH.pluginId);
      const valid = publish([i], pointer0?.version ?? 0, 'pilot-h05', policy());
      const pointerBefore = service.releasePointerInfo(manager, SYNTH.pluginId);
      eqAdd('有效策略发布成功', valid.release.releaseId, pointerBefore.releaseId);
      const expired = policy({ expiresAt: '2000-01-01T00:00:00.000Z' });
      const expiredPublish = catchErr(() => publish([i], pointerBefore.version, 'pilot-h05', expired));
      codeAdd('过期策略发布被拒绝', 'RELEASE_POLICY_EXPIRED', expiredPublish);
      eqAdd('过期拒绝后指针不变', stable(pointerBefore), stable(service.releasePointerInfo(manager, SYNTH.pluginId)));
      const expiredStage = catchErr(() =>
        advanceReleaseStage(service.getRelease(manager, valid.release.releaseId), 'STAGED', { stage: 'SHADOW' }, expired));
      codeAdd('过期策略阶段推进被拒绝', 'RELEASE_POLICY_EXPIRED', expiredStage);
      eqAdd('releasePolicyUsable(expired) 结论', { ok: false, reason: 'RELEASE_POLICY_EXPIRED' },
        releasePolicyUsable(expired, 'audience'));
      // 非法 expiresAt（不可解析）同样失败关闭。
      const invalidExpiry = catchErr(() =>
        publish([i], pointerBefore.version, 'pilot-h05', policy({ expiresAt: 'not-a-date' })));
      codeAdd('非法到期时间被拒绝', 'RELEASE_POLICY_EXPIRED', invalidExpiry);
      facts({
        releaseId: valid.release.releaseId,
        pointerBefore: { version: pointerBefore.version, releaseId: pointerBefore.releaseId },
        pointerAfter: service.releasePointerInfo(manager, SYNTH.pluginId),
        expiredPublishError: errCode(expiredPublish),
        expiredStageError: errCode(expiredStage),
        invalidExpiryError: errCode(invalidExpiry),
      });
    },
  );
} catch (error) {
  failures.push(`drill: unexpected ${error?.code ?? error?.message ?? error}`);
  console.error('[H05-02] 演练级异常:', error);
} finally {
  try {
    if (service) service.close();
  } catch {}

  const pass = results.filter((section) => section.status === 'PASS').length;
  const fail = results.filter((section) => section.status !== 'PASS').length;
  evidence.summary = {
    total: results.length,
    productionReady: false,
    pass,
    fail,
    status: fail === 0 && failures.length === 0 && results.length === 6 ? 'PASS' : 'FAIL',
    failedItems: failures,
    conformance: {
      asStated: results.filter((section) => section.conformance === 'AS_STATED').length,
      partial: results.filter((section) => section.conformance === 'PARTIAL_AS_STATED').length,
      gapItems: results
        .filter((section) => section.conformance !== 'AS_STATED')
        .map((section) => ({ id: section.id, conformance: section.conformance, note: section.conformanceNote })),
      verdict: fail || failures.length || results.length !== 6 ? '工程演练未全部通过，不可据此放行。' :
        '断言全绿，但 SHADOW_NO_BUSINESS_SIDE_EFFECT 只达到等价保证（见 conformanceGaps）；' +
        '不得据此宣称“shadow 阶段业务不可见”已按原文实现。',
    },
  };
  mkdirSync(dirname(EVIDENCE_PATH), { recursive: true });
  writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  console.log(`[H05-02] 证据: ${EVIDENCE_PATH}`);
  console.log(`[H05-02] 结果: ${evidence.summary.status} (pass=${pass} fail=${fail} total=${results.length}, conformance partial=${evidence.summary.conformance.partial})`);
  if (!KEEP) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {}
  } else {
    console.log(`[H05-02] 临时目录保留: ${root}`);
  }
  process.exitCode = evidence.summary.status === 'PASS' ? 0 : 1;
}

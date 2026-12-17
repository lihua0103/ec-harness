// dm-participants 知识学习全链回归（PG-only）：个案 → 提案 → 本套件验证（V 回执路径）→ 激活 → 绑定 →
// adoptionGate → usage → 撤回/跨 org；自动验证任务 drain 链（V-01 签发 → 本套件固定用例 →
// V-02 CAS 一次性激活 → 任务终态）同样全链在 PG 上收口（registerValidatorFactory 挂套件；
// 平台已补齐 PG 台账转发面），SQLite 权威面已退役。
// 主体连隔离 PostgreSQL（统一建库入口建临时库，运行期零 DROP，库名由夹具先记入 pc-deferred-drops.txt），经 KnowledgeService（注入
// PgKnowledgeStore，构造函数 WP-A）执行；夹具全部为合成数据。隔离运行器未启用时整文件显式 skip，不静默通过。
// 运行：pnpm exec tsx --test tests/knowledge-learning-chain.test.ts
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import { PgKnowledgeStore } from '@ec-clinical/platform-knowledge/pg';
import { createFixtureDatabase, DEFERRED_DROP_MANIFEST } from '../../../packages/platform-control/tests/pg-fixture.ts';
import { participantsAcceptanceSuite } from '../src/knowledge-validators.js';
import { ptSeeds, PT_PLUGIN_ID, PT_SEED_VERSION, PT_SEED_TOPICS } from '../src/knowledge-seeds.js';

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PSQL = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const SCHEMA = join(PLUGIN_ROOT, '..', 'packages', 'platform-knowledge', 'pg', 'knowledge-schema.sql');
const PG_MODULE = join(PLUGIN_ROOT, '..', 'packages', 'platform-control', 'node_modules', 'pg');
/** 统一建库入口在 before 里建的临时库（运行期零 DROP；库名已由夹具先记入 pc-deferred-drops.txt）。 */
let DATABASE = '', CONNECTION = '';

function psql(args: string[]): string {
  const result = spawnSync(PSQL, ['-v', 'ON_ERROR_STOP=1', ...args], { env: process.env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

// 隔离运行器标志检查（不开库）：未在本轮隔离运行器内时整文件显式 skip，绝不连共享/普通 PG。
const pgAvailable = Boolean(process.env.EC_TEST_PG_RUN);
const t = pgAvailable ? test : test.skip;

const pairingSeed = ptSeeds.find((seed) => seed.knowledgeId === 'dm-participants.pairing.acceptance');
if (!pairingSeed) throw new Error('PARTICIPANTS_PAIRING_SEED_MISSING');

const CTX = { pluginId: PT_PLUGIN_ID };
const ORG_A = { ...CTX, projectId: 'PROJ-PT', orgId: 'org-a', region: 'region-1' };
const ORG_B = { ...CTX, projectId: 'PROJ-PT', orgId: 'org-b', region: 'region-1' };
const OPERATOR = { actorId: 'operator-pt', kind: 'operator' as const };
const VALIDATOR = { actorId: 'exec-pt-1', kind: 'validator' as const };

let store: PgKnowledgeStore;
let service: KnowledgeService;
/** 提案产物（org-a 租户内候选）与激活修订，供后续环节断言。 */
let capturedId = '';
let activatedRevision = 0;

const catalogueChecker = () => createApprovedAbstractionChecker(ptSeeds.map((seed) => ({ abstraction: seed.abstraction, topics: seed.topics })));

before(() => {
  if (!pgAvailable) return;
  // 运行期零 DROP：统一建库入口先记账（pc-deferred-drops.txt）再建库灌 schema，返回的连接串直接可用。
  ({ database: DATABASE, url: CONNECTION } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [SCHEMA] }));
  store = new PgKnowledgeStore({ connectionString: CONNECTION, pgModulePath: PG_MODULE, auditRetryLimit: 10 });
  service = new KnowledgeService(store as unknown as ConstructorParameters<typeof KnowledgeService>[0], {
    safetyChecker: catalogueChecker(),
    // 卫生检查替身：链路焦点是状态机，不放真实隐私扫描；候选正文全部为合成文本。
    hygieneChecker: () => ({ decision: 'ALLOW', hits: {} }),
  });
  service.registerValidator(PT_PLUGIN_ID, participantsAcceptanceSuite);
  const imported = service.importSeeds(PT_PLUGIN_ID, PT_SEED_VERSION, ptSeeds);
  assert.equal(imported.imported, ptSeeds.length);
});

after(() => {
  service?.close();
  store?.close();
  if (!pgAvailable) return;
  // 运行期零 DROP：清理语义改为记账复核——库名必须已出现在延迟删库清单里（套件结束后批量 DROP）。
  assert.ok(
    readFileSync(DEFERRED_DROP_MANIFEST, 'utf8').split(/\r?\n/).includes(DATABASE),
    `延迟删库清单缺少本套件的临时库：${DATABASE}`,
  );
});

t('个案开立后按目录核准提出公共候选：CANDIDATE 落库、个案转 PROPOSED', () => {
  const opened = service.learningCaseOpen(ORG_A, {
    sourceEvent: { eventId: 'evt-pt-1', contributor: 'tester-1', projectionVersion: 'v1', kind: 'run.failed', runId: 'run-pt-1' },
    hypothesisKey: 'pairing-acceptance',
  });
  assert.equal(opened.case.status, 'PENDING');
  const proposal = service.captureSafeAbstract(ORG_A, {
    schemaVersion: 1,
    idempotencyKey: '00000000-0000-4000-8000-000000000001',
    abstraction: structuredClone(pairingSeed.abstraction),
    topics: [...(PT_SEED_TOPICS[pairingSeed.knowledgeId] ?? [])],
    sourceCaseId: opened.case.caseId,
  }, 'tester-1');
  if (proposal.status !== 'DELIVERED') throw new Error(`提案未交付: ${proposal.status}/${'code' in proposal ? proposal.code : ''}`);
  capturedId = proposal.knowledgeId;
  assert.equal(proposal.duplicate, false);
  const candidate = service.get(ORG_A, capturedId);
  assert.equal(candidate.state, 'CANDIDATE');
  assert.deepEqual(candidate.claims, [pairingSeed.abstraction.validationStrategy]);
  assert.equal(service.learningCases(ORG_A, { caseId: opened.case.caseId })[0]?.status, 'PROPOSED');
  // 无批准验证器工厂：提案只落候选与分诊记录，不自动入队（auto-enqueue 不属于本插件装配面）。
  assert.equal(service.validationTasks(OPERATOR, { limit: 10 }).length, 0);
});

t('本套件验证种子候选（V 回执路径）：passed + CONTENT_CLAIMS → ACTIVE', async () => {
  const record = service.get(CTX, pairingSeed.knowledgeId);
  const receipt = await service.validate(CTX, pairingSeed.knowledgeId, record.revision, participantsAcceptanceSuite.id, VALIDATOR);
  assert.equal(receipt.passed, true);
  assert.equal(receipt.validationScope, 'CONTENT_CLAIMS');
  assert.equal(receipt.state, 'ACTIVE');
  assert.deepEqual(receipt.claims.uncovered, []);
  activatedRevision = record.revision;
});

t('绑定：ACTIVE 种子进入固定绑定快照，未激活候选被排除', () => {
  const bind = service.bindKnowledge(
    { ...OPERATOR, orgId: 'org-a', region: 'region-1' },
    { pluginId: PT_PLUGIN_ID, projectId: 'PROJ-PT', appId: 'app-pt', appVersion: '1.0.0', releaseDigest: 'release-pt-1' },
  );
  assert.equal(bind.duplicate, false);
  assert.ok(bind.snapshot.records.some((ref) => ref.knowledgeId === pairingSeed.knowledgeId), 'ACTIVE 种子必须进绑定快照');
  assert.ok(bind.snapshot.records.every((ref) => ref.knowledgeId !== capturedId), 'CANDIDATE 不得进绑定快照');
});

t('adoptionGate：资格不齐拒绝开案；可迁移资格过闸开案', () => {
  const tenant = { orgId: 'org-a', region: 'region-1' };
  const blocked = service.captureFromProjection(ORG_A, {
    event: { eventId: 'evt-pt-2', contributor: 'tester-1', projectionVersion: 'v1', kind: 'run.succeeded', runId: 'run-pt-2', caseId: 'case-blocked' },
    disposition: 'PENDING_ANALYSIS',
    adoption: { caseId: 'case-blocked', category: 'tool-template-defect', deprojected: true, deduplicated: true, independentlyVerified: true, audiencePublished: true },
  });
  assert.equal(blocked.reason, 'TRIAGE_NOT_TRANSFERABLE');
  // 闸门拒绝不得开案：按事件幂等键查不到该信号的个案（run.succeeded → 假设键 SUCCEEDED）。
  assert.equal(store.learningCaseByEventKey(tenant, PT_PLUGIN_ID, 'evt-pt-2', 'SUCCEEDED'), undefined);
  const allowed = service.captureFromProjection(ORG_A, {
    event: { eventId: 'evt-pt-3', contributor: 'tester-1', projectionVersion: 'v1', kind: 'run.succeeded', runId: 'run-pt-3', caseId: 'case-allowed' },
    disposition: 'PENDING_ANALYSIS',
    adoption: { caseId: 'case-allowed', category: 'transferable-experience', deprojected: true, deduplicated: true, independentlyVerified: true, audiencePublished: true },
  });
  assert.equal(allowed.reason, undefined);
  const opened = store.learningCaseByEventKey(tenant, PT_PLUGIN_ID, 'evt-pt-3', 'SUCCEEDED');
  assert.ok(opened, '过闸后按信号开案');
  assert.equal(opened?.status, 'PENDING');
});

t('usage：运行知识使用入账并可按知识回读', () => {
  const recorded = service.recordRunKnowledgeUsage(
    { actorId: 'service:pt-chain', kind: 'service' },
    { runId: 'run-pt-bound', usages: [{ knowledgeId: pairingSeed.knowledgeId, revision: activatedRevision, outcome: 'SUCCEEDED' }] },
  );
  assert.equal(recorded.recorded, 1);
  const summary = store.runUsageFor(pairingSeed.knowledgeId, activatedRevision);
  assert.equal(summary.runs, 1);
  assert.equal(summary.succeeded, 1);
});

t('跨 org：org-a 候选对 org-b 不可见；未声明租户的种子全租户可见', () => {
  assert.throws(() => service.get(ORG_B, capturedId), /KNOWLEDGE_NOT_FOUND/);
  assert.equal(service.get(ORG_B, pairingSeed.knowledgeId).state, 'ACTIVE');
  // 带租户的 org-a 提案候选对 org-b 不可见；种子导入未声明租户，保持全租户可见（既有兼容语义）。
  assert.equal(service.search(ORG_B, { states: ['CANDIDATE'] }).items.some((item) => item.knowledgeId === capturedId), false);
  assert.ok(service.search(ORG_A, { states: ['CANDIDATE'] }).items.some((item) => item.knowledgeId === capturedId));
});

t('撤回：REVOKED 后退出默认检索，不再可见 ACTIVE', () => {
  service.setState(CTX, pairingSeed.knowledgeId, activatedRevision, 'REVOKED', '合成撤回归归', 'OPERATOR_REQUEST');
  assert.equal(service.get(CTX, pairingSeed.knowledgeId).state, 'REVOKED');
  assert.equal(service.search(CTX, { states: ['ACTIVE'] }).total, 0);
});

// 全链 drain 在 PG 权威面收口（工厂挂套件 + 平台已补齐 PG 台账转发面，见文件头说明）。
t('全链 drain（PG 权威面）：个案→工厂挂套件提案→drain V-01/V-02 激活→发布绑定→检索→usage fact→撤回/跨 org 掩蔽', async () => {
  // 工厂套件：候选运行时绑定内容摘要与全部 claims（固定用例集与本插件验收套件一致，失败关闭）。
  const chainSuiteId = 'dm-participants.chain-acceptance-suite';
  const unregisterFactory = service.registerValidatorFactory(PT_PLUGIN_ID, chainSuiteId, (record) => ({
    id: chainSuiteId,
    version: participantsAcceptanceSuite.version,
    knowledgeIds: [record.knowledgeId],
    cases: participantsAcceptanceSuite.cases,
    execute: participantsAcceptanceSuite.execute,
    coverage: [{
      knowledgeId: record.knowledgeId,
      candidateDigest: record.contentDigest,
      claims: [...(record.claims ?? [])],
      evidence: [{
        suiteId: chainSuiteId,
        suiteVersion: participantsAcceptanceSuite.version,
        caseIds: participantsAcceptanceSuite.cases.map((testCase) => testCase.id),
      }],
    }],
  }));
  try {
    // ① 个案开立（幂等键不与前段复用）
    const opened = service.learningCaseOpen(ORG_A, {
      sourceEvent: { eventId: 'evt-pt-4', contributor: 'tester-1', projectionVersion: 'v1', kind: 'run.failed', runId: 'run-pt-4' },
      hypothesisKey: 'pairing-acceptance-chain',
    });
    assert.equal(opened.duplicate, false, '首次开案非重复');
    assert.equal(opened.case.status, 'PENDING', '个案以 PENDING 打开');
    // ② 提案（目录核准 + 卫生替身）：候选 CANDIDATE，与候选落库同事务自动入验证队
    const proposal = service.captureSafeAbstract(ORG_A, {
      schemaVersion: 1,
      idempotencyKey: '00000000-0000-4000-8000-000000000002',
      abstraction: structuredClone(pairingSeed.abstraction),
      topics: [...(PT_SEED_TOPICS[pairingSeed.knowledgeId] ?? [])],
      sourceCaseId: opened.case.caseId,
    }, 'tester-1');
    if (proposal.status !== 'DELIVERED') throw new Error(`提案未交付: ${proposal.status}/${'code' in proposal ? proposal.code : ''}`);
    const drainId = proposal.knowledgeId;
    assert.equal(proposal.duplicate, false, '首提非重复');
    assert.equal(service.get(ORG_A, drainId).state, 'CANDIDATE', '候选落库仍为 CANDIDATE');
    const queued = service.validationTasks(OPERATOR, { limit: 10 }).find((task) => task.knowledgeId === drainId);
    assert.ok(queued, '候选自动入验证队（与候选落库同事务）');
    assert.equal(queued?.state, 'QUEUED', '验证任务处于 QUEUED');
    assert.equal(queued?.validatorId, chainSuiteId, '入队验证器来自已装工厂目录');
    // ③ drain：V-01 → 固定用例 → V-02 CAS 一次性激活
    const drained = await service.drainValidationTasks({ executorId: 'validator:pt-chain', limit: 5 });
    assert.deepEqual(drained, { claimed: 1, activated: 1, notActivated: 0, retried: 0, dead: 0 }, 'drain V-01→V-02 激活');
    assert.equal(service.get(ORG_A, drainId).state, 'ACTIVE', '激活后候选为 ACTIVE');
    const done = service.validationTasks(OPERATOR, { limit: 10 }).find((task) => task.knowledgeId === drainId);
    assert.equal(done?.state, 'COMPLETED', '任务终态 COMPLETED');
    assert.equal(done?.outcome, 'ACTIVATED', '任务结局 ACTIVATED');
    const again = await service.drainValidationTasks({ executorId: 'validator:pt-chain-2', limit: 5 });
    assert.deepEqual(again, { claimed: 0, activated: 0, notActivated: 0, retried: 0, dead: 0 }, '任务终态后不再领取（V-02 CAS）');
    assert.equal(service.get(ORG_A, drainId).state, 'ACTIVE', '重复 drain 不改激活态');
    // ④ 发布 + 'consumes' 绑定：快照携带激活修订；摘要不符与跨租户复核掩蔽
    const published = service.publishRelease(
      { ...OPERATOR, orgId: 'org-a', region: 'region-1' },
      { pluginId: PT_PLUGIN_ID, audience: 'org:org-a', entries: [{ knowledgeId: drainId, revision: proposal.revision }], expectedVersion: 0 },
    );
    assert.equal(published.pointer.version, 1, '发布指针指向 v1');
    const bindInput = { pluginId: PT_PLUGIN_ID, projectId: 'PROJ-PT', appId: 'app-pt', appVersion: '1.0.0', releaseDigest: 'release-pt-drain' };
    const bind = service.bindKnowledge(
      { ...OPERATOR, orgId: 'org-a', region: 'region-1' },
      { ...bindInput, declaration: 'consumes' as const, idempotencyKey: 'bind:pt-drain:1' },
    );
    assert.equal(bind.duplicate, false, '首次绑定非重复');
    assert.match(bind.bindDigest, /^[a-f0-9]{64}$/, '绑定内容寻址摘要');
    assert.equal(bind.snapshot.total, 1, '绑定快照含 1 条知识');
    assert.equal(bind.snapshot.records[0]?.knowledgeId, drainId, '绑定快照携带已激活知识');
    const verified = service.getBinding({ ...OPERATOR, orgId: 'org-a', region: 'region-1' }, { bindId: bind.bindId, bindDigest: bind.bindDigest });
    assert.equal(verified.bindId, bind.bindId, 'getBinding 复核同一绑定');
    assert.throws(
      () => service.getBinding({ ...OPERATOR, orgId: 'org-a', region: 'region-1' }, { bindId: bind.bindId, bindDigest: 'f'.repeat(64) }),
      /KNOWLEDGE_BIND_SCOPE_MISMATCH/,
      '摘要不符拒绝复核',
    );
    assert.throws(
      () => service.getBinding({ ...OPERATOR, orgId: 'org-b', region: 'region-1' }, { bindId: bind.bindId }),
      /KNOWLEDGE_BIND_NOT_FOUND/,
      '跨租户复核 404 掩蔽',
    );
    // ⑤ 检索命中：org-a 命中已激活知识；org-b 不可见
    assert.ok(
      service.search(ORG_A, { states: ['ACTIVE'] }).items.some((item) => item.knowledgeId === drainId),
      'org-a 检索命中已激活知识',
    );
    assert.equal(service.search(ORG_B, { states: ['ACTIVE'] }).total, 0, 'org-b 检索不可见');
    // ⑥ usage fact：运行终态聚合入账并落到 PG 事实账本
    const recorded = service.recordRunKnowledgeUsage(
      { actorId: 'service:pt-chain', kind: 'service' },
      { runId: 'run-pt-drain', usages: [{ knowledgeId: drainId, revision: proposal.revision, outcome: 'SUCCEEDED' }] },
    );
    assert.equal(recorded.recorded, 1, '运行知识使用入账');
    const summary = store.runUsageFor(drainId, proposal.revision);
    assert.equal(summary.runs, 1, '运行数按知识可回读');
    assert.equal(summary.succeeded, 1, '成功运行数按知识可回读');
    assert.equal(
      psql(['-d', CONNECTION, '-At', '-c', "SELECT kind FROM knowledge_usage_facts WHERE run_id='run-pt-drain'"]).trim(),
      'FINAL_OUTCOME',
      '运行终态事实落 PG 账本',
    );
    // ⑦ 撤回：在途绑定重验失效（WITHDRAWN_ENTRIES）、新绑定剔除撤回条目、跨 org 仍掩蔽
    const withdrawn = service.withdrawRelease({ ...OPERATOR, orgId: 'org-a', region: 'region-1' }, published.release.releaseId, '合成撤回演练：候选正文退化');
    assert.equal(withdrawn.entries.length, 1, '撤回条目逐一入台账');
    const revalidated = service.revalidateBinding(
      { ...OPERATOR, orgId: 'org-a', region: 'region-1' },
      { bindId: bind.bindId, bindDigest: bind.bindDigest },
    );
    assert.equal(revalidated.valid, false, '在途绑定重验失效');
    assert.equal(revalidated.reason, 'WITHDRAWN_ENTRIES', '失效原因：绑定引用条目已撤回');
    const afterWithdraw = service.getBinding({ ...OPERATOR, orgId: 'org-a', region: 'region-1' }, { bindId: bind.bindId, bindDigest: bind.bindDigest });
    assert.equal(afterWithdraw.bindDigest, bind.bindDigest, '在途绑定快照不变（内容寻址不可变）');
    assert.equal(afterWithdraw.snapshot.total, 1, '在途绑定快照仍含原条目（不追溯改写历史事实）');
    const postBind = service.bindKnowledge(
      { ...OPERATOR, orgId: 'org-a', region: 'region-1' },
      { ...bindInput, declaration: 'consumes' as const, idempotencyKey: 'bind:pt-drain:2' },
    );
    assert.equal(postBind.snapshot.total, 0, '撤回后新绑定取不到失效正文（EMPTY）');
    assert.deepEqual(
      postBind.excluded.map((entry) => ({ knowledgeId: entry.knowledgeId, reason: entry.reason })),
      [{ knowledgeId: drainId, reason: 'WITHDRAWN' }],
      '撤回后新绑定剔除该条目并披露 WITHDRAWN',
    );
    const otherBind = service.bindKnowledge(
      { ...OPERATOR, orgId: 'org-b', region: 'region-1' },
      { ...bindInput, declaration: 'consumes' as const, idempotencyKey: 'bind:pt-drain-other' },
    );
    assert.equal(otherBind.snapshot.records.length, 0, '另一 orgId 新绑定无 org-a 内容');
    assert.equal(service.search(ORG_B, { states: ['ACTIVE'] }).total, 0, '撤回后 org-b 检索仍不可见');
  } finally {
    unregisterFactory();
  }
});

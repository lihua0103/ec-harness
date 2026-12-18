// F1 学习全链夹具级验证（PG-only，SQLite 权威面已退役；均只用既有公开方法，不自造写路径）：
//   全链在 PG scratch（统一建库入口建库，ecpknw_ 前缀；隔离运行器未启用整文件显式 skip）：semantics 开案幂等（同键重开返回
//     原个案）→ draft 提案写入口按 ADR-0005 D3 保持关闭 → captureSafeAbstract 提案（含反例）+ 自动验证
//     入队（QUEUED）→ drainValidationTasks（dvpMethodSuite 固定正/反/边界用例）→ V-02 CAS 激活 →
//     采用门（adoptionGate 六关）→ 发布 → 'consumes' 绑定（快照含该知识）→ 检索采用 → 使用账六类事实
//     留痕（psql 直读核对）→ withdrawRelease 后在途绑定重验失效（WITHDRAWN_ENTRIES）、新绑定剔除撤回
//     条目、跨租户检索不可见。
// 全部夹具为合成数据：租户/插件/项目/事件标识均虚构，不指向任何真实项目。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import { adoptionGate } from '@ec-clinical/platform-knowledge';
import type { AdoptionEligibility } from '@ec-clinical/platform-knowledge';
import type { KnowledgeContext, ValidationSuite } from '@ec-clinical/platform-knowledge/schema';
import type { KnowledgePrincipal } from '@ec-clinical/platform-knowledge/identity-scope';
import { PgKnowledgeStore } from '@ec-clinical/platform-knowledge/pg';
import { createFixtureDatabase, DEFERRED_DROP_MANIFEST } from '../../../packages/platform-control/tests/pg-fixture.ts';
import { dvpMethodSuite } from '../src/knowledge-validators.js';
import { DVP_PLUGIN_ID } from '../src/knowledge-seeds.js';

// ---- 合成夹具（全部虚构）----
const ORG = 'acme-chain';
const REGION = 'eu';
const PROJECT = 'PROJ-CHAIN-SYN';
const ctx: KnowledgeContext = { pluginId: DVP_PLUGIN_ID, orgId: ORG, region: REGION, projectId: PROJECT };
const CHAIN_TOPICS = ['chain.synthetic-topic'];
const CHAIN_SUITE_ID = 'dm-dvp.methods-suite';
const CHAIN_SUITE_VERSION = '1.2.0';
/** 候选抽象：仅链路夹具；syntheticCases 即候选反例来源（提案含反例）。 */
const chainAbstraction = {
  applicability: ['合成链路夹具：恒等输入场景'],
  method: '恒等合成方法：对输入原值返回，不改写任何字段',
  validationStrategy: 'chain-synthetic-identity-claim',
  limitations: ['仅合成夹具；不指向任何真实项目或数据'],
  syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
  version: '1.0.0',
};
const approvedChecker = createApprovedAbstractionChecker([{ abstraction: chainAbstraction, topics: CHAIN_TOPICS }]);
const operator: KnowledgePrincipal = { actorId: 'operator:chain-release', kind: 'operator', orgId: ORG, region: REGION };
const contributor: KnowledgePrincipal = { actorId: 'user:chain-contrib', orgId: ORG, region: REGION };
const servicePrincipal: KnowledgePrincipal = { actorId: 'service:chain-eval', kind: 'service', orgId: ORG, region: REGION };
const sourceEvent = {
  eventId: 'evt-chain-1',
  contributor: 'platform-control',
  projectionVersion: '1',
  kind: 'run.failed' as const,
  runId: 'run-chain-src-1',
  inputDigest: 'a'.repeat(64),
  payloadVersion: 2 as const,
  semantics: {
    note: '合成链路个案：一次纠正事件的标识与摘要，不含正文',
    evidence: { runId: 'run-chain-src-1', inputDigest: 'a'.repeat(64) },
  },
};
const captureInput = {
  schemaVersion: 1 as const,
  idempotencyKey: 'c0100000-0000-4000-8000-000000000001',
  abstraction: chainAbstraction,
  topics: [...CHAIN_TOPICS],
  title: '合成链路恒等方法候选',
};

/** 动态候选套件：复用 dvpMethodSuite 的固定正/反/边界用例与 execute，覆盖摘要绑定到当前候选（失败关闭）。 */
const chainSuiteFor = (record: { knowledgeId: string; contentDigest: string; claims?: readonly string[] }): ValidationSuite => ({
  id: CHAIN_SUITE_ID,
  version: CHAIN_SUITE_VERSION,
  knowledgeIds: [record.knowledgeId],
  coverage: [
    {
      knowledgeId: record.knowledgeId,
      candidateDigest: record.contentDigest,
      claims: [...(record.claims ?? [])],
      evidence: [
        {
          suiteId: CHAIN_SUITE_ID,
          suiteVersion: CHAIN_SUITE_VERSION,
          caseIds: ['change-mark-add', 'change-mark-delete', 'change-mark-unknown-action'],
        },
      ],
    },
  ],
  cases: dvpMethodSuite.cases.filter((testCase) =>
    ['change-mark-add', 'change-mark-delete', 'change-mark-unknown-action'].includes(testCase.id),
  ),
  execute: dvpMethodSuite.execute,
});

/** 采用门六关：1 条通过 + 5 条稳定拒绝码（六关逐条核对）。 */
function assertAdoptionGateSixGates(caseId: string): void {
  const fullAdoption: AdoptionEligibility = {
    caseId,
    category: 'transferable-experience',
    deprojected: true,
    deduplicated: true,
    independentlyVerified: true,
    audiencePublished: true,
  };
  assert.equal(adoptionGate(fullAdoption), null, '六关全过：可迁移经验可供新 Run 采用');
  assert.equal(
    adoptionGate({ ...fullAdoption, category: 'personal-preference' }),
    'TRIAGE_NOT_TRANSFERABLE',
    '第一关：非可迁移经验拒绝',
  );
  assert.equal(adoptionGate({ ...fullAdoption, deprojected: false }), 'TRIAGE_NOT_DEPROJECTED', '第二关：未去项目化拒绝');
  assert.equal(adoptionGate({ ...fullAdoption, deduplicated: false }), 'TRIAGE_NOT_DEDUPLICATED', '第三关：未去重拒绝');
  assert.equal(
    adoptionGate({ ...fullAdoption, independentlyVerified: false }),
    'TRIAGE_NOT_INDEPENDENTLY_VERIFIED',
    '第四关：未独立检验拒绝',
  );
  assert.equal(
    adoptionGate({ ...fullAdoption, audiencePublished: false }),
    'TRIAGE_AUDIENCE_UNPUBLISHED',
    '第五关：未向受众发布拒绝',
  );
}

// ============================================================================
// F1：学习全链（PG scratch；连接/建库/清库沿用仓库建库约定）
// ============================================================================

const KNOWLEDGE_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/platform-knowledge');
const PSQL = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const PG_SCHEMA = join(KNOWLEDGE_PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');

function psql(args: string[]): string {
  const result = spawnSync(PSQL, ['-v', 'ON_ERROR_STOP=1', ...args], {
    env: process.env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

// 隔离运行器标志检查（不开库）：未在本轮隔离运行器内时整文件显式 skip，绝不连共享/普通 PG。
const PG_SKIP_REASON = process.env.EC_TEST_PG_RUN ? false : '隔离 PG 运行器未启用（EC_TEST_PG_RUN 缺失）：F1 学习全链显式跳过';

test('F1 学习全链（PG）：semantics 开案→提案（含反例）→独立验证→激活→采用门→绑定→检索采用→使用账→撤回', { skip: PG_SKIP_REASON }, async () => {
  // 运行期零 DROP：统一建库入口先记账（pc-deferred-drops.txt）再建库灌知识 schema，连接串直接可用。
  const { database: PG_DATABASE, url: PG_URL } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [PG_SCHEMA] });
  const store = new PgKnowledgeStore({ connectionString: PG_URL });
  const service = new KnowledgeService(store as unknown as ConstructorParameters<typeof KnowledgeService>[0], {
    safetyChecker: approvedChecker,
  });
  try {
    // ① 个案：semantics 随 sourceEvent 留痕；幂等键 (tenant, pluginId, eventId, hypothesisKey)
    const opened = service.learningCaseOpen(ctx, {
      sourceEvent,
      hypothesisKey: 'chain-synthetic-hypothesis',
      category: '合成链路夹具',
    });
    assert.equal(opened.duplicate, false, '首次开案非重复');
    assert.equal(opened.case.status, 'PENDING', '个案以 PENDING 打开');
    assert.equal(opened.case.sourceEvent.semantics?.note, '合成链路个案：一次纠正事件的标识与摘要，不含正文', 'semantics 段随个案留痕');
    const reopened = service.learningCaseOpen(ctx, {
      sourceEvent,
      hypothesisKey: 'chain-synthetic-hypothesis',
      category: '合成链路夹具',
    });
    assert.equal(reopened.duplicate, true, '同键重开返回 duplicate');
    assert.equal(reopened.case.caseId, opened.case.caseId, '同键重开返回原个案');
    assert.equal(service.learningCases(ctx).length, 1, '重复投递不产生第二个个案');
    const caseId = opened.case.caseId;

    // ② draft 提案写入口保持关闭（ADR-0005 D3）：候选只能经 captureSafeAbstract + sourceCaseId
    assert.throws(
      () =>
        service.proposeFromCase(ctx, contributor, {
          caseId,
          contributionConfirmed: true,
          idempotencyKey: 'chain-idem-closed',
          draft: {
            knowledgeId: 'dm-dvp.chain.legacy-draft',
            kind: 'technical_method',
            title: '合成旧式草稿',
            problemSignal: '合成问题信号',
            cause: '合成原因',
            method: '合成方法',
            scenarios: ['review'],
            edc: [],
            topics: [...CHAIN_TOPICS],
            preconditions: ['合成前提'],
            notApplicable: ['合成不适用'],
            counterexamples: ['合成反例'],
            sources: ['合成来源'],
            claims: ['合成断言'],
          } as never,
        }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
      '模型起草提案写入口按设计保持关闭（从不入验证队）',
    );
    assert.equal(
      service.learningCases(ctx).find((row) => row.caseId === caseId)?.status,
      'PENDING',
      '被拒提案不推进个案状态',
    );

    // ③ 提案：captureSafeAbstract + sourceCaseId（候选带反例/前提/来源，自动入验证队）
    service.registerValidatorFactory(DVP_PLUGIN_ID, CHAIN_SUITE_ID, (record) => chainSuiteFor(record));
    const proposed = service.captureSafeAbstract(ctx, { ...captureInput, sourceCaseId: caseId }, 'user:chain-contrib');
    assert.equal(proposed.status, 'DELIVERED', 'captureSafeAbstract 提案成功');
    assert.equal(proposed.duplicate, false, '首提非重复');
    const candidate = service.get(ctx, proposed.knowledgeId);
    assert.equal(candidate.state, 'CANDIDATE', '候选落库仍为 CANDIDATE（不直接 ACTIVE）');
    assert.ok(candidate.counterexamples.length >= 1, '候选携带反例（来自 syntheticCases）');
    assert.ok(candidate.preconditions.length >= 1, '候选携带适用前提');
    assert.ok(candidate.sources.length >= 1, '候选携带来源声明');
    assert.deepEqual(candidate.topics, [...CHAIN_TOPICS], '目录核准 topics 随候选落盘');
    assert.equal(
      service.learningCases(ctx).find((row) => row.caseId === caseId)?.status,
      'PROPOSED',
      '提案后个案推进到 PROPOSED',
    );
    const queued = service.validationTasks(operator, {}).find((task) => task.knowledgeId === proposed.knowledgeId);
    assert.ok(queued, '候选自动入验证队（与候选落库同事务）');
    assert.equal(queued!.state, 'QUEUED', '验证任务处于 QUEUED');
    assert.equal(queued!.validatorId, CHAIN_SUITE_ID, '入队验证器来自已装工厂目录');

    // ④ 独立验证：drainValidationTasks 用 dvpMethodSuite 固定正/反/边界用例（V-01 → 套件 → V-02 CAS）
    const drained = await service.drainValidationTasks({ executorId: 'validator:chain-exec-1' });
    assert.equal(drained.claimed, 1, '恰好领取 1 条任务');
    assert.equal(drained.activated, 1, 'V-02 CAS 激活 1 条');
    assert.equal(drained.dead, 0, '无任务进入 DEAD');
    const activated = service.get(ctx, proposed.knowledgeId);
    assert.equal(activated.state, 'ACTIVE', '激活后候选为 ACTIVE');

    // ⑤ 采用门六关
    assertAdoptionGateSixGates(caseId);

    // ⑥ 发布 + 'consumes' 绑定（快照携带该知识）
    const published = service.publishRelease(operator, {
      pluginId: DVP_PLUGIN_ID,
      audience: `org:${ORG}`,
      entries: [{ knowledgeId: proposed.knowledgeId, revision: activated.revision }],
      expectedVersion: 0,
    });
    assert.equal(published.pointer.version, 1, '发布指针指向 v1');
    const bindInput = {
      pluginId: DVP_PLUGIN_ID,
      projectId: PROJECT,
      appId: 'app-chain-syn',
      appVersion: '1.0.0',
      releaseDigest: 'chain-syn-release-digest',
      idempotencyKey: 'bind:chain-run:1',
    };
    const bind = service.bindKnowledge(operator, { ...bindInput, declaration: 'consumes' as const });
    assert.equal(bind.duplicate, false, '首次绑定非重复');
    assert.match(bind.bindDigest, /^[a-f0-9]{64}$/, '绑定内容寻址摘要');
    assert.equal(bind.snapshot.total, 1, '绑定快照含 1 条知识');
    assert.equal(bind.snapshot.records[0]!.knowledgeId, proposed.knowledgeId, '绑定快照携带已激活知识');
    const verified = service.getBinding(operator, { bindId: bind.bindId, bindDigest: bind.bindDigest });
    assert.equal(verified.bindId, bind.bindId, 'getBinding 复核同一绑定');
    assert.throws(
      () => service.getBinding(operator, { bindId: bind.bindId, bindDigest: 'f'.repeat(64) }),
      /KNOWLEDGE_BIND_SCOPE_MISMATCH/,
      '摘要不符拒绝复核',
    );
    assert.throws(
      () => service.getBinding({ ...operator, orgId: 'other-chain-org' }, { bindId: bind.bindId }),
      /KNOWLEDGE_BIND_NOT_FOUND/,
      '跨租户复核 404 掩蔽',
    );
    const replay = service.bindKnowledge(operator, { ...bindInput, declaration: 'consumes' as const });
    assert.equal(replay.duplicate, true, '幂等重放返回原绑定');
    assert.equal(replay.bindId, bind.bindId, '幂等重放同一 bindId');

    // ⑦ 检索采用：活库检索与 Run 绑定内检索均命中；跨租户不可见
    const hit = service.search(ctx, { states: ['ACTIVE'], topics: [...CHAIN_TOPICS] });
    assert.ok(hit.items.some((item) => item.knowledgeId === proposed.knowledgeId), 'topics 过滤命中已激活知识');
    const byQuery = service.search(ctx, { states: ['ACTIVE'], query: '恒等' });
    assert.ok(byQuery.items.some((item) => item.knowledgeId === proposed.knowledgeId), '正文词命中已激活知识');
    assert.equal(
      service.search({ ...ctx, orgId: 'other-chain-org' }, { states: ['ACTIVE'], topics: [...CHAIN_TOPICS] }).total,
      0,
      '跨 org 检索不可见',
    );
    assert.equal(
      service.search({ ...ctx, region: 'us' }, { states: ['ACTIVE'], topics: [...CHAIN_TOPICS] }).total,
      0,
      '跨 region 检索不可见',
    );

    // ⑧ 使用账：六类事实留痕 + 检索调用账（服务端按 runId 解析中心绑定，绝不回落客户端快照）
    service.setRunBindingResolver((runId) => (runId === 'run-chain-r-1' ? { bindId: bind.bindId, context: ctx } : undefined));
    const pinned = service.searchPinnedForRun(ctx, 'run-chain-r-1', { topics: [...CHAIN_TOPICS], budget: { maxItems: 5 } });
    assert.ok(pinned.items.some((item) => item.knowledgeId === proposed.knowledgeId), 'Run 绑定内检索命中');
    const retrievalCalls = service.retrievalCalls('run-chain-r-1');
    assert.equal(retrievalCalls.length, 1, '检索调用账按 Run 记录');
    assert.equal(retrievalCalls[0]!.bindId, bind.bindId, '检索调用账绑定中心 bindId');
    const ref = { knowledgeId: proposed.knowledgeId, revision: activated.revision, contentDigest: activated.contentDigest };
    const citation = service.cite(ctx, 'run-chain-r-2', bind.snapshot, [ref]);
    assert.equal(citation.recorded.length, 1, '引用留账');
    service.recordRunRuleUsage(servicePrincipal, {
      runId: 'run-chain-r-3',
      matrixDigest: 'b'.repeat(64),
      rules: [
        {
          ruleId: 'SYN-CHAIN-RULE-1',
          artifactRef: { sha256: 'c'.repeat(64), page: 'EC', rowKey: 'row-1' },
          knowledgeRefs: [ref],
        },
      ],
    });
    assert.equal(service.runRuleUsage(servicePrincipal, { runId: 'run-chain-r-3' }).rules.length, 1, '规则级采用账可读');
    service.recordFeedback(ctx, operator, {
      knowledgeId: proposed.knowledgeId,
      revision: activated.revision,
      kind: 'CORRECTED',
      runId: 'run-chain-r-4',
      correctionCode: 'INCORRECT',
    });
    service.recordFeedback(ctx, servicePrincipal, {
      knowledgeId: proposed.knowledgeId,
      revision: activated.revision,
      kind: 'VALIDATED',
      runId: 'run-chain-r-5',
    });
    // 账本核对：六类事实逐 Run 留痕（psql 直读权威库；CANDIDATE_SELECTED 无公开写入口，见回报）
    const factRows = psql([
      '-d', PG_URL, '-At', '-c',
      "SELECT run_id || '=' || kind FROM knowledge_usage_facts WHERE run_id IN ('run-chain-r-1','run-chain-r-2','run-chain-r-3','run-chain-r-4','run-chain-r-5') ORDER BY run_id, kind",
    ]).trim().split(/\r?\n/);
    assert.deepEqual(
      factRows,
      [
        'run-chain-r-1=CONTEXT_LOADED',
        'run-chain-r-1=RECALLED',
        'run-chain-r-2=CITED',
        'run-chain-r-3=ARTIFACT_ADOPTED',
        'run-chain-r-4=HUMAN_CORRECTED',
        'run-chain-r-5=FINAL_OUTCOME',
      ],
      '六类使用事实逐 Run 落 PG 权威库',
    );

    // ⑨ withdrawRelease：在途绑定重验失效（WITHDRAWN_ENTRIES）、新绑定剔除撤回条目、跨租户仍不可见
    const withdrawn = service.withdrawRelease(operator, published.release.releaseId, '合成链路撤回演练：候选正文退化');
    assert.equal(withdrawn.entries.length, 1, '撤回条目逐一入台账');
    assert.equal(service.getRelease(operator, published.release.releaseId)?.state, 'WITHDRAWN', '发布置 WITHDRAWN');
    assert.equal(
      service.releasesList(operator, { pluginId: DVP_PLUGIN_ID, state: 'CURRENT' }).some((r) => r.releaseId === published.release.releaseId),
      false,
      'CURRENT 清单不再含该发布',
    );
    assert.equal(
      service.revalidateBinding(operator, { bindId: bind.bindId, bindDigest: bind.bindDigest }).valid,
      false,
      '在途绑定重验失效',
    );
    assert.equal(
      service.revalidateBinding(operator, { bindId: bind.bindId, bindDigest: bind.bindDigest }).reason,
      'WITHDRAWN_ENTRIES',
      '失效原因：绑定引用条目已撤回',
    );
    const afterWithdraw = service.getBinding(operator, { bindId: bind.bindId, bindDigest: bind.bindDigest });
    assert.equal(afterWithdraw.bindDigest, bind.bindDigest, '在途绑定快照不变（内容寻址不可变）');
    assert.equal(afterWithdraw.snapshot.total, 1, '在途绑定快照仍含原条目（不追溯改写历史事实）');
    const postBind = service.bindKnowledge(operator, {
      ...bindInput,
      idempotencyKey: 'bind:chain-run:2',
      declaration: 'consumes' as const,
    });
    assert.equal(postBind.snapshot.total, 0, '撤回后新绑定取不到失效正文（EMPTY）');
    assert.deepEqual(
      postBind.excluded.map((entry) => ({ knowledgeId: entry.knowledgeId, reason: entry.reason })),
      [{ knowledgeId: proposed.knowledgeId, reason: 'WITHDRAWN' }],
      '撤回后新绑定剔除该条目并披露 WITHDRAWN',
    );
    assert.equal(
      service.search({ ...ctx, orgId: 'other-chain-org' }, { states: ['ACTIVE'], topics: [...CHAIN_TOPICS] }).total,
      0,
      '撤回后跨 org 检索仍不可见',
    );
  } finally {
    service.close();
    store.close();
  }
  // 运行期零 DROP：清理语义改为记账复核——库名必须已出现在延迟删库清单里（套件结束后批量 DROP）。
  assert.ok(
    readFileSync(DEFERRED_DROP_MANIFEST, 'utf8').split(/\r?\n/).includes(PG_DATABASE),
    `延迟删库清单缺少本套件的临时库：${PG_DATABASE}`,
  );
});

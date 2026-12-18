/** L3 学习个案与提案（T04/T05，ADR-0005 §5 learning.proposeFromCase / §6 合成例）：
 *  开案（learningCaseOpen）按幂等键打开 PENDING 个案——个案只有标识与摘要、永远不是知识（ADR-0005 D2）；
 *  提案（proposeFromCase）写入口保持关闭：候选只能经 captureSafeAbstract + sourceCaseId（ADR-0005 D3）；
 *  历史个案/投影台账由 KnowledgeStore 直接构造合成行（边界之前已存在的形态），
 *  读侧继续兼容：幂等键唯一、显式贡献确认、去项目化/禁 scope 升级/禁直接 ACTIVE、
 *  幂等台账同内容原回执/异内容冲突、NO_REUSABLE 是有效结局、租户与项目隔离。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, digest, normalizeDraft } from '../lib/index.js';
import { safeChecker } from './fixtures/safe-catalogue.mjs';
import { withLegacyStore, seedLegacyLearningCase, seedLegacyProjection } from './fixtures/legacy-store.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-learn-'));
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  return {
    root,
    path,
    service,
    close: () => {
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const context = (overrides = {}) => ({ pluginId: 'dm-dvp', projectId: 'PROJ-A', orgId: 'acme', region: 'eu', ...overrides });
const actor = { actorId: 'user:jia', orgId: 'acme', region: 'eu' };

const proposalDraft = (overrides = {}) => ({
  knowledgeId: 'k.dvp.missing-vs-na',
  kind: 'technical_method',
  title: '有显式不适用证据时不计为缺失',
  problemSignal: '字段缺失与表单不适用被混为一类',
  cause: '两类信号使用同一处置口径',
  method: '有显式不适用证据时不将该项计为缺失',
  scenarios: ['review'],
  edc: [],
  topics: ['missing-vs-na'],
  preconditions: ['存在可判定的不适用证据字段'],
  notApplicable: ['无证据仅有缺值'],
  counterexamples: ['证据互相冲突应转未决'],
  sources: ['项目 A 复盘'],
  claims: ['有显式不适用证据时不计缺失'],
  ...overrides,
});

/** 与控制面投影同一事件（真实事件绑定，KA12）。 */
const sourceEvent = (eventId = 'run-42') => ({
  eventId,
  contributor: 'platform-control',
  projectionVersion: '1',
  kind: 'run.failed',
  runId: eventId,
  inputDigest: 'a'.repeat(64),
});

/** 存量合成个案 + 同事件投影台账：只经 KnowledgeStore 直接写入临时库（历史行），
 *  不经过已关闭的服务写入口。返回读取回来的个案记录。 */
const seedLegacyCase = (path, over = {}) => {
  const event = {
    ...(over.sourceEvent ?? sourceEvent()),
    ...(over.projectionVersion !== undefined ? { projectionVersion: over.projectionVersion } : {}),
  };
  return withLegacyStore(path, (store) => {
    seedLegacyProjection(store, {
      pluginId: over.pluginId ?? 'dm-dvp',
      eventId: event.eventId,
      contributor: event.contributor,
      projectionVersion: event.projectionVersion,
      outcome: 'PENDING_ANALYSIS',
      projectionKey: `legacy-projection-${event.eventId}-${event.projectionVersion}`,
    });
    return seedLegacyLearningCase(store, {
      pluginId: 'dm-dvp',
      projectId: 'PROJ-A',
      orgId: 'acme',
      region: 'eu',
      sourceEvent: event,
      hypothesisKey: 'missing-vs-na',
      ...over,
    });
  });
};

/** 提案幂等台账的 draftDigest 必须与服务侧算法一致：去项目化 + scope/pluginId 由上下文盖章。 */
const proposalDraftDigest = (draft) =>
  digest(normalizeDraft({ ...draft, scope: 'plugin', pluginId: 'dm-dvp' }));

test('个案打开按 (tenant, pluginId, eventId, hypothesisKey) 幂等；重复投递不重复开案', () => {
  const { root, path, service, close } = makeService();
  try {
    const input = { sourceEvent: sourceEvent('run-42'), hypothesisKey: 'missing-vs-na' };
    const opened = service.learningCaseOpen(context(), input);
    assert.ok(opened.case?.caseId, '开案返回个案标识');
    assert.equal(opened.duplicate, false);
    assert.equal(opened.case.status, 'PENDING');
    const reopened = service.learningCaseOpen(context(), input);
    assert.equal(reopened.case.caseId, opened.case.caseId, '同事件同假设重开返回原个案');
    assert.equal(reopened.duplicate, true);
    assert.equal(service.learningCases(context()).length, 1, '重复投递不产生第二个个案');
    // 同事件不同假设是两个个案；同键只有一行（唯一索引是幂等语义的数据基础）。
    const second = seedLegacyCase(path, { hypothesisKey: 'edc-scope', projectionVersion: '2' });
    const listed = service.learningCases(context());
    assert.equal(listed.length, 2);
    assert.deepEqual(listed.map((c) => c.caseId).sort(), [opened.case.caseId, second.caseId].sort());
    withLegacyStore(path, (store) => {
      assert.throws(
        () => store.learningCaseInsert(opened.case),
        (error) => error.code === '23505',
        '同一幂等键不得写入第二个个案',
      );
      assert.equal(
        store.learningCaseByEventKey({ orgId: 'acme', region: 'eu' }, 'dm-dvp', 'run-42', 'missing-vs-na')?.caseId,
        opened.case.caseId,
      );
    });
  } finally {
    close();
  }
});

test('提案拒绝：未显式确认贡献、携带项目身份、直接设状态、scope 升级', () => {
  const { root, path, service, close } = makeService();
  try {
    const learningCase = seedLegacyCase(path);
    assert.throws(
      () => service.proposeFromCase(context(), actor, {
        caseId: learningCase.caseId, contributionConfirmed: false, idempotencyKey: 'idem-1', draft: proposalDraft(),
      }),
      /LEARNING_CONTRIBUTION_NOT_CONFIRMED/,
    );
    assert.throws(
      () => service.proposeFromCase(context(), actor, {
        caseId: learningCase.caseId, contributionConfirmed: true, idempotencyKey: 'idem-1',
        draft: proposalDraft({ projectId: 'PROJ-A' }),
      }),
      /LEARNING_PROPOSAL_PROJECT_LEAK/,
      '去项目化：候选不得携带项目身份',
    );
    assert.throws(
      () => service.proposeFromCase(context(), actor, {
        caseId: learningCase.caseId, contributionConfirmed: true, idempotencyKey: 'idem-1',
        draft: proposalDraft({ state: 'ACTIVE' }),
      }),
      /LEARNING_STATE_OVERRIDE_NOT_ALLOWED/,
      '模型/调用方不能直接设 ACTIVE',
    );
    assert.throws(
      () => service.proposeFromCase(context(), actor, {
        caseId: learningCase.caseId, contributionConfirmed: true, idempotencyKey: 'idem-1',
        draft: proposalDraft({ scope: 'shared' }),
      }),
      /LEARNING_SCOPE_ESCALATION_NOT_ALLOWED/,
      '受众升级不是提案能做的事',
    );
    // 被拒的提案不写台账、不改个案状态。
    assert.equal(service.learningCaseVisible(context(), learningCase.caseId).status, 'PENDING');
    assert.equal(service.learningCaseVisible(context(), learningCase.caseId).proposal, undefined);
  } finally {
    close();
  }
});

test('提案写入口已关闭：合法提案也拒绝，个案保持 PENDING、无候选与提案台账', () => {
  const { root, path, service, close } = makeService();
  try {
    const learningCase = seedLegacyCase(path);
    assert.throws(
      () => service.proposeFromCase(context(), actor, {
        caseId: learningCase.caseId, contributionConfirmed: true, idempotencyKey: 'idem-1', draft: proposalDraft(),
      }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
      '提案候选必须来自受限合成抽象，模型起草的候选不再可写入',
    );
    const after = service.learningCaseVisible(context(), learningCase.caseId);
    assert.equal(after.status, 'PENDING', '被拒的提案不推进个案状态');
    assert.equal(after.proposal, undefined, '被拒的提案不写提案人/候选回执');
    // 没有产生候选记录，也没有候选事件（审计面同样无副作用）。
    assert.throws(() => service.get(context(), 'k.dvp.missing-vs-na'), /KNOWLEDGE_NOT_FOUND/);
    assert.equal(service.search(context()).total, 0);
    assert.throws(() => service.events(context(), 'k.dvp.missing-vs-na'), /KNOWLEDGE_NOT_FOUND/);
  } finally {
    close();
  }
});

test('幂等键：同键同内容返回原回执；同键不同内容冲突（不用最后写入覆盖）', () => {
  const { root, path, service, close } = makeService();
  try {
    // 历史：个案已提案 + 幂等台账行（边界之前已存在的形态，由 store 直接构造）。
    const learningCase = seedLegacyCase(path, {
      status: 'PROPOSED',
      proposal: {
        knowledgeId: 'k.dvp.missing-vs-na', revision: 1,
        proposedAt: new Date().toISOString(), proposedBy: 'user:jia',
      },
    });
    withLegacyStore(path, (store) =>
      store.learningProposalInsert({
        orgId: 'acme',
        region: 'eu',
        idempotencyKey: 'idem-1',
        caseId: learningCase.caseId,
        knowledgeId: 'k.dvp.missing-vs-na',
        revision: 1,
        contentDigest: 'b'.repeat(64),
        draftDigest: proposalDraftDigest(proposalDraft()),
      }),
    );
    assert.throws(
      () => service.proposeFromCase(context(), actor, {
        caseId: learningCase.caseId, contributionConfirmed: true, idempotencyKey: 'idem-1',
        draft: proposalDraft({ knowledgeId: 'k.dvp.missing-vs-na-v2' }),
      }),
      /LEARNING_PROPOSAL_CONFLICT/,
    );
    // 同幂等键同内容（重复投递）→ 原 candidateRef
    const duplicate = service.proposeFromCase(context(), actor, {
      caseId: learningCase.caseId, contributionConfirmed: true, idempotencyKey: 'idem-1', draft: proposalDraft(),
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.knowledgeId, 'k.dvp.missing-vs-na');
    assert.equal(duplicate.revision, 1);
    assert.equal(duplicate.caseId, learningCase.caseId);
    // 已提案个案再提案 → 明确拒绝
    assert.throws(
      () => service.proposeFromCase(context(), actor, {
        caseId: learningCase.caseId, contributionConfirmed: true, idempotencyKey: 'idem-2', draft: proposalDraft({ knowledgeId: 'k.dvp.third' }),
      }),
      /LEARNING_CASE_ALREADY_PROPOSED/,
    );
    // 新提案写入仍被关闭：PENDING 个案上的合法提案不得落台账。
    const pending = seedLegacyCase(path, { hypothesisKey: 'edc-scope', projectionVersion: '2' });
    assert.throws(
      () => service.proposeFromCase(context(), actor, {
        caseId: pending.caseId, contributionConfirmed: true, idempotencyKey: 'idem-9', draft: proposalDraft(),
      }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    assert.equal(service.learningCaseVisible(context(), pending.caseId).status, 'PENDING');
  } finally {
    close();
  }
});

test('无需复用（NO_REUSABLE）是有效结局；复位后才能再提案；租户隔离互不可见', () => {
  const { root, path, service, close } = makeService();
  try {
    const learningCase = seedLegacyCase(path);
    service.learningCaseDispose(context(), learningCase.caseId, 'NO_REUSABLE', '一次性的项目内口径');
    assert.equal(service.learningCaseVisible(context(), learningCase.caseId).status, 'NO_REUSABLE');
    assert.throws(
      () => service.proposeFromCase(context(), actor, {
        caseId: learningCase.caseId, contributionConfirmed: true, idempotencyKey: 'idem-1', draft: proposalDraft(),
      }),
      /LEARNING_CASE_NOT_OPEN/,
    );
    const last = service.learningCaseVisible(context(), learningCase.caseId).updatedAt;
    assert.throws(() => service.learningCaseDispose(context(), learningCase.caseId, 'PENDING'), /LEARNING_DISPOSITION_INVALID/);
    service.learningCaseDispose(context(), learningCase.caseId, 'PENDING', '有新证据需复核', actor, last);
    // 复位后提案入口本身仍关闭：拒绝而不是落候选。
    assert.throws(
      () => service.proposeFromCase(context(), actor, {
        caseId: learningCase.caseId, contributionConfirmed: true, idempotencyKey: 'idem-1', draft: proposalDraft(),
      }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    // 另一组织看不到本案：越权与不存在不可区分
    const otherOrg = { ...context(), orgId: 'other' };
    assert.throws(
      () => service.learningCaseDispose(otherOrg, learningCase.caseId, 'NO_REUSABLE'),
      /LEARNING_CASE_NOT_FOUND/,
    );
    assert.deepEqual(service.learningCases(otherOrg), []);
    // 另一项目同样看不到（项目隔离不是租户级通配）。
    assert.deepEqual(service.learningCases(context({ projectId: 'PROJ-B' })), []);
  } finally {
    close();
  }
});

/** 缺陷 b：capture 报 LEARNING_CASE_NOT_FOUND 时，调用方（可能传错 projectId）要能看到
 *  可用的 projectId 值域。项目枚举不做 projectId 掩蔽，只回标识与计数（无正文披露）。 */
test('learningCaseProjects 枚举项目值域：指定项目只聚合该项目、租户隔离、只回标识与计数', () => {
  const { root, path, service, close } = makeService();
  try {
    seedLegacyCase(path, { projectId: 'PROJ-A', hypothesisKey: 'missing-vs-na', sourceEvent: sourceEvent('run-proj-a-1') });
    seedLegacyCase(path, { projectId: 'PROJ-B', hypothesisKey: 'visit-derive', sourceEvent: sourceEvent('run-proj-b-1') });
    seedLegacyCase(path, { projectId: 'PROJ-A', hypothesisKey: 'qnc-direction', sourceEvent: sourceEvent('run-proj-a-2') });
    // H02-04：指定存在的 projectId 只聚合该项目（原项目遮蔽）。
    assert.deepEqual(service.learningCaseProjects(context({ projectId: 'PROJ-A' })), [
      { projectId: 'PROJ-A', total: 2, pending: 2 },
    ]);
    assert.deepEqual(service.learningCaseProjects(context({ projectId: 'PROJ-B' })), [
      { projectId: 'PROJ-B', total: 1, pending: 1 },
    ]);
    // 不存在的 projectId → 跨域枚举为零（失败关闭，不泄露他项目）。
    assert.deepEqual(service.learningCaseProjects(context({ projectId: 'SHC-2020' })), []);
    // 租户隔离：另一组织枚举为空。
    assert.deepEqual(service.learningCaseProjects(context({ projectId: 'PROJ-A', orgId: 'other' })), []);
    // 一个案推进 PROPOSED 后 pending 计数下降，total 不变。
    const proposed = seedLegacyCase(path, { projectId: 'PROJ-C', hypothesisKey: 'dyn-all-keep', sourceEvent: sourceEvent('run-proj-c-1') });
    service.learningCaseDispose(context({ projectId: 'PROJ-C' }), proposed.caseId, 'PENDING');
    service.learningCaseDispose(context({ projectId: 'PROJ-C' }), proposed.caseId, 'NO_REUSABLE', '一次性');
    const after = service.learningCaseProjects(context({ projectId: 'PROJ-C' })).find((row) => row.projectId === 'PROJ-C');
    assert.deepEqual(after, { projectId: 'PROJ-C', total: 1, pending: 0 });
  } finally {
    close();
  }
});

test('F08 冲突裁决与复位可从新连接还原。旧版本、无依据复位及处置账写失败均不得改变状态', () => {
  const { path, service, close } = makeService();
  try {
    const initial = seedLegacyCase(path);
    const act = (next, reason, version) => service.learningCaseDispose(context(), initial.caseId, next, reason, actor, version);
    assert.throws(() => act('CONFLICT', ' ', initial.updatedAt), /LEARNING_DISPOSITION_INVALID/);
    const conflict = act('CONFLICT', 'SYN_CONFLICT', initial.updatedAt);
    assert.throws(() => act('PENDING', undefined, conflict.updatedAt), /LEARNING_DISPOSITION_INVALID/);
    assert.throws(() => act('PENDING', 'SYN_RESOLVE'), /LEARNING_CASE_VERSION_REQUIRED/);
    assert.throws(() => act('PENDING', 'SYN_RESOLVE', initial.updatedAt), /LEARNING_CASE_STALE/);
    const resolved = act('NO_REUSABLE', 'SYN_RESOLVE', conflict.updatedAt);
    const reopened = act('PENDING', 'SYN_REOPEN', resolved.updatedAt);
    assert.ok(!JSON.stringify(reopened).includes('SYN_CONFLICT'));
    assert.throws(() => act('CONFLICT', 'SYN_CONFLICT', initial.updatedAt), /LEARNING_CASE_STALE/);
    const rows = withLegacyStore(path, store => store.conn.query(
      'SELECT * FROM learning_case_decisions WHERE case_id=? ORDER BY decided_at', [initial.caseId]));
    assert.deepEqual(rows.map(x => [x.previous_status, x.next_status, x.reason_code, x.decision_reason]), [
      ['PENDING','CONFLICT','CONFLICT_REPORTED','SYN_CONFLICT'],
      ['CONFLICT','NO_REUSABLE','CONFLICT_RESOLVED','SYN_RESOLVE'],
      ['NO_REUSABLE','PENDING','REOPENED','SYN_REOPEN'],
    ]);
    assert.deepEqual(rows.map(x => x.expected_updated_at), [initial.updatedAt, conflict.updatedAt, resolved.updatedAt]);
    assert.ok(rows.every(x => x.actor_id === actor.actorId && x.project_id === initial.projectId &&
      x.org_id === initial.orgId && x.source_digest === digest(initial.sourceEvent)));
    withLegacyStore(path, store => {
      const execute = store.conn.execute;
      store.conn.execute = (sql, params) => {
        if (sql.includes('INSERT INTO learning_case_decisions')) throw new Error('SYN_STORAGE_FAILURE');
        return execute(sql, params);
      };
      assert.throws(() => store.learningCaseUpdateStatus(initial.caseId, 'CONFLICT', undefined,
        { actorId: actor.actorId, actorKind: 'operator', expectedUpdatedAt: reopened.updatedAt, reason: 'SYN_FAIL' }),
        /SYN_STORAGE_FAILURE/);
      assert.deepEqual(store.learningCaseGet(initial.caseId), reopened);
    });
  } finally {
    close();
  }
});

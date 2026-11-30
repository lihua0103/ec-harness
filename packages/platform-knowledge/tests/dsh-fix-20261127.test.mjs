/** DSH-001/003/005/006/007 修复回归（docs/DSH-DEFECT-REPORT-2026-11-27.md）。
 *  全部合成数据（A/B 项目、合成身份、临时 sqlite），不读取真实临床资料或真实知识库。
 *  L01 边界之后：学习个案/私人草稿的旧写入口一律 KNOWLEDGE_SAFE_ABSTRACT_REQUIRED 且无持久副作用；
 *  历史个案/草稿由 KnowledgeStore 直接构造合成行（边界之前已存在的形态），读取/隔离/处置语义继续回归。
 *  直接对 src 运行（不构建共享 lib）：
 *  node scripts/run-tests.mjs tests/dsh-fix-20261127.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import {
  KnowledgeService,
  HttpKnowledgeAccess,
  createKnowledgeServiceServer,
  headerIdentityAuthenticator,
} from '../src/index.js';
import { safeChecker } from './fixtures/safe-catalogue.mjs';
import {
  withLegacyStore,
  seedLegacyLearningCase,
  seedLegacyPersonalDraft,
} from './fixtures/legacy-store.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-dshfix-'));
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

const event = (id, kind = 'run.failed') => ({
  eventId: id,
  contributor: 'tester',
  projectionVersion: '1',
  kind,
  runId: `run-${id}`,
  inputDigest: 'a'.repeat(64),
});

const proposalDraft = () => ({
  knowledgeId: 'k.dshfix.method',
  kind: 'technical_method',
  title: '合成方法候选',
  problemSignal: 'p',
  cause: 'c',
  method: 'm',
  scenarios: ['review'],
  edc: [],
  topics: ['dshfix'],
  preconditions: ['p'],
  notApplicable: ['n'],
  counterexamples: ['c'],
  sources: ['s'],
});

/** 存量合成个案：直接写临时库（历史行），不经过已关闭的 learningCaseOpen。 */
const seedCase = (path, over = {}) =>
  withLegacyStore(path, (store) =>
    seedLegacyLearningCase(store, {
      pluginId: 'dm-dvp',
      projectId: 'PROJ-A',
      orgId: '',
      region: '',
      sourceEvent: event(over.eventId ?? 'e1'),
      hypothesisKey: 'h1',
      ...over,
    }),
  );

// ───────────────────────── DSH-001：学习个案项目隔离 ─────────────────────────

test('DSH-001 列表：context.projectId 过滤在分页前生效，省略项目时不扩大到未授权集合', () => {
  const s = makeService();
  try {
    const ctxA = { pluginId: 'dm-dvp', projectId: 'PROJ-A' };
    const ctxB = { pluginId: 'dm-dvp', projectId: 'PROJ-B' };
    // 写入口已关闭：建案被拒且无副作用（原用例用 learningCaseOpen 建三个个案）。
    assert.throws(
      () => s.service.learningCaseOpen(ctxA, { sourceEvent: event('e1'), hypothesisKey: 'h1' }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    assert.deepEqual(s.service.learningCases(ctxA, {}), []);
    // 历史个案：A 项目两个、B 项目一个（同一事件不同假设）。
    const caseA1 = seedCase(s.path, { projectId: 'PROJ-A', eventId: 'e1', hypothesisKey: 'h1' });
    const caseA2 = seedCase(s.path, { projectId: 'PROJ-A', eventId: 'e1', hypothesisKey: 'h2' });
    const caseB = seedCase(s.path, { projectId: 'PROJ-B', eventId: 'e1', hypothesisKey: 'h3' });

    // 指定项目 A：只见 A（修复前：租户级返回含 B）。
    const onlyA = s.service.learningCases(ctxA, {});
    assert.deepEqual(
      onlyA.map((c) => c.projectId),
      ['PROJ-A', 'PROJ-A'],
      '指定 PROJ-A 的清单不得返回其他项目的个案',
    );
    assert.deepEqual(onlyA.map((c) => c.caseId).sort(), [caseA1.caseId, caseA2.caseId].sort());

    // 分页前先按项目过滤：limit=1 只取本项目的一页，B 不得挤占 A 的页。
    const filtered = s.service.learningCases(ctxA, { limit: 1 });
    assert.equal(filtered.length, 1, 'limit=1 只取一页');
    assert.equal(filtered[0]?.projectId, 'PROJ-A', '分页前先按项目过滤，B 不得挤占 A 的页');
    assert.equal(filtered[0]?.caseId === caseA1.caseId || filtered[0]?.caseId === caseA2.caseId, true);

    // 省略项目 = 只读无项目归属的历史行，绝不扩大到各项目（原来租户级通读已不可用）。
    assert.deepEqual(s.service.learningCases({ pluginId: 'dm-dvp' }, {}), [], '省略项目不得变成全项目通配');
    const projectless = seedCase(s.path, { projectId: undefined, eventId: 'e0', hypothesisKey: 'h0' });
    assert.deepEqual(
      s.service.learningCases({ pluginId: 'dm-dvp' }, {}).map((c) => c.caseId),
      [projectless.caseId],
      '省略项目只返回无项目归属的历史个案',
    );
    // 两个项目的个案都仍然可读（各自上下文），B 不会被丢弃。
    assert.deepEqual(s.service.learningCases(ctxB, {}).map((c) => c.caseId), [caseB.caseId]);
  } finally {
    s.close();
  }
});

test('DSH-001 详情/处置/提案：已知 caseId 跨项目一律掩蔽为 NOT_FOUND', () => {
  const s = makeService();
  try {
    const ctxA = { pluginId: 'dm-dvp', projectId: 'PROJ-A' };
    const ctxB = { pluginId: 'dm-dvp', projectId: 'PROJ-B' };
    const caseB = seedCase(s.path, { projectId: 'PROJ-B', eventId: 'e2', hypothesisKey: 'h1' });

    // 声称项目 A 处置 B 的已知个案 → 掩蔽。
    assert.throws(
      () => s.service.learningCaseDispose(ctxA, caseB.caseId, 'NO_REUSABLE', 'x'),
      /LEARNING_CASE_NOT_FOUND/,
      '跨项目处置必须掩蔽',
    );
    // 省略项目时同样掩蔽（省略项目不是通配）。
    assert.throws(
      () => s.service.learningCaseDispose({ pluginId: 'dm-dvp' }, caseB.caseId, 'NO_REUSABLE', 'x'),
      /LEARNING_CASE_NOT_FOUND/,
    );
    // 上下文项目为 B 时合法处置保持可用（保留合法授权读取，不加审批）。
    const ok = s.service.learningCaseDispose({ pluginId: 'dm-dvp', projectId: 'PROJ-B' }, caseB.caseId, 'NO_REUSABLE', 'x');
    assert.equal(ok.status, 'NO_REUSABLE');

    // 提案：跨项目先在个案可见性处掩蔽，不泄露其他项目原个案。
    const caseB2 = seedCase(s.path, { projectId: 'PROJ-B', eventId: 'e3', hypothesisKey: 'h1' });
    // 同项目合法提案也拒绝：提案写入入口已关闭（不再生成候选）。
    assert.throws(
      () =>
        s.service.proposeFromCase(
          ctxB,
          { actorId: 'user:x' },
          { caseId: caseB2.caseId, contributionConfirmed: true, idempotencyKey: 'cross-key', draft: proposalDraft() },
        ),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
      '提案写入入口关闭：合法提案也不落候选',
    );
    assert.throws(
      () =>
        s.service.proposeFromCase(
          ctxA,
          { actorId: 'user:y' },
          { caseId: caseB2.caseId, contributionConfirmed: true, idempotencyKey: 'cross-key', draft: proposalDraft() },
        ),
      /LEARNING_CASE_NOT_FOUND/,
      '跨项目提案先在个案可见性处掩蔽',
    );
    // 即使绕过个案（用同租户幂等键撞库），也必须在可见性处拒绝，不得回传原 caseId/摘要。
    assert.throws(
      () =>
        s.service.proposeFromCase(
          ctxA,
          { actorId: 'user:y' },
          { caseId: caseB2.caseId, contributionConfirmed: true, idempotencyKey: 'cross-key', draft: proposalDraft() },
        ),
      /LEARNING_PROPOSAL_CONFLICT|LEARNING_CASE_NOT_FOUND/,
    );
    // 被拒的提案没有推进 B 的个案。
    assert.equal(s.service.learningCaseVisible(ctxB, caseB2.caseId).status, 'PENDING');
    assert.throws(() => s.service.get(ctxB, 'k.dshfix.method'), /KNOWLEDGE_NOT_FOUND/);
  } finally {
    s.close();
  }
});

test('DSH-001 打开：同事件键已被其他项目占用时不得当作重复返回', () => {
  const s = makeService();
  try {
    const ctxA = { pluginId: 'dm-dvp', projectId: 'PROJ-A' };
    const ctxB = { pluginId: 'dm-dvp', projectId: 'PROJ-B' };
    // 历史：事件键 e9/h9 已属于项目 B（边界之前写入）。
    const caseB = seedCase(s.path, { projectId: 'PROJ-B', eventId: 'e9', hypothesisKey: 'h9' });

    // B 的个案存在时，A 以同一事件键打开：写入口关闭，一律拒绝，不返回 B 的个案。
    assert.throws(
      () => s.service.learningCaseOpen(ctxA, { sourceEvent: event('e9'), hypothesisKey: 'h9' }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
      '写入口关闭后不再存在“返回其他项目个案”的重复语义',
    );
    // 同项目重试打开同样拒绝（打开入口整体关闭），且不产生第二个个案。
    assert.throws(
      () => s.service.learningCaseOpen(ctxB, { sourceEvent: event('e9'), hypothesisKey: 'h9' }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    assert.deepEqual(s.service.learningCases(ctxB, {}).map((c) => c.caseId), [caseB.caseId], '被拒的打开没有新增个案');
    assert.deepEqual(s.service.learningCases(ctxA, {}), [], 'A 看不到 B 的同事件键个案');
    // 跨项目读取/处置仍按 NOT_FOUND 掩蔽。
    assert.throws(
      () => s.service.learningCaseDispose(ctxA, caseB.caseId, 'NO_REUSABLE', 'x'),
      /LEARNING_CASE_NOT_FOUND/,
    );
  } finally {
    s.close();
  }
});

// ───────────────────────── DSH-003：私人草稿租户校验 ─────────────────────────

test('DSH-003 草稿：同 actorId 跨组织/区域更新与删除不得命中他租户草稿', () => {
  const s = makeService();
  try {
    const ownerA = { actorId: 'user:both', orgId: 'acme', region: 'eu' };
    const sameActorUsRegion = { actorId: 'user:both', orgId: 'acme', region: 'us' };
    const sameActorOtherOrg = { actorId: 'user:both', orgId: 'other', region: 'eu' };
    // 历史草稿：直接写临时库（个人草稿创建入口已关闭）。
    const [draft, localDraft] = withLegacyStore(s.path, (store) => [
      seedLegacyPersonalDraft(store, { orgId: 'acme', region: 'eu', owner: 'user:both', title: 't', body: 'b' }),
      seedLegacyPersonalDraft(store, { orgId: '', region: '', owner: 'user:both', title: 'lt', body: 'lb' }),
    ]);

    // 创建入口关闭：拒绝且不新增草稿。
    assert.throws(() => s.service.personalDraftCreate(ownerA, { title: 't', body: 'b' }), /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/);
    assert.throws(
      () => s.service.personalDraftCreate({ actorId: 'user:both' }, { title: 'lt', body: 'lb' }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    assert.equal(s.service.personalDraftsListMine(ownerA).length, 1, '被拒的创建没有新增草稿');

    // 跨区域更新 → 写入口关闭并拒绝；草稿 revision/内容不变（没有命中他租户草稿）。
    assert.throws(
      () => s.service.personalDraftUpdateMine(sameActorUsRegion, draft.draftId, draft.revision, { title: 'hacked' }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    // 本租户本人更新也走同一关闭入口：同样拒绝、同样无副作用。
    assert.throws(
      () => s.service.personalDraftUpdateMine(ownerA, draft.draftId, draft.revision, { title: 't2' }),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    const afterUpdate = s.service.personalDraftsListMine(ownerA);
    assert.equal(afterUpdate.length, 1);
    assert.equal(afterUpdate[0]?.revision, draft.revision);
    assert.equal(afterUpdate[0]?.title, 't');

    // 跨区域/跨组织删除 → 掩蔽 NOT_FOUND；本租户草稿原样保留。
    assert.throws(
      () => s.service.personalDraftDeleteMine(sameActorUsRegion, draft.draftId),
      /PERSONAL_DRAFT_NOT_FOUND/,
    );
    assert.throws(
      () => s.service.personalDraftDeleteMine(sameActorOtherOrg, draft.draftId),
      /PERSONAL_DRAFT_NOT_FOUND/,
    );
    assert.equal(s.service.personalDraftsListMine(ownerA).length, 1, '跨租户删除不得改动本租户草稿');

    // 本租户本人删除/幂等删除保持可用（删除不经过经验写入边界）。
    const tomb = s.service.personalDraftDeleteMine(ownerA, draft.draftId);
    assert.equal(tomb.state, 'DELETED');
    const tomb2 = s.service.personalDraftDeleteMine(ownerA, draft.draftId);
    assert.equal(tomb2.state, 'DELETED', '同租户幂等删除仍返回原墓碑');

    // 无租户身份（本地部署）与带租户身份互相隔离：本地草稿不归租户身份管。
    assert.throws(
      () => s.service.personalDraftDeleteMine(ownerA, localDraft.draftId),
      /PERSONAL_DRAFT_NOT_FOUND/,
      '无租户 ↔ 带租户 之间不得互相命中',
    );
    assert.equal(s.service.personalDraftsListMine({ actorId: 'user:both' }).length, 1);
  } finally {
    s.close();
  }
});

// ───────────────────────── DSH-005：HTTP 学习客户端携带可信主体 ─────────────────────────

test('DSH-005 HttpKnowledgeAccess 学习 open/list/dispose 端到端携带可信主体', async (t) => {
  const s = makeService();
  const principal = { actorId: 'session:wb', orgId: 'acme', region: 'eu' };
  const ctx = { pluginId: 'dm-dvp', projectId: 'PROJ-A', orgId: 'acme', region: 'eu' };
  // 历史个案：主体所属租户/项目的历史行（读取/处置面继续回归）。
  const legacyCase = withLegacyStore(s.path, (store) =>
    seedLegacyLearningCase(store, {
      caseId: 'case-http',
      pluginId: 'dm-dvp',
      projectId: 'PROJ-A',
      orgId: 'acme',
      region: 'eu',
      sourceEvent: event('e-http'),
      hypothesisKey: 'h-http',
    }),
  );
  const legacyDraft = withLegacyStore(s.path, (store) =>
    seedLegacyPersonalDraft(store, {
      orgId: 'acme', region: 'eu', owner: 'session:wb', title: '我的草稿', body: '先看异常清单',
    }),
  );
  const server = createKnowledgeServiceServer({
    service: s.service,
    authenticator: headerIdentityAuthenticator({ token: 'chan-tok' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  t.after(() => {
    server.close();
    s.close();
  });

  const client = new HttpKnowledgeAccess(`http://127.0.0.1:${port}/`, 'chan-tok');
  // 打开入口关闭：经 HTTP 也是明确拒绝（400），不产生个案。
  await assert.rejects(
    () => client.learningCaseOpen(principal, ctx, { sourceEvent: event('e-http'), hypothesisKey: 'h-http' }),
    /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
  );
  // 创建入口关闭：私人草稿写入同样拒绝。
  await assert.rejects(
    () => client.personalDraftCreate(principal, { pluginId: 'dm-dvp', title: 't', body: 'b' }),
    /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
  );

  const listed = await client.learningCases(principal, ctx, {});
  assert.equal(listed.length, 1, '被拒的打开没有新增个案');
  assert.equal(listed[0]?.caseId, legacyCase.caseId);
  assert.equal(listed[0]?.projectId, 'PROJ-A');
  assert.equal(listed[0]?.orgId, 'acme', '租户来自连接主体，历史行按同一租户读取');

  const drafts = await client.personalDraftListMine(principal);
  assert.deepEqual(drafts.map((d) => d.draftId), [legacyDraft.draftId], '私人草稿按连接主体读取');

  const disposed = await client.learningCaseDispose(principal, ctx, legacyCase.caseId, 'NO_REUSABLE', 'done');
  assert.equal(disposed.status, 'NO_REUSABLE');

  // 服务端仍要求主体头：不带 subject 的请求 401（主体断言只能来自受信上游，不由请求体携带）。
  const raw = await fetch(`http://127.0.0.1:${port}/learning/cases/list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer chan-tok' },
    body: JSON.stringify({ context: ctx }),
  });
  assert.equal(raw.status, 401);
  const payload = await raw.json();
  // 服务端对一切认证失败统一返回 401 KNOWLEDGE_AUTH_REQUIRED（不泄露失败原因细节）。
  assert.equal(payload.error, 'KNOWLEDGE_AUTH_REQUIRED');
});
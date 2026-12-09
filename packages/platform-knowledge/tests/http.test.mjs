/** L1 权威服务 HTTP 面：认证失败关闭、两客户端同服务、主体/租户来自连接而非请求体、
 *  越权与不存在对无权限方不可区分（404 掩蔽）、错误日志不含正文。
 *  L01 边界之后：/drafts/create 与 /learning/cases/open 等旧写入口返回 400 KNOWLEDGE_SAFE_ABSTRACT_REQUIRED，
 *  读取面改用固定手写 SafeSeed 产出的记录或 store 构造的历史行。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { KnowledgeService, createKnowledgeServiceServer, headerIdentityAuthenticator } from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';
import {
  withLegacyStore,
  seedLegacyLearningCase,
  seedLegacyPersonalDraft,
} from './fixtures/legacy-store.mjs';

const setup = async (seed) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-http-'));
  const path = join(root, 'knowledge.sqlite');
  // 历史行（边界之前已存在）在服务打开前直接写临时库：只读使用，不经由待测写入口。
  if (seed) withLegacyStore(path, seed);
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'secret-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (path, { subject, orgId, region, token = 'secret-token', body } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (subject !== undefined) headers['x-dsh-subject'] = subject;
    if (orgId !== undefined) headers['x-dsh-org'] = orgId;
    if (region !== undefined) headers['x-dsh-region'] = region;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, payload: await response.json() };
  };
  return { root, path, service, server, call, url: `http://127.0.0.1:${port}` };
};

const teardown = ({ root, service, server }) => {
  server.close();
  service.close();
  rmSync(root, { recursive: true, force: true });
};

test('健康检查、认证失败关闭、未知路由 404', async () => {
  const ctx = await setup();
  try {
    const health = await fetch(`${ctx.url}/health`);
    assert.equal(health.status, 200);
    const noToken = await ctx.call('/preferences/get', { token: null, subject: 'user:a' });
    assert.equal(noToken.status, 401);
    assert.equal(noToken.payload.error, 'KNOWLEDGE_AUTH_REQUIRED');
    const wrongToken = await ctx.call('/preferences/get', { token: 'wrong', subject: 'user:a' });
    assert.equal(wrongToken.status, 401);
    const missingSubject = await ctx.call('/preferences/get', {});
    assert.equal(missingSubject.status, 401);
    assert.equal(missingSubject.payload.error, 'KNOWLEDGE_AUTH_REQUIRED', '认证错误统一掩蔽：没有主体断言就没有身份');
    const unknown = await ctx.call('/no/such/route', { subject: 'user:a' });
    assert.equal(unknown.status, 404);
  } finally {
    teardown(ctx);
  }
});

test('两台客户端（两个主体）经同一服务：甲的偏好乙不可见', async () => {
  const ctx = await setup();
  try {
    const jia = { subject: 'user:jia', orgId: 'acme', region: 'eu' };
    const set = await ctx.call('/preferences/set', {
      ...jia, body: { key: 'review.summaryOrder', value: 'exceptionsFirst', expectedRevision: 0 },
    });
    assert.equal(set.status, 200);
    assert.equal(set.payload.result.revision, 1);
    const mine = await ctx.call('/preferences/get', { ...jia });
    assert.equal(mine.payload.result.length, 1, '/preferences/get 直接返回本人条目数组');
    const yi = await ctx.call('/preferences/get', { subject: 'user:yi', orgId: 'acme', region: 'eu' });
    assert.deepEqual(yi.payload.result, [], '乙得不到甲的条目、计数或正文');
    // 请求体伪造身份无效：owner 来自连接头
    const forged = await ctx.call('/preferences/set', {
      subject: 'user:yi', orgId: 'acme', region: 'eu',
      body: { key: 'review.summaryOrder', value: 'chronological', expectedRevision: 0, owner: 'user:jia' },
    });
    assert.equal(forged.status, 200);
    assert.equal(forged.payload.result.owner, 'user:yi', 'body 里的 owner 字段被忽略');
    assert.deepEqual((await ctx.call('/preferences/get', { ...jia })).payload.result[0].value, 'exceptionsFirst');
    // 版本冲突经 HTTP 如实映射 409
    const stale = await ctx.call('/preferences/set', {
      ...jia, body: { key: 'review.summaryOrder', value: 'asIs', expectedRevision: 0 },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.payload.error, 'PREFERENCE_REVISION_STALE');
  } finally {
    teardown(ctx);
  }
});

test('私人草稿经服务隔离；快照解析按连接租户过滤；租户越权上下文被拒', async () => {
  // 历史私人草稿：甲（acme/eu）的一条存量行，供读取面回归。
  const ctx = await setup((store) =>
    seedLegacyPersonalDraft(store, {
      orgId: 'acme', region: 'eu', owner: 'user:jia', title: '我的排查习惯', body: '先看异常清单',
    }),
  );
  try {
    // 预置 acme 组织的一条 ACTIVE 知识（快照只绑 ACTIVE；claims/coverage 最小套件）
    // 固定手写 SafeSeed（claimK1）：claims 来自目录的 validationStrategy。
    const context = { pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu' };
    const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
    const captured = ctx.service.capture(
      { pluginId: 'demo', orgId: 'acme', region: 'eu' },
      safeSeed('demo.k1', 'claimK1'),
    );
    assert.deepEqual(captured.claims, ['claim k1']);
    ctx.service.registerValidator('demo', {
      id: 'suite-k1', version: '1', knowledgeIds: ['demo.k1'],
      coverage: [{ knowledgeId: 'demo.k1', candidateDigest: captured.contentDigest, claims: ['claim k1'] }],
      cases: [
        { id: 'pos', group: 'positive', input: 1, expected: 1 },
        { id: 'neg', group: 'negative', input: 2, expected: 2 },
        { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
      ],
      execute: async (_record, testCase) => testCase.input,
    });
    await ctx.service.validate(context, 'demo.k1', captured.revision, 'suite-k1', validator);

    // 草稿写入入口关闭：明确拒绝（400）且不新增草稿。
    const created = await ctx.call('/drafts/create', {
      subject: 'user:jia', orgId: 'acme', region: 'eu',
      body: { pluginId: 'demo', title: '我的排查习惯', body: '先看异常清单' },
    });
    assert.equal(created.status, 400);
    assert.equal(created.payload.error, 'KNOWLEDGE_SAFE_ABSTRACT_REQUIRED');
    const jiaList = await ctx.call('/drafts/list', { subject: 'user:jia', orgId: 'acme', region: 'eu' });
    assert.equal(jiaList.payload.result.length, 1, '被拒的创建没有新增草稿');
    // 乙看不到甲的私人草稿
    const yiList = await ctx.call('/drafts/list', { subject: 'user:yi', orgId: 'acme', region: 'eu' });
    assert.deepEqual(yiList.payload.result, [], '乙看不到甲的私人草稿');
    // 更新入口同样关闭：越权与本人得到同一个 400，不泄露草稿是否存在。
    const yiUpdate = await ctx.call('/drafts/update', {
      subject: 'user:yi', orgId: 'acme', region: 'eu',
      body: { draftId: jiaList.payload.result[0].draftId, expectedRevision: 1, body: '篡改' },
    });
    assert.equal(yiUpdate.status, 400);
    assert.equal(yiUpdate.payload.error, 'KNOWLEDGE_SAFE_ABSTRACT_REQUIRED');
    const jiaUpdate = await ctx.call('/drafts/update', {
      subject: 'user:jia', orgId: 'acme', region: 'eu',
      body: { draftId: jiaList.payload.result[0].draftId, expectedRevision: 1, body: '篡改' },
    });
    assert.equal(jiaUpdate.status, 400);
    const stillJia = await ctx.call('/drafts/list', { subject: 'user:jia', orgId: 'acme', region: 'eu' });
    assert.equal(stillJia.payload.result[0].body, '先看异常清单', '被拒的更新没有改动草稿');
    // 删除面保留 404 掩蔽：越权与不存在对无权限方不可区分。
    const yiDelete = await ctx.call('/drafts/delete', {
      subject: 'user:yi', orgId: 'acme', region: 'eu',
      body: { draftId: jiaList.payload.result[0].draftId },
    });
    assert.equal(yiDelete.status, 404, '越权与不存在对无权限方不可区分');
    assert.equal(yiDelete.payload.error, 'PERSONAL_DRAFT_NOT_FOUND');
    const missingDelete = await ctx.call('/drafts/delete', {
      subject: 'user:yi', orgId: 'acme', region: 'eu', body: { draftId: 'draft-missing' },
    });
    assert.equal(missingDelete.status, 404);
    assert.equal(missingDelete.payload.error, 'PERSONAL_DRAFT_NOT_FOUND');
    assert.equal(
      (await ctx.call('/drafts/list', { subject: 'user:jia', orgId: 'acme', region: 'eu' })).payload.result.length,
      1,
      '越权删除不得改动甲的草稿',
    );
    // 快照解析：租户来自连接（x-dsh-org），请求体携带的 orgId 必须一致否则拒绝
    const snapshot = await ctx.call('/snapshot/resolve', {
      subject: 'user:jia', orgId: 'acme', region: 'eu',
      body: { pluginId: 'demo', projectId: 'P-1' },
    });
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.payload.result.total, 1);
    const escalated = await ctx.call('/snapshot/resolve', {
      subject: 'user:jia', orgId: 'acme', region: 'eu',
      body: { pluginId: 'demo', projectId: 'P-1', orgId: 'other' },
    });
    assert.equal(escalated.status, 400, '请求体不能改写租户');
  } finally {
    teardown(ctx);
  }
});

test('学习个案与发布面经服务：身份派生租户、错误掩蔽', async () => {
  const ctx = await setup((store) =>
    seedLegacyLearningCase(store, {
      caseId: 'case-http-1',
      pluginId: 'demo',
      projectId: 'P-1',
      orgId: 'acme',
      region: 'eu',
      sourceEvent: {
        eventId: 'run-9', contributor: 'platform-control', projectionVersion: '1',
        kind: 'run.failed', runId: 'run-9',
      },
      hypothesisKey: 'h1',
    }),
  );
  try {
    const context = { pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu' };
    // 个案打开入口恢复：同事件键重开幂等返回原个案（duplicate），不新增行。
    const opened = await ctx.call('/learning/cases/open', {
      subject: 'user:agent', orgId: 'acme', region: 'eu',
      body: {
        context,
        sourceEvent: {
          eventId: 'run-9', contributor: 'platform-control', projectionVersion: '1',
          kind: 'run.failed', runId: 'run-9',
        },
        hypothesisKey: 'h1',
      },
    });
    assert.equal(opened.status, 200);
    assert.equal(opened.payload.result.duplicate, true);
    assert.equal(opened.payload.result.case.caseId, 'case-http-1');
    // 读取面：历史个案按连接主体派生的租户可见；另一组织看不到。
    const mine = await ctx.call('/learning/cases/list', {
      subject: 'user:agent', orgId: 'acme', region: 'eu', body: { context },
    });
    assert.equal(mine.status, 200);
    assert.equal(mine.payload.result.length, 1, '幂等重开没有新增个案');
    assert.equal(mine.payload.result[0].caseId, 'case-http-1');
    assert.equal(mine.payload.result[0].orgId, 'acme');
    const otherList = await ctx.call('/learning/cases/list', {
      subject: 'user:agent', orgId: 'other', region: 'eu',
      body: { context: { ...context, orgId: 'other' } },
    });
    assert.deepEqual(otherList.payload.result, []);
    // 跨租户处置掩蔽为 404（与不存在不可区分）。
    const foreignDispose = await ctx.call('/learning/cases/dispose', {
      subject: 'user:agent', orgId: 'other', region: 'eu',
      body: { context: { ...context, orgId: 'other' }, caseId: 'case-http-1', disposition: 'NO_REUSABLE' },
    });
    assert.equal(foreignDispose.status, 404);
    assert.equal(foreignDispose.payload.error, 'LEARNING_CASE_NOT_FOUND');
    // 发布/撤回是 operator 治理动作：header 通道不携带 kind，任何经该通道的撤回请求
    // 必须在触碰台账之前被拒（不存在的 release 与无权限同样失败关闭）。
    const missing = await ctx.call('/releases/withdraw', {
      subject: 'release:manager', orgId: 'acme', region: 'eu',
      body: { releaseId: 'release:missing', reason: 'x' },
    });
    assert.equal(missing.status, 403, '非 operator 主体不得撤回');
    assert.match(String(missing.payload.error), /RELEASE_AUTHORITY_REQUIRED/);
  } finally {
    teardown(ctx);
  }
});
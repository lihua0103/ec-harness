/** learningCases 的 options.caseId 精确核验：主键直取（不先取列表再找）、scope 精确匹配
 *  （缺省项目看不到有项目个案）、不可见或不存在按列表语义返回 []、status 叠加过滤、
 *  caseId 形态非法/类型错误按既有 KNOWLEDGE_ID_INVALID 拒绝、未传 caseId 行为不变。
 *  进程内服务与 HTTP 面各测一轮。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { KnowledgeService, createKnowledgeServiceServer, headerIdentityAuthenticator } from '../lib/index.js';
import { safeChecker } from './fixtures/safe-catalogue.mjs';
import { withLegacyStore, seedLegacyLearningCase } from './fixtures/legacy-store.mjs';

const context = (overrides = {}) => ({ pluginId: 'dm-dvp', projectId: 'PROJ-A', orgId: 'acme', region: 'eu', ...overrides });

const makeSeededService = (seedCaseId) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-case-lookup-'));
  const path = join(root, 'knowledge.sqlite');
  // 历史个案在服务打开前直接写临时库：只读使用，不经由待测写入口。
  const seeded = withLegacyStore(path, (store) =>
    seedLegacyLearningCase(store, {
      caseId: seedCaseId,
      pluginId: 'dm-dvp',
      projectId: 'PROJ-A',
      orgId: 'acme',
      region: 'eu',
      sourceEvent: {
        eventId: 'run-42', contributor: 'platform-control', projectionVersion: '1',
        kind: 'run.failed', runId: 'run-42',
      },
      hypothesisKey: 'h1',
    }),
  );
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  return {
    root,
    service,
    caseId: seeded.caseId,
    close: () => {
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

test('caseId 精确取单条：主键直取不经过清单路径；未传 caseId 行为不变', () => {
  const ctx = makeSeededService('case-lookup-1');
  try {
    const store = ctx.service.legacyStore;
    const original = store.learningCasesList.bind(store);
    store.learningCasesList = () => {
      throw new Error('LIST_PATH_MUST_NOT_BE_USED');
    };
    try {
      const found = ctx.service.learningCases(context(), { caseId: ctx.caseId });
      assert.deepEqual(found.map((record) => record.caseId), ['case-lookup-1'], '单条核验不先取列表再找');
    } finally {
      store.learningCasesList = original;
    }
    assert.deepEqual(ctx.service.learningCases(context()).map((record) => record.caseId), ['case-lookup-1'], '未传 caseId 仍走清单');
  } finally {
    ctx.close();
  }
});

test('caseId 核验：status 叠加、scope 精确匹配、不存在返回 []、形态非法/类型错误按既有码拒绝', () => {
  const ctx = makeSeededService('case-lookup-2');
  try {
    const service = ctx.service;
    assert.deepEqual(
      service.learningCases(context(), { caseId: ctx.caseId, status: 'PENDING' }).map((record) => record.caseId),
      ['case-lookup-2'],
    );
    assert.deepEqual(service.learningCases(context(), { caseId: ctx.caseId, status: 'PROPOSED' }), [], 'status 不匹配按清单语义返回 []');
    assert.deepEqual(service.learningCases(context({ projectId: 'PROJ-B' }), { caseId: ctx.caseId }), [], '别的项目不可见');
    const projectless = { ...context() };
    delete projectless.projectId;
    assert.deepEqual(service.learningCases(projectless, { caseId: ctx.caseId }), [], '缺省项目不能查有项目的个案');
    assert.deepEqual(service.learningCases(context(), { caseId: randomUUID() }), [], '形态合法但不存在返回 []');
    assert.throws(() => service.learningCases(context(), { caseId: 'bad id!' }), /KNOWLEDGE_ID_INVALID/, '形态非法按既有码拒绝');
    assert.throws(() => service.learningCases(context(), { caseId: 42 }), /KNOWLEDGE_ID_INVALID/, '类型错误按既有码拒绝');
  } finally {
    ctx.close();
  }
});

test('HTTP 面：/learning/cases/list 带 caseId 精确核验与掩蔽', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-case-lookup-http-'));
  const path = join(root, 'knowledge.sqlite');
  withLegacyStore(path, (store) =>
    seedLegacyLearningCase(store, {
      caseId: 'case-lookup-http-1',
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
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'secret-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const call = async (body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/learning/cases/list`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-token',
        'x-dsh-subject': 'user:agent',
        'x-dsh-org': 'acme',
        'x-dsh-region': 'eu',
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, payload: await response.json() };
  };
  try {
    const ctx = { pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu' };
    const found = await call({ context: ctx, caseId: 'case-lookup-http-1' });
    assert.equal(found.status, 200);
    assert.deepEqual(found.payload.result.map((record) => record.caseId), ['case-lookup-http-1']);
    const statusMismatch = await call({ context: ctx, caseId: 'case-lookup-http-1', status: 'PROPOSED' });
    assert.deepEqual(statusMismatch.payload.result, [], 'status 叠加不匹配返回 []');
    const hidden = await call({ context: { ...ctx, projectId: 'P-2' }, caseId: 'case-lookup-http-1' });
    assert.deepEqual(hidden.payload.result, [], '别的项目不可见');
    const missing = await call({ context: ctx, caseId: randomUUID() });
    assert.deepEqual(missing.payload.result, [], '不存在返回 []');
    const badType = await call({ context: ctx, caseId: 42 });
    assert.equal(badType.status, 400);
    assert.equal(badType.payload.error, 'KNOWLEDGE_ID_INVALID', '类型错误按既有码拒绝');
  } finally {
    server.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

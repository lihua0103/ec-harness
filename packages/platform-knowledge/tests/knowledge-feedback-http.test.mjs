/** Phase 0 反馈账生产写入面：POST /knowledge/feedback（KNOWLEDGE-UPGRADE-PLAN-20261221 ⑥ 反馈账行）。
 *  全部合成夹具：临时 sqlite 库 + header 身份通道。核对：租户来自连接身份（体自报越权 400）、
 *  RETRIEVED/USED 落账且幂等、runId 合同（缺 runId 400）、未知形状拒绝、CORRECTED 主体闸 403、
 *  修订非法拒绝。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { KnowledgeService, createKnowledgeServiceServer, headerIdentityAuthenticator } from '../lib/index.js';
import { KnowledgeStore } from '../lib/store.js';

const setup = async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-feedback-http-'));
  const path = join(root, 'knowledge.sqlite');
  const seeder = new KnowledgeStore(path);
  try {
    seeder.insert(
      {
        knowledgeId: 'k-fb-http', scope: 'plugin', pluginId: 'demo', projectId: undefined,
        kind: 'technical_method', title: '反馈夹具', problemSignal: '信号', cause: '原因', method: '方法',
        scenarios: [], edc: [], topics: ['feedback'], preconditions: ['前置'], notApplicable: [],
        counterexamples: ['反例'], sources: ['manual'], claims: [],
      },
      0,
    );
  } finally {
    seeder.close();
  }
  const service = new KnowledgeService(path);
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'secret-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (route, { kind, body, headers } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-token',
        'x-dsh-subject': 'harness-1',
        ...(kind !== undefined ? { 'x-dsh-kind': kind } : {}),
        ...headers,
      },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, payload: await response.json() };
  };
  return { root, service, server, call };
};

const teardown = ({ root, service, server }) => {
  server.close();
  service.close();
  rmSync(root, { recursive: true, force: true });
};

const body = (overrides = {}) => ({
  context: { pluginId: 'demo' },
  knowledgeId: 'k-fb-http',
  revision: 1,
  kind: 'RETRIEVED',
  runId: 'run-fb-1',
  ...overrides,
});

test('RETRIEVED 经 /knowledge/feedback 落账，同主体重复提交幂等返回原行', async () => {
  const ctx = await setup();
  try {
    const first = await ctx.call('/knowledge/feedback', { kind: 'agent', body: body() });
    assert.equal(first.status, 200);
    assert.equal(first.payload.ok, true);
    assert.equal(first.payload.result.kind, 'RETRIEVED');
    assert.equal(first.payload.result.knowledgeId, 'k-fb-http');
    assert.equal(first.payload.result.revision, 1);
    assert.equal(first.payload.result.duplicate, false);
    const second = await ctx.call('/knowledge/feedback', { kind: 'agent', body: body() });
    assert.equal(second.status, 200);
    assert.equal(second.payload.result.duplicate, true);
    assert.equal(second.payload.result.feedbackId, first.payload.result.feedbackId);
    // USED 同样要求 runId 并可落账（另一 run 独立成行）。
    const used = await ctx.call('/knowledge/feedback', { kind: 'agent', body: body({ kind: 'USED', runId: 'run-fb-2' }) });
    assert.equal(used.status, 200);
    assert.equal(used.payload.result.kind, 'USED');
    assert.equal(used.payload.result.duplicate, false);
  } finally {
    teardown(ctx);
  }
});

test('RETRIEVED 缺 runId 按既有合同拒绝（FEEDBACK_RUN_REQUIRED 400）', async () => {
  const ctx = await setup();
  try {
    const { runId, ...withoutRun } = body();
    const denied = await ctx.call('/knowledge/feedback', { kind: 'agent', body: withoutRun });
    assert.equal(denied.status, 400);
    assert.equal(denied.payload.error, 'FEEDBACK_RUN_REQUIRED');
  } finally {
    teardown(ctx);
  }
});

test('未知字段与非法修订被路由白名单拒绝（KNOWLEDGE_FEEDBACK_SHAPE_INVALID 400）', async () => {
  const ctx = await setup();
  try {
    const withNote = await ctx.call('/knowledge/feedback', { kind: 'agent', body: body({ note: '自由文本不得入账' }) });
    assert.equal(withNote.status, 400);
    assert.equal(withNote.payload.error, 'KNOWLEDGE_FEEDBACK_SHAPE_INVALID');
    const withRevision = await ctx.call('/knowledge/feedback', { kind: 'agent', body: body({ revision: 0 }) });
    assert.equal(withRevision.status, 400);
    assert.equal(withRevision.payload.error, 'KNOWLEDGE_FEEDBACK_SHAPE_INVALID');
    const withRunType = await ctx.call('/knowledge/feedback', { kind: 'agent', body: body({ runId: 7 }) });
    assert.equal(withRunType.status, 400);
    assert.equal(withRunType.payload.error, 'KNOWLEDGE_FEEDBACK_SHAPE_INVALID');
  } finally {
    teardown(ctx);
  }
});

test('请求体自报租户越权拒绝（KNOWLEDGE_SCOPE_ESCALATION 403）', async () => {
  const ctx = await setup();
  try {
    const escalated = await ctx.call('/knowledge/feedback', {
      kind: 'agent',
      body: body({ context: { pluginId: 'demo', orgId: 'other-org' } }),
    });
    // G18（CR）：学习面/反馈面租户越权按治理语义映射 403（非 400）。
    assert.equal(escalated.status, 403);
    assert.equal(escalated.payload.error, 'KNOWLEDGE_SCOPE_ESCALATION');
  } finally {
    teardown(ctx);
  }
});

test('非 operator 主体记 CORRECTED 被拒（FEEDBACK_CORRECTION_PRINCIPAL_INVALID 403）', async () => {
  const ctx = await setup();
  try {
    const denied = await ctx.call('/knowledge/feedback', {
      kind: 'agent',
      body: body({ kind: 'CORRECTED', runId: undefined, correctionCode: 'INCORRECT' }),
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.payload.error, 'FEEDBACK_CORRECTION_PRINCIPAL_INVALID');
  } finally {
    teardown(ctx);
  }
});

test('目标知识不存在按 404 掩蔽（对无权限方不可区分）', async () => {
  const ctx = await setup();
  try {
    const missing = await ctx.call('/knowledge/feedback', {
      kind: 'agent',
      body: body({ knowledgeId: 'k-fb-missing' }),
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.payload.error, 'KNOWLEDGE_NOT_FOUND');
  } finally {
    teardown(ctx);
  }
});

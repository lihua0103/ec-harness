// KNW-16 回归：/scope/promote 路由——非 operator 主体在路由闸被拒（KNOWLEDGE_VALIDATION_FORBIDDEN → 403），
// operator 走通受控提升（另建候选，201），体缺必填字段 400。全部用临时目录合成库与本地 HTTP 服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { KnowledgeService, createKnowledgeServiceServer, headerIdentityAuthenticator } from '../lib/index.js';
import { KnowledgeStore } from '../lib/store.js';

const setup = async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-scope-promotion-http-'));
  const path = join(root, 'knowledge.sqlite');
  const seeder = new KnowledgeStore(path);
  try {
    seeder.insert(
      {
        knowledgeId: 'k-promote-http', scope: 'plugin', pluginId: 'demo',
        kind: 'technical_method', title: '标题', problemSignal: '信号', cause: '原因', method: '方法',
        scenarios: [], edc: [], topics: ['topic-a'], preconditions: ['前置'], notApplicable: [],
        counterexamples: ['反例'], sources: ['manual'], claims: ['claim-a'],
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
  const call = async (route, { kind, body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-token',
        'x-dsh-subject': 'owner-1',
        'x-dsh-org': 'acme',
        'x-dsh-region': 'eu',
        ...(kind !== undefined ? { 'x-dsh-kind': kind } : {}),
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

const promoteBody = () => ({
  knowledgeId: 'k-promote-http',
  revision: 1,
  target: { scope: 'shared' },
  idempotencyKey: 'idem-http-1',
  authorization: { approvedBy: 'user:boss', note: '升 shared' },
});

test('operator 经 /scope/promote 提升成功（201，另建候选）', async () => {
  const ctx = await setup();
  try {
    const ok = await ctx.call('/scope/promote', { kind: 'operator', body: promoteBody() });
    assert.equal(ok.status, 201);
    assert.equal(ok.payload.ok, true);
    assert.ok(ok.payload.result.created.knowledgeId.startsWith('shared-'));
    assert.equal(ok.payload.result.created.scope, 'shared');
    assert.equal(ok.payload.result.created.state, 'CANDIDATE');
    assert.equal(ok.payload.result.source.knowledgeId, 'k-promote-http');
  } finally {
    teardown(ctx);
  }
});

test('agent 主体经 /scope/promote 被路由闸拒绝（KNOWLEDGE_VALIDATION_FORBIDDEN → 403）', async () => {
  const ctx = await setup();
  try {
    const denied = await ctx.call('/scope/promote', { kind: 'agent', body: promoteBody() });
    assert.equal(denied.status, 403);
    assert.equal(denied.payload.error, 'KNOWLEDGE_VALIDATION_FORBIDDEN');
    const probe = new KnowledgeStore(ctx.service.storePath);
    try {
      assert.equal(probe.get('k-promote-http').state, 'CANDIDATE', '路由闸拒绝后只留下源候选');
      assert.ok(probe.auditExport().every((row) => row.operation !== 'SCOPE_PROMOTED'), '拒绝后无提升事件');
    } finally {
      probe.close();
    }
  } finally {
    teardown(ctx);
  }
});

test('体缺必填字段（authorization）→ 400', async () => {
  const ctx = await setup();
  try {
    const { authorization: _omitted, ...broken } = promoteBody();
    const bad = await ctx.call('/scope/promote', { kind: 'operator', body: broken });
    assert.equal(bad.status, 400);
    assert.equal(bad.payload.error, 'KNOWLEDGE_PROMOTION_REQUEST_INVALID');
  } finally {
    teardown(ctx);
  }
});

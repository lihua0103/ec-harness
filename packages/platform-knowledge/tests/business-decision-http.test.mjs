// KNW-11 回归：/business-decision 路由——非 operator 主体在路由闸被拒（KNOWLEDGE_VALIDATION_FORBIDDEN），
// operator 走通业务裁定（记录 ACTIVE、按受众登记许可）。全部用临时目录合成库与本地 HTTP 服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { KnowledgeService, createKnowledgeServiceServer, headerIdentityAuthenticator } from '../lib/index.js';
import { KnowledgeStore } from '../lib/store.js';

const setup = async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-business-decision-http-'));
  const path = join(root, 'knowledge.sqlite');
  // 业务裁定候选先经 store 直写落库（复核面与验证面都不收 project_decision）。
  const seeder = new KnowledgeStore(path);
  try {
    seeder.insert(
      {
        knowledgeId: 'k-bd-http', scope: 'project', pluginId: 'demo', projectId: 'project-a',
        kind: 'project_decision', title: '裁定', problemSignal: '信号', cause: '原因', method: '方法',
        scenarios: [], edc: [], topics: ['decision'], preconditions: ['前置'], notApplicable: [],
        counterexamples: ['反例'], sources: ['manual'], claims: ['claim-a'],
      },
      0,
    );
  } finally {
    seeder.close();
  }
  const service = new KnowledgeService(path);
  service.setBusinessOwnerResolver((projectId) => (projectId === 'project-a' ? ['owner-1'] : undefined));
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

const body = () => ({
  knowledgeId: 'k-bd-http',
  revision: 1,
  decisionRef: 'ticket-bd-1',
  purpose: 'audit-review',
  objectScope: ['project-a'],
  basis: ['ticket-basis-1'],
  reevaluateWhen: '2026-06-01',
  audience: ['user:a'],
  consumerRole: 'reviewer',
  region: 'eu',
  validUntil: '2026-12-31',
});

test('agent 主体经 /business-decision 被路由闸拒绝（KNOWLEDGE_VALIDATION_FORBIDDEN）', async () => {
  const ctx = await setup();
  try {
    const denied = await ctx.call('/business-decision', { kind: 'agent', body: body() });
    assert.equal(denied.status, 400);
    assert.equal(denied.payload.error, 'KNOWLEDGE_VALIDATION_FORBIDDEN');
    const probe = new KnowledgeStore(ctx.service.storePath);
    try {
      assert.equal(probe.get('k-bd-http').state, 'CANDIDATE', '路由闸拒绝后记录仍为候选');
      assert.equal(probe.consumption.licenseList('k-bd-http', 1).length, 0);
    } finally {
      probe.close();
    }
  } finally {
    teardown(ctx);
  }
});

test('operator 主体走通业务裁定：200，结果 ACTIVE 且受众许可已登记', async () => {
  const ctx = await setup();
  try {
    const allowed = await ctx.call('/business-decision', { kind: 'operator', body: body() });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.payload.ok, true);
    assert.equal(allowed.payload.result.lifecycle, 'ACTIVE');
    assert.equal(allowed.payload.result.decisionRef, 'ticket-bd-1');
    assert.equal(allowed.payload.result.licenseIds.length, 1);
    const probe = new KnowledgeStore(ctx.service.storePath);
    try {
      assert.equal(probe.get('k-bd-http').state, 'ACTIVE');
      const licenses = probe.consumption.licenseList('k-bd-http', 1);
      assert.equal(licenses.length, 1);
      assert.equal(licenses[0].license.subject, 'user:a');
    } finally {
      probe.close();
    }
  } finally {
    teardown(ctx);
  }
});

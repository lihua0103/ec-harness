/** 只读内容投影路由 POST /knowledge/read：operator/service 凭据按修订读回候选的 title、topics、
 *  abstraction 六字段、state 与 claims；agent 凭据被拒（403）、未知知识 404、缺入参 400；
 *  非生产 header-only operator 通过，无凭据与生产 header-only 被拒（401）。全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';
import { createKnowledgeServiceServer, credentialAuthenticator, headerIdentityAuthenticator } from '../src/http.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const ctx = { pluginId: 'dm-dvp' };
const HEADER_TOKEN = 'knowledge-read-header-credential';
const OPERATOR_TOKEN = 'knowledge-read-operator-credential';
const SERVICE_TOKEN = 'knowledge-read-service-credential';
const AGENT_TOKEN = 'knowledge-read-agent-credential';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'km-knowledge-read-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: HEADER_TOKEN }),
    serviceAuthenticator: credentialAuthenticator([
      { token: OPERATOR_TOKEN, principal: { actorId: 'operator-test', kind: 'operator' } },
      { token: SERVICE_TOKEN, principal: { actorId: 'service:platform-control', kind: 'service' } },
      { token: AGENT_TOKEN, principal: { actorId: 'agent-test', kind: 'agent' } },
    ]),
  });
  const address = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  });
  t.after(() => { server.close(); service.close(); rmSync(root, { recursive: true, force: true }); });
  const call = async (body, { credential = OPERATOR_TOKEN, kind, headers: extra = {} } = {}) => {
    const headers = { 'content-type': 'application/json', ...extra };
    if (credential !== undefined && credential !== null) headers.authorization = `Bearer ${credential}`;
    if (kind !== undefined) headers['x-dsh-kind'] = kind;
    const response = await fetch(`http://127.0.0.1:${address.port}/knowledge/read`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, json: await response.json().catch(() => ({})) };
  };
  return { service, call };
}

test('/knowledge/read 以 operator 主体读回候选内容投影与 abstraction 六字段', async (t) => {
  const { service, call } = await fixture(t);
  const record = service.capture(ctx, safeSeed('p.read.one', 'generic'));
  const response = await call({ pluginId: 'dm-dvp', knowledgeId: record.knowledgeId, revision: record.revision });
  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);
  const content = response.json.result;
  assert.equal(content.knowledgeId, record.knowledgeId);
  assert.equal(content.revision, record.revision);
  assert.equal(content.title, 'Safe abstraction 1.0.0');
  assert.deepEqual(content.topics, []);
  assert.equal(content.state, 'CANDIDATE');
  assert.deepEqual(content.claims, ['synthetic method claim']);
  assert.equal(content.method, 'Apply the synthetic demo transformation');
  assert.deepEqual(content.abstraction, {
    applicability: ['Synthetic demo records only'],
    method: 'Apply the synthetic demo transformation',
    validationStrategy: 'synthetic method claim',
    limitations: ['Not a real clinical rule'],
    syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
    version: '1.0.0',
  });
  const byService = await call(
    { pluginId: 'dm-dvp', knowledgeId: record.knowledgeId, revision: record.revision },
    { credential: SERVICE_TOKEN },
  );
  assert.equal(byService.status, 200, 'service 凭据通过');
  assert.equal(byService.json.result.knowledgeId, record.knowledgeId);
});

test('/knowledge/read 非生产接受 header-only operator，拒绝 agent/无凭据/生产 header-only，畸形入参 400，未知知识 404', async (t) => {
  const { service, call } = await fixture(t);
  const record = service.capture(ctx, safeSeed('p.read.two', 'generic'));
  const body = { pluginId: 'dm-dvp', knowledgeId: record.knowledgeId };
  const headerAuth = await call(body, {
    credential: HEADER_TOKEN,
    kind: 'operator',
    headers: { 'x-dsh-subject': 'header-operator' },
  });
  assert.equal(headerAuth.status, 200, '非生产 header-only operator 通过');
  assert.equal(headerAuth.json.result.knowledgeId, record.knowledgeId);
  const denied = await call(body, { credential: AGENT_TOKEN });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error, 'KNOWLEDGE_READ_FORBIDDEN');
  const anonymous = await call(body, { credential: null });
  assert.equal(anonymous.status, 401);
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const productionHeader = await call(body, {
      credential: HEADER_TOKEN,
      kind: 'operator',
      headers: { 'x-dsh-subject': 'header-operator' },
    });
    assert.equal(productionHeader.status, 401, '生产 header-only 被拒');
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
  const invalid = await call({ pluginId: 'dm-dvp' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error, 'KNOWLEDGE_READ_INPUT_INVALID');
  const missing = await call({ pluginId: 'dm-dvp', knowledgeId: 'p.read.missing' });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error, 'KNOWLEDGE_NOT_FOUND');
});

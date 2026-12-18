/** G01 受管绑定只走命令。合成端口检验生产、远程、开发、签发回执和可重试断网。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBind, type BindInput } from '@ec-clinical/platform-knowledge/binding';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import type { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { configureControlService, attachInProcessKnowledgeBinder } from '../src/bootstrap.js';
import { PlatformControlService, type RunKnowledgeBindingRequest } from '../src/service.js';
import type { BindAttempt } from '../src/run-command/bind-knowledge-handler.js';
import { ClinicalReviewBridge } from '../src/learning/clinical-review-authority.js';
import { LocalOperatorPolicy } from '../src/policy.js';
import { bindIntentOf } from '../src/run-command/bind-intent.js';
import { bindAttemptOf } from '../src/run-command/bind-attempt.js';

const request: RunKnowledgeBindingRequest = {
  appId: 'ec.dvp', appVersion: '1.0.0', releaseDigest: 'a'.repeat(64), actorId: 'synthetic',
  scope: { orgId: 'SYN', region: 'eu' }, pluginId: 'dm-dvp', projectId: 'SYN1',
  idempotencyKey: 'bind:run:1', scenario: 'dvp.produce',
};
const authorityReply = (b: BindInput) => {
  const context = { orgId: 'SYN', region: 'eu', pluginId: b.pluginId, projectId: b.projectId, scenario: b.scenario };
  return buildBind({
    bindId: 'synthetic-1', bindingEpoch: 1, issuedAt: new Date().toISOString(),
    validUntil: new Date(Date.now() + 60000).toISOString(), scope: context,
    app: { appId: b.appId, appVersion: b.appVersion, releaseDigest: b.releaseDigest },
    snapshot: { records: [], context, total: 0, snapshotDigest: digest({ context, records: [] }) },
  });
};
function fixture(): PlatformControlService {
  return Object.assign(Object.create(PlatformControlService.prototype), {
    clinicalReviews: new ClinicalReviewBridge(), policy: new LocalOperatorPolicy(),
    registry: { get: () => ({ ...request }) },
    store: { db: { prepare: () => ({ run: () => ({ changes: 0 }) }) } },
  });
}
function bind(service: PlatformControlService, req = request) {
  const port = service as unknown as { bindKnowledgeAttempt(input: RunKnowledgeBindingRequest): BindAttempt | Promise<BindAttempt> };
  return port.bindKnowledgeAttempt(req);
}
const pgConfig = { knowledgePgUrl: 'postgresql://127.0.0.1:1/synthetic' };

test('PG 地址不自动启用替身，生产禁用开发标记，运行时缺权威服务应重试', async t => {
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  delete process.env.EC_CLINICAL_PG_URL;
  delete process.env.KNOWLEDGE_PG_URL;
  delete process.env.DSH_DEVELOPMENT_DOUBLE;
  const service = fixture();
  configureControlService(service, {});
  assert.equal(service.knowledgeBindingPolicyOf(), 'unconfigured');
  assert.equal((await bind(service)).kind, 'invalid');
  configureControlService(service, pgConfig);
  assert.equal(service.knowledgeBindingPolicyOf(), 'service');
  assert.equal((await bind(service)).kind, 'unavailable');
  process.env.NODE_ENV = 'development';
  process.env.DSH_DEVELOPMENT_DOUBLE = '1';
  configureControlService(service, pgConfig);
  assert.equal(service.knowledgeBindingPolicyOf(), 'development-double');
  process.env.NODE_ENV = 'production';
  configureControlService(service, pgConfig);
  assert.equal(service.knowledgeBindingPolicyOf(), 'service');
  configureControlService(service, { ...pgConfig, knowledgeServiceUrl: 'http://127.0.0.1:1' });
  assert.equal((await bind(service)).kind, 'unavailable');
});

test('同进程绑定必须保留场景，回执漏掉声明场景时拒绝', async () => {
  const service = fixture();
  configureControlService(service, pgConfig);
  let mismatch = false;
  const knowledge = { bindKnowledge: (_: unknown, input: BindInput) =>
    authorityReply(mismatch ? { ...input, scenario: undefined } : input) } as unknown as KnowledgeService;
  assert.equal(attachInProcessKnowledgeBinder(service, knowledge), true);
  for (const scenario of ['dvp.produce', 'dvp.revise']) {
    const result = await bind(service, { ...request, scenario });
    assert.equal(result.kind, 'bound');
    assert.equal(result.binding.scope?.scenario, scenario);
  }
  mismatch = true;
  assert.equal((await bind(service)).kind, 'invalid');
});

test('远程和 PG 同时配置时以服务命令为准。503 复用请求键，拒绝内容被改写的回执', async t => {
  const service = fixture();
  configureControlService(service, {
    ...pgConfig, knowledgeServiceUrl: 'http://127.0.0.1:1', knowledgeServiceRouteToken: 'synthetic-test-only',
  });
  assert.equal(bindIntentOf({ policy: service.knowledgeBindingPolicyOf(), pluginId: request.pluginId }), 'COMMAND');
  const seen: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_: unknown, init: RequestInit) => {
    const input: BindInput = JSON.parse(String(init.body));
    seen.push(input.idempotencyKey!);
    const result = authorityReply(input);
    if (seen.length === 1) return new Response('{}', { status: 503 });
    if (seen.length === 3) result.bindDigest = 'f'.repeat(64);
    return Response.json({ ok: true, result });
  });
  const first = await bind(service);
  assert.equal(first.kind, 'unavailable');
  assert.equal((await bind(service)).kind, 'bound');
  assert.equal((await bind(service)).kind, 'invalid');
  assert.deepEqual(seen, Array(3).fill(request.idempotencyKey));
  assert.equal(bindAttemptOf(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })).kind, 'unavailable');
});

// 操作者证据验收入口：仅 operator 主体可调；请求体不得自报身份字段；规格通过 → 激活 + accept 幂等成功；
// 一条检查不成立 → NOT_ACTIVATED 且候选保持 CANDIDATE。夹具照 acceptance.test.mjs（合成白名单候选），
// 起服务照 validation-task.test.mjs；HTTP 用 createKnowledgeServiceServer + headerIdentityAuthenticator。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../src/service.ts';
import { createKnowledgeServiceServer, headerIdentityAuthenticator } from '../src/http.ts';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const ctx = { pluginId: 'p' };
const TOKEN = 'operator-acceptance-test-token';
const CLAIM = 'tail rate is 100 percent';
const FACTS = { tail: { rate: 100 }, rows: { std: 242, gen: 242 }, provenance: { evidenceIsCandidate: false } };
const evidence = () => ({ documents: { 'facts.json': FACTS } });
const spec = (over = {}) => ({
  suiteId: 'accept.operator',
  checks: [{ claim: CLAIM, evidence: 'facts.json', pointer: '/tail/rate', op: 'eq', value: 100 }],
  guards: [
    { id: 'evidence-not-candidate', group: 'negative', evidence: 'facts.json', pointer: '/provenance/evidenceIsCandidate', op: 'eq', value: false },
    { id: 'rows-nonzero', group: 'boundary', evidence: 'facts.json', pointer: '/rows/std', op: 'gt', value: 0 },
  ],
  ...over,
});
const requestBody = (record, over = {}) => ({
  pluginId: 'p',
  knowledgeId: record.knowledgeId,
  spec: spec(),
  evidence: evidence(),
  ...over,
});

/** 每例独立权威：临时库 + 临时 HTTP 端口；call 以转发头上行主体（kind 缺省 operator）。 */
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'km-operator-accept-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  const server = createKnowledgeServiceServer({ service, authenticator: headerIdentityAuthenticator({ token: TOKEN }) });
  const address = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  });
  t.after(() => { server.close(); service.close(); rmSync(root, { recursive: true, force: true }); });
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const call = async (routePath, body, kind = 'operator', subject = 'operator-test') => {
    const response = await fetch(`${baseUrl}${routePath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TOKEN}`,
        'x-dsh-subject': subject,
        ...(kind !== undefined ? { 'x-dsh-kind': kind } : {}),
      },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, json: await response.json().catch(() => ({})) };
  };
  return { service, call };
}

test('a non-operator principal is refused and the candidate stays CANDIDATE', async (t) => {
  const { service, call } = await fixture(t);
  const record = service.capture(ctx, safeSeed('p.oa.denied', 'acceptanceTail'));
  const res = await call('/acceptance/operator', requestBody(record), 'service');
  assert.equal(res.status, 400);
  assert.equal(res.json.error, 'KNOWLEDGE_VALIDATION_FORBIDDEN');
  assert.equal(service.get(ctx, record.knowledgeId).state, 'CANDIDATE');
});

test('a body that self-reports orgId is refused (KNOWLEDGE_SCOPE_ESCALATION)', async (t) => {
  const { service, call } = await fixture(t);
  const record = service.capture(ctx, safeSeed('p.oa.escalation', 'acceptanceTail'));
  const res = await call('/acceptance/operator', requestBody(record, { orgId: 'acme' }));
  assert.equal(res.status, 400);
  assert.equal(res.json.error, 'KNOWLEDGE_SCOPE_ESCALATION');
  assert.equal(service.get(ctx, record.knowledgeId).state, 'CANDIDATE');
});

test('a passing spec returns ACTIVATED, unregisters the temp suite, and accept succeeds afterwards', async (t) => {
  const { service, call } = await fixture(t);
  const record = service.capture(ctx, safeSeed('p.oa.ok', 'acceptanceTail'));
  const res = await call('/acceptance/operator', requestBody(record));
  assert.equal(res.status, 200);
  const result = res.json.result;
  assert.equal(result.outcome, 'ACTIVATED');
  assert.equal(result.knowledgeId, record.knowledgeId);
  assert.equal(result.revision, record.revision);
  assert.equal(result.suiteId, 'accept.operator');
  assert.match(String(result.candidateDigest), /^[a-f0-9]{64}$/);
  assert.equal(service.get(ctx, record.knowledgeId).state, 'ACTIVE');
  // 临时套件已注销：同 suiteId 对新候选重提交不再被 KNOWLEDGE_VALIDATOR_ALREADY_REGISTERED 拒绝
  // （套件随请求重建、绑定新候选，验收照常走通并激活）。
  const second = service.capture(ctx, safeSeed('p.oa.ok.second', 'acceptanceTail'));
  const again = await call('/acceptance/operator', requestBody(second));
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(again.json.result.outcome, 'ACTIVATED');
  assert.equal(service.get(ctx, record.knowledgeId).state, 'ACTIVE');
  // 随后审核面 accept：验证回执已满足证据闸，幂等返回 ACTIVE。
  // K-22：执行人自审隔离对全部候选生效——验收人不得复用验证执行主体，换第二操作者验收。
  const accepted = await call('/review/candidates/accept', {
    context: { pluginId: 'p' },
    candidateId: record.knowledgeId,
    expectedRevision: record.revision,
  }, 'operator', 'operator-reviewer');
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  assert.equal(accepted.json.result.lifecycle, 'ACTIVE');
});

test('a failing check returns NOT_ACTIVATED and the candidate stays CANDIDATE', async (t) => {
  const { service, call } = await fixture(t);
  const record = service.capture(ctx, safeSeed('p.oa.fail', 'acceptanceTail'));
  const wrong = spec({ suiteId: 'accept.operator.wrong' });
  wrong.checks[0] = { ...wrong.checks[0], value: 99 };
  const res = await call('/acceptance/operator', {
    pluginId: 'p',
    knowledgeId: record.knowledgeId,
    spec: wrong,
    evidence: evidence(),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.result.outcome, 'NOT_ACTIVATED');
  assert.equal(service.get(ctx, record.knowledgeId).state, 'CANDIDATE');
});

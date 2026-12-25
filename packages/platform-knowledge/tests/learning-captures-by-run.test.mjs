/** 按 run 查学习沉淀回执：存储前缀查询、服务方法、控制面只读路由与 HTTP 客户端往返。
 *  需要隔离 PostgreSQL（run-tests.mjs 经 scripts/lib/isolated-pg.cjs 注入）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  KnowledgeService,
  HttpKnowledgeAccess,
  createKnowledgeServiceServer,
  credentialAuthenticator,
  headerIdentityAuthenticator,
} from '../src/index.ts';
import { CONTROL_READ_ROUTES } from '../src/http.ts';
import { learningCasesByRun } from '../src/pg/store/learning.ts';
import { safeChecker } from './fixtures/safe-catalogue.mjs';

const ROUTE = '/learning/captures/by-run';
const PLUGIN = 'dm-dvp';
const PROJECT = 'proj-captures';
const ORG = 'org-captures';
const REGION = 'region-captures';
const CONTEXT = { pluginId: PLUGIN, projectId: PROJECT, orgId: ORG, region: REGION };

const cleanAbstraction = () => ({
  applicability: ['Synthetic duplicate-row marking'],
  method: 'Mark each synthetic duplicate member by an explicit key without filtering other rows.',
  validationStrategy: 'narrow claim',
  limitations: ['Synthetic only; not a clinical claim.'],
  syntheticCases: [{ input: 'A,A,B', expected: 'true,true,false' }],
  version: '1.0.0',
});

const openRunCase = (service, context, runId, eventId) =>
  service.learningCaseOpen(context, {
    sourceEvent: {
      eventId,
      contributor: 'platform-control',
      projectionVersion: '1',
      kind: 'run.failed',
      runId,
    },
    hypothesisKey: 'PENDING_ANALYSIS',
  }).case;

const capture = (service, context, caseId) =>
  service.captureSafeAbstract(context, {
    schemaVersion: 1,
    idempotencyKey: randomUUID(),
    sourceCaseId: caseId,
    abstraction: cleanAbstraction(),
  }, 'user:tester');

test('存储层 learningCasesByRun：非法 runId 拒绝，SQL 带事件前缀与可选过滤', () => {
  const never = { query: () => { throw new Error('unexpected query'); } };
  assert.throws(() => learningCasesByRun(never, CONTEXT, PLUGIN, ''), /LEARNING_RUN_ID_INVALID/);
  assert.throws(() => learningCasesByRun(never, CONTEXT, PLUGIN, '   '), /LEARNING_RUN_ID_INVALID/);
  assert.throws(() => learningCasesByRun(never, CONTEXT, PLUGIN, 123), /LEARNING_RUN_ID_INVALID/);
  let seen;
  const conn = { query: (sql, params) => { seen = { sql, params }; return []; } };
  assert.deepEqual(
    learningCasesByRun(conn, { orgId: 'org-x', region: 'region-x' }, 'plugin-x', 'run-a', {
      status: 'PROPOSED',
      projectId: 'proj-a',
    }),
    [],
  );
  assert.match(seen.sql, /starts_with\(event_id, \?\)/);
  assert.match(seen.sql, /LIMIT 200$/);
  assert.deepEqual(seen.params, ['org-x', 'region-x', 'plugin-x', 'learning-fresh:run-a:', 'proj-a', 'PROPOSED']);
  learningCasesByRun(conn, {}, 'p', 'run-b');
  assert.deepEqual(seen.params, ['', '', 'p', 'learning-fresh:run-b:']);
});

test('服务 learningCasesByRun：按运行前缀读回个案，status 过滤与运行间隔离', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-captures-by-run-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  try {
    const caseAProposed = openRunCase(service, CONTEXT, 'run-a', `learning-fresh:run-a:${randomUUID()}`);
    const caseAPending = openRunCase(service, CONTEXT, 'run-a', `learning-fresh:run-a:${randomUUID()}`);
    const caseBProposed = openRunCase(service, CONTEXT, 'run-b', `learning-fresh:run-b:${randomUUID()}`);
    assert.equal(capture(service, CONTEXT, caseAProposed.caseId).status, 'DELIVERED');
    assert.equal(capture(service, CONTEXT, caseBProposed.caseId).status, 'DELIVERED');

    const aProposed = service.learningCasesByRun(CONTEXT, 'run-a', { status: 'PROPOSED' });
    assert.deepEqual(aProposed.map((row) => row.caseId), [caseAProposed.caseId]);
    assert.equal(aProposed[0].status, 'PROPOSED');
    assert.equal(aProposed[0].proposal?.knowledgeId !== undefined, true);

    const allA = service.learningCasesByRun(CONTEXT, 'run-a');
    assert.equal(allA.length, 2);
    assert.deepEqual(new Set(allA.map((row) => row.caseId)), new Set([caseAProposed.caseId, caseAPending.caseId]));

    const allB = service.learningCasesByRun(CONTEXT, 'run-b');
    assert.deepEqual(allB.map((row) => row.caseId), [caseBProposed.caseId]);
    assert.equal(allA.some((row) => row.caseId === caseBProposed.caseId), false, 'run-a 不含 run-b 个案');
    assert.equal(allB.some((row) => row.caseId === caseAProposed.caseId), false, 'run-b 不含 run-a 个案');

    assert.throws(() => service.learningCasesByRun(CONTEXT, ''), /LEARNING_RUN_ID_INVALID/);
    assert.throws(() => service.learningCasesByRun(CONTEXT, '   '), /LEARNING_RUN_ID_INVALID/);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('控制面只读路由 /learning/captures/by-run：凭据/header 通道、主体拒绝与非法形状', async () => {
  assert.equal(CONTROL_READ_ROUTES.has(ROUTE), true, '路由必须在 CONTROL_READ_ROUTES');
  const root = mkdtempSync(join(tmpdir(), 'pk-captures-by-run-route-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  const operatorPrincipal = { actorId: 'user:operator', kind: 'operator', orgId: ORG, region: REGION };
  const servicePrincipal = { actorId: 'service:platform-control', kind: 'service', orgId: ORG, region: REGION };
  const readCredentials = {
    operator: { token: 'by-run-operator', principal: operatorPrincipal },
    service: { token: 'by-run-service', principal: servicePrincipal },
    agent: { token: 'by-run-agent', principal: { actorId: 'agent-1', kind: 'agent', orgId: ORG, region: REGION } },
    validator: { token: 'by-run-validator', principal: { actorId: 'val-1', kind: 'validator', orgId: ORG, region: REGION } },
    employee: { token: 'by-run-employee', principal: { actorId: 'emp-1', kind: 'employee', orgId: ORG, region: REGION } },
  };
  let server;
  try {
    const opened = openRunCase(service, CONTEXT, 'run-a', `learning-fresh:run-a:${randomUUID()}`);
    assert.equal(capture(service, CONTEXT, opened.caseId).status, 'DELIVERED');
    server = createKnowledgeServiceServer({
      service,
      authenticator: headerIdentityAuthenticator({ token: 'secret-token' }),
      serviceAuthenticator: credentialAuthenticator(Object.values(readCredentials)),
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const call = async (route, { kind = 'operator', body, token, headerKind, headers: extra = {} } = {}) => {
      const chosenToken = token !== undefined ? token : readCredentials[kind].token;
      const headers = {
        'content-type': 'application/json',
        'x-dsh-org': ORG,
        'x-dsh-region': REGION,
        ...extra,
      };
      if (chosenToken !== null && chosenToken !== undefined) headers.authorization = `Bearer ${chosenToken}`;
      if (headerKind !== undefined) headers['x-dsh-kind'] = headerKind;
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body ?? {}),
      });
      return { status: response.status, payload: await response.json() };
    };
    const body = { context: { ...CONTEXT }, runId: 'run-a' };

    for (const kind of ['operator', 'service']) {
      const allowed = await call(ROUTE, { kind, body });
      assert.equal(allowed.status, 200, `${kind} 凭据应通过`);
      assert.equal(allowed.payload.ok, true);
      assert.deepEqual(allowed.payload.result.map((row) => row.caseId), [opened.caseId]);
      assert.equal(allowed.payload.result[0].status, 'PROPOSED');
    }
    for (const kind of ['agent', 'validator', 'employee']) {
      const denied = await call(ROUTE, { kind, body });
      assert.equal(denied.status, 403, `${kind} 凭据被拒`);
      assert.equal(denied.payload.ok, false);
    }
    const anonymous = await call(ROUTE, { token: null, body });
    assert.equal(anonymous.status, 401, '无凭据被拒');
    const headerOperator = await call(ROUTE, {
      token: 'secret-token', headerKind: 'operator',
      headers: { 'x-dsh-subject': 'header-operator' }, body,
    });
    assert.equal(headerOperator.status, 200, '非生产 header-only operator 通过');
    assert.deepEqual(headerOperator.payload.result.map((row) => row.caseId), [opened.caseId]);
    const headerAgent = await call(ROUTE, {
      token: 'secret-token', headerKind: 'agent',
      headers: { 'x-dsh-subject': 'header-agent' }, body,
    });
    assert.equal(headerAgent.status, 403, 'header-only agent 被拒');

    const invalidBodies = [
      { context: { ...CONTEXT }, runId: '' },
      { context: { ...CONTEXT }, runId: '   ' },
      { context: { ...CONTEXT }, runId: 'r'.repeat(161) },
      { context: { ...CONTEXT }, runId: 'run-a', extra: true },
      { context: { ...CONTEXT, scenario: 'dvp.produce' }, runId: 'run-a' },
      { runId: 'run-a' },
    ];
    for (const invalid of invalidBodies) {
      const bad = await call(ROUTE, { kind: 'operator', body: invalid });
      assert.equal(bad.status, 400, `形状非法应 400: ${JSON.stringify(invalid)}`);
      assert.equal(bad.payload.ok, false);
      assert.equal(bad.payload.error, 'KNOWLEDGE_REQUEST_INVALID');
    }

    const access = new HttpKnowledgeAccess(`http://127.0.0.1:${port}`, {
      serviceToken: readCredentials.service.token,
    });
    const fromClient = await access.learningCasesByRun(servicePrincipal, CONTEXT, 'run-a', { status: 'PROPOSED' });
    assert.deepEqual(fromClient.map((row) => row.caseId), [opened.caseId]);
  } finally {
    if (server) {
      server.closeAllConnections();
      server.close();
    }
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

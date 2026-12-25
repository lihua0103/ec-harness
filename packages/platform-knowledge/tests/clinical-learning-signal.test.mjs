// 自动学习信号个案携带临床岗位维度（role_id/scenario/role_version）与受控语义段。
// 仅内存存储替身与回环 HTTP，不依赖真实 PG；解析器与 SQL 参数映射逐项核对。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { HttpKnowledgeAccess } from '../src/access.ts';
import {
  createKnowledgeServiceServer, credentialAuthenticator, headerIdentityAuthenticator,
} from '../src/http.ts';
import { KnowledgeService, digest, parseLearningCaseSourceEvent } from '../src/index.ts';
import { learningCaseInsert } from '../src/pg/store/learning.ts';

const tenant = { orgId: 'org-a', region: 'cn' };
const scope = { ...tenant, pluginId: 'dm-dvp', projectId: 'PROJ-A' };
const servicePrincipal = { ...tenant, actorId: 'control', kind: 'service', pluginIds: ['dm-dvp'] };
const roleContext = { ...scope, roleId: 'clinical.dm', scenario: 'dvp.produce', roleVersion: 'protocol-v3' };
const inputDigest = 'a'.repeat(64);
const artifactDigest = 'b'.repeat(64);

function signalEvent(overrides = {}) {
  return {
    eventId: 'evt-run-failed', contributor: 'platform-control', projectionVersion: 'l01-case/1',
    kind: 'run.failed', runId: 'run-1', inputDigest, artifactDigest, ...overrides,
  };
}

function makeStore() {
  const cases = [];
  const projections = [];
  const store = {
    flags: () => undefined,
    transaction: (fn) => {
      const before = [cases.length, projections.length];
      try { return fn(); } catch (error) {
        cases.length = before[0];
        projections.length = before[1];
        throw error;
      }
    },
    projection: (key) => projections.find((row) => row.projectionKey === key),
    recordProjection: (row) => { projections.push(row); },
    learningCaseGet: (id) => cases.find((row) => row.caseId === id),
    learningCaseInsert: (row) => { cases.push(row); },
    learningCaseByEventKey: (where, pluginId, eventId, hypothesisKey) => cases.find((row) =>
      row.orgId === (where.orgId ?? '') && row.region === (where.region ?? '') && row.pluginId === pluginId &&
      row.sourceEvent.eventId === eventId && row.hypothesisKey === hypothesisKey),
    learningCasesList: () => [...cases],
    learningCaseUpdateStatus: (id, status) => ({ ...cases.find((row) => row.caseId === id), status }),
  };
  return { store, cases, projections };
}

function makeService() {
  const fixture = makeStore();
  const service = new KnowledgeService(fixture.store);
  return { ...fixture, service };
}

function insertRoleColumns(record) {
  let captured;
  const conn = {
    execute: (sql, params) => { captured = { sql, params }; return 1; },
  };
  learningCaseInsert(conn, record);
  assert.ok(captured, 'learningCaseInsert 应执行一次 INSERT');
  return captured.params.slice(13);
}

test('带临床角色与项目的投影开出的个案：语义段完整、析形通过、role 列写入正确', () => {
  const { service, cases } = makeService();
  const result = service.captureFromProjection(roleContext, {
    event: signalEvent(), disposition: 'PENDING_ANALYSIS',
  });
  assert.equal(result.duplicate, false);
  assert.equal(cases.length, 1);
  const record = cases[0];
  const semantics = record.sourceEvent.semantics;
  assert.deepEqual(semantics, {
    clinical: {
      roleId: 'clinical.dm', scenario: 'dvp.produce', roleVersion: 'protocol-v3',
      artifactRef: inputDigest, artifactDigest,
      clinical: { kind: 'run.failed', runId: 'run-1' },
    },
  });
  const parsed = parseLearningCaseSourceEvent(record.sourceEvent, scope.pluginId);
  assert.deepEqual(parsed.semantics, semantics, '解析器接受并规范化该语义段');
  assert.deepEqual(insertRoleColumns(record), ['clinical.dm', 'dvp.produce', 'protocol-v3']);
});

test('无角色的投影开出的个案不含临床语义，role 列保持 NULL', () => {
  const { service, cases } = makeService();
  service.captureFromProjection(scope, { event: signalEvent(), disposition: 'PENDING_ANALYSIS' });
  assert.equal(cases.length, 1);
  assert.equal('semantics' in cases[0].sourceEvent, false);
  assert.deepEqual(insertRoleColumns(cases[0]), [null, null, null]);
});

test('roleId 不以 clinical. 开头时不生成临床语义，role 列保持 NULL', () => {
  const { service, cases } = makeService();
  service.captureFromProjection({ ...roleContext, roleId: 'platform.orchestrator' }, {
    event: signalEvent({ eventId: 'evt-non-clinical' }), disposition: 'PENDING_ANALYSIS',
  });
  assert.equal(cases.length, 1);
  assert.equal('semantics' in cases[0].sourceEvent, false);
  assert.deepEqual(insertRoleColumns(cases[0]), [null, null, null]);
});

test('无产物引用/摘要时回落 inputDigest 与投影版本号摘要，形状仍满足解析器要求', () => {
  const { service, cases } = makeService();
  const event = signalEvent({ eventId: 'evt-fallback' });
  delete event.inputDigest;
  delete event.artifactDigest;
  service.captureFromProjection({ ...roleContext, scenario: undefined, roleVersion: undefined }, {
    event, disposition: 'PENDING_ANALYSIS',
  });
  const clinical = cases[0]?.sourceEvent.semantics?.clinical;
  assert.equal(clinical.roleId, 'clinical.dm');
  assert.equal('scenario' in clinical, false, '缺省场景不写空键');
  assert.equal('roleVersion' in clinical, false, '缺省岗位版本不写空键');
  assert.equal(clinical.artifactRef, digest('l01-case/1'));
  assert.equal(clinical.artifactDigest, digest('l01-case/1'));
  assert.match(clinical.artifactRef, /^[a-f0-9]{64}$/);
  assert.equal(parseLearningCaseSourceEvent(cases[0].sourceEvent, scope.pluginId).semantics.clinical.artifactRef, clinical.artifactRef);
});

test('来源事件解析接受并规范化 semantics.clinical，拒绝越界与不一致摘要', () => {
  const clinical = {
    roleId: 'clinical.dm', scenario: 'dvp.produce', roleVersion: 'protocol-v3',
    artifactRef: inputDigest, artifactDigest, clinical: { kind: 'run.failed', runId: 'run-1' },
  };
  const event = { ...signalEvent(), semantics: { clinical } };
  const parsed = parseLearningCaseSourceEvent(event, 'dm-dvp');
  assert.deepEqual(parsed.semantics, { clinical });
  assert.ok(Object.isFrozen(parsed.semantics));
  assert.ok(Object.isFrozen(parsed.semantics.clinical));
  assert.ok(Object.isFrozen(parsed.semantics.clinical.clinical));
  const minimal = parseLearningCaseSourceEvent({
    ...event, semantics: { clinical: { ...clinical, scenario: undefined, roleVersion: undefined } },
  }, 'dm-dvp');
  assert.deepEqual(minimal.semantics.clinical, {
    roleId: 'clinical.dm', artifactRef: inputDigest, artifactDigest, clinical: { kind: 'run.failed', runId: 'run-1' },
  }, '缺省可选键被规范化移除');
  for (const bad of [
    { ...clinical, clinical: { kind: 'run.failed', runId: 'other-run' } },
    { ...clinical, clinical: { kind: 'qc.completed', runId: 'run-1' } },
    { ...clinical, clinical: { runId: 'run-1' } },
    { ...clinical, artifactRef: 'not-a-digest' },
    { ...clinical, artifactDigest: '' },
    { ...clinical, roleId: 'has space' },
    { ...clinical, unexpected: 'x' },
  ]) {
    assert.throws(() => parseLearningCaseSourceEvent({ ...event, semantics: { clinical: bad } }, 'dm-dvp'),
      /LEARNING_CASE_SOURCE_INVALID/);
  }
  assert.throws(() => parseLearningCaseSourceEvent({ ...event, semantics: { clinical, note: 'x' } }, 'dm-dvp'),
    /LEARNING_CASE_SOURCE_INVALID/);
});

async function startServer(t, service) {
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'user' }),
    serviceAuthenticator: credentialAuthenticator([{ token: 'delivery', principal: servicePrincipal }]),
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return 'http://127.0.0.1:' + address.port;
}

test('operator 路由 /learning/cases/open 仍拒绝带 clinical 语义的请求', async (t) => {
  const { service, cases } = makeService();
  const url = await startServer(t, service);
  const sourceEvent = {
    eventId: 'evt-open', contributor: 'platform-control', projectionVersion: 'l01-case/1', kind: 'run.failed',
    runId: 'run-open', semantics: { clinical: {
      roleId: 'clinical.dm', scenario: 'dvp.produce', artifactRef: inputDigest, artifactDigest,
      clinical: { kind: 'run.failed', runId: 'run-open' },
    } },
  };
  const response = await fetch(url + '/learning/cases/open', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', authorization: 'Bearer user',
      'x-dsh-subject': 'control', 'x-dsh-kind': 'operator', 'x-dsh-org': tenant.orgId, 'x-dsh-region': tenant.region,
    },
    body: JSON.stringify({ context: scope, sourceEvent, hypothesisKey: 'PENDING_ANALYSIS' }),
  });
  assert.equal(response.status, 403);
  assert.equal(cases.length, 0);
});

test('open-clinical 路由仍接受服务凭据的临床语义个案并落岗位列', async (t) => {
  const { service, cases } = makeService();
  const url = await startServer(t, service);
  const access = new HttpKnowledgeAccess(url, { serviceToken: 'delivery', token: 'user' });
  const sourceEvent = {
    eventId: 'evt-open-clinical', contributor: 'platform-control', projectionVersion: 'l01-case/1',
    kind: 'run.failed', runId: 'run-clinical', semantics: { clinical: {
      roleId: 'clinical.dm', scenario: 'dvp.produce', roleVersion: 'protocol-v3',
      artifactRef: inputDigest, artifactDigest,
      clinical: { kind: 'run.failed', runId: 'run-clinical' },
    } },
  };
  const opened = await access.learningCaseOpen(servicePrincipal, scope, {
    sourceEvent, hypothesisKey: 'PENDING_ANALYSIS',
  });
  assert.equal(opened.duplicate, false);
  assert.equal(cases.length, 1);
  assert.equal(opened.case.sourceEvent.semantics?.clinical?.roleId, 'clinical.dm');
  assert.deepEqual(insertRoleColumns(cases[0]), ['clinical.dm', 'dvp.produce', 'protocol-v3']);
});

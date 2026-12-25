// 评审修复定向回归（PG-free）：K-02 撤回/水位租户过滤、K-03 project 域并入撤回/重验闸门、
// K-04 结局投影 identity 分配与幂等键冲突、K-06 /project-profile 主体门控、K-07 /retrieval/calls
// 租户过滤与查询原文不回显、K-19 /learning/captures/by-run 显式项目授权分支。
// PG 存储层用脚本化假连接断言 SQL 与参数；路由层用 stub service + 本地 HTTP 服务。
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

import { releaseWithdraw, releaseWithdrawal } from '../src/pg/store/release.ts';
import { validationOutcomeAppend } from '../src/pg/store/validation.ts';
import { retrievalCallRecord, retrievalCallsFor } from '../src/pg/store/retrieval-calls.ts';
import { readSnapshot } from '../src/pg/snapshot-readonly.ts';
import { KnowledgeService } from '../src/service.ts';
import { createKnowledgeServiceServer, headerIdentityAuthenticator } from '../src/http.ts';

/** 脚本化假连接：按正则路由返回 canned 行/影响行数，并记录全部 SQL 与参数供断言。 */
const fakeConn = (routes = []) => {
  const calls = [];
  const first = (sql) => routes.find((route) => route.match.test(sql));
  const rowsOf = (route, sql, params) => (typeof route.rows === 'function' ? route.rows(sql, params) : (route.rows ?? []));
  return {
    conn: {
      query(sql, params = []) {
        calls.push({ op: 'query', sql: sql.replace(/\s+/g, ' ').trim(), params });
        const route = first(sql);
        return route === undefined ? [] : rowsOf(route, sql, params);
      },
      execute(sql, params = []) {
        calls.push({ op: 'execute', sql: sql.replace(/\s+/g, ' ').trim(), params });
        const route = first(sql);
        if (route === undefined) return 1;
        return typeof route.changes === 'function' ? route.changes(sql, params) : (route.changes ?? 1);
      },
      transaction(action) { return action(); },
      anchorState: {},
      auditRetryLimit: 1,
    },
    calls,
    sqls: () => calls.map((call) => call.sql),
  };
};

const TENANT = { orgId: 'acme', region: 'eu' };

test('K-04：结局投影不再自分配 sequence，冲突只按幂等键吞掉且返回值如实', () => {
  const fake = fakeConn();
  assert.equal(validationOutcomeAppend(fake.conn, {
    idempotencyKey: 'k-1', pluginId: 'p', knowledgeId: 'kid', revision: 1, candidateDigest: 'd',
    kind: 'ACTIVATED', detail: {}, recordedAt: '2026-12-21T00:00:00.000Z',
  }), true);
  const sql = fake.calls[0].sql;
  assert.match(sql, /ON CONFLICT \(idempotency_key\) DO NOTHING/, '冲突必须只按幂等键处理');
  assert.doesNotMatch(sql, /MAX\(sequence\)/, '不得再用 MAX+1 自分配');
  assert.doesNotMatch(sql, /\(sequence,/, '不得再显式写 sequence 列');
  const dup = fakeConn([{ match: /knowledge_validation_outcomes/, changes: 0 }]);
  assert.equal(validationOutcomeAppend(dup.conn, {
    idempotencyKey: 'k-1', pluginId: 'p', knowledgeId: 'kid', revision: 1, candidateDigest: 'd',
    kind: 'ACTIVATED', detail: {}, recordedAt: '2026-12-21T00:00:00.000Z',
  }), false, '重复幂等键必须如实返回 false');
});

test('K-02：releaseWithdrawal 带租户按 (org_id,region) 过滤，缺省保持全局视图', () => {
  const withTenant = fakeConn();
  releaseWithdrawal(withTenant.conn, 'kid', 2, TENANT);
  assert.match(withTenant.calls[0].sql, /knowledge_release_withdrawals/);
  assert.match(withTenant.calls[0].sql, /org_id=\? AND region=\?/);
  assert.deepEqual(withTenant.calls[0].params, ['kid', 2, 'acme', 'eu']);
  const withoutTenant = fakeConn();
  releaseWithdrawal(withoutTenant.conn, 'kid', 2);
  assert.match(withoutTenant.calls[0].sql, /knowledge_release_withdrawals/);
  assert.doesNotMatch(withoutTenant.calls[0].sql, /org_id/, '无租户上下文不得伪造归属条件');
  assert.deepEqual(withoutTenant.calls[0].params, ['kid', 2]);
});

test('K-02：releaseWithdraw 落租户列且水位只取本租户命名空间', () => {
  const fake = fakeConn([
    { match: /SELECT state,org_id,region,audience FROM knowledge_releases/, rows: [{ state: 'WITHDRAWN', org_id: 'acme', region: 'eu', audience: 'org:acme' }] },
    { match: /SELECT MAX\(revision\)/, rows: [{ rev: 7 }] },
  ]);
  releaseWithdraw(fake.conn, 'rel-1', [{ knowledgeId: 'kid', revision: 1 }], 'synthetic', 'OTHER');
  const withdrawal = fake.calls.find((call) => call.sql.includes('INSERT INTO knowledge_release_withdrawals'));
  assert.ok(withdrawal, '必须写撤回台账');
  assert.match(withdrawal.sql, /org_id,region/);
  assert.deepEqual(withdrawal.params.slice(1, 3), ['acme', 'eu'], '撤回行必须带发布归属');
  const watermark = fake.calls.find((call) => call.sql.includes('SELECT MAX(revision)'));
  assert.ok(watermark);
  assert.match(watermark.sql, /COALESCE\(org_id,''\)=\?/);
  assert.match(watermark.sql, /COALESCE\(region,''\)=\?/);
  assert.deepEqual(watermark.params, ['kid', 'acme', 'eu'], '水位不得取全库最高修订');
});

test('K-03：发布快照并入 project 域前排除撤回与 OPEN 重验（带租户）', () => {
  const entries = [{ knowledgeId: 'rel.method', revision: 1, contentDigest: 'd-rel' }];
  const fake = fakeConn([
    // project 域并入查询必须排最前：其 NOT EXISTS 子句包含下面两条检查查询的表名。
    {
      match: /FROM knowledge_revisions r WHERE r\.state='ACTIVE'/,
      rows: [{ id: 'proj.method', revision: 1, digest: 'd-proj' }],
    },
    { match: /information_schema\.tables/, rows: [{ present: 1 }] },
    { match: /FROM knowledge_release_pointers/, rows: [{ release_id: 'rel-1' }] },
    { match: /SELECT entries FROM knowledge_releases/, rows: [{ entries: JSON.stringify(entries) }] },
    { match: /SELECT 1 AS present FROM knowledge_release_withdrawals/, rows: [] },
    {
      match: /FROM knowledge_revisions\s*WHERE id=\? AND revision=\?/,
      rows: [{ id: 'rel.method', revision: 1, digest: 'd-rel', state: 'ACTIVE', scope: 'plugin', plugin_id: 'p', project_id: null, org_id: 'acme', region: 'eu' }],
    },
    { match: /SELECT 1 AS present FROM knowledge_revalidation_requests/, rows: [] },
  ]);
  const snapshot = readSnapshot(fake.conn, { pluginId: 'p', projectId: 'SYN-001', orgId: 'acme', region: 'eu' });
  assert.ok(snapshot);
  assert.deepEqual(snapshot.records.map((ref) => `${ref.knowledgeId}@${ref.revision}`), ['rel.method@1', 'proj.method@1']);
  // 清单条目的撤回/重验判定带租户
  const withdrawnCheck = fake.calls.find((call) => call.sql.includes('FROM knowledge_release_withdrawals'));
  assert.deepEqual(withdrawnCheck.params, ['rel.method', 1, 'acme', 'eu'], '撤回判定必须带租户');
  const revalCheck = fake.calls.find((call) => call.sql.includes('FROM knowledge_revalidation_requests'));
  assert.match(revalCheck.sql, /org_id=\? AND region=\?/);
  assert.deepEqual(revalCheck.params, ['rel.method', 1, 'acme', 'eu']);
  // 修订回表按租户命名空间取行
  const revisionFetch = fake.calls.find((call) => /FROM knowledge_revisions WHERE id=\? AND revision=\?/.test(call.sql));
  // K-14：修订回表已收紧为 COALESCE 精确归属（NULL/'' 旧行不再对租户上下文可见）。
  assert.match(revisionFetch.sql, /COALESCE\(org_id,''\)=\?/);
  assert.deepEqual(revisionFetch.params, ['rel.method', 1, 'acme', 'eu']);
  // project 域并入的 SQL 必须带同一撤回/重验闸门
  const projectQuery = fake.calls.find((call) => call.sql.includes("scope='project'"));
  assert.match(projectQuery.sql, /NOT EXISTS \(SELECT 1 FROM knowledge_release_withdrawals/);
  assert.match(projectQuery.sql, /NOT EXISTS \(SELECT 1 FROM knowledge_revalidation_requests/);
  assert.match(projectQuery.sql, /w\.org_id=\? AND w\.region=\?/);
  assert.match(projectQuery.sql, /rr\.org_id=\? AND rr\.region=\?/);
  assert.deepEqual(projectQuery.params, [
    'p', 'SYN-001', 'acme', 'eu', 'acme', 'eu', 'acme', 'eu', 'acme', 'eu',
  ], '撤回/重验闸门各带一组租户参数');
});

test('K-07：检索调用账写入带租户列，读取按租户过滤', () => {
  const record = {
    callId: 'c-1', runId: 'run-1', roleId: 'agent', snapshotDigest: 'sd',
    filters: '{}', dictionaryVersion: 'dv', retrievalVersion: 'rv', resultDigest: 'rd', hits: [], loaded: [],
    at: '2026-12-21T00:00:00.000Z',
  };
  const write = fakeConn();
  assert.equal(retrievalCallRecord(write.conn, record, TENANT), true);
  assert.match(write.calls[0].sql, /call_id,org_id,region,run_id/);
  assert.deepEqual(write.calls[0].params.slice(1, 3), ['acme', 'eu']);
  const read = fakeConn();
  retrievalCallsFor(read.conn, 'run-1', TENANT);
  assert.match(read.calls[0].sql, /run_id=\? AND org_id=\? AND region=\?/);
  assert.deepEqual(read.calls[0].params, ['run-1', 'acme', 'eu']);
  const unscoped = fakeConn();
  retrievalCallsFor(unscoped.conn, 'run-1');
  assert.doesNotMatch(unscoped.calls[0].sql, /org_id/);
});

test('K-06：/project-profile 仅 operator/service 可读且主体传入服务层', async () => {
  const seen = [];
  const service = {
    projectProfile(principal, projectId) {
      seen.push({ kind: principal.kind, projectId });
      return { revision: 1, status: 'confirmed', profile: {} };
    },
  };
  const server = createKnowledgeServiceServer({ service, authenticator: headerIdentityAuthenticator({ token: 'secret-token' }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (kind, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/project-profile`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', authorization: 'Bearer secret-token',
        'x-dsh-subject': 'ctl-1', 'x-dsh-kind': kind, 'x-dsh-org': 'acme', 'x-dsh-region': 'eu',
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, payload: await response.json() };
  };
  try {
    const agent = await call('agent', { projectId: 'proj-a' });
    assert.equal(agent.status, 403, 'agent 一律拒绝');
    assert.equal(agent.payload.error, 'KNOWLEDGE_VALIDATION_FORBIDDEN');
    const validator = await call('validator', { projectId: 'proj-a' });
    assert.equal(validator.status, 403, 'validator 一律拒绝');
    const ok = await call('service', { projectId: 'proj-a' });
    assert.equal(ok.status, 200);
    assert.equal(ok.payload.ok, true);
    assert.deepEqual(seen, [{ kind: 'service', projectId: 'proj-a' }], '主体必须传入服务层，不再 void');
    const operator = await call('operator', { projectId: 'proj-a' });
    assert.equal(operator.status, 200);
  } finally {
    server.close();
  }
});

test('K-07：/retrieval/calls 按主体租户过滤且不回显查询原文', async () => {
  const seen = [];
  const service = {
    retrievalCalls(runId, tenant) {
      seen.push({ runId, tenant });
      return [{
        callId: 'c-1', runId, roleId: 'agent', snapshotDigest: 'sd',
        query: '原始查询词-不得回显', filters: '{}', dictionaryVersion: 'dv', retrievalVersion: 'rv',
        resultDigest: 'rd', hits: [{ knowledgeId: 'kid', revision: 1 }], loaded: [],
        at: '2026-12-21T00:00:00.000Z',
      }];
    },
  };
  const server = createKnowledgeServiceServer({ service, authenticator: headerIdentityAuthenticator({ token: 'secret-token' }) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (kind, body) => {
    const response = await fetch(`http://127.0.0.1:${port}/retrieval/calls`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', authorization: 'Bearer secret-token',
        'x-dsh-subject': 'ctl-1', 'x-dsh-kind': kind, 'x-dsh-org': 'acme', 'x-dsh-region': 'eu',
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, payload: await response.json() };
  };
  try {
    const ok = await call('operator', { runId: 'run-1' });
    assert.equal(ok.status, 200);
    assert.deepEqual(seen, [{ runId: 'run-1', tenant: { orgId: 'acme', region: 'eu' } }], '按主体租户命名空间查询');
    assert.equal(ok.payload.result.items.length, 1);
    assert.equal('query' in ok.payload.result.items[0], false, '查询原文不得回显');
    assert.deepEqual(ok.payload.result.items[0].hits, [{ knowledgeId: 'kid', revision: 1 }]);
    const denied = await call('employee', { runId: 'run-1' });
    assert.equal(denied.status, 403);
    assert.equal(denied.payload.error, 'KNOWLEDGE_VALIDATION_FORBIDDEN');
  } finally {
    server.close();
  }
});

test('K-19：/learning/captures/by-run 显式过项目授权闸，不再落入生产兜底拒绝', async () => {
  const service = { learningCasesByRun: () => [] };
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'secret-token' }),
    // 授权闸按项目精确放行（与 /learning/cases/ 同一闸）：其余项目拒绝。
    authorizeLearningProject: (request) => request.projectId === 'SYN-001' && request.pluginId === 'dm-dvp',
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (body) => {
    const response = await fetch(`http://127.0.0.1:${port}/learning/captures/by-run`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', authorization: 'Bearer secret-token',
        'x-dsh-subject': 'ctl-1', 'x-dsh-kind': 'operator', 'x-dsh-org': 'acme', 'x-dsh-region': 'eu',
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, payload: await response.json() };
  };
  try {
    const ok = await call({ context: { pluginId: 'dm-dvp', projectId: 'SYN-001' }, runId: 'run-1' });
    assert.equal(ok.status, 200, '授权项目内的只读核验不再被兜底拒绝');
    assert.equal(ok.payload.ok, true);
    const denied = await call({ context: { pluginId: 'dm-dvp', projectId: 'SYN-002' }, runId: 'run-1' });
    assert.equal(denied.status, 403, '项目授权闸对 by-run 生效');
    assert.equal(denied.payload.error, 'LEARNING_PROJECT_FORBIDDEN');
    const noContext = await call({ runId: 'run-1' });
    assert.equal(noContext.status, 403, '缺 context 形状不满足时失败关闭');
  } finally {
    server.close();
  }
});

test('K-06：service.projectProfile 对非 operator/service 主体 fail-closed', () => {
  // 服务层门控单测：不落库（store 以桩替换），只验证主体种类闸与放行路径。
  const service = Object.create(KnowledgeService.prototype);
  service.store = { profileForRetrieval: () => undefined };
  assert.throws(
    () => service.projectProfile({ actorId: 'agent-1', kind: 'agent', orgId: 'acme', region: 'eu' }, 'proj-a'),
    /KNOWLEDGE_VALIDATION_FORBIDDEN/,
  );
  assert.throws(
    () => service.projectProfile({ actorId: 'val-1', kind: 'validator', orgId: 'acme', region: 'eu' }, 'proj-a'),
    /KNOWLEDGE_VALIDATION_FORBIDDEN/,
  );
  assert.equal(service.projectProfile({ actorId: 'svc-1', kind: 'service', orgId: 'acme', region: 'eu' }, 'proj-a'), undefined);
  assert.equal(service.projectProfile({ actorId: 'op-1', kind: 'operator', orgId: 'acme', region: 'eu' }, 'proj-a'), undefined);
});

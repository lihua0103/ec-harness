/** 真实 HTTP 路由、评测/晋级接线及行解码，合成已冻结评测集与历史通过记录。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { createWorkbenchServer, type WorkbenchApiOptions } from '../src/http.js';
import type { PgConnection } from '../src/pg/pg-connection.js';
import { LocalOperatorPolicy, type Principal } from '../src/policy.js';
import type { PlatformControlService } from '../src/service.js';
import { createPromotionWiring } from '../src/wiring/promotion-wiring.js';

const roleId = 'clinical.dm';
const scenarioId = 'dvp.produce';
const query = '?roleId=' + roleId + '&scenarioId=' + scenarioId;
const previous = { ok: true, passRate: 1, samples: 2 };
const leak = { ok: false, code: 'EVALUATION_SET_HOLDOUT_LEAK' };

async function fixture(t: TestContext, seenCaseIds?: WorkbenchApiOptions['seenCaseIds'],
  scoreWitness?: WorkbenchApiOptions['scoreWitness']) {
  const entries = {
    cases: [
      { roleId, scenarioId, caseId: 'held', blindPairWith: 'peer', scoringKeyRef: 'k1' },
      { roleId, scenarioId, caseId: 'peer', blindPairWith: 'held', scoringKeyRef: 'k2' },
    ],
    holdoutCaseIds: ['held'],
  };
  const row = {
    set_id: 'locked', role_id: roleId, scenario_id: scenarioId, revision: 1, state: 'LOCKED',
    entries: JSON.stringify(entries), min_pass_rate: 0.8, min_samples: 2, master_digest: 'a'.repeat(64),
  };
  const history: Record<string, unknown>[] = [{
    run_id: 'old', set_id: row.set_id, set_revision: row.revision, role_id: roleId, scenario_id: scenarioId,
    samples: 2, pass_rate: 1, verdict: JSON.stringify(previous),
  }];
  const writes: unknown[][] = [];
  const state = { org: '', bindings: [] as string[] };
  const db = {
    exec: () => { throw Error('DDL denied'); },
    prepare: (sql: string) => ({
      get: (tenant: string) => {
        if (sql.includes('current_setting')) return { org_id: state.org };
        if (sql.includes('set_config')) {
          assert.match(sql, /set_config.*app.org_id.*true/);
          state.org = tenant;
          state.bindings.push(tenant);
          return { set_config: tenant };
        }
        assert.match(sql, /FROM role_evaluation_sets/);
        return row;
      },
      all: () => { assert.match(sql, /FROM role_evaluation_runs/); return history; },
      run: (...values: unknown[]) => {
        assert.match(sql, /INSERT INTO role_evaluation_runs/);
        writes.push(values);
        const [run_id, set_id, set_revision, role_id, scenario_id, samples, pass_rate, verdict, actor, created_at] = values;
        history.push({ run_id, set_id, set_revision, role_id, scenario_id, samples, pass_rate, verdict, actor, created_at });
      },
    }),
  } as unknown as PgConnection;
  const service = {
    store: { db, transaction: (fn: () => unknown) => {
      const previous = state.org;
      try { return fn(); } finally { state.org = previous; }
    } },
    policy: new LocalOperatorPolicy(),
  } as unknown as PlatformControlService;
  const principal: Principal = { actorId: 'qc', kind: 'operator', orgId: 'Org' };
  const host = { ...(seenCaseIds ? { seenCaseIds } : {}), ...(scoreWitness ? { scoreWitness } : {}) };
  const server = createWorkbenchServer({ service, authenticate: () => principal, ...host });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port + '/api/role-evaluation/';
  const gate = createPromotionWiring({ db, now: () => '2026-01-01', ...host });
  return {
    principal, writes, history, row, state,
    direct: () => gate.gate(roleId, scenarioId),
    get: (path = 'promotion-gate') => fetch(base + path + query),
    post: (path: string, input: object) => fetch(base + 'sets/locked/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    }),
  };
}

test('可信清单变化即时阻止复用旧通过记录，评测、最新结论、两条晋级路径判定一致', async t => {
  const seen: string[] = [];
  const calls: string[][] = [];
  const { direct, get, post, writes } = await fixture(t, (role, scenario) => {
    calls.push([role, scenario]);
    return seen;
  });
  assert.deepEqual(await (await get()).json(), { allowed: true, verdict: previous });
  assert.deepEqual(direct(), { allowed: true, verdict: previous });
  seen.push('held');
  assert.deepEqual(await (await get('verdicts')).json(), { verdict: leak });
  assert.deepEqual(await (await get()).json(), { allowed: false, verdict: leak });
  assert.deepEqual(direct(), { allowed: false, verdict: leak });
  assert.equal((await post('lock', { expectedRevision: 1 })).status, 400);
  assert.equal(writes.length, 0);
  const response = await post('evaluate', { runs: [] });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), leak);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][7], JSON.stringify(leak));
  assert.deepEqual(calls, Array.from({ length: 7 }, () => [roleId, scenarioId]));
});

test('启用后异常、非数组、错误标识和异步结果均拒绝，不泄露来源错误也不写记录', async t => {
  let source: () => unknown = () => { throw new Error('private-ledger-error'); };
  const { direct, get, post, writes } = await fixture(t, () => source() as readonly string[]);
  for (const invalid of [source, () => undefined, () => null, () => 'held', () => [42], () => [' held '],
    () => new Array(1), async () => [], async () => { throw new Error('private-ledger-error'); }]) {
    source = invalid;
    assert.throws(direct, /ROLE_EVALUATION_SEEN_CASES_UNAVAILABLE/);
    for (const reply of [await get(), await get('verdicts'), await post('evaluate', { runs: [] })]) {
      assert.equal(reply.status, 503);
      const body = await reply.text();
      assert.match(body, /ROLE_EVALUATION_SEEN_CASES_UNAVAILABLE/);
      assert.doesNotMatch(body, /private-ledger-error/);
    }
  }
  assert.equal(writes.length, 0);
});

test('未接入维持原判断，客户端不能自报清单，鉴权仍在读请求体之前', async t => {
  const { direct, get, post, writes, principal } = await fixture(t);
  assert.deepEqual(await (await get()).json(), { allowed: true, verdict: previous });
  assert.deepEqual(direct(), { allowed: true, verdict: previous });
  const input = { runs: [], seenCaseIds: [] };
  assert.equal((await post('evaluate', input)).status, 400);
  principal.kind = 'service';
  assert.equal((await post('evaluate', input)).status, 403);
  assert.equal(writes.length, 0);
});

function production(t: TestContext) {
  const old = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; });
}

const passedRuns = (['control', 'treatment'] as const).map(arm => ({
  setId: 'locked', caseId: 'held', arm, passed: true, score: 1, ignoredText: 'private-text',
}));

test('生产未装配清单时禁止评测、复锁和使用历史晋级结论', async t => {
  production(t);
  const { direct, get, post, writes } = await fixture(t);
  assert.throws(direct, /ROLE_EVALUATION_SEEN_CASES_UNAVAILABLE/);
  for (const reply of [await get(), await get('verdicts'), await post('lock', { expectedRevision: 1 }),
    await post('evaluate', { runs: passedRuns })]) {
    assert.equal(reply.status, 503);
    assert.match(await reply.text(), /ROLE_EVALUATION_SEEN_CASES_UNAVAILABLE/);
  }
  assert.equal(writes.length, 0);
});

test('生产仅接受绑定当前集合的可复算通过证据，旧汇总、记录变动和污染均阻断晋级', async t => {
  production(t);
  const seen: string[] = [];
  const { direct, get, post, history, row } = await fixture(t, () => seen, target => ({
    ...target, recordId: 'record-1', reviewerId: 'independent', runs: passedRuns,
  }));
  const reject = { allowed: false, verdict: { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' } };
  assert.deepEqual(direct(), reject);
  assert.deepEqual(await (await get()).json(), reject);
  const response = await post('evaluate', { runs: [...passedRuns, ...passedRuns] });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), previous);
  const latest = history.at(-1)!;
  const original = String(latest.verdict);
  assert.doesNotMatch(original, /private-text|k1|k2|scoringKeyRef/);
  const ok = { allowed: true, verdict: previous };
  assert.deepEqual(direct(), ok);
  assert.deepEqual(await (await get()).json(), ok);
  const listed = await (await get('sets/locked/runs')).json() as { items: Array<{ verdict: object }> };
  assert.deepEqual(listed.items.at(-1)?.verdict, previous);
  assert.doesNotMatch(JSON.stringify(listed), /held|peer|evidence|private-text|scoringKeyRef/);
  const prior = row.master_digest;
  row.master_digest = 'b'.repeat(64);
  assert.deepEqual(direct(), reject);
  row.master_digest = prior;
  row.min_pass_rate = 0.7;
  assert.deepEqual(direct(), reject);
  row.min_pass_rate = 0.8;
  const actor = latest.actor;
  latest.actor = 'another';
  assert.deepEqual(direct(), reject);
  latest.actor = actor;
  const corrupt = JSON.parse(original);
  corrupt.evidence.results[0].passed = false;
  for (const bad of [JSON.stringify(corrupt), '{', 'null', '{"ok":"yes"}', '{"ok":true,"samples":2,"passRate":1}']) {
    latest.verdict = bad;
    assert.deepEqual(direct(), reject);
  }
  latest.verdict = original;
  assert.deepEqual(direct(), ok);
  seen.push('held');
  assert.deepEqual(direct(), { allowed: false, verdict: leak });
  seen.pop();
  await post('evaluate', { runs: [] });
  assert.deepEqual(direct(), { allowed: false, verdict: { ok: false, code: 'EVALUATION_LOW_SAMPLE' } });
});

test('生产评测在鉴权后绑定机构，缺失或冲突拒绝，事务不跨请求', async t => {
  production(t);
  const { principal, writes, state, get, post } = await fixture(t, () => []);
  delete principal.orgId;
  assert.equal((await get()).status, 403);
  assert.equal((await post('evaluate', { runs: passedRuns, orgId: 'Org' })).status, 403);
  principal.orgId = 'Org';
  state.org = 'OtherPrivateTenant';
  const rejected = await get();
  assert.equal(rejected.status, 403);
  assert.doesNotMatch(await rejected.text(), /OtherPrivateTenant/);
  assert.equal(state.org, 'OtherPrivateTenant');
  assert.deepEqual(state.bindings, []);
  assert.equal(writes.length, 0);
  state.org = '';
  assert.equal((await post('evaluate', { runs: passedRuns, orgId: 'Another' })).status, 200);
  assert.equal(state.org, '');
  assert.equal((await get()).status, 200);
  assert.deepEqual(state.bindings, ['Org', 'Org']);
  assert.equal(state.org, '');
});

test('生产评测须与独立评分记录一致，拒绝自证、错版、未核验和事后撤销的评分', async t => {
  production(t);
  const rejected = { ok: false, code: 'EVALUATION_EVIDENCE_REQUIRED' };
  const noSource = await fixture(t, () => []);
  assert.deepEqual(await (await noSource.post('evaluate', { runs: passedRuns })).json(), rejected);
  assert.equal((await noSource.post('evaluate', { runs: passedRuns, scoreWitness: {} })).status, 400);
  type Source = NonNullable<WorkbenchApiOptions['scoreWitness']>;
  const valid = {
    setId: 'locked', roleId, scenarioId, revision: 1, masterDigest: 'a'.repeat(64), runs: passedRuns,
    reviewerId: 'independent', recordId: 'record-1',
  };
  let ledger: Source = () => valid;
  const { direct, post, history } = await fixture(t, () => [], target => ledger(target));
  const evaluate = async () => (await post('evaluate', { runs: passedRuns })).json();
  assert.deepEqual(await evaluate(), previous);
  assert.ok(direct().allowed);
  ledger = () => ({ ...valid, recordId: 'replacement' });
  assert.equal(direct().allowed, false);
  for (const wrong of [
    { reviewerId: 'qc' }, { reviewerId: '' }, { recordId: '' }, { revision: 2 }, { masterDigest: 'b'.repeat(64) },
    { roleId: 'other' }, { scenarioId: 'other' }, { setId: 'other' }, { runs: passedRuns.slice(1) },
    { runs: [passedRuns[1], passedRuns[1]] }, { runs: passedRuns.map(r => ({ ...r, score: 0.9 })) },
    { runs: passedRuns.map(r => ({ ...r, passed: false })) },
  ]) {
    ledger = () => ({ ...valid, ...wrong });
    assert.deepEqual(await evaluate(), rejected);
    assert.equal(direct().allowed, false);
  }
  ledger = () => { throw Error('secret source error'); };
  assert.deepEqual(await evaluate(), rejected);
  ledger = () => valid;
  assert.deepEqual(await evaluate(), previous);
  ledger = () => undefined;
  assert.equal(direct().allowed, false);
  assert.doesNotMatch(JSON.stringify(history), /secret source error|independent|record-1/);
});

/** 批次 3 KNW-13：知识使用事实的三属性维度（场景/EDC 族/用途）。
 *  - 账本：三维度随事实同笔落库、读回不补值；空白维度不写键（按 UNKNOWN）；
 *  - 服务：Run 终态使用账带 scope 入账；
 *  - HTTP：POST /usage/run 的 body.scope 透传到账本（旧体无 scope 不伪造维度）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import {
  KnowledgeService,
  KnowledgeStore,
  buildUsageFact,
  createKnowledgeServiceServer,
  credentialAuthenticator,
  digest,
  headerIdentityAuthenticator,
} from '../lib/index.js';
import { createApprovedAbstractionChecker } from '../lib/safety.js';

const ABSTRACTION = {
  applicability: ['Synthetic usage scope fixture only'],
  method: 'Apply the synthetic usage scope transformation',
  validationStrategy: 'synthetic usage scope claim',
  limitations: ['Not a clinical or production rule'],
  syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
  version: '1.0.0',
};

const ctx = { pluginId: 'p', orgId: 'org-a', region: 'cn' };
const checker = createApprovedAbstractionChecker([{ abstraction: ABSTRACTION, topics: ['template'] }]);
const seed = { knowledgeId: 'knw-scope', topics: ['template'], cardMeta: null, abstraction: structuredClone(ABSTRACTION) };

const withStore = (action) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw13-scope-'));
  const store = new KnowledgeStore(join(root, 'knowledge.sqlite'));
  try {
    return action(store);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
};

const factInput = (patch = {}) => ({
  factId: 'fact-scope',
  kind: 'RECALLED',
  runId: 'run-scope',
  roleId: 'clinical.dm',
  knowledge: { knowledgeId: 'knw-scope', revision: 1 },
  observation: { observed: true, at: '2026-12-12T00:00:00.000Z', evidenceRef: 'receipt:r-1' },
  ...patch,
});

test('KNW-13：三维度随事实落库并原样读回', () => {
  withStore((store) => {
    const fact = buildUsageFact(factInput({ scope: { scenarioId: 'scn-1', edcFamily: 'Rave', purpose: 'RUN_FINAL_OUTCOME' } }));
    assert.notEqual(fact, null);
    assert.equal(store.usageFactRecord(fact), true);
    const [read] = store.usageFactsFor('run-scope');
    assert.deepEqual(read.scope, { scenarioId: 'scn-1', edcFamily: 'Rave', purpose: 'RUN_FINAL_OUTCOME' });
  });
});

test('KNW-13：只观测到一个维度时只写该键，其余按 UNKNOWN 不补值', () => {
  withStore((store) => {
    const fact = buildUsageFact(factInput({ scope: { edcFamily: 'Veeva' } }));
    assert.deepEqual(fact.scope, { edcFamily: 'Veeva' });
    assert.equal(store.usageFactRecord(fact), true);
    const [read] = store.usageFactsFor('run-scope');
    assert.deepEqual(read.scope, { edcFamily: 'Veeva' });
    assert.equal('scenarioId' in read.scope, false);
    assert.equal('purpose' in read.scope, false);
  });
});

test('KNW-13：空白维度不算观测，事实不带 scope 键', () => {
  const fact = buildUsageFact(factInput({ scope: { scenarioId: '  ', edcFamily: '', purpose: ' ' } }));
  assert.notEqual(fact, null);
  assert.equal('scope' in fact, false);
});

const withService = async (action) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw13-service-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: checker });
  const store = new KnowledgeStore(service.storePath);
  try {
    const record = service.capture(ctx, seed);
    store.setState(record.knowledgeId, record.revision, 'ACTIVE', '测试激活');
    return await action({ service, store, record });
  } finally {
    store.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
};

const servicePrincipal = { actorId: 'service:platform-control', kind: 'service' };

test('KNW-13：固定读的检索与装入事实也带 scope', async () => {
  await withService(async ({ service, store, record }) => {
    const ref = { knowledgeId: record.knowledgeId, revision: record.revision, contentDigest: record.contentDigest };
    const snapshot = { context: ctx, records: [ref], snapshotDigest: digest({ context: ctx, records: [ref] }) };
    service.setRunSnapshotResolver(() => ({ snapshot, context: ctx }));
    service.readPinned(ctx, { runId: 'run-retrieval', pluginId: 'p' }, {
      budget: { maxItems: 5 },
      scope: { scenarioId: 'scn-3', purpose: 'CONTEXT_ASSEMBLY' },
    });
    const facts = store.usageFactsFor('run-retrieval');
    const recalled = facts.find((fact) => fact.kind === 'RECALLED');
    assert.deepEqual(recalled.scope, { scenarioId: 'scn-3', purpose: 'CONTEXT_ASSEMBLY' });
  });
});

test('KNW-13：Run 终态使用账带 scope 入账，缺省不带维度', async () => {
  await withService(async ({ service, store, record }) => {
    service.recordRunKnowledgeUsage(servicePrincipal, {
      runId: 'run-outcome-scoped',
      usages: [{ knowledgeId: record.knowledgeId, revision: record.revision, outcome: 'SUCCEEDED' }],
      scope: { scenarioId: 'scn-2', purpose: 'RUN_FINAL_OUTCOME' },
    });
    const [scoped] = store.usageFactsFor('run-outcome-scoped');
    assert.equal(scoped.kind, 'FINAL_OUTCOME');
    assert.deepEqual(scoped.scope, { scenarioId: 'scn-2', purpose: 'RUN_FINAL_OUTCOME' });

    service.recordRunKnowledgeUsage(servicePrincipal, {
      runId: 'run-outcome-plain',
      usages: [{ knowledgeId: record.knowledgeId, revision: record.revision, outcome: 'FAILED' }],
    });
    const [plain] = store.usageFactsFor('run-outcome-plain');
    assert.equal('scope' in plain, false, '未声明维度就不补值');
  });
});

test('KNW-13：HTTP /usage/run 透传 body.scope，旧请求体不伪造维度', async () => {
  await withService(async ({ service, store, record }) => {
    const server = createKnowledgeServiceServer({
      service,
      authenticator: headerIdentityAuthenticator(),
      serviceAuthenticator: credentialAuthenticator([
        { token: 'svc-knw13', principal: servicePrincipal },
      ]),
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    const base = `http://127.0.0.1:${address.port}`;
    const post = async (body) => {
      const response = await fetch(`${base}/usage/run`, {
        method: 'POST',
        headers: { authorization: 'Bearer svc-knw13', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    try {
      const usage = { knowledgeId: record.knowledgeId, revision: record.revision, outcome: 'SUCCEEDED' };
      const scoped = await post({
        runId: 'run-http-scoped',
        usages: [usage],
        scope: { scenarioId: 'scn-http', edcFamily: 'Rave', purpose: 'RUN_FINAL_OUTCOME' },
      });
      assert.equal(scoped.status, 200);
      assert.equal(scoped.body.result.recorded, 1);
      const [scopedFact] = store.usageFactsFor('run-http-scoped');
      assert.deepEqual(scopedFact.scope, { scenarioId: 'scn-http', edcFamily: 'Rave', purpose: 'RUN_FINAL_OUTCOME' });

      const legacy = await post({ runId: 'run-http-legacy', usages: [{ ...usage, outcome: 'FAILED' }] });
      assert.equal(legacy.status, 200);
      const [legacyFact] = store.usageFactsFor('run-http-legacy');
      assert.equal('scope' in legacyFact, false, '旧请求体不补维度');
    } finally {
      server.close();
      await once(server, 'close');
    }
  });
});

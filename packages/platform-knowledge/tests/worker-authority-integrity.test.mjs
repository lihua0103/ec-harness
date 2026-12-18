import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkerKnowledgeReader, apply } from '../src/cordis.ts';
import { KnowledgeService } from '../src/service.ts';
import { digest } from '../src/schema.ts';

const tenant = { orgId: 'synthetic-org', region: 'test' };
const pluginId = 'dm-dvp';
const runId = 'synthetic-job';
const context = { pluginId, ...tenant, projectId: 'synthetic-project', scenario: 'dvp.produce' };
const records = [{ knowledgeId: 'synthetic-method', revision: 1, contentDigest: digest('method') }];
const identity = { bindId: 'source-bound', bindDigest: digest('bound'), bindingEpoch: 3 };
const snapshotDigest = digest({ context, records });
const scope = { ...tenant, pluginId, projectIds: [context.projectId] };
const expiresAt = '2099-01-01T00:00:00.000Z';
function folder(t) {
  const home = mkdtempSync(join(tmpdir(), 'worker-authority-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { path: join(home, 'binding.json'), storePath: join(home, 'knowledge.sqlite') };
}

test('Worker reads compare the authoritative identity and snapshot, with no partial or legacy fallback in production', t => {
  const { path } = folder(t);
  const previous = process.env.NODE_ENV;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
  process.env.NODE_ENV = 'production';
  let response = { ...identity, snapshotDigest };
  let reads = 0;
  const service = { readPinned() {
    reads++;
    return {
      bind: response, missingSlots: [], conflicts: [],
      items: [{ ...records[0], state: 'ACTIVE', scope: 'plugin', pluginId, method: 'synthetic' }],
    };
  } };
  const reader = projection => {
    writeFileSync(path, JSON.stringify({ runId, context, records, snapshotDigest, expiresAt, ...projection }));
    return createWorkerKnowledgeReader(path, service, [scope]);
  };
  for (const incomplete of [{}, { bindId: identity.bindId }, { ...identity, bindingEpoch: null }])
    assert.equal(reader(incomplete).read(pluginId, []), undefined);
  assert.equal(reads, 0);
  const worker = reader({ ...identity, bindingMode: 'service' });
  assert.equal(worker.read(pluginId, []).length, 1);
  assert.equal(worker.searchPinnedForRun(context, runId).items.length, 1);
  for (const changed of [{ bindId: 'other' }, { bindDigest: digest('other') }, { bindingEpoch: 4 }, { snapshotDigest: digest('other') }]) {
    response = { ...identity, snapshotDigest, ...changed };
    assert.equal(worker.read(pluginId, []), undefined);
    assert.throws(() => worker.searchPinnedForRun(context, runId), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  }
});

test('A delivered central snapshot is not evidence of a Run registration and a removed registration is effective on the next call', t => {
  const { path, storePath } = folder(t);
  const source = new KnowledgeService(storePath);
  const binding = source.bindKnowledge({ ...tenant, actorId: 'dispatcher' }, {
    pluginId, projectId: context.projectId, scenario: context.scenario, appId: pluginId,
    appVersion: '1', releaseDigest: digest('app'),
  });
  source.close();
  const projected = {
    context, bindId: binding.bindId, bindDigest: binding.bindDigest, bindingEpoch: binding.bindingEpoch,
    snapshotDigest: binding.snapshot.snapshotDigest, snapshot: binding.snapshot,
  };
  writeFileSync(path, JSON.stringify({ ...projected, snapshot: undefined, bindingMode: 'service', records: binding.snapshot.records,
    runId, expiresAt: binding.validUntil }));
  const provided = new Map();
  apply({
    get: key => provided.get(key), provide: (key, value) => provided.set(key, value),
    effect: fn => t.after(fn()), tools: { register() {} },
  }, { runBindingFile: path, storePath, scopes: [scope] });
  const service = provided.get('clinicalKnowledge');
  const read = () => service.readPinned(context, { runId, pluginId });
  assert.throws(read, /KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/);
  let active = projected;
  provided.set('clinicalKnowledgeRunResolver', id => id === runId ? active : undefined);
  assert.equal(read().bind.bindId, binding.bindId);
  for (const patch of [{ bindDigest: digest('other') }, { bindingEpoch: 20 }, { bindId: 'other' },
    { snapshot: { ...binding.snapshot, records } }, { context: { ...context, scenario: 'dvp.revise' } }]) {
    active = { ...projected, ...patch };
    assert.throws(read, /KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/);
  }
  active = undefined;
  assert.throws(read, /KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/);
});

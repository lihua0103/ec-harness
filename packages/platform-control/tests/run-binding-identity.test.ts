/** 绑定的投递、同进程解析、中心读取入口三处必须使用同一身份。只用合成元数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import { authoritativeRunBinding, type KnowledgeBindingRecord } from '@ec-clinical/platform-knowledge/binding';
import { resolveRunBindingFile as worker } from '@ec-clinical/platform-knowledge/run-binding-file';
import { knowledgeOfBinding } from '../src/run-knowledge-apply-store.js';
import { knowledgeBindingArtifact, resolveRunBindingFile, resolveRunKnowledge } from '../src/knowledge-binding.js';

const runId = 'run-1';
const context = { pluginId: 'dm-dvp', orgId: 'ORG', region: 'CN', projectId: 'P', scenario: 'dvp.revise', edc: 'rave', locale: 'zh-CN' };
const records = [{ knowledgeId: 'syn', revision: 1, contentDigest: 'c'.repeat(64) }];
const snapshotDigest = digest({ context, records });
const identity = { bindId: 'b-1', bindDigest: 'f'.repeat(64), bindingEpoch: 3 };
const knowledge = {
  ...context, ...identity, records, snapshotDigest, total: 1, bindingMode: 'service' as const,
  boundAt: new Date().toISOString(), validUntil: new Date(Date.now() + 60_000).toISOString(),
};
const run = { runId, knowledge };
const active: KnowledgeBindingRecord = {
  runId, bindId: identity.bindId, digest: identity.bindDigest, region: context.region, orgId: context.orgId,
  pluginId: context.pluginId, registeredAt: knowledge.boundAt, status: 'active',
};
const read = (file: object) => () => JSON.stringify(file);

test('service identity survives both readers, while service reads use only a checked central reference', () => {
  const frozen = knowledgeOfBinding({
    ...identity, snapshotDigest, records, scope: context, pluginId: context.pluginId, projectId: context.projectId,
    total: 1, issuedAt: knowledge.boundAt, validUntil: knowledge.validUntil,
  });
  const file = knowledgeBindingArtifact({ runId, knowledge: frozen }, 'job.json')!.file;
  assert.deepEqual(file.context, context);
  for (const result of [
    resolveRunBindingFile('job.json', read(file), runId), worker('job.json', runId, read(file), true),
    resolveRunKnowledge(run, () => active),
  ]) {
    assert.ok(result && 'bindId' in result);
    assert.equal(result.bindId, identity.bindId);
    assert.equal(result.bindDigest, identity.bindDigest);
    assert.equal(result.bindingEpoch, 3);
    assert.deepEqual(authoritativeRunBinding(result), { ...identity, snapshotDigest, context });
  }
  for (const change of [{ edc: null }, { locale: 42 }, { locale: 'bad value' }]) {
    assert.equal(worker('job.json', runId, read({ ...file, context: { ...context, ...change } }), true), undefined);
  }
  assert.equal(worker('job.json', 'run-2', read(file), true), undefined);
  const changed = worker('job.json', runId, read({ ...file, records: [] }), true);
  assert.ok(!changed || !authoritativeRunBinding(changed));
});

test('missing, malformed and stripped service identities cannot downgrade, explicit legacy stays available only outside strict paths', () => {
  const file = knowledgeBindingArtifact(run, 'job.json')!.file;
  for (const change of [
    { bindId: undefined }, { bindDigest: undefined }, { bindingEpoch: undefined },
    { bindId: 'bad id' }, { bindDigest: 'x' }, { bindingEpoch: -1 }, { bindingEpoch: 1.5 },
    { bindId: undefined, bindDigest: undefined, bindingEpoch: undefined },
  ]) {
    assert.equal(worker('job.json', runId, read({ ...file, ...change })), undefined);
    assert.throws(() => knowledgeBindingArtifact({ runId, knowledge: { ...knowledge, ...change } }, 'job.json'),
      { code: 'RUN_KNOWLEDGE_BINDING_INVALID' });
  }
  const legacy = { runId, context, records, snapshotDigest };
  assert.ok(worker('job.json', runId, read(legacy)));
  assert.equal(worker('job.json', runId, read(legacy), true), undefined);
  assert.equal(worker('job.json', runId, read({ ...file, expiresAt: undefined }), true), undefined);
  assert.equal(worker('job.json', runId, read({ ...file, expiresAt: '2000-01-01T00:00:00Z' }), true), undefined);
});

test('control storage must agree with the active binding registry at read time', () => {
  for (const change of [
    { status: 'revoked' as const }, { runId: 'run-2' }, { bindId: 'other' }, { digest: 'e'.repeat(64) },
    { pluginId: 'edc-build' }, { region: 'EU' }, { orgId: 'OTHER' },
  ]) assert.equal(resolveRunKnowledge(run, () => ({ ...active, ...change })), undefined);
  assert.equal(resolveRunKnowledge(run, () => undefined), undefined);
});

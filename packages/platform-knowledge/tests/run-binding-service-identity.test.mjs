import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/service.js';
import { resolveRunBindingFile } from '../lib/run-binding-file.js';

test('center checks worker-issued metadata on each read even if the inline snapshot digest remains valid', t => {
  const dir = mkdtempSync(join(tmpdir(), 'binding-identity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const service = new KnowledgeService(join(dir, 'synthetic.sqlite'));
  t.after(() => service.close());
  const principal = { actorId: 'synthetic', kind: 'operator', orgId: 'QA', region: 'CN' };
  const input = { pluginId: 'dm-dvp', projectId: 'SYN', appId: 'dvp', appVersion: '1.0',
    releaseDigest: 'a'.repeat(64), scenario: 'dvp.revise', edc: 'rave', locale: 'zh-CN', idempotencyKey: 'bind:run-1:1' };
  const bind = service.bindKnowledge(principal, input);
  const { bindId, bindDigest, bindingEpoch, snapshot } = bind;
  const runId = 'run-1';
  const file = { runId, bindId, bindDigest, bindingEpoch, bindingMode: 'service', expiresAt: bind.validUntil,
    records: snapshot.records, context: snapshot.context, snapshotDigest: snapshot.snapshotDigest };
  let projection = file;
  const resolve = id => resolveRunBindingFile('job.json', id, () => JSON.stringify(projection), true);
  const read = () => service.readPinned(snapshot.context, { runId, pluginId: input.pluginId });
  for (const setter of ['setRunBindingResolver', 'setRunSnapshotResolver']) {
    service[setter](resolve);
    assert.equal(read().bind.bindId, bindId);
    for (const change of [{ bindingEpoch: bindingEpoch + 1 }, { bindDigest: 'e'.repeat(64) }, { bindId: 'other' }]) {
      projection = { ...file, ...change };
      assert.throws(read, /KNOWLEDGE_BIND_STALE|KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/);
      assert.throws(() => service.searchPinnedForRun(snapshot.context, runId), /KNOWLEDGE_BIND_STALE|KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/);
    }
    projection = file;
  }
});

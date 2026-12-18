/** 合成知识绑定经同步校验、异步投影、文件投递与 Worker 还原。只替代绑定数据源。 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildBind } from '@ec-clinical/platform-knowledge/binding';
import { resolveRunBindingFile as resolveWorker } from '@ec-clinical/platform-knowledge/run-binding-file';
import { digest } from '@ec-clinical/platform-knowledge/schema';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { verifySnapshotDigest } from '@ec-clinical/platform-knowledge/snapshot-readonly';
import { knowledgeServiceBinder } from '../src/bootstrap.js';
import { frozenKnowledgeContext, knowledgeBindingArtifact, resolveRunBindingFile } from '../src/knowledge-binding.js';
import { knowledgeOfBinding } from '../src/run-knowledge-apply-store.js';
import {
  PlatformControlService, type RunKnowledgeBindingRequest, type RunKnowledgeBindingResult, type RunKnowledgeRecord,
} from '../src/service.js';

const tenant = { orgId: 'SYN-ORG', region: 'CN' };
const base = { ...tenant, projectId: 'SYN-1', pluginId: 'dm-dvp' };
const app = { appId: 'dvp', appVersion: '1.0', releaseDigest: 'a'.repeat(64) };
const records = [{ knowledgeId: 'method-1', revision: 3, contentDigest: 'b'.repeat(64) }];
const runId = 'synthetic-run';

function acquire(scenario?: string, frozen = scenario) {
  const context = { ...base, ...(frozen === undefined ? {} : { scenario: frozen }) };
  const bind = buildBind({
    scope: context, app, bindId: 'binding-1', bindingEpoch: 1,
    issuedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 60_000).toISOString(),
    snapshot: { context, records, total: 1, snapshotDigest: digest({ context, records }) },
  });
  const knowledgeBinder = knowledgeServiceBinder({
    bindKnowledge: (_principal: unknown, input: { scenario?: string }) => {
      assert.equal(input.scenario, scenario);
      return bind;
    },
  } as unknown as KnowledgeService);
  const control = Object.assign(Object.create(PlatformControlService.prototype), { knowledgeBinder }) as {
    acquireKnowledgeBinding(request: RunKnowledgeBindingRequest, application: typeof app, projectId: string,
      scope: typeof tenant): { knowledge: RunKnowledgeRecord; binding: RunKnowledgeBindingResult };
  };
  return control.acquireKnowledgeBinding({
    ...app, pluginId: base.pluginId, projectId: base.projectId, scope: tenant, actorId: 'operator',
    idempotencyKey: 'binding-1', ...(scenario === undefined ? {} : { scenario }),
  }, app, base.projectId, tenant);
}

test('显式场景与缺省两种快照均按原摘要还原，控制面与 Worker 一致', t => {
  const dir = mkdtempSync(join(tmpdir(), 'run-scenario-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'knowledge-binding.json');
  for (const scenario of ['dvp.produce', undefined]) {
    const { binding, knowledge } = acquire(scenario);
    const context = { ...base, ...(scenario === undefined ? {} : { scenario }) };
    assert.deepEqual(knowledgeOfBinding(binding), knowledge);
    assert.equal(Object.hasOwn(knowledge, 'scenario'), scenario !== undefined);
    assert.deepEqual(frozenKnowledgeContext(knowledge), context);
    // 另行推断的 Run 场景不属于知识快照，不能覆盖或补齐冻结场景。
    const run = { runId, knowledge, scenario: { id: 'dvp.revise' } };
    const artifact = knowledgeBindingArtifact(run, path);
    assert.ok(artifact);
    assert.deepEqual(artifact.file.context, context);
    writeFileSync(path, JSON.stringify(artifact.file));
    for (const resolved of [resolveRunBindingFile(path, undefined, runId), resolveWorker(path, runId)]) {
      assert.ok(resolved && 'snapshot' in resolved);
      assert.deepEqual(resolved.context, context);
      assert.deepEqual(resolved.snapshot, { context, records, snapshotDigest: binding.snapshotDigest });
      assert.equal(verifySnapshotDigest(resolved.snapshot), true);
    }
  }
});

test('不符或伪造的场景被拒，删改场景导致原快照摘要失效', t => {
  assert.throws(() => acquire('dvp.produce', 'dvp.revise'), { code: 'RUN_KNOWLEDGE_BINDING_INVALID' });
  assert.throws(() => acquire(undefined, 'dvp.revise'), { code: 'RUN_KNOWLEDGE_BINDING_INVALID' });
  const dir = mkdtempSync(join(tmpdir(), 'run-tampered-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'knowledge-binding.json');
  const artifact = knowledgeBindingArtifact({ runId, knowledge: acquire('dvp.produce').knowledge }, path);
  assert.ok(artifact);
  const service = Object.create(KnowledgeService.prototype) as KnowledgeService;
  for (const scenario of ['dvp.revise', undefined]) {
    writeFileSync(path, JSON.stringify({ ...artifact.file, context: { ...base, scenario } }));
    const resolved = resolveWorker(path, runId);
    assert.ok(resolved && 'snapshot' in resolved);
    assert.equal(verifySnapshotDigest(resolved.snapshot), false);
    assert.throws(() => service.searchPinned(resolved.context, resolved.snapshot), /KNOWLEDGE_SNAPSHOT_INVALID/);
  }
  for (const scenario of [null, [], 1, '', 'free text']) {
    writeFileSync(path, JSON.stringify({ ...artifact.file, context: { ...base, scenario } }));
    assert.equal(resolveRunBindingFile(path, undefined, runId), undefined);
    assert.equal(resolveWorker(path, runId), undefined);
  }
});

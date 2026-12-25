/** REV-DSH r7-C7 CR01：真实 openClinicalConsumer 构造的 reader 暴露来自已校验 worker 绑定文件的 runId；
 *  绑定文件缺失/坏 JSON → unavailable；open 后文件被改动/失效 → runId 空串（fail-closed）；
 *  runId 为只读 getter，不可由请求侧自授或覆盖。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openClinicalConsumer } from '../src/consume-plugin.ts';
import { digest } from '../src/schema.ts';

const context = { pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu' };
const records = [{ knowledgeId: 'demo.k1', revision: 1, contentDigest: 'a'.repeat(64) }];
const config = {
  knowledgePluginId: 'demo',
  principal: { actorId: 'svc:worker', orgId: 'acme', region: 'eu' },
  baseUrl: 'http://127.0.0.1:1',
  token: 'svc-token',
};
const scopes = [{ pluginId: 'demo', orgId: 'acme', region: 'eu', projectIds: ['P-1'] }];
const access = { readPinned: async (): Promise<never> => { throw new Error('NO_ACCESS'); } };

function writeBinding(dir: string, name: string, runId: string): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify({
    runId,
    context,
    bindId: 'bind-1',
    bindDigest: 'b'.repeat(64),
    bindingEpoch: 0,
    snapshotDigest: digest({ context, records }),
    records,
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  }));
  return path;
}

test('真实 consume reader 多次读取暴露已校验 worker 绑定 runId；不可覆盖（frozen 只读）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pk-consume-run-'));
  try {
    const pathA = writeBinding(dir, 'run-a.json', 'run-fixed-1');
    const jobA = openClinicalConsumer(config, pathA, scopes, undefined, access);
    assert.equal(jobA.reader.runId, 'run-fixed-1');
    for (let i = 0; i < 3; i++) assert.equal((jobA.reader as { runId?: string }).runId, 'run-fixed-1');
    assert.equal((jobA.reader as { pluginId?: string }).pluginId, 'demo');
    assert.equal((jobA.reader as { mode?: string }).mode, 'PINNED_SERVICE');
    // 另一绑定文件（另一 run）得到各自的 runId，不串用。
    const pathB = writeBinding(dir, 'run-b.json', 'run-fixed-2');
    const jobB = openClinicalConsumer(config, pathB, scopes, undefined, access);
    assert.equal((jobB.reader as { runId?: string }).runId, 'run-fixed-2');
    // 只读 getter：请求侧不可自授/覆盖 runId。
    assert.throws(() => { (jobA.reader as { runId: string }).runId = 'run-forged'; }, TypeError);
    assert.equal((jobA.reader as { runId?: string }).runId, 'run-fixed-1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('绑定文件缺失/坏 JSON → unavailable；open 后文件被改动 → runId 空串（fail-closed）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pk-consume-run-'));
  try {
    assert.throws(
      () => openClinicalConsumer(config, join(dir, 'missing.json'), scopes, undefined, access),
      /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/,
    );
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{not json');
    assert.throws(
      () => openClinicalConsumer(config, bad, scopes, undefined, access),
      /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/,
    );
    const path = writeBinding(dir, 'run-c.json', 'run-fixed-3');
    const job = openClinicalConsumer(config, path, scopes, undefined, access);
    assert.equal((job.reader as { runId?: string }).runId, 'run-fixed-3');
    // 文件被改动（如被替换成别的 run 绑定）→ 旧 reader 的 runId 必须失效返回空串，插件据此 fail-closed。
    const mutated = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    mutated.runId = 'run-forged';
    writeFileSync(path, JSON.stringify(mutated));
    assert.equal((job.reader as { runId?: string }).runId, '', '绑定失效后 runId 必须返回空串，不得继续暴露旧 run');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

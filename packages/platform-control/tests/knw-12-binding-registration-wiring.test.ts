/** KNW-12：bindId→runId 的服务端权威登记已接到控制面——登记落控制面存储，跨实例
 *  （重开服务/重开连接）仍能按 runId 取回 active 绑定，取不到失败关闭。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';

const setup = async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-knw12-'));
  const path = join(root, 'control.sqlite');
  return { root, path, service: new PlatformControlService(path, null) };
};

const registration = () => ({
  bindId: 'bind-1',
  runId: 'run-1',
  pluginId: 'demo',
  orgId: 'acme',
  region: 'eu',
  digest: 'a'.repeat(64),
  registeredAt: '2026-01-01T00:00:00.000Z',
});

test('KNW-12：服务登记跨实例可见（重新打开 store 仍能读到绑定）', async () => {
  const { root, path, service } = await setup();
  try {
    const registered = service.registerRunKnowledgeBinding(registration());
    assert.equal(registered.status, 'active');
    assert.equal(service.resolveRunKnowledgeBinding('run-1').bindId, 'bind-1');
  } finally {
    service.close();
  }
  const reopened = new PlatformControlService(path, null);
  try {
    const resolved = reopened.resolveRunKnowledgeBinding('run-1');
    assert.equal(resolved.bindId, 'bind-1');
    assert.equal(resolved.digest, 'a'.repeat(64));
    assert.equal(resolved.status, 'active');
  } finally {
    reopened.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('KNW-12：无 active 登记的 Run 取绑定失败关闭', async () => {
  const { root, service } = await setup();
  try {
    assert.throws(
      () => service.resolveRunKnowledgeBinding('run-missing'),
      /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/,
    );
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

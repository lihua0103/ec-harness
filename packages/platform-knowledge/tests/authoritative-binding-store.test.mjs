/** KNW-12：bindId→runId 权威登记从进程内 Map 迁到持久化表——跨连接/跨实例可见，
 *  supersede 与同 run 双 active 的不变量在持久层同样成立。全部合成标识。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  SqliteAuthoritativeBindingRegistry,
  createSqliteAuthoritativeBindingRegistry,
} from '../src/binding/authoritative-binding-store.ts';

const input = (over = {}) => ({
  bindId: 'bind-1',
  runId: 'run-1',
  pluginId: 'demo',
  orgId: 'acme',
  region: 'eu',
  digest: 'a'.repeat(64),
  registeredAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

test('KNW-12：持久化登记跨连接可见（重新打开 store 仍能读到绑定）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pk-auth-binding-'));
  const path = join(dir, 'knowledge.sqlite');
  const first = new DatabaseSync(path, { allowExtension: false });
  try {
    createSqliteAuthoritativeBindingRegistry(first).registerBinding(input());
  } finally {
    first.close();
  }
  const second = new DatabaseSync(path, { allowExtension: false });
  try {
    const registry = new SqliteAuthoritativeBindingRegistry(second);
    const resolved = registry.resolveBindingForRun('run-1');
    assert.equal(resolved.bindId, 'bind-1');
    assert.equal(resolved.status, 'active');
    assert.equal(resolved.digest, 'a'.repeat(64));
    assert.equal(registry.activeCount(), 1);
    // 同一 runId 双 active 的拒绝跨实例仍成立（部分唯一索引 + 服务层先查）。
    assert.throws(
      () => registry.registerBinding(input({ bindId: 'bind-2' })),
      /KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE/,
    );
  } finally {
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('KNW-12：supersede 落库后新连接不再把旧绑定当作 active', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pk-auth-binding-supersede-'));
  const path = join(dir, 'knowledge.sqlite');
  const first = new DatabaseSync(path, { allowExtension: false });
  try {
    const registry = createSqliteAuthoritativeBindingRegistry(first);
    registry.registerBinding(input());
    registry.supersedeBinding('bind-1', '2026-01-02T00:00:00.000Z');
  } finally {
    first.close();
  }
  const second = new DatabaseSync(path, { allowExtension: false });
  try {
    const registry = new SqliteAuthoritativeBindingRegistry(second);
    assert.equal(registry.getBinding('bind-1')?.status, 'superseded');
    assert.throws(() => registry.resolveBindingForRun('run-1'), /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
    assert.equal(registry.activeCount(), 0);
  } finally {
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

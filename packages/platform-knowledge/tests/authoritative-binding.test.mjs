/** KNW-12 知识绑定权威登记：bindId → runId 可查、派发前取绑定、同 runId 双 active 拒绝、
 *  supersede 后旧绑定非 active。全部合成标识，不读真实知识库或临床资料。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AuthoritativeBindingRegistry,
  createAuthoritativeBindingRegistry,
  KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE,
  KNOWLEDGE_RUN_BINDING_UNAVAILABLE,
} from '../src/binding/authoritative-binding.ts';
import {
  KNOWLEDGE_BINDINGS_ACTIVE_RUN_INDEX,
  KNOWLEDGE_BINDINGS_DDL,
  KNOWLEDGE_BINDINGS_TABLE,
} from '../src/binding/authoritative-binding-schema.ts';

const REGISTERED_AT = '2026-01-01T00:00:00.000Z';

const input = (over = {}) => ({
  bindId: 'bind-1',
  runId: 'run-1',
  pluginId: 'demo',
  orgId: 'acme',
  region: 'eu',
  digest: 'a'.repeat(64),
  registeredAt: REGISTERED_AT,
  ...over,
});

test('authoritative-binding：bindId→runId 登记后可查，返回 active 与完整字段', () => {
  const registry = new AuthoritativeBindingRegistry();
  const registered = registry.registerBinding(input());
  assert.equal(registered.bindId, 'bind-1');
  assert.equal(registered.runId, 'run-1');
  assert.equal(registered.status, 'active');
  const resolved = registry.resolveBindingForRun('run-1');
  assert.equal(resolved.bindId, 'bind-1');
  assert.equal(resolved.digest, 'a'.repeat(64));
  assert.equal(registry.activeCount(), 1);
  // 返回副本：改调用方拿到的那份不影响台账。
  resolved.runId = 'run-other';
  assert.equal(registry.getBinding('bind-1').runId, 'run-1');
});

test('authoritative-binding：无绑定派发被拒（KNOWLEDGE_RUN_BINDING_UNAVAILABLE）', () => {
  const registry = createAuthoritativeBindingRegistry();
  assert.throws(() => registry.resolveBindingForRun('run-missing'), new RegExp(KNOWLEDGE_RUN_BINDING_UNAVAILABLE));
});

test('authoritative-binding：同一 runId 双 active 被拒，零写入', () => {
  const registry = new AuthoritativeBindingRegistry();
  registry.registerBinding(input());
  assert.throws(
    () => registry.registerBinding(input({ bindId: 'bind-2' })),
    new RegExp(KNOWLEDGE_BINDING_RUN_ALREADY_ACTIVE),
  );
  assert.equal(registry.activeCount(), 1);
  assert.equal(registry.getBinding('bind-2'), undefined);
  assert.equal(registry.getBinding('bind-1').bindId, 'bind-1');
});

test('authoritative-binding：重复 bindId 被拒', () => {
  const registry = new AuthoritativeBindingRegistry();
  registry.registerBinding(input());
  assert.throws(() => registry.registerBinding(input({ runId: 'run-2' })), /KNOWLEDGE_BINDING_DUPLICATE/);
});

test('authoritative-binding：supersede 后旧绑定非 active，且不再被派发命中', () => {
  const registry = new AuthoritativeBindingRegistry();
  registry.registerBinding(input());
  const superseded = registry.supersedeBinding('bind-1', '2026-01-02T00:00:00.000Z');
  assert.equal(superseded.status, 'superseded');
  assert.notEqual(registry.getBinding('bind-1').status, 'active');
  assert.equal(registry.activeCount(), 0);
  assert.throws(() => registry.resolveBindingForRun('run-1'), new RegExp(KNOWLEDGE_RUN_BINDING_UNAVAILABLE));
  // 旧绑定被取代后，同一 runId 可登记新绑定。
  const replacement = registry.registerBinding(input({ bindId: 'bind-3' }));
  assert.equal(replacement.status, 'active');
  assert.equal(registry.resolveBindingForRun('run-1').bindId, 'bind-3');
  // 已 superseded 的绑定不能再次 supersede。
  assert.throws(() => registry.supersedeBinding('bind-1', '2026-01-03T00:00:00.000Z'), /KNOWLEDGE_BINDING_NOT_ACTIVE/);
});

test('authoritative-binding：登记字段非法被拒（空串/坏时刻）', () => {
  const registry = new AuthoritativeBindingRegistry();
  assert.throws(() => registry.registerBinding(input({ runId: '' })), /KNOWLEDGE_BINDING_FIELD_INVALID:runId/);
  assert.throws(() => registry.registerBinding(input({ registeredAt: 'not-a-time' })), /KNOWLEDGE_BINDING_FIELD_INVALID:registeredAt/);
  assert.equal(registry.activeCount(), 0);
});

test('authoritative-binding：表结构与不变量在 DDL 中声明', () => {
  assert.equal(KNOWLEDGE_BINDINGS_TABLE, 'knowledge_bindings');
  assert.match(KNOWLEDGE_BINDINGS_DDL, /bind_id TEXT PRIMARY KEY/);
  assert.match(KNOWLEDGE_BINDINGS_DDL, /status TEXT NOT NULL CHECK \(status IN \('active', 'superseded', 'revoked'\)\)/);
  assert.match(KNOWLEDGE_BINDINGS_ACTIVE_RUN_INDEX, /UNIQUE INDEX[\s\S]*ON knowledge_bindings \(run_id\) WHERE status = 'active'/);
});

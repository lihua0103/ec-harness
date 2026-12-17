/** 幂等作用域与规范摘要的纯单元测试（不连 PG、不实例化 store）：五段唯一键的字段映射、
 *  digestOf 的键序无关合同（canonical 对对象键递归排序、数组保序、内容不同即摘要不同）。
 *  全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { digestOf, idempotencyScope } from '../src/api-data/idempotency-store.js';
import type { IdempotencyContext } from '../src/api-data/idempotency-store.js';
import { canonical } from '../src/canonical.js';

const context = (key: string): IdempotencyContext => ({
  key,
  tenant: 'tenant-a',
  subject: 'session:idempotency-scope',
});

test('idempotencyScope 把上下文与动作/资源拼成五段唯一键', () => {
  assert.deepEqual(idempotencyScope(context('key-1'), 'issue:create', 'issue'), {
    tenant: 'tenant-a',
    subject: 'session:idempotency-scope',
    action: 'issue:create',
    resource: 'issue',
    idempotencyKey: 'key-1',
  });
});

test('idempotencyScope 各段来源逐字段正确且互不串位', () => {
  const scope = idempotencyScope({ key: 'k', tenant: 't', subject: 's' }, 'work:create', 'work');
  assert.equal(scope.tenant, 't');
  assert.equal(scope.subject, 's');
  assert.equal(scope.action, 'work:create');
  assert.equal(scope.resource, 'work');
  assert.equal(scope.idempotencyKey, 'k');
});

test('digestOf 对同体不同对象键序产生同一摘要（含嵌套）', () => {
  assert.equal(digestOf({ b: 1, a: 2 }), digestOf({ a: 2, b: 1 }));
  assert.equal(digestOf({ z: 1, outer: { b: 2, a: 1 } }), digestOf({ outer: { a: 1, b: 2 }, z: 1 }));
});

test('digestOf 等于 canonical 输出的 sha256 hex', () => {
  const body = { b: 1, a: 2, list: [3, 1] };
  assert.equal(digestOf(body), createHash('sha256').update(canonical(body), 'utf8').digest('hex'));
});

test('digestOf 保持数组顺序：顺序不同即摘要不同', () => {
  assert.notEqual(digestOf({ list: [1, 2] }), digestOf({ list: [2, 1] }));
});

test('digestOf 内容不同即摘要不同，且同输入确定性', () => {
  const body = { a: 1 };
  assert.notEqual(digestOf({ a: 1 }), digestOf({ a: 2 }));
  assert.equal(digestOf(body), digestOf(body));
});

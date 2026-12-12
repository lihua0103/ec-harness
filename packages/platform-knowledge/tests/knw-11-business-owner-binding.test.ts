// KNW-11 回归：具名业务负责人绑定——登记/按用途查询/撤销/待裁定；用 node:sqlite 内存库，不依赖 PG。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { applyBusinessOwnerSchema } from '../src/schema-business-owners.ts';
import { createBusinessOwnerBindingStore } from '../src/consumption/business-owners.ts';

type Store = ReturnType<typeof createBusinessOwnerBindingStore>;

const withStore = (fn: (store: Store) => void): void => {
  const db = new DatabaseSync(':memory:');
  applyBusinessOwnerSchema(db);
  try {
    fn(createBusinessOwnerBindingStore(db));
  } finally {
    db.close();
  }
};

const base = { projectId: 'project-a', owner: 'owner-1', boundBy: 'operator-1' };

test('登记后可查：未限定用途即项目级负责人，boundBy 取自登记主体', () => {
  withStore((store) => {
    const binding = store.bind(base, '2026-12-11T00:00:00.000Z');
    assert.equal(binding.purpose, '');
    assert.equal(binding.orgId, '');
    assert.equal(binding.region, '');
    assert.equal(binding.boundBy, 'operator-1');
    assert.deepEqual(store.ownersFor('project-a'), ['owner-1']);
    assert.deepEqual(store.ownersFor('project-a', 'audit-review'), ['owner-1']);
  });
});

test('按用途查询：用途不匹配或项目未登记即待裁定（undefined）', () => {
  withStore((store) => {
    store.bind({ ...base, purpose: 'audit-review' }, '2026-12-11T00:00:00.000Z');
    assert.deepEqual(store.ownersFor('project-a', 'audit-review'), ['owner-1']);
    assert.equal(store.ownersFor('project-a', 'other'), undefined);
    assert.equal(store.ownersFor('project-b'), undefined);
  });
});

test('多负责人去重排序，list 可按项目/用途过滤', () => {
  withStore((store) => {
    store.bind({ ...base, owner: 'owner-2' }, '2026-12-11T00:00:00.000Z');
    store.bind({ ...base, owner: 'owner-1' }, '2026-12-11T00:00:00.000Z');
    store.bind({ ...base, owner: 'owner-3', purpose: 'audit-review' }, '2026-12-11T00:00:00.000Z');
    assert.deepEqual(store.ownersFor('project-a'), ['owner-1', 'owner-2', 'owner-3']);
    assert.deepEqual(store.ownersFor('project-a', 'audit-review'), ['owner-1', 'owner-2', 'owner-3']);
    assert.equal(store.list({ purpose: 'audit-review' }).length, 3);
  });
});

test('同组合重复登记幂等：bindingId 不变、不产生第二行', () => {
  withStore((store) => {
    const first = store.bind({ ...base, purpose: 'audit-review' }, '2026-12-11T00:00:00.000Z');
    const second = store.bind({ ...base, purpose: 'audit-review' }, '2026-12-12T00:00:00.000Z');
    assert.equal(second.bindingId, first.bindingId);
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0]?.boundAt, '2026-12-12T00:00:00.000Z');
  });
});

test('撤销后即待裁定，重复撤销返回 false，重登记清除撤销标记', () => {
  withStore((store) => {
    store.bind({ ...base, purpose: 'audit-review' }, '2026-12-11T00:00:00.000Z');
    assert.equal(store.revoke('project-a', 'owner-1', 'audit-review', '2026-12-12T00:00:00.000Z'), true);
    assert.equal(store.ownersFor('project-a', 'audit-review'), undefined);
    assert.equal(store.revoke('project-a', 'owner-1', 'audit-review', '2026-12-12T00:00:00.000Z'), false);
    const rebound = store.bind({ ...base, purpose: 'audit-review' }, '2026-12-13T00:00:00.000Z');
    assert.equal(rebound.revokedAt, undefined);
    assert.deepEqual(store.ownersFor('project-a', 'audit-review'), ['owner-1']);
  });
});

test('resolver 可直接作为裁定通道的 projectOwnersOf 端口', () => {
  withStore((store) => {
    store.bind({ ...base, purpose: 'audit-review' }, '2026-12-11T00:00:00.000Z');
    const resolver = store.resolver();
    assert.deepEqual(resolver('project-a', 'audit-review'), ['owner-1']);
    assert.equal(resolver('project-b'), undefined);
  });
});

test('过期绑定不算现行负责人', () => {
  withStore((store) => {
    store.bind({ ...base, validUntil: '2000-01-01' }, '2026-12-11T00:00:00.000Z');
    assert.equal(store.ownersFor('project-a'), undefined);
  });
});

test('校验：owner/boundBy/purpose 必填，validUntil 须可解析', () => {
  withStore((store) => {
    assert.throws(
      () => store.bind({ ...base, owner: '  ' }, '2026-12-11T00:00:00.000Z'),
      (error) => (error as { code?: string }).code === 'KNOWLEDGE_BUSINESS_OWNER_INVALID:owner',
    );
    assert.throws(
      () => store.bind({ ...base, boundBy: '' }, '2026-12-11T00:00:00.000Z'),
      (error) => (error as { code?: string }).code === 'KNOWLEDGE_BUSINESS_OWNER_INVALID:boundBy',
    );
    assert.throws(
      () => store.bind({ ...base, purpose: '  ' }, '2026-12-11T00:00:00.000Z'),
      (error) => (error as { code?: string }).code === 'KNOWLEDGE_BUSINESS_OWNER_INVALID:purpose',
    );
    assert.throws(
      () => store.bind({ ...base, validUntil: 'not-a-date' }, '2026-12-11T00:00:00.000Z'),
      (error) => (error as { code?: string }).code === 'KNOWLEDGE_BUSINESS_OWNER_INVALID:validUntil',
    );
  });
});

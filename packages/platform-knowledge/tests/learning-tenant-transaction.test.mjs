/** 真实 PG 事务隔离。仅用合成个案，连接角色的 RLS 授权另在受限部署验证。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KnowledgeService, KnowledgeStore } from '../lib/index.js';

function fixture(t) {
  const store = new KnowledgeStore(':memory:');
  const service = new KnowledgeService(store);
  t.after(() => service.close());
  const db = store.getConnection();
  const current = () => db.query("SELECT nullif(current_setting('app.org_id', true),'') AS tenant")[0].tenant;
  const event = id => ({
    eventId: id, runId: id, contributor: 'platform-control', projectionVersion: 'l01-case/1', kind: 'run.failed',
  });
  const context = { orgId: 'a', region: 'CN', pluginId: 'dm-dvp', projectId: 'one' };
  const write = id => service.learningCaseOpen(context, { sourceEvent: event(id), hypothesisKey: 'PENDING_ANALYSIS' });
  return { service, db, current, write, context };
}

test('learning transaction binds org before writes, allows same tenant nesting and expires on commit', t => {
  const { service, current, write, context } = fixture(t);
  assert.equal(current(), null);
  const result = service.runInLearningTenant('a', () => {
    assert.equal(current(), 'a');
    assert.equal(service.runInLearningTenant('a', current), 'a');
    return write('valid-event');
  });
  assert.equal(result.duplicate, false);
  assert.equal(current(), null);
  assert.equal(service.runInLearningTenant('b', current), 'b');
  assert.equal(service.runInLearningTenant('a', () => service.learningCases(context)).length, 1);
});

test('invalid identity or an attempt to switch org never enters callback, outer value survives', t => {
  const { service, db, current } = fixture(t);
  let entered = false;
  const action = () => { entered = true; };
  for (const value of ['', ' ', null, undefined, "test'"]) {
    assert.throws(() => service.runInLearningTenant(value, action), /KNOWLEDGE_ID_INVALID/);
  }
  db.transaction(() => {
    db.query("SELECT set_config('app.org_id', ?, true)", ['a']);
    assert.throws(() => service.runInLearningTenant('b', action), /KNOWLEDGE_SCOPE_ESCALATION/);
    assert.equal(current(), 'a');
  });
  assert.equal(entered, false);
  assert.equal(current(), null);
});

test('throw, rejected promises, thenables and async handlers cannot commit learning operations', t => {
  const { service, current, write, context } = fixture(t);
  let entered = false;
  assert.throws(() => service.runInLearningTenant('a', async () => { entered = true; }),
    /KNOWLEDGE_LEARNING_SYNC_REQUIRED/);
  assert.equal(entered, false);
  for (const value of [
    () => Promise.resolve('ok'), () => Promise.reject(new Error('synthetic')), () => ({ then: () => {} }),
  ]) {
    assert.throws(() => service.runInLearningTenant('a', () => {
      write('promise-event');
      return value();
    }), /KNOWLEDGE_LEARNING_SYNC_REQUIRED/);
    assert.equal(current(), null);
  }
  assert.throws(() => service.runInLearningTenant('a', () => {
    write('rollback-event');
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(current(), null);
  assert.deepEqual(service.runInLearningTenant('a', () => service.learningCases(context)), []);
});

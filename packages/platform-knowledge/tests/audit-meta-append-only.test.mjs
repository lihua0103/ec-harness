/** PG 单独临时库中的历史元数据升级、回滚及见证恢复。不修改角色或权限。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { KnowledgeStore } from '../lib/index.js';

function fixture(t) {
  const store = new KnowledgeStore(':memory:');
  t.after(() => store.close());
  const db = store.getConnection();
  const append = id => store.event(id, 1, 'CANDIDATE_CAPTURED', { id });
  return { store, db, append };
}

test('legacy watermarks stay immutable and prevent reuse after rollback or tail loss', t => {
  const { store, db, append } = fixture(t);
  db.execute("UPDATE knowledge_audit_meta SET value='40' WHERE key='audit_max_sequence'");
  db.execute("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_anchor_max_id','60')");
  assert.ok(store.verifyAuditChain().problems.includes('TRUNCATED_BELOW_HIGH_WATER'));
  let rolledBackId;
  assert.throws(() => db.transaction(() => {
    rolledBackId = store.auditStoreId();
    append('rollback');
    assert.equal(store.recordAuditAnchor('rollback').anchorId, 61);
    throw Error('rollback');
  }), /rollback/);
  assert.notEqual(store.auditStoreId(), rolledBackId);
  append('committed');
  assert.equal(store.recordAuditAnchor('committed').anchorId, 61);
  assert.equal(store.verifyAuditChain().headSequence, 41);
  assert.equal(store.verifyAuditChain().chainValid, true);
  assert.equal(db.query("SELECT value FROM knowledge_audit_meta WHERE key='audit_max_sequence'")[0].value, '40');
  assert.equal(db.query("SELECT value FROM knowledge_audit_meta WHERE key='audit_anchor_max_id'")[0].value, '60');
  db.execute('DELETE FROM knowledge_events WHERE sequence=41');
  db.execute('DELETE FROM knowledge_audit_anchors WHERE anchor_id=61');
  assert.ok(store.verifyAuditChain().problems.includes('TRUNCATED_BELOW_HIGH_WATER'));
  append('next');
  assert.equal(store.recordAuditAnchor('next').anchorId, 62);
  assert.equal(store.verifyAuditChain().headSequence, 42);
});

test('legacy witness tail, rollback of recovery and shorter approved replacement use the same history', t => {
  const { store, db, append } = fixture(t);
  const entries = [];
  db.execute("INSERT INTO knowledge_audit_meta(key,value) VALUES('audit_external_tail',?)", [JSON.stringify({ n: 5, last: 'legacy' })]);
  store.setExternalAuditAnchorSink({ list: () => [...entries], append: entry => entries.push(entry) });
  assert.throws(() => append('blocked'), /KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED/);
  assert.throws(() => db.transaction(() => {
    store.auditAnchorRebaseline('synthetic recovery', 'TEST-1');
    throw Error('rollback');
  }), /rollback/);
  assert.deepEqual(entries, []);
  assert.throws(() => append('still-blocked'), /KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED/);
  store.auditAnchorRebaseline('synthetic recovery', 'TEST-2');
  append('permitted');
  store.recordAuditAnchor('committed');
  assert.equal(entries.length, 2);
  assert.equal(store.verifyAuditChain().chainValid, true);
  entries.pop();
  assert.ok(store.verifyAuditChain().problems.includes('EXTERNAL_ANCHOR_FILE_TRUNCATED'));
});

test('malformed watermarks block append and index checks do not trust an old startup snapshot', t => {
  const { store, db, append } = fixture(t);
  db.execute('DROP INDEX knowledge_events_prev_hash');
  db.execute('CREATE INDEX knowledge_events_prev_hash ON knowledge_events(prev_hash)');
  assert.ok(store.verifyAuditChain().problems.includes('PREV_HASH_UNIQUE_INDEX_UNAVAILABLE'));
  db.execute("UPDATE knowledge_audit_meta SET value='corrupt' WHERE key='audit_max_sequence'");
  assert.throws(() => append('blocked'), /KNOWLEDGE_AUDIT_META_INVALID/);
  assert.equal(store.auditExport().length, 0);
});

/** KNW-OOO-01：事件按来源+逻辑序号去重——同一 (id,revision,operation,details) 重复到达只落 1 行审计事件。
 *
 *  合同（STG-02 乱序类）：重复事件不新增审计行、不推进链头；不同 details 仍按两条事件落链。
 *  全部合成数据与临时库。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeStore } from '../src/store.ts';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pk-event-idempotency-'));
  const store = new KnowledgeStore(join(root, 'knowledge.sqlite'));
  t.after(() => {
    try {
      store.close();
    } catch {
      // 已关闭
    }
    rmSync(root, { recursive: true, force: true });
  });
  return store;
}

test('KNW-OOO-01：同一 (id,revision,operation,details) 调两次 event() 只落 1 行', (t) => {
  const store = fixture(t);
  store.event('ooo.dup', 1, 'SAME_EVENT', { payload: 'identical' });
  store.event('ooo.dup', 1, 'SAME_EVENT', { payload: 'identical' });
  assert.equal(store.countEvents('ooo.dup'), 1);
  assert.equal(store.verifyAuditChain().total, 1);
});

test('KNW-OOO-01：details 不同仍按两条事件落链', (t) => {
  const store = fixture(t);
  store.event('ooo.diff', 1, 'SAME_EVENT', { payload: 'first' });
  store.event('ooo.diff', 1, 'SAME_EVENT', { payload: 'second' });
  assert.equal(store.countEvents('ooo.diff'), 2);
  const verified = store.verifyAuditChain();
  assert.equal(verified.total, 2);
  assert.equal(verified.chainValid, true, `链必须有效：${verified.problems.join(',')}`);
});

test('KNW-OOO-01：幂等短路后 auditChainHead 的 headHash 不变', (t) => {
  const store = fixture(t);
  store.event('ooo.head', 1, 'SAME_EVENT', { payload: 'identical' });
  const before = store.auditChainHead();
  store.event('ooo.head', 1, 'SAME_EVENT', { payload: 'identical' });
  const after = store.auditChainHead();
  assert.equal(after.headSequence, before.headSequence);
  assert.equal(after.headHash, before.headHash);
  assert.equal(after.total, before.total);
});

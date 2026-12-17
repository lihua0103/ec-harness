/** 审计链硬化（P0-5a/5b/5c）——针对独立 Ops 实测出的三条真实缺陷：
 *
 *  P0-5a 并发分叉：event() 原先读链头与插入分两条隐式事务，6 个并发写者共用同一 prev_hash。
 *  P0-5b NULL 逃生门：任何行把 prev_hash 改成 NULL 都会被当 legacy 放过。
 *  P0-5c 尾部截断：只删最新几条，无持久锚点 → 仍然 valid；INTEGER PRIMARY KEY 还会复用 sequence。
 *
 *  全部使用合成数据与临时库。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { KnowledgeStore, AUDIT_GENESIS, auditEventHash } from '../src/store.ts';

const TSX_LOADER = createRequire(import.meta.url).resolve('tsx');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pk-audit-hardening-'));
  const path = join(root, 'knowledge.sqlite');
  const stores = [];
  const open = () => {
    const store = new KnowledgeStore(path);
    stores.push(store);
    return store;
  };
  t.after(() => {
    for (const store of stores) {
      try {
        store.close();
      } catch {
        // 已关闭
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, path, open };
}

const write = (store, id, details = { contentDigest: 'd'.repeat(64) }) => store.event(id, 1, 'CANDIDATE_CAPTURED', details);


test('P0-5a：event() 可在外层事务内调用（SAVEPOINT 可重入），外层回滚一并撤销事件', (t) => {
  const f = fixture(t);
  const store = f.open();
  write(store, 'keep');
  const before = store.verifyAuditChain();
  assert.equal(before.total, 1);
  assert.throws(() => {
    store.transaction(() => {
      write(store, 'nested');
      assert.equal(store.auditExport().length, 2, '事务内可见自己的事件');
      throw new Error('SYNTHETIC_ROLLBACK');
    });
  }, /SYNTHETIC_ROLLBACK/);
  // 内层 event() 用 SAVEPOINT，不把外层事务提前提交；外层回滚后事件与链一并消失。
  const after = store.verifyAuditChain();
  assert.equal(after.total, 1);
  assert.equal(after.chainValid, true);
  // 回滚之后再写仍沿用原链头，不分叉。
  write(store, 'after-rollback');
  const exported = store.auditExport();
  assert.equal(exported.length, 2);
  assert.equal(exported[1].prevHash, exported[0].computedHash);
  assert.equal(store.verifyAuditChain().chainValid, true);
});


test('P0-5a：同一毫秒内多次不同事件不自环，同字段重复事件不追加', (t) => {
  const f = fixture(t);
  const store = f.open();
  // 同一毫秒内连写 5 条（真实场景：同批回执快速落账），details 各不相同所以都是真实追加。
  // 若 created_at 同毫秒，第 2 条计算 hash 会与前一条相同、第 3 条 prev_hash 撞唯一索引；
  // event() 必须把 created_at 写成严格递增，链才能既有效又无自环。
  for (let i = 0; i < 5; i++) store.event('same-id', 1, 'CANDIDATE_CAPTURED', { contentDigest: `${i}`.repeat(64) });
  let verified = store.verifyAuditChain();
  assert.equal(verified.chainValid, true, `同毫秒多次追加链必须有效：${verified.problems.join(',')}`);
  assert.equal(verified.total, 5);
  let exported = store.auditExport();
  let hashSet = new Set(exported.map((row) => row.computedHash));
  assert.equal(hashSet.size, 5, '每条事件计算 hash 必须互不相同（无自环）');
  for (let i = 1; i < exported.length; i++) {
    assert.equal(exported[i].prevHash, exported[i - 1].computedHash);
    assert.ok(exported[i].createdAt > exported[i - 1].createdAt, '相邻事件 created_at 必须严格递增');
  }
  // KNW-OOO-01 幂等语义：与第一条字段完全相同的事件已落库 → 不追加、不推进链头。
  store.event('same-id', 1, 'CANDIDATE_CAPTURED', { contentDigest: '0'.repeat(64) });
  verified = store.verifyAuditChain();
  exported = store.auditExport();
  assert.equal(verified.chainValid, true, '重复写入后链必须仍有效');
  assert.equal(verified.total, 5, '同 (id,revision,operation,details) 重复事件不得追加');
  assert.equal(exported.length, 5);
});

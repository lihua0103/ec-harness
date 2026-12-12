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
import { DatabaseSync } from 'node:sqlite';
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

test('P0-5a：6 个进程并发写同一条链 → 链不分叉、prev_hash 唯一、链长与序号连续', async (t) => {
  const f = fixture(t);
  f.open().close();
  const workers = Array.from({ length: 6 }, (_, index) =>
    fork(fileURLToPath(new URL('./audit-race-worker.mjs', import.meta.url)), [f.path, `w${index}`, '25'], {
      execArgv: ['--import', pathToFileURL(TSX_LOADER).href],
      silent: true,
    }),
  );
  for (const worker of workers) worker.stderr.on('data', (data) => process.stderr.write(data));
  try {
    const exits = workers.map(
      (worker) =>
        new Promise((resolve, reject) => {
          worker.once('error', reject);
          worker.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker exit ${code}`))));
        }),
    );
    const results = workers.map(
      (worker) =>
        new Promise((resolve, reject) => {
          worker.on('message', (message) => {
            if (message.error) reject(new Error(message.error));
            else if (message.done !== undefined) resolve(message.done);
          });
        }),
    );
    await Promise.all(
      workers.map(
        (worker) =>
          new Promise((resolve) => {
            worker.on('message', (message) => {
              if (message.ready) resolve();
            });
          }),
      ),
    );
    for (const worker of workers) worker.send('start');
    const done = await Promise.all(results);
    await Promise.all(exits);
    assert.equal(done.reduce((sum, n) => sum + n, 0), 150, '6 进程各写 25 条');

    const store = f.open();
    const verified = store.verifyAuditChain();
    assert.equal(verified.chainValid, true, `并发写后链必须完整：${verified.problems.join(',')} breaks=${verified.breaks.length}`);
    assert.equal(verified.total, 150);
    assert.equal(verified.legacyRows, 0);
    const exported = store.auditExport();
    assert.equal(exported[0].prevHash, AUDIT_GENESIS);
    const seen = new Set();
    for (let i = 0; i < exported.length; i++) {
      assert.equal(seen.has(exported[i].prevHash), false, `prev_hash 不得复用（第 ${i} 条）`);
      seen.add(exported[i].prevHash);
      if (i > 0) assert.equal(exported[i].prevHash, exported[i - 1].computedHash, `第 ${i} 条必须承接上一条`);
    }
    // 序号在 AUTOINCREMENT 下严格递增，且无空洞以外的复用。
    for (let i = 1; i < exported.length; i++) assert.ok(exported[i].sequence > exported[i - 1].sequence);
    // 唯一索引实际存在：事务外分叉写入必须失败而不是写坏链。
    const db = new DatabaseSync(f.path);
    try {
      const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='knowledge_events'").all();
      assert.ok(indexes.some((row) => String(row.name) === 'knowledge_events_prev_hash'), 'prev_hash 唯一索引必须存在');
      assert.throws(
        () => db.prepare('INSERT INTO knowledge_events(sequence,id,revision,operation,details,created_at,prev_hash) VALUES((SELECT COALESCE(MAX(sequence),0)+1 FROM knowledge_events),?,?,?,?,?,?)')
          .run('forged', 1, 'FORGED', '{}', new Date().toISOString(), exported[0].prevHash),
        /UNIQUE/i,
        '复用已存在 prev_hash 的插入必须被唯一索引拒绝',
      );
    } finally {
      db.close();
    }
  } finally {
    for (const worker of workers) if (!worker.killed) worker.kill();
  }
});

test('P0-5b：水位线之后把 prev_hash 改成 NULL → chainValid=false + NULL_ANCHOR_AFTER_WATERMARK', (t) => {
  const f = fixture(t);
  const store = f.open();
  for (let i = 0; i < 4; i++) write(store, `k${i}`);
  const before = store.verifyAuditChain();
  assert.equal(before.chainValid, true);
  assert.equal(before.watermark, 0, '新建库（先有链式事件）水位线为 0');

  const db = new DatabaseSync(f.path);
  try {
    // 伪造：把最新一条改成 NULL 锚点 + 伪造 details，正是实测的逃生门。
    db.prepare('UPDATE knowledge_events SET prev_hash=NULL, details=? WHERE sequence=(SELECT MAX(sequence) FROM knowledge_events)')
      .run('{"forged":true}');
  } finally {
    db.close();
  }
  const after = store.verifyAuditChain();
  assert.equal(after.chainValid, false, '水位线之后的 NULL 锚点必须断链');
  assert.ok(after.problems.includes('NULL_ANCHOR_AFTER_WATERMARK'));
  assert.equal(after.legacyRows, 0, '伪造行不得计入 legacy');
  const exported = store.auditExport();
  const forged = exported[exported.length - 1];
  assert.equal(forged.legacy, false);
  assert.equal(forged.ok, false, '导出必须把伪造行标 ok=false');
});

test('P0-5b：真实迁移前的旧链外历史落在水位线以内 → 仍算 legacy 且链有效', (t) => {
  const f = fixture(t);
  // 模拟 v12 旧库：表里只有 NULL 锚点历史，首次以新代码打开时固化水位线。
  const db = new DatabaseSync(f.path);
  db.exec(`CREATE TABLE knowledge_events(sequence INTEGER PRIMARY KEY,id TEXT NOT NULL,revision INTEGER NOT NULL,operation TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL) STRICT;`);
  for (let i = 1; i <= 3; i++) {
    db.prepare('INSERT INTO knowledge_events(sequence,id,revision,operation,details,created_at) VALUES(?,?,?,?,?,?)')
      .run(i, `legacy-${i}`, 1, 'LEGACY_EVENT', '{"legacy":true}', new Date(Date.now() + i).toISOString());
  }
  db.exec('PRAGMA application_id=1162038091; PRAGMA user_version=12;');
  db.close();

  const store = f.open();
  write(store, 'new-1');
  const verified = store.verifyAuditChain();
  assert.equal(verified.chainValid, true, `迁移 + 新链必须有效：${verified.problems.join(',')}`);
  assert.equal(verified.watermark, 3, '水位线 = 旧 NULL 行的最大 sequence');
  assert.equal(verified.legacyRows, 3);
  assert.equal(verified.total, 4);
  const exported = store.auditExport();
  assert.deepEqual(
    exported.map((row) => row.legacy),
    [true, true, true, false],
  );
  assert.equal(exported[3].prevHash, exported[2].computedHash, '首条链式事件必须承接最后一条 legacy 的 hash');
});

test('P0-5c：有持久锚点时删除最新 2 条 → chainValid=false + TRUNCATED_BELOW_ANCHOR', (t) => {
  const f = fixture(t);
  const store = f.open();
  for (let i = 0; i < 6; i++) write(store, `k${i}`);
  const anchor = store.recordAuditAnchor('ops-checkpoint');
  assert.equal(anchor.headSequence, 6);
  assert.equal(anchor.total, 6);
  assert.equal(store.verifyAuditChain().chainValid, true);

  const db = new DatabaseSync(f.path);
  try {
    db.prepare('DELETE FROM knowledge_events WHERE sequence > (SELECT MAX(sequence) - 2 FROM knowledge_events)').run();
  } finally {
    db.close();
  }
  const after = store.verifyAuditChain();
  assert.equal(after.chainValid, false, '尾部截断必须被锚点抓到');
  assert.ok(after.problems.includes('TRUNCATED_BELOW_ANCHOR'));
  assert.equal(after.total, 4);

  // 锚点本身不是逃生门：按当前状态重新记锚点也不能抹掉历史锚点。
  store.recordAuditAnchor('after-truncation');
  const again = store.verifyAuditChain();
  assert.equal(again.chainValid, false, '新锚点不得掩盖旧锚点记录的更高链头');
  assert.ok(again.problems.includes('TRUNCATED_BELOW_ANCHOR'));

  // 即使新事件补回更高 sequence，链在锚点处已经断开：删除空洞本身无法补回 prev_hash。
  write(store, 'after');
  assert.equal(store.verifyAuditChain().chainValid, false);
});

test('P0-5c：无锚点也会被序号高水位抓到尾部删除；AUTOINCREMENT 不重用序号', (t) => {
  const f = fixture(t);
  const store = f.open();
  for (let i = 0; i < 5; i++) write(store, `k${i}`);
  const db = new DatabaseSync(f.path);
  try {
    db.prepare('DELETE FROM knowledge_events WHERE sequence >= 4').run();
  } finally {
    db.close();
  }
  const verified = store.verifyAuditChain();
  assert.equal(verified.chainValid, false, '高水位必须抓到纯尾部删除');
  assert.ok(verified.problems.includes('TRUNCATED_BELOW_HIGH_WATER'));
  // 删除后插入新事件：AUTOINCREMENT 必须从 5 继续，而不是复用 4。
  write(store, 'resume');
  assert.equal(store.auditChainHead().headSequence, 6, 'sequence 不得复用已删除的 4/5');
});

test('P0-5c：锚点只增不减——重复读取链头只追加，不删除/改写旧锚点', (t) => {
  const f = fixture(t);
  const store = f.open();
  write(store, 'a');
  write(store, 'b');
  // auditChainHead() 每次读取都会追加一行 chain_head 锚点。
  for (let i = 0; i < 3; i++) store.auditChainHead();
  store.recordAuditAnchor('explicit');
  store.recordAuditAnchor('explicit-2');
  const db = new DatabaseSync(f.path, { readOnly: true });
  try {
    const rows = db.prepare('SELECT anchor_id,head_sequence,total,reason FROM knowledge_audit_anchors ORDER BY anchor_id').all();
    assert.equal(rows.length, 5, '3 次读取 + 2 次显式记录 = 5 行锚点');
    assert.equal(rows.filter((row) => row.reason === 'chain_head').length, 3);
    for (let i = 1; i < rows.length; i++) assert.ok(Number(rows[i].anchor_id) > Number(rows[i - 1].anchor_id), '锚点 id 单调递增');
    assert.ok(rows.every((row) => Number(row.head_sequence) === 2 && Number(row.total) === 2));
  } finally {
    db.close();
  }
  // 锚点表只增：再次读取不改变已有行数以外的任何内容。
  store.auditChainHead();
  const db2 = new DatabaseSync(f.path, { readOnly: true });
  try {
    assert.equal(Number(db2.prepare('SELECT COUNT(*) AS n FROM knowledge_audit_anchors').get().n), 6);
    assert.equal(Number(db2.prepare('SELECT COUNT(DISTINCT anchor_id) AS n FROM knowledge_audit_anchors').get().n), 6);
  } finally {
    db2.close();
  }
});

test('P0-5c：同序号顶替（改写尾行内容）→ ANCHOR_HEAD_HASH_MISMATCH', (t) => {
  const f = fixture(t);
  const store = f.open();
  for (let i = 0; i < 4; i++) write(store, `k${i}`);
  store.recordAuditAnchor('tamper-target');
  const db = new DatabaseSync(f.path);
  try {
    db.prepare('UPDATE knowledge_events SET details=? WHERE sequence=(SELECT MAX(sequence) FROM knowledge_events)')
      .run('{"contentDigest":"forged"}');
  } finally {
    db.close();
  }
  const verified = store.verifyAuditChain();
  assert.equal(verified.chainValid, false);
  assert.ok(verified.problems.includes('ANCHOR_HEAD_HASH_MISMATCH'));
  // 尾行改写不破坏表内 prev_hash 承接（没有下一条消费它），所以导出 ok 仍可为 true；
  // 检测点必须来自持久锚点：导出的尾行 computedHash 必须偏离锚点记录的 headHash。
  const exported = store.auditExport();
  assert.notEqual(exported[exported.length - 1].computedHash, verified.anchor.headHash, '尾行重算 hash 必须偏离锚点');
});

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

test('P0-5a：绕过唯一索引制造的历史分叉仍被 verifyAuditChain 检出（防线不依赖索引建成功）', (t) => {
  const f = fixture(t);
  const store = f.open();
  for (let i = 0; i < 3; i++) write(store, `seed${i}`);
  store.close();
  const db = new DatabaseSync(f.path);
  try {
    // 模拟唯一索引建不起来（例如升级前已存在分叉）时的历史分叉：两条行共用同一 prev_hash。
    db.exec('DROP INDEX knowledge_events_prev_hash');
    const prev = db.prepare('SELECT id,revision,operation,details,created_at,prev_hash FROM knowledge_events ORDER BY sequence DESC LIMIT 1').get();
    const forkPrev = auditEventHash(prev.prev_hash ?? AUDIT_GENESIS, prev.id, prev.revision, prev.operation, prev.details, prev.created_at);
    const insert = db.prepare('INSERT INTO knowledge_events(sequence,id,revision,operation,details,created_at,prev_hash) VALUES(?,?,?,?,?,?,?)');
    const base = Number(db.prepare('SELECT COALESCE(MAX(sequence),0) n FROM knowledge_events').get().n);
    insert.run(base + 1, 'fork-a', 1, 'CONCURRENT_WRITE', '{"a":1}', new Date().toISOString(), forkPrev);
    insert.run(base + 2, 'fork-b', 1, 'CONCURRENT_WRITE', '{"b":1}', new Date().toISOString(), forkPrev);
  } finally {
    db.close();
  }
  const reopened = f.open();
  const verified = reopened.verifyAuditChain();
  assert.equal(verified.chainValid, false, '历史分叉必须由校验路径抓到');
  assert.ok(verified.breaks.length >= 1, '分叉必须列出断点');
  // 重启时索引建不起来 → 元数据记为 duplicates，校验要如实报出能力降级。
  assert.ok(verified.problems.includes('PREV_HASH_UNIQUE_INDEX_UNAVAILABLE'));
  const exported = reopened.auditExport();
  assert.ok(exported.some((row) => row.ok === false), '导出必须标出分叉行');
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

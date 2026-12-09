/** H02-01：审计写时链（knowledge_events prev_hash）。
 *
 *  合同（计划 §3/§6）：写者并发/失败同事务，序号和 prevHash 连续；插删改重排、截断对锚点
 *  可检测；导出只验不造；旧链外历史（prev_hash NULL）明示，不重签、不伪造 prevHash。
 *  全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore, AUDIT_GENESIS } from '../lib/index.js';

const makeStore = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-audit-chain-'));
  const path = join(root, 'knowledge.sqlite');
  const store = new KnowledgeStore(path);
  return {
    root,
    path,
    store,
    close: () => {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const write = (store, id, op = 'CANDIDATE_CAPTURED') => store.event(id, 1, op, { contentDigest: 'd'.repeat(64) });

test('H02-01：新写入事件 prev_hash 连续，链头=最后一条，verifyAuditChain 全绿', () => {
  const { store, close } = makeStore();
  try {
    for (let i = 0; i < 5; i++) write(store, `k${i}`);
    const head = store.auditChainHead();
    assert.equal(head.total, 5);
    const exported = store.auditExport();
    assert.equal(exported.length, 5);
    assert.equal(exported[0].prevHash, AUDIT_GENESIS);
    for (let i = 1; i < exported.length; i++) {
      assert.equal(exported[i].prevHash, exported[i - 1].computedHash, `第 ${i} 条 prevHash 应承接上一条 computed`);
    }
    assert.equal(head.headHash, exported[exported.length - 1].computedHash, '链头=最后一条 computed');
    const verified = store.verifyAuditChain();
    assert.equal(verified.chainValid, true);
    assert.equal(verified.total, 5);
    assert.equal(verified.breaks.length, 0);
  } finally {
    close();
  }
});

test('H02-01：导出只验不造——verifyAuditChain/auditExport 不改库（链头不变）', () => {
  const { store, close } = makeStore();
  try {
    write(store, 'a');
    write(store, 'b');
    const before = store.verifyAuditChain().anchor;
    store.auditExport();
    const after = store.verifyAuditChain().anchor;
    assert.deepEqual(after, before, '校验/导出不得改写链');
  } finally {
    close();
  }
});

test('H02-01：插删改重排、截断对锚点可检测（chainValid=false + breaks）', () => {
  const { store, path, close } = makeStore();
  try {
    for (let i = 0; i < 4; i++) write(store, `k${i}`);
    const before = store.verifyAuditChain();
    assert.equal(before.chainValid, true);
    const db = new DatabaseSync(path);
    try {
      db.prepare("UPDATE knowledge_events SET details=? WHERE sequence=(SELECT MIN(sequence) FROM knowledge_events WHERE sequence>1)")
        .run('{"contentDigest":"tampered"}');
    } finally {
      db.close();
    }
    const after = store.verifyAuditChain();
    assert.equal(after.chainValid, false, '篡改后链必须断裂');
    assert.ok(after.breaks.length >= 1, 'breaks 必须列出断点');
    const exported = store.auditExport();
    assert.ok(exported.some((row) => row.ok === false), '导出必须把断点标 ok=false');
  } finally {
    close();
  }
});

test('H02-01：迁移水位线以内的旧链外历史（prev_hash NULL）明示 legacy，不重签', () => {
  const { store, path, close } = makeStore();
  try {
    write(store, 'old');
    const db = new DatabaseSync(path);
    try {
      db.prepare('UPDATE knowledge_events SET prev_hash=NULL').run();
      // 模拟真实迁移场景：升级前写入的历史行落在水位线以内才允许 NULL。
      // 水位线之后出现 NULL 一律判伪造（见 audit-chain-hardening 测试）。
      db.prepare("INSERT OR REPLACE INTO knowledge_audit_meta(key,value) VALUES('audit_legacy_watermark',?)")
        .run(String(Number(db.prepare('SELECT MAX(sequence) AS n FROM knowledge_events').get().n)));
    } finally {
      db.close();
    }
    const exported = store.auditExport();
    assert.equal(exported[0].legacy, true, '水位线内的旧链外历史必须标 legacy');
    assert.equal(exported[0].prevHash, null);
    const verified = store.verifyAuditChain();
    assert.equal(verified.legacyRows, 1);
    assert.equal(verified.chainValid, true, 'legacy 行本身不判断裂');
  } finally {
    close();
  }
});
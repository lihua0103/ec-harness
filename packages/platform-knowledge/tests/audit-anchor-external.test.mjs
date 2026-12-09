/** REG-07：审计链独立受控锚点（库外只增文件）——独立审计 §三 P1-5 的修复与回归。
 *
 *  审计发现：库内锚点与被审计数据同库同文件，整库被替换/回滚到旧副本时锚点随之被换掉，
 *  verifyAuditChain 仍然报 chainValid=true（下方「对照」用例先把这一点坐实）。
 *
 *  修复合同（全部使用合成数据与临时库）：
 *   1. 库外锚点文件只增、自带哈希链：改写/删行/乱码一律 FILE_BROKEN，装配期即判定并拒绝写入；
 *   2. 锚点先于提交落盘（写前见证）：锚点写不出 → 本事务整体回滚，绝不留下「库内有、库外无见证」；
 *   3. 库被换成旧副本 → 校验报 MISSING_IN_DB + TRUNCATED_BELOW_EXTERNAL_ANCHOR，锚点回放守卫失败关闭，
 *      经批准（带凭据引用）重设基线后恢复；
 *   4. 锚点文件不属于本库 → 校验失败、写入失败关闭、不得借重设基线追认；
 *   5. HTTP 治理面走服务凭据通道，重设基线仅 operator。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../src/store.ts';
import { FileAuditAnchorSink } from '../src/audit-anchor-file.ts';
import { apply } from '../src/cordis.ts';
import {
  KnowledgeService,
  createKnowledgeServiceServer,
  credentialAuthenticator,
  headerIdentityAuthenticator,
  knowledgeErrorStatus,
  SERVICE_ROUTES,
} from '../lib/index.js';

const write = (store, id) => store.event(id, 1, 'CANDIDATE_CAPTURED', { contentDigest: 'd'.repeat(64) });
const anchorRows = (dbPath) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM knowledge_audit_anchors').get().n);
  } finally {
    db.close();
  }
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pk-audit-anchor-'));
  const stores = [];
  const dbPath = (name = 'knowledge.sqlite') => join(root, name);
  const anchorPath = join(root, 'evidence', 'audit-anchor.jsonl');
  const open = (name = 'knowledge.sqlite', sink = undefined) => {
    const store = new KnowledgeStore(dbPath(name));
    stores.push(store);
    if (sink) store.setExternalAuditAnchorSink(sink);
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
  return { root, dbPath, anchorPath, open };
}

/** 一个会被写坏/中途失败的写入面：`budget` = 允许成功写出的条数，之后一律抛错。 */
function ricketySink(budget) {
  const written = [];
  let allowance = budget;
  return {
    written,
    setBudget(next) {
      allowance = next;
    },
    append(entry) {
      if (written.length >= allowance) throw new Error('EIO');
      written.push(entry);
    },
    list() {
      return [...written];
    },
  };
}

test('REG-07 库外锚点文件：只增、自带哈希链，读回与写入一致', (t) => {
  const f = fixture(t);
  const sink = new FileAuditAnchorSink(f.anchorPath);
  const first = { kind: 'anchor', storeId: 'store-1', at: '2026-12-05T00:00:00.000Z', reason: 'ops-check', anchor: { anchorId: 1, headSequence: 3, headHash: 'a'.repeat(64), total: 3, recordedAt: '2026-12-05T00:00:00.000Z', reason: 'ops-check' } };
  const second = { kind: 'rebaseline', storeId: 'store-1', at: '2026-12-05T00:01:00.000Z', reason: 'approved', ticket: 'CHG-1', superseded: [1], head: { headSequence: 1, headHash: null, total: 1 } };
  sink.append(first);
  sink.append(second);
  assert.deepEqual(sink.list(), [first, second]);
  const lines = readFileSync(f.anchorPath, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  const [line1, line2] = lines.map((line) => JSON.parse(line));
  assert.match(line1.hash, /^[a-f0-9]{64}$/);
  assert.notEqual(line1.prev, line1.hash);
  // 第二行承接第一行：prev = 上一行 hash，自身 hash 由 prev + 记录重算得出
  assert.equal(line2.prev, line1.hash);
  assert.notEqual(line2.hash, line1.hash);
  // 重新打开同一文件：链接着上次的尾巴继续，不会从头覆盖
  new FileAuditAnchorSink(f.anchorPath).append(first);
  assert.equal(new FileAuditAnchorSink(f.anchorPath).list().length, 3);
});

test('REG-07 锚点文件被改写 / 删行 / 乱码 → FILE_BROKEN；位置建不出来 → UNWRITABLE', (t) => {
  const f = fixture(t);
  const sink = new FileAuditAnchorSink(f.anchorPath);
  for (let index = 1; index <= 3; index++) {
    sink.append({ kind: 'anchor', storeId: 'store-1', at: `2026-12-05T00:00:0${index}.000Z`, reason: 'ops-check', anchor: { anchorId: index, headSequence: index, headHash: 'a'.repeat(64), total: index, recordedAt: `2026-12-05T00:00:0${index}.000Z`, reason: 'ops-check' } });
  }
  const original = readFileSync(f.anchorPath, 'utf8').split('\n').filter(Boolean);
  const mutations = [
    // 改一位 hash
    (lines) => lines.map((line, index) => (index === 1 ? line.replace(/"hash":"([0-9a-f])/, (_m, c) => `"hash":"${c === '0' ? '1' : '0'}`) : line)),
    // 删中间一行
    (lines) => [lines[0], lines[2]],
    // 乱码行
    (lines) => [lines[0], 'not-json', lines[2]],
    // 截半行
    (lines) => [lines[0], lines[1].slice(0, 20), lines[2]],
  ];
  for (const mutate of mutations) {
    const mutated = mutate([...original]);
    writeFileSync(f.anchorPath, mutated.length ? `${mutated.join('\n')}\n` : '');
    assert.throws(() => new FileAuditAnchorSink(f.anchorPath).list(), /KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN/);
    // 读不出来的锚点面绝不接受追加（追加前先读回校验）
    assert.throws(
      () => new FileAuditAnchorSink(f.anchorPath).append({ kind: 'anchor', storeId: 'store-1', at: 'x', reason: 'r', anchor: { anchorId: 9, headSequence: 9, headHash: null, total: 9, recordedAt: 'x', reason: 'r' } }),
      /KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN/,
    );
    assert.deepEqual(readFileSync(f.anchorPath, 'utf8').split('\n').filter(Boolean), mutated, '失败时不改动锚点文件');
  }
  // 纯哈希链只能发现改写/中段删行，**发现不了尾部截断**：截掉末行后前缀仍然自洽。
  // 尾部截断由库内记忆（externalTail）+ 库内外比对发现（`EXTERNAL_ANCHOR_FILE_TRUNCATED`），
  // 不在本纯文件读取器里假装能检测。
  writeFileSync(f.anchorPath, `${original.slice(0, -1).join('\n')}\n`);
  assert.deepEqual(
    new FileAuditAnchorSink(f.anchorPath).list().map((entry) => entry.anchor.anchorId),
    [1, 2],
    '尾部截断后文件仍是合法前缀',
  );
  assert.throws(() => new FileAuditAnchorSink(''), /KNOWLEDGE_AUDIT_ANCHOR_FILE_INVALID/);
  assert.throws(() => new FileAuditAnchorSink('   '), /KNOWLEDGE_AUDIT_ANCHOR_FILE_INVALID/);
  const parentIsFile = join(f.root, 'not-a-dir');
  writeFileSync(parentIsFile, 'x');
  assert.throws(() => new FileAuditAnchorSink(join(parentIsFile, 'audit-anchor.jsonl')), /KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE/);
});

test('REG-07 装配库外锚点面：事件与锚点正常落盘，库内与库外各一份且一致', (t) => {
  const f = fixture(t);
  const sink = new FileAuditAnchorSink(f.anchorPath);
  const store = f.open('knowledge.sqlite', sink);
  assert.deepEqual(store.auditWitnessState(), { configured: true });
  assert.equal(store.verifyAuditChain().external.configured, true);
  write(store, 'e1');
  const head = store.auditChainHead();
  assert.equal(head.headSequence, 1);
  const entries = new FileAuditAnchorSink(f.anchorPath).list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'anchor');
  assert.equal(entries[0].storeId, store.auditStoreId());
  assert.equal(entries[0].anchor.anchorId, 1);
  assert.equal(entries[0].anchor.headSequence, 1);
  const report = store.verifyAuditChain();
  assert.equal(report.chainValid, true);
  assert.deepEqual({ entries: report.external.entries, live: report.external.live, missing: report.external.missing }, { entries: 1, live: 1, missing: [] });
  // 未装配库外锚点面的库如实标注 configured=false（缺口仍在，不伪装成已覆盖）
  const bare = f.open('bare.sqlite');
  assert.deepEqual(bare.auditWitnessState(), { configured: false });
  assert.equal(bare.verifyAuditChain().external.configured, false);
});

test('REG-07 回滚的事件不产生库外锚点；周期锚点每 128 条事件落一个', (t) => {
  const f = fixture(t);
  const sink = new FileAuditAnchorSink(f.anchorPath);
  const store = f.open('knowledge.sqlite', sink);
  assert.throws(() => store.transaction(() => {
    write(store, 'rolled-back');
    store.recordAuditAnchor('inside-rolled-back-transaction');
    throw new Error('boom');
  }), /boom/);
  assert.equal(store.verifyAuditChain().total, 0);
  assert.equal(anchorRows(f.dbPath()), 0);
  assert.equal(sink.list().length, 0, '回滚的事务在库外不留任何记录');
  // 嵌套保存点回滚：外层继续提交，只有被丢弃的那一段不产生库外记录
  store.transaction(() => {
    write(store, 'kept-1');
    assert.throws(() => store.transaction(() => {
      write(store, 'discarded');
      store.recordAuditAnchor('discarded-anchor');
      throw new Error('nested');
    }), /nested/);
    write(store, 'kept-2');
  });
  assert.equal(store.verifyAuditChain().total, 2);
  assert.equal(anchorRows(f.dbPath()), 0);
  assert.equal(sink.list().length, 0);
});

test('REG-07 周期锚点：链每前进 128 条事件自动落一个库外锚点（不依赖任何调用方）', (t) => {
  const f = fixture(t);
  const sink = new FileAuditAnchorSink(f.anchorPath);
  const store = f.open('knowledge.sqlite', sink);
  for (let index = 1; index <= 127; index++) write(store, `e${index}`);
  assert.equal(sink.list().length, 0);
  write(store, 'e128');
  const interval = sink.list().filter((entry) => entry.kind === 'anchor' && entry.reason === 'interval');
  assert.equal(interval.length, 1);
  assert.equal(interval[0].anchor.headSequence, 128);
  assert.equal(interval[0].anchor.total, 128);
  assert.equal(anchorRows(f.dbPath()), 1);
  assert.equal(store.verifyAuditChain().chainValid, true);
  for (let index = 129; index <= 256; index++) write(store, `e${index}`);
  assert.equal(sink.list().filter((entry) => entry.kind === 'anchor' && entry.reason === 'interval').length, 2);
});

test('REG-07 写前见证：锚点写不出 → 本事务整体回滚；写入面恢复后继续写且链有效', (t) => {
  const f = fixture(t);
  const sink = ricketySink(0);
  const store = f.open('knowledge.sqlite', sink);
  assert.throws(() => store.recordAuditAnchor('ops-check'), /KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE/);
  assert.equal(anchorRows(f.dbPath()), 0, '锚点没写出去，库内也不留这一行');
  for (let index = 1; index < 128; index++) write(store, `e${index}`);
  assert.throws(() => write(store, 'e128'), /KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE/);
  assert.equal(store.verifyAuditChain().total, 127, '触发周期锚点的那条事件随事务一起回滚');
  assert.equal(anchorRows(f.dbPath()), 0);
  assert.equal(sink.written.length, 0);
  assert.equal(store.verifyAuditChain().chainValid, true, '回滚干净：没有留下任何需要追认的不一致');
  // 写入面恢复：不是「坏了就要重启」，下一次写入照常带上库外见证
  const recovered = ricketySink(Number.POSITIVE_INFINITY);
  store.setExternalAuditAnchorSink(recovered);
  write(store, 'e128');
  const report = store.verifyAuditChain();
  assert.equal(report.total, 128);
  assert.equal(report.chainValid, true);
  assert.ok(recovered.written.some((entry) => entry.kind === 'anchor' && entry.reason === 'interval' && entry.anchor.headSequence === 128));
});

test('REG-07 中途写出失败：事务回滚、库外孤儿锚点可检测、回放守卫失败关闭、带凭据重设基线后恢复', (t) => {
  const f = fixture(t);
  const sink = ricketySink(1);
  const store = f.open('knowledge.sqlite', sink);
  write(store, 'e1');
  assert.throws(() => store.transaction(() => {
    store.recordAuditAnchor('a');
    store.recordAuditAnchor('b');
  }), /KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE/);
  assert.equal(anchorRows(f.dbPath()), 0, '两条锚点随事务一起回滚');
  assert.equal(sink.written.length, 1, '第一条已落到锚点文件');
  const orphan = sink.written[0].anchor.anchorId;
  const report = store.verifyAuditChain();
  assert.equal(report.chainValid, false);
  assert.ok(report.problems.includes('EXTERNAL_ANCHOR_MISSING_IN_DB'));
  assert.deepEqual(report.external.missing, [orphan]);
  // 回放守卫：回滚后库内复用同一锚点 id，不得覆盖库外已有的见证
  assert.throws(() => store.recordAuditAnchor('retry'), /KNOWLEDGE_AUDIT_ANCHOR_REPLAY/);
  assert.equal(anchorRows(f.dbPath()), 0);
  // 没有批准凭据不得重设基线
  assert.throws(() => store.auditAnchorRebaseline('approved', ''), /KNOWLEDGE_AUDIT_ANCHOR_TICKET_REQUIRED/);
  assert.throws(() => store.auditAnchorRebaseline('   ', 'CHG-1'), /KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID/);
  // 故障是瞬时的：恢复写入面后再重设基线（否则预算永久耗尽，恢复路径永远测不到）。
  sink.setBudget(Number.POSITIVE_INFINITY);
  const rebased = store.auditAnchorRebaseline('approved restore from backup', 'CHG-4711');
  assert.deepEqual(rebased.superseded, [orphan]);
  assert.equal(rebased.head.headSequence, 1);
  const after = store.verifyAuditChain();
  assert.equal(after.chainValid, true);
  assert.deepEqual(after.external.superseded, [orphan]);
  const next = store.recordAuditAnchor('after');
  assert.ok(next.anchorId > orphan, '重设基线后库内锚点 id 越过库外已有的最大 id');
  assert.equal(store.verifyAuditChain().chainValid, true);
  // 未装配库外锚点面：重设基线无从谈起
  const bare = f.open('bare.sqlite');
  assert.throws(() => bare.auditAnchorRebaseline('approved', 'CHG-1'), /KNOWLEDGE_AUDIT_ANCHOR_NOT_CONFIGURED/);
});

/** 把库推进到 e1 → 锚点#1 → 备份 → e2/e3 → 锚点#2，然后用备份覆盖现库（= 回滚到旧副本）。 */
function rolledBack(t, withSink) {
  const f = fixture(t);
  const sink = withSink ? new FileAuditAnchorSink(f.anchorPath) : undefined;
  const store = f.open('knowledge.sqlite', sink);
  write(store, 'e1');
  store.auditChainHead();
  const oldCopy = join(f.root, 'old-copy.sqlite');
  store.backup(oldCopy);
  write(store, 'e2');
  write(store, 'e3');
  store.recordAuditAnchor('ops-check');
  store.close();
  for (const suffix of ['', '-wal', '-shm']) rmSync(f.dbPath() + suffix, { force: true });
  copyFileSync(oldCopy, f.dbPath());
  return f.open('knowledge.sqlite', sink ? new FileAuditAnchorSink(f.anchorPath) : undefined);
}

test('REG-07 对照：仅库内锚点时，整库被换成旧副本后校验仍然通过（审计发现坐实）', (t) => {
  const blind = rolledBack(t, false);
  const report = blind.verifyAuditChain();
  assert.equal(report.total, 1);
  assert.equal(report.chainValid, true, '库内锚点随整库一起被换掉——这正是需要库外见证的原因');
  assert.equal(report.external.configured, false);
});

test('REG-07 整库被换成旧副本：校验失败、写入失败关闭、带凭据重设基线后恢复', (t) => {
  const store = rolledBack(t, true);
  const report = store.verifyAuditChain();
  assert.equal(report.total, 1);
  assert.equal(report.chainValid, false);
  assert.ok(report.problems.includes('EXTERNAL_ANCHOR_MISSING_IN_DB'));
  assert.ok(report.problems.includes('TRUNCATED_BELOW_EXTERNAL_ANCHOR'));
  assert.deepEqual(report.external.missing, [2]);
  assert.equal(report.external.live, 1);
  // 写入失败关闭：库内新锚点 id 与库外已见证的 id 相同 = 本库落后于库外见证
  assert.throws(() => store.recordAuditAnchor('after-restore'), /KNOWLEDGE_AUDIT_ANCHOR_REPLAY/);
  assert.equal(anchorRows(store.path), 1);
  const rebased = store.auditAnchorRebaseline('approved restore from nightly backup', 'CHG-4711');
  assert.deepEqual(rebased.superseded, [2]);
  assert.equal(rebased.head.headSequence, 1);
  const after = store.verifyAuditChain();
  assert.equal(after.chainValid, true);
  assert.deepEqual(after.external.superseded, [2]);
  const next = store.recordAuditAnchor('after-restore');
  assert.ok(next.anchorId > 2);
  assert.equal(store.verifyAuditChain().chainValid, true);
});

test('REG-07 锚点文件被改写 → FILE_BROKEN：装配即判定，校验失败，写入失败关闭', (t) => {
  const f = fixture(t);
  const store = f.open('knowledge.sqlite', new FileAuditAnchorSink(f.anchorPath));
  write(store, 'e1');
  store.auditChainHead();
  write(store, 'e2');
  store.recordAuditAnchor('ops-check');
  store.close();
  const lines = () => readFileSync(f.anchorPath, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines().length, 2);
  const original = lines();
  const tampered = original.map((line, index) => (index === 1 ? line.replace(/"hash":"([0-9a-f])/, (_m, c) => `"hash":"${c === '0' ? '1' : '0'}`) : line));
  writeFileSync(f.anchorPath, `${tampered.join('\n')}\n`);
  const reopened = f.open('knowledge.sqlite', new FileAuditAnchorSink(f.anchorPath));
  assert.deepEqual(reopened.auditWitnessState(), { configured: true, problem: 'KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN' });
  const report = reopened.verifyAuditChain();
  assert.equal(report.chainValid, false);
  assert.ok(report.problems.includes('EXTERNAL_ANCHOR_FILE_BROKEN'));
  assert.deepEqual(report.external.problems, ['EXTERNAL_ANCHOR_FILE_BROKEN']);
  assert.throws(() => write(reopened, 'x'), /KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN/);
  assert.throws(() => reopened.recordAuditAnchor('x'), /KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN/);
  assert.equal(reopened.verifyAuditChain().total, 2, '没有任何事件落库');
  reopened.close();
  // 修复锚点文件后重新装配：恢复正常
  writeFileSync(f.anchorPath, `${original.join('\n')}\n`);
  const healthy = f.open('knowledge.sqlite', new FileAuditAnchorSink(f.anchorPath));
  assert.deepEqual(healthy.auditWitnessState(), { configured: true });
  assert.equal(healthy.verifyAuditChain().chainValid, true);
  write(healthy, 'e3');
  assert.equal(healthy.verifyAuditChain().chainValid, true);
});

test('REG-07 锚点文件被整个清空：文件自身读回是「零条记录」，靠库内记忆发现；失败关闭，带凭据重设基线后恢复', (t) => {
  const f = fixture(t);
  const store = f.open('knowledge.sqlite', new FileAuditAnchorSink(f.anchorPath));
  write(store, 'e1');
  store.auditChainHead();
  write(store, 'e2');
  store.recordAuditAnchor('ops-check');
  store.close();
  writeFileSync(f.anchorPath, '');
  assert.deepEqual(new FileAuditAnchorSink(f.anchorPath).list(), [], '只看文件本身：清空后与「从未有过锚点」无法区分');
  const reopened = f.open('knowledge.sqlite', new FileAuditAnchorSink(f.anchorPath));
  assert.deepEqual(reopened.auditWitnessState(), { configured: true, problem: 'KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED' });
  const report = reopened.verifyAuditChain();
  assert.equal(report.chainValid, false);
  assert.deepEqual(report.external.problems, ['EXTERNAL_ANCHOR_FILE_TRUNCATED']);
  assert.throws(() => write(reopened, 'x'), /KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED/);
  assert.throws(() => reopened.recordAuditAnchor('x'), /KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED/);
  assert.equal(reopened.verifyAuditChain().total, 2, '没有任何事件落库');
  const rebased = reopened.auditAnchorRebaseline('anchor file lost; re-baselined after review', 'CHG-59');
  assert.equal(rebased.fileEntries, 0, '丢失时的文件条数记入重设基线记录');
  assert.deepEqual(reopened.auditWitnessState(), { configured: true });
  assert.equal(reopened.verifyAuditChain().chainValid, true);
  const next = reopened.recordAuditAnchor('after');
  assert.ok(next.anchorId > 2, '锚点 id 越过库内已有的最大 id');
  assert.equal(new FileAuditAnchorSink(f.anchorPath).list().length, 2);
  assert.equal(reopened.verifyAuditChain().chainValid, true);
});

test('REG-07 运行期锚点文件被截短 / 清空后重长：下一次锚点写出前读回发现，失败关闭（事务回滚）', (t) => {
  const f = fixture(t);
  const store = f.open('knowledge.sqlite', new FileAuditAnchorSink(f.anchorPath));
  write(store, 'e1');
  store.recordAuditAnchor('ops-check');
  const full = readFileSync(f.anchorPath, 'utf8');
  writeFileSync(f.anchorPath, '');
  assert.throws(() => store.recordAuditAnchor('next'), /KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED/);
  assert.equal(anchorRows(f.dbPath()), 1, '锚点行随事务回滚');
  assert.equal(readFileSync(f.anchorPath, 'utf8'), '', '失败时不改动锚点文件');
  assert.ok(store.verifyAuditChain().problems.includes('EXTERNAL_ANCHOR_FILE_TRUNCATED'));
  // 清空后重长出另一套（哈希链自洽的）记录：第 n 条不是库里记的那一条
  new FileAuditAnchorSink(f.anchorPath).append({
    kind: 'anchor',
    storeId: store.auditStoreId(),
    at: '2026-12-05T00:00:00.000Z',
    reason: 'forged',
    anchor: { anchorId: 99, headSequence: 1, headHash: 'f'.repeat(64), total: 1, recordedAt: '2026-12-05T00:00:00.000Z', reason: 'forged' },
  });
  assert.ok(store.verifyAuditChain().problems.includes('EXTERNAL_ANCHOR_FILE_REWRITTEN'));
  assert.throws(() => store.recordAuditAnchor('next'), /KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN/);
  assert.equal(anchorRows(f.dbPath()), 1);
  // 文件恢复原样后照常继续
  writeFileSync(f.anchorPath, full);
  assert.equal(store.verifyAuditChain().chainValid, true);
  const next = store.recordAuditAnchor('next');
  assert.equal(next.anchorId, 2);
  assert.equal(new FileAuditAnchorSink(f.anchorPath).list().length, 2);
});

test('REG-07 锚点文件不属于本库：装配即判定，校验失败、写入失败关闭、不得借重设基线追认', (t) => {
  const f = fixture(t);
  const owner = f.open('a.sqlite', new FileAuditAnchorSink(f.anchorPath));
  write(owner, 'e1');
  owner.auditChainHead();
  const other = f.open('b.sqlite', new FileAuditAnchorSink(f.anchorPath));
  assert.deepEqual(other.auditWitnessState(), { configured: true, problem: 'KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH' });
  const report = other.verifyAuditChain();
  assert.equal(report.chainValid, false);
  assert.ok(report.problems.includes('EXTERNAL_ANCHOR_STORE_MISMATCH'));
  assert.throws(() => write(other, 'x'), /KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH/);
  assert.throws(() => other.recordAuditAnchor('x'), /KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH/);
  assert.throws(() => other.auditAnchorRebaseline('approved', 'CHG-1'), /KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH/);
  assert.equal(other.verifyAuditChain().total, 0, '别的库的事件一条也没落库');
  // 只增文件不被污染：属主库的记录原样保留
  const entries = new FileAuditAnchorSink(f.anchorPath).list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].storeId, owner.auditStoreId());
  // 属主库照常可写
  write(owner, 'e2');
  assert.equal(owner.verifyAuditChain().chainValid, true);
});

const makeContext = () => {
  const provided = {};
  return {
    provided,
    ctx: {
      get: () => undefined,
      provide: (name, value) => { provided[name] = value; },
      effect: (fn) => { fn(); },
      tools: { register: () => {} },
    },
  };
};
const scopes = [{ pluginId: 'demo', orgId: 'acme', region: 'eu', allProjects: true }];

test('REG-07 装配：auditAnchorFile 进入服务并生效；锚点文件不属于本库 → 拒绝装配', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-cordis-anchor-'));
  const services = [];
  try {
    const anchor = join(root, 'evidence', 'audit-anchor.jsonl');
    const first = makeContext();
    apply(first.ctx, { storePath: join(root, 'a.sqlite'), scopes, auditAnchorFile: anchor });
    services.push(first.provided.clinicalKnowledge);
    assert.equal(first.provided.clinicalKnowledge.verifyAuditChain().external.configured, true);
    first.provided.clinicalKnowledge.recordAuditAnchor('ops-check');
    assert.equal(new FileAuditAnchorSink(anchor).list().length, 1);
    // 另一个库指向同一个锚点文件：装配期拒绝启动（先关掉已打开的库）
    assert.throws(
      () => apply(makeContext().ctx, { storePath: join(root, 'b.sqlite'), scopes, auditAnchorFile: anchor }),
      /KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH/,
    );
    // 锚点文件被改坏：装配期拒绝启动
    const original = readFileSync(anchor, 'utf8');
    writeFileSync(anchor, `${original.trimEnd().replace(/"hash":"([0-9a-f])/, (_m, c) => `"hash":"${c === '0' ? '1' : '0'}`)}\n`);
    assert.throws(
      () => apply(makeContext().ctx, { storePath: join(root, 'a.sqlite'), scopes, auditAnchorFile: anchor }),
      /KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN/,
    );
    writeFileSync(anchor, original);
    // 配置形状：非法值在启动时拒绝
    assert.throws(() => apply(makeContext().ctx, { auditAnchorFile: '' }), /KNOWLEDGE_CONFIG_INVALID:auditAnchorFile/);
    assert.throws(() => apply(makeContext().ctx, { auditAnchorFile: 42 }), /KNOWLEDGE_CONFIG_INVALID:auditAnchorFile/);
    assert.throws(() => apply(makeContext().ctx, { auditAnchorFile: 'x'.repeat(1025) }), /KNOWLEDGE_CONFIG_INVALID:auditAnchorFile/);
    // 相对路径按 DSH_HOME 解析后的位置创建；未配置 = 不装配（development 默认）
    const home = join(root, 'home');
    mkdirSync(home);
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    try {
      const relative = makeContext();
      apply(relative.ctx, { storePath: 'k.sqlite', scopes, auditAnchorFile: 'evidence/anchor.jsonl' });
      services.push(relative.provided.clinicalKnowledge);
      relative.provided.clinicalKnowledge.recordAuditAnchor('ops-check');
      assert.equal(new FileAuditAnchorSink(join(home, 'evidence', 'anchor.jsonl')).list().length, 1);
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
    }
  } finally {
    for (const service of services) {
      try {
        service.close();
      } catch {
        // 已关闭
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('REG-07 HTTP 治理面：走服务凭据通道；重设基线仅 operator；锚点面故障映射 503', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-audit-anchor-http-'));
  const anchor = join(root, 'evidence', 'audit-anchor.jsonl');
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { auditAnchorSink: new FileAuditAnchorSink(anchor) });
  const server = createKnowledgeServiceServer({
    service,
    authenticator: headerIdentityAuthenticator({ token: 'emp-token' }),
    serviceAuthenticator: credentialAuthenticator([
      { token: 'svc-token', principal: { actorId: 'svc:control', kind: 'service' } },
      { token: 'ops-token', principal: { actorId: 'ops:1', kind: 'operator' } },
    ]),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const call = async (path, { token = 'svc-token', body } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
    return { status: response.status, payload: await response.json() };
  };
  try {
    for (const path of ['/audit/verify', '/audit/anchor', '/audit/anchor/rebaseline', '/audit/export']) {
      assert.ok(SERVICE_ROUTES.has(path), `${path} 必须是服务间路由`);
      const employee = await call(path, { token: 'emp-token', body: { reason: 'x', ticket: 'y' } });
      assert.equal(employee.status, 401, `员工 token 不得触达 ${path}`);
      assert.equal(employee.payload.error, 'KNOWLEDGE_AUTH_REQUIRED');
    }
    const verified = await call('/audit/verify');
    assert.equal(verified.status, 200);
    assert.equal(verified.payload.result.chainValid, true);
    assert.equal(verified.payload.result.external.configured, true);
    assert.deepEqual(verified.payload.result.external.problems, []);

    const noReason = await call('/audit/anchor', { body: {} });
    assert.equal(noReason.status, 400);
    assert.equal(noReason.payload.error, 'KNOWLEDGE_AUDIT_ANCHOR_REASON_INVALID');
    const anchored = await call('/audit/anchor', { body: { reason: 'ops-check' } });
    assert.equal(anchored.status, 200);
    assert.equal(anchored.payload.result.reason, 'ops-check');
    assert.equal(anchored.payload.result.headSequence, 0);

    const byService = await call('/audit/anchor/rebaseline', { body: { reason: 'approved', ticket: 'CHG-1' } });
    assert.equal(byService.status, 403, '服务身份不得自我批准重设基线');
    assert.equal(byService.payload.error, 'KNOWLEDGE_AUDIT_FORBIDDEN');
    const noTicket = await call('/audit/anchor/rebaseline', { token: 'ops-token', body: { reason: 'approved' } });
    assert.equal(noTicket.status, 400);
    assert.equal(noTicket.payload.error, 'KNOWLEDGE_AUDIT_ANCHOR_TICKET_REQUIRED');
    const rebased = await call('/audit/anchor/rebaseline', { token: 'ops-token', body: { reason: 'approved restore', ticket: 'CHG-1' } });
    assert.equal(rebased.status, 200);
    assert.deepEqual(rebased.payload.result.superseded, []);

    const exported = await call('/audit/export');
    assert.equal(exported.status, 200);
    assert.ok(Array.isArray(exported.payload.result));
    const badRange = await call('/audit/export', { body: { limit: 0 } });
    assert.equal(badRange.status, 400);
    assert.equal(badRange.payload.error, 'KNOWLEDGE_AUDIT_EXPORT_RANGE_INVALID');

    // 锚点面故障一律 503：调用方必须失败关闭，不得当成成功
    for (const code of ['KNOWLEDGE_AUDIT_ANCHOR_UNWRITABLE', 'KNOWLEDGE_AUDIT_ANCHOR_FILE_UNREADABLE', 'KNOWLEDGE_AUDIT_ANCHOR_FILE_BROKEN', 'KNOWLEDGE_AUDIT_ANCHOR_STORE_MISMATCH', 'KNOWLEDGE_AUDIT_ANCHOR_REPLAY', 'KNOWLEDGE_AUDIT_ANCHOR_FILE_TRUNCATED', 'KNOWLEDGE_AUDIT_ANCHOR_FILE_REWRITTEN']) {
      assert.equal(knowledgeErrorStatus(code), 503, code);
    }
    assert.equal(knowledgeErrorStatus('KNOWLEDGE_AUDIT_FORBIDDEN'), 403);
  } finally {
    server.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

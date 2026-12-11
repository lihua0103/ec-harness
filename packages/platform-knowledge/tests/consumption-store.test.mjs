// KNW-22 回归：v18 消费数据面——schema 版本与旧库升级、修订生命周期覆盖写、
// 消费许可内容摘要幂等登记与按修订检索。全部用临时目录合成库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../lib/store.js';
import { canonicalJson } from '../lib/claims/claim-digest.js';

/** 合成库：经 KnowledgeStore 建 v18 全量表后关闭，返回库路径。 */
function createKnowledgeDb(root) {
  const path = join(root, 'knowledge.sqlite');
  const store = new KnowledgeStore(path);
  store.close();
  return path;
}

/** 消费许可样例：revision 3 绑定 audit-review 用途。 */
const license = (over = {}) => ({
  subject: 'consumer-a',
  role: 'reviewer',
  purpose: 'audit-review',
  revision: 3,
  notBefore: '2026-01-01T00:00:00.000Z',
  notAfter: '2026-12-31T23:59:59.999Z',
  region: 'CN',
  ...over,
});

/** 业务激活决定样例。 */
const activation = {
  tier: 'BUSINESS_REVIEW',
  decidedBy: 'owner-1',
  purpose: 'audit-review',
  objectScope: ['proj-a'],
  basis: ['ticket-1'],
  reevaluateWhen: '2026-06-01',
  validUntil: '2026-12-31',
};

test('v18: 全新库 user_version=18 且消费两张表齐备', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-consumption-fresh-'));
  const db = new DatabaseSync(createKnowledgeDb(root));
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 18);
    const names = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('revision_lifecycles','consumption_licenses') ORDER BY name")
      .all()
      .map((row) => row.name);
    assert.deepEqual(names, ['consumption_licenses', 'revision_lifecycles']);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('v18: v17 旧库（无消费两表）重开自动升到 18 且既有数据原样保留', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-consumption-upgrade-'));
  const dbPath = createKnowledgeDb(root);
  // 先放一行既有修订作对账样本，再退回 v17 形态：DROP 消费两表、user_version=17。
  const degraded = new DatabaseSync(dbPath);
  try {
    degraded.exec('BEGIN');
    degraded.exec(
      "INSERT INTO knowledge_revisions(id,revision,digest,state,scope,body,created_at) VALUES('knw-a',1,'" +
        'd'.repeat(64) +
        "','CANDIDATE','global','{}','2026-01-01T00:00:00.000Z')",
    );
    degraded.exec('DROP TABLE revision_lifecycles');
    degraded.exec('DROP TABLE consumption_licenses');
    degraded.exec('COMMIT');
    degraded.exec('PRAGMA user_version=17');
  } finally {
    degraded.close();
  }
  const reopened = new KnowledgeStore(dbPath);
  try {
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(reader.prepare('PRAGMA user_version').get().user_version), 18);
      const names = reader
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('revision_lifecycles','consumption_licenses') ORDER BY name")
        .all()
        .map((row) => row.name);
      assert.deepEqual(names, ['consumption_licenses', 'revision_lifecycles']);
      assert.equal(reader.prepare('SELECT COUNT(*) n FROM knowledge_revisions').get().n, 1, '既有修订行数不变');
    } finally {
      reader.close();
    }
    assert.equal(reopened.consumption.lifecycleGet('knw-a', 1), undefined, '升级后的库可直接读写消费数据面');
  } finally {
    reopened.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('生命周期: Put 后 Get 读回一致，重裁按主键覆盖', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-consumption-lifecycle-'));
  const store = new KnowledgeStore(createKnowledgeDb(root));
  try {
    store.consumption.lifecyclePut({
      knowledgeId: 'knw-a',
      revision: 3,
      lifecycle: 'ACTIVE',
      activation,
      decidedBy: 'owner-1',
      decisionRef: 'ticket-1',
      decidedAt: '2026-01-15T08:00:00.000Z',
    });
    assert.deepEqual(store.consumption.lifecycleGet('knw-a', 3), {
      knowledgeId: 'knw-a',
      revision: 3,
      lifecycle: 'ACTIVE',
      activation,
      decidedBy: 'owner-1',
      decisionRef: 'ticket-1',
      decidedAt: '2026-01-15T08:00:00.000Z',
    });
    // 重裁覆盖：撤回后激活决定清空。
    store.consumption.lifecyclePut({
      knowledgeId: 'knw-a',
      revision: 3,
      lifecycle: 'WITHDRAWN',
      activation: null,
      decidedBy: 'owner-2',
      decisionRef: 'ticket-2',
      decidedAt: '2026-02-01T09:00:00.000Z',
    });
    const overwritten = store.consumption.lifecycleGet('knw-a', 3);
    assert.equal(overwritten.lifecycle, 'WITHDRAWN');
    assert.equal(overwritten.activation, null);
    assert.equal(overwritten.decidedBy, 'owner-2');
    assert.equal(store.consumption.lifecycleGet('knw-b', 3), undefined, '未裁定的修订返回 undefined');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('消费许可: 登记幂等（同文档同 licenseId），不同 purpose 各占一条', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-consumption-license-'));
  const store = new KnowledgeStore(createKnowledgeDb(root));
  try {
    const first = store.consumption.licenseInsert('knw-a', license(), '2026-01-15T08:00:00.000Z');
    assert.equal(first.inserted, true);
    assert.equal(first.licenseId, createHash('sha256').update(canonicalJson(license())).digest('hex'));
    const duplicate = store.consumption.licenseInsert('knw-a', license(), '2026-01-16T08:00:00.000Z');
    assert.equal(duplicate.inserted, false, '同一份许可重复登记不写');
    assert.equal(duplicate.licenseId, first.licenseId);
    let list = store.consumption.licenseList('knw-a', 3);
    assert.equal(list.length, 1);
    assert.equal(list[0].knowledgeId, 'knw-a');
    assert.equal(list[0].revision, 3);
    assert.deepEqual(list[0].license, license());
    const otherPurpose = store.consumption.licenseInsert(
      'knw-a',
      license({ purpose: 'regulatory-submission' }),
      '2026-01-17T08:00:00.000Z',
    );
    assert.equal(otherPurpose.inserted, true);
    assert.notEqual(otherPurpose.licenseId, first.licenseId);
    list = store.consumption.licenseList('knw-a', 3);
    assert.equal(list.length, 2);
    assert.deepEqual(list.map((row) => row.license.purpose), ['audit-review', 'regulatory-submission'], '按 created_at 排序');
    assert.equal(store.consumption.licenseList('knw-a', 4).length, 0, '其他修订名下无许可');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('消费许可: 无数据返回空数组', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-consumption-empty-'));
  const store = new KnowledgeStore(createKnowledgeDb(root));
  try {
    const list = store.consumption.licenseList('knw-none', 1);
    assert.equal(list.length, 0);
    assert.deepEqual(list, []);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('生命周期: 非法 lifecycle 值写入抛错', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-consumption-invalid-'));
  const store = new KnowledgeStore(createKnowledgeDb(root));
  try {
    assert.throws(() => {
      store.consumption.lifecyclePut({
        knowledgeId: 'knw-a',
        revision: 1,
        lifecycle: 'RETIRED',
        activation: null,
        decidedBy: 'owner-1',
        decisionRef: 'ticket-1',
        decidedAt: '2026-01-15T08:00:00.000Z',
      });
    }, /CHECK/);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

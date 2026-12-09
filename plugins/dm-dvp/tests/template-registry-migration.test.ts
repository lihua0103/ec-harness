/** H02-02 模板资产与双库归并：v11 `dvp_templates`（asset BLOB）→ v14 通用资产引用 + 库外资产库。
 *
 * 验收：
 * 1. 旧库迁移后，`templateLatest` 仍能按版本读回逐字相同的字节；资产文件落在库旁 `knowledge-assets/`。
 * 2. 坏摘要/空字节的旧行被隔离，不迁移、不猜测（失败关闭）。
 * 3. 全新库不再创建 `dvp_templates`，只建通用 `knowledge_assets` 引用表。
 *
 * 全部合成字节，不读真实模板/临床正文。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeService, KnowledgeStore } from '@ec-clinical/platform-knowledge';

const digestOf = (value: Buffer): string => createHash('sha256').update(value).digest('hex');

test('H02-02：v11 模板 BLOB 迁移为通用资产引用，资产落在库外且字节可读回', () => {
  const root = mkdtempSync(join(tmpdir(), 'dm-dvp-template-migrate-'));
  const path = join(root, 'knowledge.sqlite');
  const good = Buffer.from('synthetic dvp template bytes');
  const goodDigest = digestOf(good);
  const badDigest = 'not-a-sha256';
  const legacy = new DatabaseSync(path);
  legacy.exec(`PRAGMA application_id=1162038091; PRAGMA user_version=11;
    CREATE TABLE dvp_templates(
      plugin_id TEXT NOT NULL,org_id TEXT NOT NULL DEFAULT '',region TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL,sha256 TEXT NOT NULL,asset BLOB NOT NULL,source_project TEXT,note TEXT,
      registered_by TEXT,registered_at TEXT NOT NULL,pinned INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(plugin_id,org_id,region,version)) STRICT;`);
  const insert = legacy.prepare('INSERT INTO dvp_templates(plugin_id,org_id,region,version,sha256,asset,registered_by,registered_at,pinned) VALUES(?,?,?,?,?,?,?,?,0)');
  insert.run('dm-dvp', 'acme', 'eu', 1, goodDigest, good, 'user:operator', '2026-12-01T00:00:00.000Z');
  insert.run('dm-dvp', 'acme', 'eu', 2, badDigest, good, 'user:operator', '2026-12-01T00:00:01.000Z');
  legacy.close();

  const service = new KnowledgeService(path);
  try {
    const latest = service.templateLatest({ pluginId: 'dm-dvp', orgId: 'acme', region: 'eu' });
    assert.ok(latest, '迁移后必须能解析旧版本');
    assert.equal(latest!.version, 1);
    assert.deepEqual(Buffer.from(latest!.assetBase64, 'base64'), good, '读回字节必须与旧 BLOB 逐字一致');
    assert.ok(existsSync(join(root, 'knowledge-assets', `${goodDigest}.bin`)), '资产必须落在库外资产库');
    assert.equal(service.templateList({ pluginId: 'dm-dvp', orgId: 'acme', region: 'eu' }).length, 1, '坏摘要行隔离不迁移');
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('H02-02：新库不创建 dvp_templates（公共 schema 无模板 BLOB 表）', () => {
  const root = mkdtempSync(join(tmpdir(), 'dm-dvp-template-fresh-'));
  const path = join(root, 'knowledge.sqlite');
  const store = new KnowledgeStore(path);
  try {
    const probe = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(probe.prepare("SELECT 1 FROM sqlite_schema WHERE name='dvp_templates'").get(), undefined);
      assert.ok(probe.prepare("SELECT 1 FROM sqlite_schema WHERE name='knowledge_assets'").get(), '通用资产引用表必须存在');
    } finally {
      probe.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

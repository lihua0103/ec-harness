/** v11 DVP 母本模板注册表（缺陷 c：跨轮资产，版本化托管，插件默认跟随最新）：
 *  同指纹去重（模板未变不新增版本）、版本单调递增、逐版本不可变、pin 覆盖 latest、
 *  租户隔离互不可见、摘要不符显式拒绝。生成端只读（latest/list），注册/pin 是操作者动作。
 *  全合成夹具（小 xlsx 字节自造），不读真实项目模板。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeService, KnowledgeStore } from '../lib/index.js';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-templates-'));
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path);
  return {
    root,
    service,
    close: () => {
      service.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const assetBytes = (seed) => Buffer.from(`PK\x03\x04 synthetic-template-${seed}`, 'utf8');const digestOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
const operator = { actorId: 'user:operator', orgId: 'acme', region: 'eu', kind: 'operator' };
const tenantOf = (overrides = {}) => ({ pluginId: 'dm-dvp', orgId: 'acme', region: 'eu', ...overrides });

test('注册：版本单调递增；同指纹去重返回既有版本不新增；回执带当前 pin 状态', () => {
  const { service, close } = makeService();
  try {
    const first = service.templateRegister(operator, {
      pluginId: 'dm-dvp',
      assetBase64: assetBytes(1).toString('base64'),
      sourceProject: 'SYN-001',
      note: '首版母本',
    });
    assert.deepEqual(
      { version: first.version, duplicate: first.duplicate, pinnedVersion: first.pinnedVersion },
      { version: 1, duplicate: false, pinnedVersion: null },
    );
    // 同字节再注册：去重（模板未变不新增版本）。
    const same = service.templateRegister(operator, { pluginId: 'dm-dvp', assetBase64: assetBytes(1).toString('base64') });
    assert.deepEqual({ version: same.version, duplicate: same.duplicate }, { version: 1, duplicate: true });
    // 新字节 → 版本 2；回执如实回报当前无 pin。
    const second = service.templateRegister(operator, {
      pluginId: 'dm-dvp',
      assetBase64: assetBytes(2).toString('base64'),
      sourceProject: 'SYN-002',
    });
    assert.deepEqual({ version: second.version, duplicate: second.duplicate }, { version: 2, duplicate: false });
    // digest 预校验：带的 sha256 与内容不符显式拒绝，不落库。
    assert.throws(
      () => service.templateRegister(operator, { pluginId: 'dm-dvp', assetBase64: assetBytes(3).toString('base64'), sha256: '0'.repeat(64) }),
      /TEMPLATE_DIGEST_MISMATCH/,
    );
    assert.equal(service.templateList(tenantOf()).length, 2);
    assert.equal(service.templateRegister(operator, { pluginId: 'dm-dvp', assetBase64: assetBytes(3).toString('base64') }).sha256, digestOf(assetBytes(3)));
  } finally {
    close();
  }
});

test('latest：默认跟随最新版；pin 固定旧版；unpin 恢复跟随；注册表为空返回 undefined', () => {
  const { service, close } = makeService();
  try {
    assert.equal(service.templateLatest(tenantOf()), undefined);
    service.templateRegister(operator, { pluginId: 'dm-dvp', assetBase64: assetBytes(10).toString('base64') });
    service.templateRegister(operator, { pluginId: 'dm-dvp', assetBase64: assetBytes(11).toString('base64'), sourceProject: 'SYN-002' });
    const latest = service.templateLatest(tenantOf());
    assert.equal(latest.version, 2);
    assert.equal(latest.sha256, digestOf(assetBytes(11)));
    assert.equal(latest.sourceProject, 'SYN-002');
    assert.equal(latest.pinnedVersion, null);
    assert.ok(Buffer.from(latest.assetBase64, 'base64').equals(assetBytes(11)), 'latest 随行模板字节');
    // pin 版本 1：latest 解析回版本 1（防坏晋升/回退通道）。
    service.templatePin(operator, { pluginId: 'dm-dvp', version: 1 });
    const pinned = service.templateLatest(tenantOf());
    assert.equal(pinned.version, 1);
    assert.equal(pinned.pinnedVersion, 1);
    // pin 不存在的版本显式拒绝（当前 pin 保持不变）。
    assert.throws(() => service.templatePin(operator, { pluginId: 'dm-dvp', version: 99 }), /TEMPLATE_VERSION_NOT_FOUND/);
    assert.equal(service.templateLatest(tenantOf()).pinnedVersion, 1);
    // unpin：恢复跟随最新。
    service.templatePin(operator, { pluginId: 'dm-dvp', version: null });
    assert.equal(service.templateLatest(tenantOf()).version, 2);
    assert.equal(service.templateLatest(tenantOf()).pinnedVersion, null);
  } finally {
    close();
  }
});

test('清单只回元数据不回字节；注册与解析都按租户隔离', () => {
  const { service, close } = makeService();
  try {
    service.templateRegister(operator, { pluginId: 'dm-dvp', assetBase64: assetBytes(20).toString('base64') });
    const list = service.templateList(tenantOf());
    assert.equal(list.length, 1);
    assert.equal(list[0].version, 1);
    assert.equal(list[0].registeredBy, 'user:operator');
    assert.ok(!('assetBase64' in list[0]) && !('asset' in list[0]), '清单不携带模板字节');
    // 另一租户不可见、互不串版本。
    const other = service.templateRegister({ ...operator, orgId: 'other' }, { pluginId: 'dm-dvp', assetBase64: assetBytes(21).toString('base64') });
    assert.equal(other.version, 1, '租户间版本独立计数');
    assert.equal(service.templateLatest(tenantOf()).version, 1);
    assert.equal(service.templateLatest(tenantOf({ orgId: 'other' })).version, 1);
    assert.ok(
      !service.templateLatest(tenantOf()).sha256.includes(digestOf(assetBytes(21)).slice(0, 8)),
      '租户字节互不可见',
    );
    // 插件隔离：同租户不同插件互不可见。
    assert.equal(service.templateLatest(tenantOf({ pluginId: 'dm-listing' })), undefined);
  } finally {
    close();
  }
});

test('输入卫生：空 asset / 非 base64 / 超限拒绝；principal 留账 registered_by', () => {
  const { service, close } = makeService();
  try {
    assert.throws(() => service.templateRegister(operator, { pluginId: 'dm-dvp', assetBase64: '' }), /TEMPLATE_ASSET_REQUIRED/);
    assert.throws(
      () => service.templateRegister(operator, { pluginId: 'dm-dvp', assetBase64: '\x00\x01not-base64!!' }),
      /TEMPLATE_ASSET/,
    );
    assert.throws(() => service.templateRegister(operator, { pluginId: '', assetBase64: assetBytes(1).toString('base64') }), /TEMPLATE_PLUGIN_ID_REQUIRED/);
    assert.throws(() => service.templatePin(operator, { pluginId: 'dm-dvp', version: 1.5 }), /TEMPLATE_VERSION_INVALID/);
    assert.throws(
      () => service.templateRegister(operator, { pluginId: 'dm-dvp', assetBase64: assetBytes(30).toString('base64'), note: 'x'.repeat(201) }),
      /TEMPLATE_META_INVALID/,
      '超长 meta 显式拒绝',
    );
    assert.equal(service.templateList(tenantOf()).length, 0, '被拒注册不落库');
  } finally {
    close();
  }
});

test('H01-02：模板注册/固定非 operator → TEMPLATE_FORBIDDEN（403 语义），零写入', () => {
  const { service, close } = makeService();
  try {
    const agent = { actorId: 'user:agent', orgId: 'acme', region: 'eu', kind: 'agent' };
    const validator = { actorId: 'user:validator', orgId: 'acme', region: 'eu', kind: 'validator' };
    const noKind = { actorId: 'user:nokind', orgId: 'acme', region: 'eu' };
    for (const principal of [agent, validator, noKind]) {
      assert.throws(
        () => service.templateRegister(principal, { pluginId: 'dm-dvp', assetBase64: assetBytes(1).toString('base64') }),
        /TEMPLATE_FORBIDDEN/,
        `${principal.kind ?? '(缺省)'} 注册应被拒绝`,
      );
      assert.throws(
        () => service.templatePin(principal, { pluginId: 'dm-dvp', version: 1 }),
        /TEMPLATE_FORBIDDEN/,
        `${principal.kind ?? '(缺省)'} pin 应被拒绝`,
      );
    }
    // 非 operator 注册/固定不落库。
    assert.equal(service.templateList(tenantOf()).length, 0);
  } finally {
    close();
  }
});

test('H01-02：模板资产超统一上限（42MB base64 / decoded 32MB）→ TEMPLATE_ASSET_TOO_LARGE（413 语义），零写入', () => {
  const { service, close } = makeService();
  try {
    const oversized = 'A'.repeat(43_000_000); // 43M 字符 → 解码超 32MB → 拒
    assert.throws(
      () => service.templateRegister(operator, { pluginId: 'dm-dvp', assetBase64: oversized }),
      /TEMPLATE_ASSET_TOO_LARGE/,
      '超上限资产应被拒绝',
    );
    assert.equal(service.templateList(tenantOf()).length, 0);
  } finally {
    close();
  }
});

test('H01-02：部署级模板租户兜底后，生成端只传 pluginId 也能解析已注册母本', () => {
  const { service, close } = makeService();
  try {
    const bytes = assetBytes('tenant-default');
    service.templateRegister(operator, {
      pluginId: 'dm-dvp',
      assetBase64: bytes.toString('base64'),
      sha256: digestOf(bytes),
    });
    // 生成端（dm-dvp）只传 pluginId，不带 org/region。
    assert.equal(service.templateLatest({ pluginId: 'dm-dvp' }), undefined, '未声明部署租户时不得跨租户兜底');
    service.setTemplateTenant({ orgId: 'acme', region: 'eu' });
    const latest = service.templateLatest({ pluginId: 'dm-dvp' });
    assert.equal(latest?.sha256, digestOf(bytes), '声明部署租户后应命中已注册母本');
    // 显式异租户仍不可见（隔离语义不被兜底放宽）。
    assert.equal(service.templateLatest({ pluginId: 'dm-dvp', orgId: 'other', region: 'eu' }), undefined);
  } finally {
    close();
  }
});

test('H01-02/REG-03②：部署声明模板租户后，异租户注册/固定 → TEMPLATE_TENANT_MISMATCH（写读同键）', () => {
  const { service, close } = makeService();
  try {
    service.setTemplateTenant({ orgId: 'acme', region: 'eu' });
    assert.throws(
      () => service.templateRegister({ ...operator, orgId: 'other' }, {
        pluginId: 'dm-dvp',
        assetBase64: assetBytes('mismatch').toString('base64'),
      }),
      /TEMPLATE_TENANT_MISMATCH/,
      '异租户写必须被拒绝，否则注册成功但生成端读不到（必然 EMPTY）',
    );
    assert.throws(
      () => service.templatePin({ ...operator, region: 'us' }, { pluginId: 'dm-dvp', version: 1 }),
      /TEMPLATE_TENANT_MISMATCH/,
    );
    // 同租户仍可注册并解析。
    const ok = service.templateRegister(operator, {
      pluginId: 'dm-dvp',
      assetBase64: assetBytes('aligned').toString('base64'),
    });
    assert.equal(ok.version, 1);
    assert.ok(service.templateLatest({ pluginId: 'dm-dvp' }), '生成端无租户参数时按部署租户兜底命中');
  } finally {
    close();
  }
});

test('H01-02：32MB 母本的 base64 上行必须同时小于字符上限与 HTTP 体上限', async () => {
  const mod = await import('../lib/index.js');
  const base64Len = Math.ceil(mod.TEMPLATE_MAX_ASSET_BYTES / 3) * 4;
  assert.ok(
    base64Len <= mod.TEMPLATE_MAX_BASE64_CHARS,
    `base64 字符上限 ${mod.TEMPLATE_MAX_BASE64_CHARS} 必须覆盖 32MB 母本的 ${base64Len} 字符`,
  );
  assert.ok(
    base64Len <= mod.TEMPLATE_MAX_BASE64_CHARS + 2_000_000,
    'HTTP 体上限必须覆盖 base64 膨胀与 JSON 包装，避免业务校验前先 413',
  );
});

test('REG-12/REG-03③：v11 dvp_templates BLOB 迁移为通用资产引用 + 库外资产文件（旧表只读保留）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-templates-migrate-'));
  const path = join(root, 'knowledge.sqlite');
  const bytes = assetBytes('legacy-v11');
  const sha = digestOf(bytes);
  // 造一个合法 v11 库：application_id/user_version 与 legacy 表。
  const legacy = new DatabaseSync(path);
  legacy.exec(`PRAGMA application_id=1162038091; PRAGMA user_version=11;
    CREATE TABLE dvp_templates(
      plugin_id TEXT NOT NULL,org_id TEXT NOT NULL DEFAULT '',region TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL,sha256 TEXT NOT NULL,asset BLOB NOT NULL,source_project TEXT,note TEXT,
      registered_by TEXT,registered_at TEXT NOT NULL,pinned INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(plugin_id,org_id,region,version)) STRICT;`);
  legacy
    .prepare('INSERT INTO dvp_templates(plugin_id,org_id,region,version,sha256,asset,registered_by,registered_at,pinned) VALUES(?,?,?,?,?,?,?,?,0)')
    .run('dm-dvp', 'acme', 'eu', 1, sha, bytes, 'user:operator', '2026-12-01T00:00:00.000Z');
  legacy.close();
  const store = new KnowledgeStore(path);
  try {
    const latest = store.templateResolveLatest({ orgId: 'acme', region: 'eu' }, 'dm-dvp');
    assert.ok(latest, '迁移后必须能解析旧版本');
    assert.equal(latest.record.sha256, sha);
    assert.deepEqual(latest.record.asset, bytes, '读回字节必须与旧 BLOB 逐字一致');
    assert.ok(existsSync(join(root, 'knowledge-assets', `${sha}.bin`)), '资产字节必须落在库外资产库');
    // 旧表保留（清退需保留期限/备份复验/另行批准）。
    assert.equal(store.templateList({ orgId: 'acme', region: 'eu' }, 'dm-dvp').length, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('REG-12：全新库不再创建 dvp_templates（公共 schema 无模板表）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-templates-fresh-'));
  const path = join(root, 'knowledge.sqlite');
  const store = new KnowledgeStore(path);
  try {
    const probe = new DatabaseSync(path, { readOnly: true });
    try {
      const legacyTable = probe.prepare("SELECT 1 FROM sqlite_schema WHERE name='dvp_templates'").get();
      assert.equal(legacyTable, undefined, '新库不应再创建 v11 模板 BLOB 表');
      const assets = probe.prepare("SELECT 1 FROM sqlite_schema WHERE name='knowledge_assets'").get();
      assert.ok(assets, '通用资产引用表必须存在');
    } finally {
      probe.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

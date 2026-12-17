/** H02-02 模板资产与双库归并（PG-only，SQLite 权威面已退役）：
 *
 *  原验收针对 v11 `dvp_templates`（asset BLOB）→ v14 通用资产引用的 SQLite 文件迁移；该文件口已
 *  随 SQLite 权威面整体退役（store.ts：KnowledgeStore 现为 PG 命名空间门面），PG 公共 schema 从无
 *  `dvp_templates` BLOB 表，模板字节落在通用 `knowledge_assets`（bytea），relative_path 照常登记
 *  `knowledge-assets/<sha256>.bin`。本文件按当前合同验收同等保证：
 *  1. 注册的模板字节经 templateLatest 逐字读回；坏摘要注册显式拒绝（失败关闭），不入库不猜测。
 *  2. 公共 schema 无 `dvp_templates`，只有通用 `knowledge_assets` 引用表。
 *
 *  PG scratch（统一建库入口 ecpknw_ 前缀；隔离运行器未启用整文件显式 skip）；psql 直读核对 schema 与资产行。
 *  运行期零 DROP：统一建库入口记账 pc-deferred-drops.txt。全部合成字节，不读真实模板/临床正文。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { PgKnowledgeStore } from '@ec-clinical/platform-knowledge/pg';
import { createFixtureDatabase } from '../../../packages/platform-control/tests/pg-fixture.ts';

const digestOf = (value: Buffer): string => createHash('sha256').update(value).digest('hex');

const KNOWLEDGE_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../packages/platform-knowledge');
const PSQL = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const PG_SCHEMA = join(KNOWLEDGE_PACKAGE_ROOT, 'pg', 'knowledge-schema.sql');
const PG_ASSET_BYTES = join(KNOWLEDGE_PACKAGE_ROOT, 'pg', 'asset-bytes.sql');

function psql(args: string[]): string {
  const result = spawnSync(PSQL, ['-v', 'ON_ERROR_STOP=1', ...args], { env: process.env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

// 隔离运行器标志检查（不开库）：未在本轮隔离运行器内时整文件显式 skip，绝不连共享/普通 PG。
const PG_SKIP_REASON = process.env.EC_TEST_PG_RUN ? false : '隔离 PG 运行器未启用（EC_TEST_PG_RUN 缺失）：H02-02 模板资产验收显式跳过';

/** PG scratch 建库（统一建库入口，运行期零 DROP）+ 应用公共 schema + 组装服务；close 由用例 finally 负责（service 先于 store）。 */
function openScratchService(): { database: string; url: string; service: KnowledgeService; store: PgKnowledgeStore } {
  // bytes 字节列独立于主 schema（bootstrap 同序装配 asset-bytes.sql），模板面必需；该文件含 psql
  // 元命令（\encoding UTF8），PgConnection.exec 执行不了——含元命令的 SQL 沿用既有口径走 psql -f
  // （同 stg-12-rls-negative / writer-lease）。
  const { database, url } = createFixtureDatabase({ prefix: 'ecpknw_', schemaFiles: [PG_SCHEMA] });
  psql(['-d', url, '-f', PG_ASSET_BYTES]);
  const store = new PgKnowledgeStore({ connectionString: url });
  const service = new KnowledgeService(store as unknown as ConstructorParameters<typeof KnowledgeService>[0]);
  return { database, url, service, store };
}

/** 公共 schema 表面核对：只允许通用资产表，绝不出现模板 BLOB 表（返回 -At 逐行文本）。 */
function publicTemplateTables(url: string): string {
  return psql([
    '-d', url, '-At',
    '-c', "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename IN ('dvp_templates','knowledge_assets') ORDER BY tablename",
  ]).trim();
}

const OPERATOR = { actorId: 'user:operator', orgId: 'acme', region: 'eu', kind: 'operator' as const };
const TENANT = { pluginId: 'dm-dvp', orgId: 'acme', region: 'eu' };

test('H02-02：模板字节经通用资产引用逐字读回，坏摘要注册拒绝不入库，公共 schema 无模板 BLOB 表', { skip: PG_SKIP_REASON }, () => {
  const good = Buffer.from('synthetic dvp template bytes');
  const goodDigest = digestOf(good);
  const scratch = openScratchService();
  const { service, store, url } = scratch;
  try {
    const registered = service.templateRegister(OPERATOR, {
      pluginId: TENANT.pluginId,
      assetBase64: good.toString('base64'),
      sourceProject: 'SYN-001',
    });
    assert.deepEqual(
      { version: registered.version, duplicate: registered.duplicate, pinnedVersion: registered.pinnedVersion },
      { version: 1, duplicate: false, pinnedVersion: null },
    );
    // 坏摘要（与内容不符）显式拒绝，失败关闭：不落库、不猜测。
    assert.throws(
      () => service.templateRegister(OPERATOR, { pluginId: TENANT.pluginId, assetBase64: good.toString('base64'), sha256: 'not-a-sha256' }),
      /TEMPLATE_DIGEST_MISMATCH/,
    );
    const latest = service.templateLatest(TENANT);
    assert.ok(latest, '注册后必须能解析生效版本');
    assert.equal(latest!.version, 1);
    assert.equal(latest!.sha256, goodDigest);
    assert.deepEqual(Buffer.from(latest!.assetBase64, 'base64'), good, '读回字节必须与注册字节逐字一致');
    assert.equal(service.templateList(TENANT).length, 1, '坏摘要行隔离不入库');

    // psql 直读：资产行按内容寻址登记（sha256/大小/相对路径），字节可对账。
    const assetRow = psql([
      '-d', url, '-At', '-c',
      "SELECT asset_id||'|'||relative_path||'|'||byte_size||'|'||octet_length(bytes) FROM knowledge_assets",
    ]).trim();
    assert.equal(assetRow, `${goodDigest}|knowledge-assets/${goodDigest}.bin|${good.length}|${good.length}`, '资产行元数据与字节必须一致');
    assert.equal(publicTemplateTables(url), 'knowledge_assets', '公共 schema 只允许通用资产表，无 dvp_templates');
  } finally {
    service.close();
    store.close();
  }
});

test('H02-02：新库不创建 dvp_templates（公共 schema 无模板 BLOB 表，只建通用 knowledge_assets）', { skip: PG_SKIP_REASON }, () => {
  const scratch = openScratchService();
  const { service, store, url } = scratch;
  try {
    // 新库可被存储门面正常打开（公共 schema 装配完整）。
    assert.equal(service.templateList(TENANT).length, 0, '全新注册表为空');
  } finally {
    service.close();
    store.close();
  }
  assert.equal(publicTemplateTables(url), 'knowledge_assets', '通用资产引用表必须存在且无 dvp_templates');
});

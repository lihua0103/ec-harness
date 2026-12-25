// schema v24 三方一致静态断言（PG-free）：store.ts SCHEMA_VERSION=24、schema-ladder.sql v24 级、
// knowledge-schema.sql 最终态、search-indexes.sql pgvector 条件块；外加 cordis 混合检索配置接线检查。
// 需真实 PG 的阶梯重放/幂等由 PG 合同测试覆盖（本单未跑，见回报）。
// 运行：node packages/platform-knowledge/scripts/run-tests.mjs tests/schema-v24-alignment.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const squeeze = (s) => s.replaceAll(/\s+/g, '');

test('v24 三方一致：store.ts=24、ladder 记账+抬版本+断言=24', () => {
  const storeRaw = read('../src/store.ts');
  const ladderRaw = read('../pg/schema-ladder.sql');
  assert.equal(storeRaw.includes('const SCHEMA_VERSION = 24;'), true, 'store.ts SCHEMA_VERSION 应抬到 24');
  assert.equal(storeRaw.includes('SCHEMA_VERSION = 23;'), false, '不得残留 23 旧版本常量');
  for (const marker of [
    "values (24, 'knowledge-embedding-foundation'",
    'set schema_version = 24',
    'expected=24',
    '（v1..v24）',
    "where version = 24",
  ]) {
    assert.equal(ladderRaw.includes(marker), true, `ladder 缺版本标记：${marker}`);
  }
  assert.equal(ladderRaw.includes('set schema_version = 23 where'), false, '旧抬版本语句应已更新到 24');
});

test('v24 DDL 两份 schema 均在：embedding 表/进度表/context_text 列/身份三元组/指纹', () => {
  const ladder = squeeze(read('../pg/schema-ladder.sql'));
  const final = squeeze(read('../pg/knowledge-schema.sql'));
  for (const [l, f] of [
    ['CREATETABLEIFNOTEXISTSknowledge_chunk_embeddings(', 'CREATETABLEIFNOTEXISTSknowledge_chunk_embeddings('],
    ['PRIMARYKEY(org_id,region,chunk_id,model_id,model_version)', 'PRIMARYKEY(org_id,region,chunk_id,model_id,model_version)'],
    ['content_sha256TEXTNOTNULL', 'content_sha256TEXTNOTNULL'],
    ['vector_jsonTEXTNOTNULL', 'vector_jsonTEXTNOTNULL'],
    ['CHECK(cardinality(vector_real)=dim)', 'CHECK(cardinality(vector_real)=dim)'],
    ['CREATETABLEIFNOTEXISTSknowledge_backfill_progress(', 'CREATETABLEIFNOTEXISTSknowledge_backfill_progress('],
    ['ADDCOLUMNIFNOTEXISTScontext_textTEXT', 'ADDCOLUMNIFNOTEXISTScontext_textTEXT'],
    ['CREATEUNIQUEINDEXIFNOTEXISTSkce_contentONknowledge_chunk_embeddings(org_id,region,chunk_id,model_id,model_version,content_sha256)', 'CREATEUNIQUEINDEXIFNOTEXISTSkce_contentONknowledge_chunk_embeddings(org_id,region,chunk_id,model_id,model_version,content_sha256)'],
    ['CREATEINDEXIFNOTEXISTSkce_knowledgeONknowledge_chunk_embeddings(org_id,region,knowledge_id,revision)', 'CREATEINDEXIFNOTEXISTSkce_knowledgeONknowledge_chunk_embeddings(org_id,region,knowledge_id,revision)'],
  ]) {
    assert.equal(ladder.includes(l), true, `ladder 缺 DDL：${l}`);
    assert.equal(final.includes(f), true, `knowledge-schema.sql 缺 DDL：${f}`);
  }
});

test('pgvector 条件块：扩展探测 + 无扩展不失败 + hnsw 索引按部署 dim 的模板', () => {
  const indexes = read('../pg/search-indexes.sql');
  for (const marker of [
    'pg_available_extensions',
    'pg_extension',
    "extname = 'vector'",
    'create extension if not exists vector',
    'alter table knowledge_chunk_embeddings add column if not exists vector vector',
    'using hnsw',
    'vector_cosine_ops',
    'raise notice',
  ]) {
    assert.equal(indexes.includes(marker), true, `search-indexes.sql 缺 pgvector 条件块标记：${marker}`);
  }
  // 反向断言：vector 扩展语句只允许出现在 DO 条件块内（块前不得有无条件 vector DDL）。
  const extensionIndex = indexes.indexOf('create extension if not exists vector');
  const doBlockIndex = indexes.indexOf('do $$');
  assert.equal(doBlockIndex > -1 && extensionIndex > doBlockIndex, true, 'vector 扩展语句必须在 DO 条件块内，不得无条件执行');
});

test('cordis 混合检索配置接线：三键入白名单 + 默认关闭解析函数被调用', () => {
  const cordis = read('../src/cordis.ts');
  for (const wiring of [
    "key !== 'hybridSearch' && key !== 'embedding' && key !== 'rerank'",
    'resolveHybridSearchConfig({ hybridSearch: config.hybridSearch, embedding: config.embedding, rerank: config.rerank })',
    "from './embedding/index.js'",
    "throw new Error(`KNOWLEDGE_CONFIG_INVALID:${key}`)",
  ]) {
    assert.equal(cordis.includes(wiring), true, `cordis.ts 缺接线：${wiring}`);
  }
});

test('model-route-sync 白名单：embedding/rerank 可选段校验与渲染标记在位', () => {
  const source = read('../../../scripts/lib/model-route-sync/source.cjs');
  const render = read('../../../scripts/lib/model-route-sync/render.cjs');
  for (const marker of [
    "validateKnowledgeModelChannel(routes.embedding, 'embedding', file)",
    "validateKnowledgeModelChannel(routes.rerank, 'rerank', file)",
    'KNOWLEDGE_CHANNEL_KEYS',
    'allowExternal:true',
    'privacyApprovalRef',
  ]) {
    assert.equal(source.includes(marker), true, `source.cjs 缺标记：${marker}`);
  }
  for (const marker of [
    "routes.embedding ? ['    embedding:', ...knowledgeChannelYaml(routes.embedding, 6, 'embedding')] : []",
    "routes.rerank ? ['    rerank:', ...knowledgeChannelYaml(routes.rerank, 6, 'rerank')] : []",
    'requireSecretRef(channel.apiKeyEnv',
  ]) {
    assert.equal(render.includes(marker), true, `render.cjs 缺标记：${marker}`);
  }
});

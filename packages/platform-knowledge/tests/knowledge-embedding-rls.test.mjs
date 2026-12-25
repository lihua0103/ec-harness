// Phase 1 新表 RLS 登记静态回归（DEV-01）：knowledge_chunk_embeddings 必须在 pg/rls-policies.sql
// 租户业务表数组（补 RLS）且在 scripts/storage-contract/rls/registry.mjs 登记 rls=true + 负测文件；
// knowledge_backfill_progress 必须在非 RLS 组（全局运维账，照 writer_lease/schema_migrations 口径）
// 且登记 rls=false + 理由。跨租户读写被拒的真库负测由 stg-12-rls-negative.test.ts / storage contract 承接。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RLS_REGISTRY } from '../../../scripts/storage-contract/rls/registry.mjs';

const rlsSql = readFileSync(new URL('../pg/rls-policies.sql', import.meta.url), 'utf8');

test('knowledge_chunk_embeddings 已进 rls-policies.sql 租户业务表数组', () => {
  assert.ok(rlsSql.includes("'knowledge_chunk_embeddings'"), 'tenant_tables 数组应含 knowledge_chunk_embeddings');
  const tenantBlock = rlsSql.slice(rlsSql.indexOf('tenant_tables text[]'), rlsSql.indexOf('global_tables text[]'));
  assert.ok(tenantBlock.includes("'knowledge_chunk_embeddings'"), '登记在 tenant_tables（非注释/他组）');
});

test('knowledge_backfill_progress 已进非 RLS 组并写明全局运维账理由', () => {
  const ledgerBlock = rlsSql.slice(rlsSql.indexOf('ledger_tables text[]'), rlsSql.indexOf('reason text;'));
  assert.ok(ledgerBlock.includes("'knowledge_backfill_progress'"), 'ledger_tables 数组应含 knowledge_backfill_progress');
  assert.ok(rlsSql.includes("task 唯一行的全局运维账"), '登记理由写明全局运维账口径');
});

test('registry.mjs knowledge 段同步登记（rls=true + 负测 / rls=false + 理由）', () => {
  const embeddings = RLS_REGISTRY.knowledge.find((entry) => entry.table === 'knowledge_chunk_embeddings');
  assert.ok(embeddings, 'knowledge_chunk_embeddings 必须登记');
  assert.equal(embeddings.rls, true);
  assert.ok(embeddings.negativeTests.every((p) => p.endsWith('stg-12-rls-negative.test.ts')), '负测指向 knowledge 逐表用例');
  const progress = RLS_REGISTRY.knowledge.find((entry) => entry.table === 'knowledge_backfill_progress');
  assert.ok(progress, 'knowledge_backfill_progress 必须登记');
  assert.equal(progress.rls, false);
  assert.ok(progress.reason.includes('全局运维账'));
});

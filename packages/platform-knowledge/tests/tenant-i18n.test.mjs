// KA07/08/09：租户/区域隔离、i18n 别名召回、eventRef 校验。
// L01 之后：正向写入走受限合成抽象；i18n/eventRef/shared 属于边界前形态，迁移为
// “写入入口拒绝 + 无副作用”与“存量读取/校验仍有效”的独立断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';
import { withLegacyStore, legacyDraft, seedLegacyRecord } from './fixtures/legacy-store.mjs';

test('orgId/region from trusted context are stamped on capture and isolate retrieval', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-tenant-'));
  const path = join(root, 'knowledge.sqlite');
  // 存量 shared 行（归属平台租户 acme/eu），只用于读取隔离断言。
  withLegacyStore(path, (store) => seedLegacyRecord(store, legacyDraft({
    knowledgeId: 'shared.method', scope: 'shared', pluginId: undefined, orgId: 'acme', region: 'eu',
    title: '重复标记保留所有行', method: '按明确键标记每个重复成员',
  })));
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  try {
    const ctxA = { pluginId: 'p', orgId: 'acme', region: 'eu' };
    const ctxB = { pluginId: 'p', orgId: 'other', region: 'eu' };
    const ctxC = { pluginId: 'p', orgId: 'acme', region: 'cn' };
    const rec = service.capture(ctxA, safeSeed('tenant.method', 'tenantMarker'));
    assert.equal(rec.orgId, 'acme');
    assert.equal(rec.region, 'eu');
    assert.equal(service.get(ctxA, 'tenant.method').knowledgeId, 'tenant.method');
    assert.throws(() => service.get(ctxB, 'tenant.method'), /KNOWLEDGE_NOT_FOUND/);
    assert.throws(() => service.get(ctxC, 'tenant.method'), /KNOWLEDGE_NOT_FOUND/);
    // 旧格式草稿携带自报 orgId/region：写入入口拒绝，且不落库（跨租户写入不可达）。
    assert.throws(
      () => service.capture(ctxA, legacyDraft({ knowledgeId: 'forged', orgId: 'other' })),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    assert.throws(() => service.get(ctxA, 'forged'), /KNOWLEDGE_NOT_FOUND/, '被拒的草稿没有落库');
    // shared 记录同样满足租户过滤：acme 看到本租户 2 条，其他组织 0 条。
    assert.equal(service.search(ctxB, { states: ['CANDIDATE'], query: '重复标记' }).total, 0);
    assert.equal(service.search(ctxA, { states: ['CANDIDATE'], query: '重复标记' }).items.length, 2);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('i18n aliases enable cross-language recall; locale/i18n shape validation still applies', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-i18n-'));
  const path = join(root, 'knowledge.sqlite');
  const i18n = {
    primaryLocale: 'zh-CN', locales: ['zh-CN', 'en-US'],
    aliases: { 'en-US': ['duplicate marker'], 'zh-CN': ['重复标记'] },
  };
  withLegacyStore(path, (store) => seedLegacyRecord(store, legacyDraft({
    knowledgeId: 'i18n.method', pluginId: 'p', i18n,
  })));
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  try {
    const hit = service.search({ pluginId: 'p' }, { states: ['CANDIDATE'], query: 'duplicate marker' });
    assert.equal(hit.searchMode, 'FTS5_TRIGRAM');
    assert.equal(hit.total, 1, '英文别名应召回中文主语言记录');
    assert.deepEqual(service.get({ pluginId: 'p' }, 'i18n.method').i18n.aliases['en-US'], ['duplicate marker']);
    // 旧格式写入入口已关闭：i18n 草稿不再能经服务写入。
    assert.throws(
      () => service.capture({ pluginId: 'p' }, legacyDraft({ knowledgeId: 'bad-i18n', i18n: { primaryLocale: '!!', locales: [], aliases: {} } })),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    // 形状校验仍在可信写入路径（store）执行：坏 i18n / 坏 locale 均拒绝。
    withLegacyStore(path, (store) => {
      assert.throws(
        () => store.insert(legacyDraft({ knowledgeId: 'bad-i18n', i18n: { primaryLocale: '!!', locales: [], aliases: {} } }), 0),
        /KNOWLEDGE_I18N_INVALID/,
      );
    });
    assert.throws(() => service.search({ pluginId: 'p', locale: 'bad locale' }), /KNOWLEDGE_LOCALE_INVALID/);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('eventRef binds stored run events and fabricated digests are rejected by shape validation', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-eventref-'));
  const path = join(root, 'knowledge.sqlite');
  const eventRef = {
    kind: 'qc.completed', runId: 'run-123',
    inputDigest: 'a'.repeat(64), artifactDigest: 'b'.repeat(64), at: new Date().toISOString(),
  };
  withLegacyStore(path, (store) => seedLegacyRecord(store, legacyDraft({ knowledgeId: 'event.method', pluginId: 'p', eventRef })));
  const service = new KnowledgeService(path, { safetyChecker: safeChecker });
  try {
    const rec = service.get({ pluginId: 'p' }, 'event.method');
    assert.equal(rec.eventRef.kind, 'qc.completed');
    assert.equal(rec.eventRef.runId, 'run-123');
    // 运行事件写入入口已关闭：captureFromRunEvent 拒绝，且不落库。
    assert.throws(
      () => service.captureFromRunEvent(
        { pluginId: 'p', projectId: 'SYN-1', orgId: 'acme' },
        { kind: 'qc.completed', runId: 'run-42', inputDigest: 'a'.repeat(64) },
        { title: 't' },
      ),
      /KNOWLEDGE_SAFE_ABSTRACT_REQUIRED/,
    );
    // 缺项目上下文仍先失败关闭（事件候选必须绑定到项目）。
    assert.throws(
      () => service.captureFromRunEvent({ pluginId: 'p' }, { kind: 'run.failed', runId: 'r' }, { title: 't' }),
      /KNOWLEDGE_EVENT_CONTEXT_REQUIRED/,
    );
    // 伪造摘要/未知事件类型在可信写入路径（store）上仍被拒绝。
    withLegacyStore(path, (store) => {
      assert.throws(
        () => store.insert(legacyDraft({
          knowledgeId: 'bad-ref', pluginId: 'p',
          eventRef: { kind: 'run.failed', runId: 'r', inputDigest: 'not-a-digest' },
        }), 0),
        /KNOWLEDGE_EVENT_REF_INVALID/,
      );
      assert.throws(
        () => store.insert(legacyDraft({
          knowledgeId: 'bad-kind', pluginId: 'p',
          eventRef: { kind: 'model.self_report', runId: 'r' },
        }), 0),
        /KNOWLEDGE_EVENT_REF_INVALID/,
      );
    });
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

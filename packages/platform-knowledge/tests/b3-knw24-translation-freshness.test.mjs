/** 批次 3 KNW-24：可读摘要/译文的来源版本判定与结论停止。
 *  - 纯核：无译文/最新且摘要版本相符 → 可用；自报 stale、来源修订漂移、缺摘要版本 → 停止结论；
 *  - 停止时给出获准原文定位（locale@revision+digest）或待确认，不猜译文仍然正确；
 *  - 服务：readableFreshness 对存量译文本同样判定；不存在/无权仍按不存在掩蔽。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, KnowledgeStore, translationFreshness } from '../lib/index.js';
import { safeChecker } from './fixtures/safe-catalogue.mjs';
import { legacyDraft, seedLegacyRecord } from './fixtures/legacy-store.mjs';

const DIGEST = 'c'.repeat(64);
const recordOf = (patch = {}) => ({
  revision: 2,
  i18n: {
    primaryLocale: 'en-US',
    locales: ['en-US', 'zh-CN'],
    aliases: {},
    translation: { fromLocale: 'en-US', fromRevision: 2, state: 'translated', sourceDigest: DIGEST, ...patch },
  },
});

test('KNW-24：没有译文时可读版本不产生结论停止', () => {
  assert.deepEqual(translationFreshness({ revision: 2, i18n: undefined }), {
    state: 'NOT_TRANSLATED',
    conclusion: { status: 'USABLE' },
  });
});

test('KNW-24：来源修订与摘要版本相符才算可用', () => {
  assert.deepEqual(translationFreshness(recordOf()), {
    state: 'FRESH',
    source: { locale: 'en-US', revision: 2, digest: DIGEST },
    conclusion: { status: 'USABLE' },
  });
});

test('KNW-24：译文自报 stale 即停止结论并要求待确认', () => {
  const verdict = translationFreshness(recordOf({ state: 'stale' }));
  assert.equal(verdict.state, 'STALE');
  assert.equal(verdict.reason, 'TRANSLATION_MARKED_STALE');
  assert.equal(verdict.conclusion.status, 'STOPPED');
  assert.equal(verdict.conclusion.action, 'PENDING_CONFIRMATION');
  assert.deepEqual(verdict.conclusion.original, { locale: 'en-US', revision: 2, digest: DIGEST });
});

test('KNW-24：来源修订漂移停止结论并返回获准原文定位', () => {
  const verdict = translationFreshness(recordOf({ fromRevision: 1 }));
  assert.equal(verdict.reason, 'SOURCE_REVISION_DRIFT');
  assert.equal(verdict.conclusion.action, 'ORIGINAL_LOCATOR');
  assert.deepEqual(verdict.conclusion.original, { locale: 'en-US', revision: 1, digest: DIGEST });
});

test('KNW-24：译文未记来源摘要版本时无法核对，只能待确认', () => {
  const record = recordOf();
  delete record.i18n.translation.sourceDigest;
  const verdict = translationFreshness(record);
  assert.equal(verdict.reason, 'SOURCE_DIGEST_MISSING');
  assert.equal(verdict.conclusion.action, 'PENDING_CONFIRMATION');
  assert.deepEqual(verdict.conclusion.original, { locale: 'en-US', revision: 2 });
});

test('KNW-24：服务对存量译文给出同样的停止结论，不存在仍按不存在', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-knw24-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  const store = new KnowledgeStore(service.storePath);
  const ctx = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
  try {
    const translate = (knowledgeId, translation) =>
      seedLegacyRecord(store, legacyDraft({
        knowledgeId,
        orgId: 'acme',
        region: 'eu',
        i18n: { primaryLocale: 'en-US', locales: ['en-US', 'zh-CN'], aliases: {}, translation },
      }), 'ACTIVE');
    const stale = translate('knw24.stale', { fromLocale: 'en-US', fromRevision: 1, state: 'stale', sourceDigest: DIGEST });
    const fresh = translate('knw24.fresh', { fromLocale: 'en-US', fromRevision: 1, state: 'translated', sourceDigest: DIGEST });

    const staleVerdict = service.readableFreshness(ctx, 'knw24.stale', stale.revision);
    assert.equal(staleVerdict.readable.state, 'STALE');
    assert.equal(staleVerdict.readable.conclusion.status, 'STOPPED');
    assert.equal(staleVerdict.readable.conclusion.action, 'PENDING_CONFIRMATION');

    const freshVerdict = service.readableFreshness(ctx, 'knw24.fresh', fresh.revision);
    assert.equal(freshVerdict.readable.state, 'FRESH');
    assert.deepEqual(freshVerdict.readable.conclusion, { status: 'USABLE' });

    assert.throws(
      () => service.readableFreshness(ctx, 'knw24.missing'),
      /KNOWLEDGE_NOT_FOUND/,
    );
  } finally {
    store.close();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { storageDescription } from '../src/view-models/storage-description.js';
import type { StorageFacts } from '../src/api.js';

test('旧服务无证据即未知，控制库、双库和恢复失败各自独立展示', () => {
  const facts: StorageFacts = { controlStorePath: 'pg://local/test', recoveryRestrictionMarkers: false,
    backupCoverage: { controlStore: true, sealedArtifacts: false, knowledgeStore: true, nativeSessionHomes: false } };
  assert.match(storageDescription(facts), /知识库 未知/);
  const verified: StorageFacts = { ...facts, backupStatus: 'VERIFIED', backupCreatedAt: '2026-12-16',
    backupVerifiedAt: '2026-12-17', backupManifestDigest: 'a'.repeat(64), restoreStatus: 'FAILED' };
  assert.match(storageDescription(verified), /控制库 已覆盖.*已封存成果 未覆盖.*知识库 已覆盖.*恢复演练 失败/);
  const controlOnly = { ...verified, backupCoverage: { ...verified.backupCoverage, knowledgeStore: false } };
  assert.match(storageDescription(controlOnly), /知识库 未覆盖/);
  assert.match(storageDescription({ ...verified, backupStatus: 'INVALID' }), /清单核验失败.*知识库 未知/);
});

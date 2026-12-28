// V2.1：Run 知识绑定在统一知识库架构下的发布快照口径。
// 旧库无发布指针时不回退旧库活库；绑定快照直接来自统一库当前发布（ACTIVE、作用域可见、未过期），
// 撤回/过期/未授权项目条目不得进入快照。合成数据，经隔离 PostgreSQL 运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';

const tenant = { orgId: 'acme', region: 'eu' };
const principal = { actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu' };
const bindInput = (projectId) => ({
  pluginId: 'dm-dvp', projectId, appId: 'ec.dvp', appVersion: '0.3.46',
  releaseDigest: 'release-digest-unified', idempotencyKey: `bind:${projectId}:${Math.random()}`,
});
const experience = (knowledgeId, overrides = {}) => ({
  trigger: 'MANUAL', originPluginId: 'dm-dvp', knowledgeType: 'METHOD', scopeCategory: 'GENERAL',
  knowledgeId, topics: ['check-trigger-conditions'],
  applicability: { edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] },
  fiveElements: {
    conclusion: '合成绑定快照条目：访视窗核对先行识别角色与适用条件',
    reason: '统一发布快照是唯一在线权威',
    method: '按当前发布快照检索并记录采用',
    applicability: ['存在获批发布版本时'],
    counterexample: ['不得回退旧库活库'],
  },
  source: { type: 'AUTO_INGEST', pointer: `test:${knowledgeId}`, registeredBy: 'test' },
  ...overrides,
});

test('统一库绑定快照：当前发布 ACTIVE 条目进入绑定；撤回/过期/未授权项目条目被排除', () => {
  const root = mkdtempSync(join(tmpdir(), 'uk-bind-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const runtime = service.sharedUnifiedRuntime(tenant);
    runtime.ingestExperience(experience('uk.bind.shared'));
    runtime.ingestExperience(experience('uk.bind.expired', { validity: { validUntil: '2000-01-01T00:00:00.000Z' } }));
    runtime.ingestExperience(experience('uk.bind.revoked'));
    runtime.ingestExperience(experience('uk.bind.otherproject', { scope: 'project', projectId: 'P-2' }));
    runtime.revokeEntry({ knowledgeId: 'uk.bind.revoked', revision: 1, reason: 'test-revoke' });
    runtime.publishRelease();

    const bound = service.bindKnowledge(principal, bindInput('P-1'));
    const ids = bound.snapshot.records.map((ref) => ref.knowledgeId);
    assert.ok(ids.includes('uk.bind.shared'), '统一发布中的 ACTIVE 共享条目进入绑定快照');
    assert.ok(!ids.includes('uk.bind.revoked'), '已撤回条目不进入快照');
    assert.ok(!ids.includes('uk.bind.expired'), '已过期条目不进入快照');
    assert.ok(!ids.includes('uk.bind.otherproject'), '未授权项目条目不可见');

    const boundOther = service.bindKnowledge(principal, bindInput('P-2'));
    assert.ok(boundOther.snapshot.records.some((ref) => ref.knowledgeId === 'uk.bind.otherproject'), '授权项目条目可见');
  } finally {
    try { service.close(); } catch { /* closed */ }
    rmSync(root, { recursive: true, force: true });
  }
});

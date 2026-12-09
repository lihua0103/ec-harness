/** H02-04：范围与坏指针（学习案例聚合遮蔽 + 坏指针失败关闭）。
 *
 *  合同（计划 §3/§6）：
 *  1. learningCaseProjects 指定 context.projectId 时只聚合该项目（原项目遮蔽），跨域
 *     直接查/分页/计数/项目枚举为零；
 *  2. 坏/未知/过期发布指针返回结构化不可用（undefined），不读活库 ACTIVE。
 *  全部合成数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeService } from '../lib/index.js';
import { readSnapshot, readReleasePointer } from '../lib/snapshot-readonly.js';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-h02-04-'));
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path);
  return { root, path, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const ctx = (overrides = {}) => ({ pluginId: 'dm-dvp', orgId: 'O1', region: 'R1', ...overrides });

test('H02-04：learningCaseProjects 指定 projectId 只聚合该项目（原项目遮蔽）', () => {
  const { service, close } = makeService();
  try {
    const open = (projectId, runId) => service.learningCaseOpen(
      ctx({ projectId }),
      { sourceEvent: { eventId: `evt-${runId}`, contributor: 'platform-control', projectionVersion: 'l01-case/1', kind: 'run.failed', runId, pluginId: 'dm-dvp' }, hypothesisKey: 'PENDING_ANALYSIS' },
    );
    open('P-A', 'run-a1');
    open('P-A', 'run-a2');
    open('P-B', 'run-b1');
    const a = service.learningCaseProjects(ctx({ projectId: 'P-A' }));
    assert.equal(a.length, 1, '指定项目只返回该项目一行');
    assert.equal(a[0].projectId, 'P-A');
    assert.equal(a[0].total, 2);
    assert.equal(a[0].pending, 2);
    const b = service.learningCaseProjects(ctx({ projectId: 'P-B' }));
    assert.equal(b.length, 1);
    assert.equal(b[0].projectId, 'P-B');
    assert.equal(b[0].total, 1);
    const all = service.learningCaseProjects(ctx());
    assert.equal(all.length, 2, '不指定项目按租户+插件聚合');
  } finally {
    close();
  }
});

test('H02-04：不存在的发布指针 → readReleasePointer undefined（失败关闭）', () => {
  const { path, close } = makeService();
  try {
    assert.equal(readReleasePointer(path, 'unknown-plugin', { orgId: 'O1', region: 'R1' }), undefined);
  } finally {
    close();
  }
});

test('H02-04：坏指针（清单条目不存在/非 ACTIVE）→ readSnapshot undefined，不回活库 ACTIVE', () => {
  const { path, close } = makeService();
  try {
    const db = new DatabaseSync(path);
    try {
      db.prepare('INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at) VALUES(?,?,?,?,1,?)')
        .run('dm-dvp', 'O1', 'R1', 'release-bad', new Date().toISOString());
      db.prepare('INSERT INTO knowledge_releases(release_id,plugin_id,org_id,region,audience,entries,manifest_digest,approver,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run('release-bad', 'dm-dvp', 'O1', 'R1', 'review', JSON.stringify([{ knowledgeId: 'k-never-exists', revision: 1, contentDigest: 'x'.repeat(64) }]), 'digest-bad', 'operator', 'CURRENT', new Date().toISOString());
    } finally {
      db.close();
    }
    const snapshot = readSnapshot(path, ctx());
    assert.equal(snapshot, undefined, '坏指针（条目不存在/未 ACTIVE）必须返回 undefined，不回活库 ACTIVE');
  } finally {
    close();
  }
});

test('H02-04：坏指针（摘要不匹配）→ readSnapshot undefined，不读活库 ACTIVE', () => {
  const { path, service, close } = makeService();
  try {
    // 注册一个真实 ACTIVE 修订（活库有 ACTIVE 条目），再让发布清单指向它但摘要不符。
    const rec = service.captureSafeAbstract(ctx(), { abstraction: 'synthetic method', topics: [], cardMeta: null });
    const db = new DatabaseSync(path);
    try {
      db.prepare('INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at) VALUES(?,?,?,?,1,?)')
        .run('dm-dvp', 'O1', 'R1', 'release-drift', new Date().toISOString());
      db.prepare('INSERT INTO knowledge_releases(release_id,plugin_id,org_id,region,audience,entries,manifest_digest,approver,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run('release-drift', 'dm-dvp', 'O1', 'R1', 'review', JSON.stringify([{ knowledgeId: rec.knowledgeId, revision: rec.revision, contentDigest: 'y'.repeat(64) }]), 'digest-drift', 'operator', 'CURRENT', new Date().toISOString());
    } finally {
      db.close();
    }
    const snapshot = readSnapshot(path, ctx());
    assert.equal(snapshot, undefined, '摘要不匹配的坏指针必须失败关闭，不读活库 ACTIVE');
  } finally {
    close();
  }
});

test('H02-04/F-DANGLING-POINTER：指针行存在但 release 行缺失 → 失败关闭，不回落活库 ACTIVE', () => {
  const { path, service, close } = makeService();
  try {
    // 活库先有 ACTIVE 条目：若实现错误地回落活库，这里会得到非空快照。
    service.captureSafeAbstract(ctx(), { abstraction: 'synthetic dangling method', topics: [], cardMeta: null });
    const db = new DatabaseSync(path);
    try {
      db.prepare('INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at) VALUES(?,?,?,?,1,?)')
        .run('dm-dvp', 'O1', 'R1', 'release-missing', new Date().toISOString());
    } finally {
      db.close();
    }
    assert.equal(readSnapshot(path, ctx()), undefined, '悬空指针（release 行缺失）必须返回 undefined');
    assert.throws(
      () => service.snapshot(ctx(), 'run-dangling'),
      /KNOWLEDGE_SNAPSHOT_UNAVAILABLE/,
      '悬空指针不得静默回落活库 ACTIVE',
    );
  } finally {
    close();
  }
});
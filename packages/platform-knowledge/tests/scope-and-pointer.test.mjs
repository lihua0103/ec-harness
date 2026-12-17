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

import { KnowledgeService } from '../lib/index.js';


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


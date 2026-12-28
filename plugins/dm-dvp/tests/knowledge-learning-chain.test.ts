// F1 统一学习链集成验证（合成数据）：
//   unifiedCaptureSafeAbstract（dm-dvp / default / default / clinical.dm-programmer / dvp.distill）
//   → 统一库条目 ACTIVE → sharedUnifiedRuntime({orgId:'default', region:'default'}) 读回 →
//   publishRelease → bindTask → unifiedPluginSearch（topics:['firewhen']）命中该条目。
// 全部夹具为合成数据：租户/插件/项目/标识均虚构，不指向任何真实项目。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '@ec-clinical/platform-knowledge';

test('F1 统一学习链：安全捕获→ACTIVE→发布→任务绑定→统一适配检索命中', () => {
  const root = mkdtempSync(join(tmpdir(), 'dvp-learning-chain-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const context = {
      pluginId: 'dm-dvp',
      orgId: 'default',
      region: 'default',
      roleId: 'clinical.dm-programmer',
      scenario: 'dvp.distill',
    };
    const input = {
      schemaVersion: 1 as const,
      idempotencyKey: 'c0100000-0000-4000-8000-000000000001',
      title: '合成学习经验：访视窗核对先判访视类型与锚点',
      topics: ['firewhen'],
      abstraction: {
        applicability: ['方案声明了访视窗口与锚点规则时'],
        method: '先识别访视类型与锚点，再比较窗口；锚点缺失列为待核实',
        validationStrategy: '以合成正反边界样例复核访视窗判定',
        limitations: ['方案未声明锚点时不得直接判定超窗'],
        syntheticCases: [{ input: '计划访视窗口内', expected: '不触发超窗质疑' }],
        version: '1.0.0',
      },
    };

    const captured = service.unifiedCaptureSafeAbstract(context, input, 'tester-1', 'run-learn-1');
    assert.equal(captured.status, 'DELIVERED', JSON.stringify(captured));
    assert.equal(captured.duplicate, false, '首提非重复');
    if (captured.status !== 'DELIVERED') return;

    const runtime = service.sharedUnifiedRuntime({ orgId: 'default', region: 'default' });
    const entry = runtime.getEntry(captured.knowledgeId, captured.revision);
    assert.ok(entry, '统一库条目已落库');
    assert.equal(entry.status, 'ACTIVE', '统一确定性验证器标注确认态后条目为 ACTIVE');

    runtime.publishRelease();
    runtime.bindTask({ runId: 'run-learn-1', pluginId: 'dm-dvp', scenario: 'dvp.distill' });

    const page = service.unifiedPluginSearch(
      { pluginId: 'dm-dvp', projectId: 'P-E2E', orgId: 'default', region: 'default' },
      'run-learn-1',
      { topics: ['firewhen'], limit: 100 },
    ) as { items: Array<{ knowledgeId: string; revision: number; contentDigest: string }> };
    assert.ok(
      page.items.some((item) => item.knowledgeId === captured.knowledgeId && item.revision === captured.revision),
      '统一适配检索按 firewhen 主题命中该条目',
    );
  } finally {
    try { service.close(); } catch { /* 已关闭 */ }
    rmSync(root, { recursive: true, force: true });
  }
});

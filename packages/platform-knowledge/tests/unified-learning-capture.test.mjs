// V2.1 学习链统一库生产调用：插件受限抽象经 unifiedCaptureSafeAbstract 直接写入统一知识库，
// 幂等重投、卫生闸拒绝、确定性验证器标注确认态、实践简报可合成。全部合成数据，经隔离 PostgreSQL 运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService, buildPracticeBrief } from '../lib/index.js';

const tenant = { orgId: 'default', region: 'default' };
const captureInput = (key) => ({
  schemaVersion: 1,
  idempotencyKey: key,
  title: '合成学习经验：访视窗核对先判访视类型与锚点',
  topics: ['check-trigger-conditions'],
  abstraction: {
    applicability: ['方案声明了访视窗口与锚点规则时'],
    method: '先识别访视类型与锚点，再比较窗口；锚点缺失列为待核实',
    validationStrategy: '以合成正反边界样例复核访视窗判定',
    limitations: ['方案未声明锚点时不得直接判定超窗'],
    syntheticCases: [{ input: '计划访视窗口内', expected: '不触发超窗质疑' }],
    version: '1.0.0',
  },
});

test('统一学习捕获：写入统一知识库并经确定性验证；幂等重投；卫生拒绝', () => {
  const root = mkdtempSync(join(tmpdir(), 'uk-capture-'));
  const service = new KnowledgeService(join(root, 'knowledge'));
  try {
    const context = { pluginId: 'dm-dvp', orgId: 'default', region: 'default', roleId: 'clinical.dm-programmer', scenario: 'dvp.distill' };
    const first = service.unifiedCaptureSafeAbstract(context, captureInput('11111111-1111-4111-8111-111111111111'), 'tester-1', 'run-learn-1');
    assert.equal(first.status, 'DELIVERED');
    assert.equal(first.duplicate, false);
    const runtime = service.sharedUnifiedRuntime(tenant);
    const entry = runtime.getEntry(first.knowledgeId, first.revision);
    assert.ok(entry, '统一库条目已落库');
    assert.equal(entry.status, 'ACTIVE');
    assert.equal(entry.trigger, 'MANUAL');
    assert.equal(entry.source.type, 'AUTO_INGEST');
    assert.equal(entry.confirmationState, 'VERIFIED', '平台确定性验证器标注 VERIFIED（不伪造）');
    assert.equal(entry.knowledgeId, first.knowledgeId);

    const again = service.unifiedCaptureSafeAbstract(context, captureInput('11111111-1111-4111-8111-111111111111'), 'tester-1', 'run-learn-1');
    assert.equal(again.status, 'DELIVERED');
    assert.equal(again.duplicate, true, '同幂等键同内容幂等返回');

    // 供稿回执反查（M2 供稿证据）：按来源 Run 返回条目摘要（标识/状态，不含正文）。
    const byRun = runtime.capturesByRun('run-learn-1');
    assert.ok(byRun.some((item) => item.knowledgeId === first.knowledgeId && item.revision === first.revision
      && item.originPluginId === 'dm-dvp' && item.runId === 'run-learn-1' && typeof item.status === 'string'), 'capturesByRun 命中同 Run 条目');
    assert.equal(runtime.capturesByRun('run-learn-1').some((item) => 'content' in item), false, '回执摘要不含正文');
    assert.deepEqual(runtime.capturesByRun('no-such-run'), [], '无来源 Run 返回空数组');

    // 卫生闸拒绝：含真实项目标识形态的内容不得进入统一知识库。
    const rejected = service.unifiedCaptureSafeAbstract(context, {
      ...captureInput('22222222-2222-4222-8222-222222222222'),
      title: '试验 NCT01234567 方法',
      abstraction: {
        ...captureInput('22222222-2222-4222-8222-222222222222').abstraction,
        method: '把 NCT01234567 的方案规则直接套用',
      },
    }, 'tester-1', 'run-learn-2');
    assert.equal(rejected.status, 'NO_OUTPUT');
    assert.equal(rejected.code, 'HYGIENE_REJECTED');

    const brief = buildPracticeBrief(runtime, { roleId: 'clinical.dm-programmer' });
    assert.ok(brief.entries.some((item) => item.ref === `${first.knowledgeId}@${first.revision}`), '实践简报含已确认的适用经验');
  } finally {
    try { service.close(); } catch { /* closed */ }
    rmSync(root, { recursive: true, force: true });
  }
});

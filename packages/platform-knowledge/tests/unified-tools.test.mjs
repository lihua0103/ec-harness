/** M3 统一知识工具：模型自主 search / read / adopt / cite / propose / report_gap。
 *  全部合成数据、本机临时 SQLite。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/cordis.ts';

const scopeDef = { pluginId: 'dm-dvp', orgId: 'acme', region: 'eu', projectIds: ['P1'], locale: 'zh-CN' };

function harness(t) {
  const root = mkdtempSync(join(tmpdir(), 'unified-tools-'));
  const provided = new Map();
  const tools = new Map();
  const cleanup = [];
  apply(
    {
      get: (name) => provided.get(name),
      provide: (name, value) => provided.set(name, value),
      tools: { register: (tool) => tools.set(tool.name, tool) },
      effect: (fn) => cleanup.push(fn()),
    },
    { storePath: join(root, 'db.sqlite'), reviewTools: true, scopes: [scopeDef] },
  );
  const service = provided.get('clinicalKnowledge');
  t.after(() => {
    cleanup.forEach((fn) => fn());
    service.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { tools, service };
}

const call = async (tools, name, args) => JSON.parse(await tools.get(name).execute(args, {}));
const base = { pluginId: 'dm-dvp', projectId: 'P1', scenario: 'dvp.produce' };

test('M3 六个统一知识工具已注册', (t) => {
  const { tools } = harness(t);
  for (const name of [
    'platform_knowledge_unified_search', 'platform_knowledge_unified_read', 'platform_knowledge_unified_adopt',
    'platform_knowledge_unified_cite', 'platform_knowledge_unified_propose', 'platform_knowledge_unified_report_gap',
  ]) {
    assert.ok(tools.get(name), `${name} 已注册`);
  }
});

test('M3 统一工具闭环：propose → 新任务 search 命中 → adopt → cite → read', async (t) => {
  const { tools } = harness(t);
  const proposed = await call(tools, 'platform_knowledge_unified_propose', {
    ...base,
    applicabilityJson: JSON.stringify({ edcFamilies: ['any'], scenarioFamilies: ['dvp.produce'] }),
    topicsJson: JSON.stringify(['check-trigger-conditions']),
    fiveElementsJson: JSON.stringify({
      conclusion: '必填字段为空时应触发质疑并标记待人工确认',
      reason: '保证关键字段完整可追溯',
      method: '按字段定义动态生成质疑逻辑并在交付前核对覆盖',
      applicability: ['字段可空性由方案参数配置时'],
      counterexample: ['不适用于派生字段的计算校验'],
    }),
  });
  assert.equal(proposed.ok, true, JSON.stringify(proposed));
  assert.equal(proposed.status, 'INGESTED');
  assert.equal(proposed.entry.status, 'ACTIVE');
  const knowledgeId = proposed.entry.knowledgeId;

  // 新任务按需检索（模型自主调用；钩子不预取）
  const searched = await call(tools, 'platform_knowledge_unified_search', {
    ...base, runId: 'run-u1', decisionPointId: 'synthetic.check', queryIntent: '必填字段 质疑逻辑',
  });
  assert.equal(searched.ok, true, JSON.stringify(searched));
  assert.equal(searched.hits.some((hit) => hit.knowledgeId === knowledgeId), true, `新任务检索到提议条目：${JSON.stringify(searched).slice(0, 600)}`);
  assert.equal(searched.adoptions.length, 0, '未声明采用记为未知');
  assert.equal(searched.facts.notAdopted >= 1, true);
  const hit = searched.hits.find((item) => item.knowledgeId === knowledgeId);

  const adopted = await call(tools, 'platform_knowledge_unified_adopt', {
    ...base, runId: 'run-u1', decisionPointId: 'synthetic.check',
    adoptionsJson: JSON.stringify(searched.hits.map((item) => ({
      knowledgeId: item.knowledgeId, revision: item.revision, adopted: item.knowledgeId === knowledgeId, reason: '合成验收',
    }))),
  });
  assert.equal(adopted.usage.adoptions.length, searched.hits.length);

  const cited = await call(tools, 'platform_knowledge_unified_cite', {
    ...base, runId: 'run-u1', decisionPointId: 'synthetic.check', knowledgeId, revision: hit.revision,
  });
  assert.equal(cited.ok, true, JSON.stringify(cited));

  const read = await call(tools, 'platform_knowledge_unified_read', { ...base, knowledgeId });
  assert.equal(read.ok, true);
  assert.equal(read.entry.knowledgeId, knowledgeId);
  assert.equal(read.entry.content.conclusion.includes('必填字段'), true);
});

test('M3 统一工具：缺口报告幂等；未采用时不存在的命中校验拒绝', async (t) => {
  const { tools } = harness(t);
  const gap = await call(tools, 'platform_knowledge_unified_report_gap', {
    ...base, runId: 'run-g1', decisionPointId: 'synthetic.check', trigger: 'ZERO_HIT',
  });
  assert.equal(gap.duplicate, false);
  const again = await call(tools, 'platform_knowledge_unified_report_gap', {
    ...base, runId: 'run-g1', decisionPointId: 'synthetic.check', trigger: 'ZERO_HIT',
  });
  assert.equal(again.duplicate, true);
  assert.equal(again.gapId, gap.gapId);
  const bad = await call(tools, 'platform_knowledge_unified_adopt', {
    ...base, runId: 'run-g1', decisionPointId: 'synthetic.check',
    adoptionsJson: JSON.stringify([{ knowledgeId: 'nope', revision: 1, adopted: true, reason: 'x' }]),
  });
  assert.equal(bad.ok, false);
});

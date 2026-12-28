/** Phase 0 反馈账写入方 + 知识引用按场景强制（docs/KNOWLEDGE-UPGRADE-PLAN-20261221.md ⑥）。
 *  合成夹具：stub 知识通道（unifiedPluginSearch 返回固定命中、recordFeedback 捕获调用），无真实数据。
 *  核对：dm_dvp_methods 命中 → 每条命中写 RETRIEVED 且带真实 runId；写入失败不中断检索且回执留痕；
 *  通道缺席回执 CHANNEL_UNAVAILABLE；物化缺引用按场景拒绝（KNOWLEDGE_REF_REQUIRED）、部署 flag 关闭回
 *  旧行为、带引用物化成功写 USED（带 runId）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.js';
import { DVP_PLUGIN_ID } from '../src/knowledge-seeds.js';
import { knowledgeRefRequired, KNOWLEDGE_REF_ENFORCEMENT_FLAG } from '../src/knowledge-ref-policy.js';

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

const exec = { signal: new AbortController().signal };
const REF = { knowledgeId: 'dm-dvp.card.synthetic', revision: 2, contentDigest: 'a'.repeat(64) };
const RULE_DESIGN_EVIDENCE = {
  artifacts: ['universal'],
  forms: [],
  universalRules: [{ anchorId: 'A1', title: 'Date order', page: 'EditChecks', source: 'UNIVERSAL', ref: 'U-1', pattern: { kind: 'DATE_ORDER', field: 'A.START', secondField: 'A.END' } }],
};

interface CapturedCall {
  context: unknown;
  principal: unknown;
  input: unknown;
}

function mount(channelOverrides: Record<string, unknown> = {}): { tools: Map<string, Tool>; calls: CapturedCall[] } {
  const tools = new Map<string, Tool>();
  const calls: CapturedCall[] = [];
  const recordFeedback = (context: unknown, principal: unknown, input: unknown) => {
    calls.push({ context, principal, input });
    return { feedback: { feedbackId: 'fb-1' }, duplicate: false };
  };
  const knowledge: Record<string, unknown> = {
    registerContribution: () => {},
    registerValidator: () => {},
    registerAgentManifest: () => {},
    importSeeds: () => ({}),
    unifiedPluginSearch: () => ({
      items: [{ knowledgeId: REF.knowledgeId, revision: REF.revision, contentDigest: REF.contentDigest, state: 'ACTIVE', cardMeta: { scenarioFamily: 'rule-design' } }],
      total: 1,
    }),
    recordFeedback,
    ...channelOverrides,
  };
  const context = {
    clinicalKnowledge: knowledge,
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  apply(context as unknown as Context);
  return { tools, calls };
}

const inputOf = (call: CapturedCall) => call.input as { knowledgeId: string; revision: number; kind: string; runId: string };

test('dm_dvp_methods 命中后按条写 RETRIEVED 反馈，带真实 runId 与命中修订', async () => {
  const { tools, calls } = mount();
  const methods = tools.get('dm_dvp_methods')!;
  const result = await methods.execute({ runId: 'run-fb-1', scenarioFamily: 'rule-design' }, exec) as Record<string, unknown>;
  assert.equal(result.snapshotSource, 'run_binding', 'Run 固定快照检索成功');
  const feedback = result.feedback as Record<string, unknown>;
  assert.equal(feedback.status, 'RECORDED');
  assert.equal(feedback.recorded, 1);
  assert.equal(calls.length, 1);
  const input = inputOf(calls[0]);
  assert.equal(input.kind, 'RETRIEVED');
  assert.equal(input.runId, 'run-fb-1');
  assert.equal(input.knowledgeId, REF.knowledgeId);
  assert.equal(input.revision, REF.revision);
  assert.equal((calls[0].principal as Record<string, unknown>).kind, 'service');
  assert.equal((calls[0].context as Record<string, unknown>).pluginId, DVP_PLUGIN_ID);
});

test('反馈写入失败不中断检索主流程，回执留痕首个错误码', async () => {
  const { tools } = mount({ recordFeedback: () => { throw new Error('FEEDBACK_RUN_REQUIRED'); } });
  const methods = tools.get('dm_dvp_methods')!;
  const result = await methods.execute({ runId: 'run-fb-2' }, exec) as Record<string, unknown>;
  assert.equal(result.snapshotSource, 'run_binding', '检索主流程不受反馈写入失败影响');
  assert.equal((result.summary as Record<string, unknown>).matched, 1);
  const feedback = result.feedback as Record<string, unknown>;
  assert.equal(feedback.status, 'FAILED');
  assert.equal(feedback.code, 'FEEDBACK_RUN_REQUIRED');
});

test('反馈通道缺席如实回报 CHANNEL_UNAVAILABLE，不静默吞', async () => {
  const knowledge = {
    registerContribution: () => {},
    registerValidator: () => {},
    registerAgentManifest: () => {},
    importSeeds: () => ({}),
    unifiedPluginSearch: () => ({
      items: [{ knowledgeId: REF.knowledgeId, revision: REF.revision, contentDigest: REF.contentDigest, state: 'ACTIVE' }],
      total: 1,
    }),
  } as Record<string, unknown>;
  const tools = new Map<string, Tool>();
  const context = {
    clinicalKnowledge: knowledge,
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  apply(context as unknown as Context);
  const result = await tools.get('dm_dvp_methods')!.execute({ runId: 'run-fb-3' }, exec) as Record<string, unknown>;
  assert.equal(result.snapshotSource, 'run_binding');
  const feedback = result.feedback as Record<string, unknown>;
  assert.equal(feedback.status, 'CHANNEL_UNAVAILABLE');
  assert.equal(feedback.code, 'FEEDBACK_CHANNEL_UNAVAILABLE');
});

test('默认口径：物化缺知识引用按场景拒绝（KNOWLEDGE_REF_REQUIRED），不写 USED', async () => {
  const { tools, calls } = mount();
  const materialize = tools.get('dm_dvp_materialize_card')!;
  const result = await materialize.execute({
    scenarioFamily: 'rule-design',
    evidenceJson: JSON.stringify(RULE_DESIGN_EVIDENCE),
    runId: 'run-fb-4',
  }, exec) as Record<string, unknown>;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'KNOWLEDGE_REF_REQUIRED');
  assert.equal(calls.length, 0, '拒绝物化时不得写 USED');
});

test('部署 flag DVP_KNOWLEDGE_REF_ENFORCEMENT=off 显式关闭强制（旧行为），带引用成功则写 USED', async () => {
  process.env[KNOWLEDGE_REF_ENFORCEMENT_FLAG] = 'off';
  try {
    const { tools, calls } = mount();
    const materialize = tools.get('dm_dvp_materialize_card')!;
    const withoutRef = await materialize.execute({
      scenarioFamily: 'rule-design',
      evidenceJson: JSON.stringify(RULE_DESIGN_EVIDENCE),
      runId: 'run-fb-5',
    }, exec) as Record<string, unknown>;
    assert.equal(Array.isArray(withoutRef.rules) && (withoutRef.rules as unknown[]).length, 1, 'flag 关闭后无引用物化回到旧行为');
    assert.equal(withoutRef.feedback, undefined, '无引用物化不写 USED');
    assert.equal(calls.length, 0);

    const withRef = await materialize.execute({
      scenarioFamily: 'rule-design',
      evidenceJson: JSON.stringify(RULE_DESIGN_EVIDENCE),
      runId: 'run-fb-6',
      knowledgeRefJson: JSON.stringify(REF),
    }, exec) as Record<string, unknown>;
    const feedback = withRef.feedback as Record<string, unknown>;
    assert.equal(feedback.status, 'RECORDED');
    assert.equal(calls.length, 1);
    const input = inputOf(calls[0]);
    assert.equal(input.kind, 'USED');
    assert.equal(input.runId, 'run-fb-6');
    assert.equal(input.knowledgeId, REF.knowledgeId);
    assert.equal(input.revision, REF.revision);
  } finally {
    delete process.env[KNOWLEDGE_REF_ENFORCEMENT_FLAG];
  }
});

test('引用按场景强制：全部场景族（含内置族之外）默认必填，flag off 全部可空', () => {
  // 2026-12-27：场景族是开放词表——强制口径按"默认一律要求"覆盖全部形状合法的族名，不依赖内置族清单。
  for (const family of ['visit-applicability', 'date-window', 'visit-design', 'form-design', 'field-design', 'rule-design', 'lab-range']) {
    assert.equal(knowledgeRefRequired(family), true, `默认 ${family} 必须携带知识引用`);
    assert.equal(knowledgeRefRequired(family, { [KNOWLEDGE_REF_ENFORCEMENT_FLAG]: 'off' }), false);
  }
  // 形状非法的族名在物化入口即被拒绝（SCENARIO_FAMILY），这里不按强制处理。
  assert.equal(knowledgeRefRequired('Not A Family'), false, '非法族名由物化入口拒绝');
});

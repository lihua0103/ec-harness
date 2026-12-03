/** A5 回归（chat 通道知识 capture 死锁）：工具 schema 与卫生体检必须接受同一组键。
 *  历史缺陷：schema 只列 8 键、skill 文本却称 sourceCaseId/projectId 必填，而 safeCaptureInput
 *  把多出的 sourceCaseId/projectId 当未知键拒为 KNOWLEDGE_SAFE_SHAPE_INVALID——正反双向都走不通。
 *  本测试锁定：完整 10 键载荷通过形状门（到达服务层）、未知键仍被拒、sourceCaseId/projectId 必填。
 *  全部合成夹具：captureSafeAbstract 用桩记录入参，不触真实数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>>;
}

const exec = { signal: new AbortController().signal };

/** 只实现 apply 用到的注册面；captureSafeAbstract 用桩记录入参并回哨兵值，隔离形状门与服务层。 */
function pluginTools(): { tools: Map<string, Tool>; captured: Array<{ context: unknown; input: unknown }> } {
  const tools = new Map<string, Tool>();
  const captured: Array<{ context: unknown; input: unknown }> = [];
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
      captureSafeAbstract: (context: unknown, input: unknown) => {
        captured.push({ context, input });
        return { status: 'CANDIDATE', knowledgeId: 'k-1', revision: 1 };
      },
    },
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: {
      register: (tool: Tool & { name: string }) => {
        tools.set(tool.name, tool);
      },
    },
  };
  apply(ctx as unknown as Context);
  return { tools, captured };
}

/** 完整合法载荷：安全六字段 + idempotencyKey + sourceCaseId + projectId（schema 全 required）。 */
const VALID = {
  sourceCaseId: 'case-1',
  projectId: 'proj-1',
  schemaVersion: 1,
  idempotencyKey: '11111111-1111-4111-8111-111111111111',
  applicability: ['通用判据'],
  method: '去项目化的通用方法正文',
  validationStrategy: 'dm-dvp.firewhen.dialect',
  limitations: ['不适用边界'],
  syntheticCases: [{ input: 'a > b', expected: 'fire when a > b' }],
  version: '1.0.0',
};

test('完整 10 键载荷通过形状门并携带 sourceCaseId/projectId 到达服务层（A5 死锁回归）', async () => {
  const { tools, captured } = pluginTools();
  const capture = tools.get('dm_dvp_knowledge_capture');
  assert.ok(capture, 'dm_dvp_knowledge_capture is registered');
  const result = await capture.execute(VALID, exec);
  // 形状门放行：不是 KNOWLEDGE_SAFE_SHAPE_INVALID，服务层哨兵原样透出。
  assert.notEqual(result.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
  assert.equal(result.status, 'CANDIDATE');
  assert.equal(captured.length, 1, 'captureSafeAbstract 应被调用一次');
  assert.equal((captured[0].input as { sourceCaseId: string }).sourceCaseId, 'case-1');
  assert.equal((captured[0].context as { projectId: string }).projectId, 'proj-1');
});

test('未知键仍被拒为 KNOWLEDGE_SAFE_SHAPE_INVALID，且不触达服务层', async () => {
  const { tools, captured } = pluginTools();
  const capture = tools.get('dm_dvp_knowledge_capture');
  assert.ok(capture);
  const result = await capture.execute({ ...VALID, unexpectedKey: 'x' }, exec);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
  assert.equal(captured.length, 0, '形状门拒绝时不得调用 captureSafeAbstract');
});

test('sourceCaseId 与 projectId 为必填：缺失时不成功也不触达服务层', async () => {
  const { tools, captured } = pluginTools();
  const capture = tools.get('dm_dvp_knowledge_capture');
  assert.ok(capture);
  for (const missing of ['sourceCaseId', 'projectId'] as const) {
    const args = { ...VALID };
    delete (args as Record<string, unknown>)[missing];
    let result: Record<string, unknown> | undefined;
    let threw = false;
    try {
      result = await capture.execute(args, exec);
    } catch {
      threw = true;
    }
    const succeeded: boolean = !threw && result?.status === 'CANDIDATE';
    assert.equal(succeeded, false, `缺 ${missing} 不得成功`);
    assert.equal(captured.length, 0, `缺 ${missing} 不得触达 captureSafeAbstract`);
  }
});
// P0-P4/AF-2：受控元数据通道——工具层接受 topics/cardMeta 并透传服务层；形状非法不触达服务层。
test('topics/cardMeta 合法形状透传服务层（目录核准与封闭键校验在平台侧裁决）', async () => {
  const { tools, captured } = pluginTools();
  const capture = tools.get('dm_dvp_knowledge_capture');
  assert.ok(capture);
  const cardMeta = {
    scenarioFamily: 'visit-applicability',
    appliesTo: { pageSet: ['EC'], edcFamilies: ['any'] },
    evidenceSlots: [{
      slot: 'visit_list_per_form',
      sourcePriority: ['visit_activation_config', 'als_form_visit_matrix'],
      requiredWhen: 'always',
      onMissing: 'leave_blank_and_flag',
    }],
    triage: [{ page: 'EC', rule: 'one_row_per_check_with_visit_column_filled' }],
    conflictsWith: [],
  };
  const result = await capture.execute({ ...VALID, topics: ['visit-applicability'], cardMeta }, exec);
  assert.notEqual(result.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
  assert.equal(captured.length, 1);
  const input = captured[0].input as { topics?: string[]; cardMeta?: unknown };
  assert.deepEqual(input.topics, ['visit-applicability'], 'topics 原样透传（核准在服务层）');
  assert.deepEqual(input.cardMeta, cardMeta, 'cardMeta 原样透传（封闭键校验在服务层）');
});

test('topics/cardMeta 非法形状一律拒绝且不触达服务层（schema 层抛 ToolArgsError 或形状门结构化拒绝）', async () => {
  const { tools, captured } = pluginTools();
  const capture = tools.get('dm_dvp_knowledge_capture');
  assert.ok(capture);
  for (const bad of [
    { topics: 'visit-applicability' },
    { topics: [] },
    { topics: [42] },
    { cardMeta: 'not-an-object' },
    { cardMeta: ['visit-applicability'] },
  ]) {
    let result: Record<string, unknown> | undefined;
    let threw = false;
    try {
      result = await capture.execute({ ...VALID, ...bad }, exec);
    } catch {
      // 上游 harness 参数校验器在 schema 层拒绝（ToolArgsError），不进 execute——同样是不触达服务层。
      threw = true;
    }
    const rejected = threw || (result?.ok === false && result.code === 'KNOWLEDGE_SAFE_SHAPE_INVALID');
    assert.ok(rejected, `非法形状必须被拒：${JSON.stringify(bad)}`);
  }
  assert.equal(captured.length, 0, '形状拒绝时不得调用 captureSafeAbstract');
});

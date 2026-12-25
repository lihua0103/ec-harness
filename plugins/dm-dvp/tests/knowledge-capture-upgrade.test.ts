/** 沉淀升级与学习个案查询验收：
 *  - capture 基线按摘要查已注册模板（templateBySha）并核验正文与 sha；未注册拒绝；无 templateBySha 直接拒绝；
 *  - 角色推理非照抄校验：参照片段取 T2 归因为主、否则取模板，不通过时抛首个 issue code 且 detail 带全部 code/field；
 *  - capture 带 roleId/scenario 时平台上下文透传；
 *  - dm_dvp_learning_case 按 projectId/runId/status 返回最新个案，无匹配报 KNOWLEDGE_LEARNING_CASE_NOT_FOUND。
 *  平台知识包构建产物尚未导出 validateRoleReasoning 时，使用同签名本地桩；夹具全部合成。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

// P-01/CR-01：工具层 directory 白名单在本文件进程内启用，放行测试 tmpdir 工作区与进程 cwd。
process.env.DM_WORKSPACE_ROOTS = [process.cwd(), tmpdir()].join(delimiter);
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
import {
  setRoleReasoningValidatorForTests,
  type RoleReasoningInput,
  type RoleReasoningOptions,
} from '../src/knowledge-reasoning-bridge.js';

interface Tool { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }
const exec = { signal: new AbortController().signal };

const ROUND = 'R-up';
const RUN = 'run-up-1';
const REGISTERED_SHA = 'b'.repeat(64);
const LATEST_SHA = 'c'.repeat(64);
const GENERATED_BYTES = Buffer.from('synthetic generated workbook for capture upgrade');
const GENERATED_SHA = createHash('sha256').update(GENERATED_BYTES).digest('hex');

const GOOD_METHOD = '若目标字段在源规则中配置为必填且存在缺失值或未来日期判定，则应先核对 ALS 字段属性、表单归属与访视适用范围，再按统一模板列位映射生成检查行，避免因列位错配造成重复规则或漏检。';
const VALID_CAPTURE = {
  sourceCaseId: 'case-1',
  projectId: 'proj-1',
  schemaVersion: 1,
  idempotencyKey: '11111111-1111-4111-8111-111111111111',
  applicability: ['适用于存在访视集合与字段属性映射的通用场景'],
  method: GOOD_METHOD,
  validationStrategy: 'dm-dvp.firewhen.dialect',
  limitations: ['不适用于无模板列位映射的临时表结构'],
  syntheticCases: [{ input: 'a > b', expected: 'fire when a > b' }],
  version: '1.0.0',
  title: '字段级必填与未来日期列位映射',
  topics: ['field-level-column-mapping'],
};

interface Workspace { dir: string; relPath: string; cleanup: () => void }

function makeWorkspace(extras?: (dir: string) => void): Workspace {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-capture-up-'));
  mkdirSync(join(dir, 'diff'), { recursive: true });
  writeFileSync(join(dir, 'diff', 'generated.bin'), GENERATED_BYTES);
  writeFileSync(join(dir, 'diff', 'baseline.xlsx'), 'synthetic delivered baseline placeholder');
  const manifest = {
    schemaVersion: 1,
    kind: 'dvp-round-diff',
    roundId: ROUND,
    runId: RUN,
    baseline: { path: 'diff/baseline.xlsx', sha256: REGISTERED_SHA },
    generated: { path: 'diff/generated.bin', sha256: GENERATED_SHA },
    pages: [{ page: 'EditChecks', baselineRows: 10, generatedRows: 10, matched: 8, differing: 2 }],
    attribution: { t1: 0, t2: 2, t3: 0, templateDrift: 0, pluginDefect: 0, unclassified: 0 },
  };
  writeFileSync(join(dir, 'diff', 'round-diff.json'), JSON.stringify(manifest));
  extras?.(dir);
  const relPath = 'diff/round-diff.json';
  return { dir, relPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

interface PluginOptions {
  templateByShaRegistered?: string[] | null;
  latestSha?: string;
  learningCases?: (context: unknown, options: unknown) => unknown;
  learningCaseOpen?: (context: Record<string, unknown>, input: Record<string, unknown>) => unknown;
  workerKnowledge?: Record<string, unknown>;
}

function makePlugin(options: PluginOptions = {}): {
  tools: Map<string, Tool>;
  captured: Array<{ context: Record<string, unknown>; input: Record<string, unknown> }>;
  templateByShaCalls: Array<{ pluginId: string; sha256: string; includeAsset?: boolean }>;
  learningQueries: Array<{ context: unknown; options: unknown }>;
  learningOpens: Array<{ context: Record<string, unknown>; input: Record<string, unknown> }>;
} {
  const tools = new Map<string, Tool>();
  const captured: Array<{ context: Record<string, unknown>; input: Record<string, unknown> }> = [];
  const templateByShaCalls: Array<{ pluginId: string; sha256: string; includeAsset?: boolean }> = [];
  const learningQueries: Array<{ context: unknown; options: unknown }> = [];
  const learningOpens: Array<{ context: Record<string, unknown>; input: Record<string, unknown> }> = [];
  const knowledge: Record<string, unknown> = {
    registerContribution: () => () => {},
    registerValidator: () => () => {},
    registerAgentManifest: () => {},
    importSeeds: () => ({}),
    captureSafeAbstract: (context: Record<string, unknown>, input: Record<string, unknown>) => {
      captured.push({ context, input });
      return { status: 'CANDIDATE', knowledgeId: 'k-1', revision: 1 };
    },
  };
  if (options.templateByShaRegistered !== null) {
    const registered = options.templateByShaRegistered ?? [REGISTERED_SHA];
    knowledge.templateBySha = (input: { pluginId: string; sha256: string; includeAsset?: boolean }) => {
      templateByShaCalls.push(input);
      return {
        template: registered.includes(input.sha256)
          ? {
            pluginId: input.pluginId,
            version: 1,
            sha256: input.sha256,
            assetBase64: Buffer.from(`template-${input.sha256}`).toString('base64'),
          }
          : null,
      };
    };
  } else {
    knowledge.templateLatest = () => ({ version: 2, sha256: options.latestSha ?? LATEST_SHA });
  }
  if (options.learningCases) {
    knowledge.learningCases = (context: unknown, query: unknown) => {
      learningQueries.push({ context, options: query });
      return options.learningCases!(context, query);
    };
  }
  if (options.learningCaseOpen) {
    knowledge.learningCaseOpen = (context: Record<string, unknown>, input: Record<string, unknown>) => {
      learningOpens.push({ context, input });
      return options.learningCaseOpen!(context, input);
    };
  }
  const ctx = {
    clinicalKnowledge: knowledge,
    ...(options.workerKnowledge ? {
      get: (name: string) => (name === 'clinicalWorkerKnowledge' ? options.workerKnowledge : undefined),
      clinicalWorkerKnowledge: options.workerKnowledge,
    } : {}),
    effect: () => {}, inject: () => {}, skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  apply(ctx as unknown as Context);
  return { tools, captured, templateByShaCalls, learningQueries, learningOpens };
}

const reasoningPass = (): void => setRoleReasoningValidatorForTests(() => ({ ok: true, issues: [] }));

test('capture 基线是任一已注册版本时通过（不要求等于最新版）', async () => {
  const ws = makeWorkspace();
  reasoningPass();
  try {
    const { tools, captured, templateByShaCalls } = makePlugin({
      templateByShaRegistered: [REGISTERED_SHA],
      latestSha: LATEST_SHA,
    });
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const result = await capture.execute({ ...VALID_CAPTURE, directory: ws.dir, diffManifestPath: ws.relPath }, exec);
    assert.equal(result.status, 'CANDIDATE');
    assert.equal(captured.length, 1);
    assert.deepEqual(templateByShaCalls, [{ pluginId: 'dm-dvp', sha256: REGISTERED_SHA, includeAsset: true }]);
  } finally {
    setRoleReasoningValidatorForTests(undefined);
    ws.cleanup();
  }
});

test('capture 基线未注册版本被拒为 DIFF_BASELINE_NOT_DELIVERED 且不触达捕获', async () => {
  const ws = makeWorkspace();
  reasoningPass();
  try {
    const { tools, captured } = makePlugin({ templateByShaRegistered: [] });
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const result = await capture.execute({ ...VALID_CAPTURE, directory: ws.dir, diffManifestPath: ws.relPath }, exec);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'DIFF_BASELINE_NOT_DELIVERED');
    assert.equal(captured.length, 0);
  } finally {
    setRoleReasoningValidatorForTests(undefined);
    ws.cleanup();
  }
});

test('capture 无 templateBySha 时拒绝为 DIFF_BASELINE_UNVERIFIABLE，不回退最新版比较', async () => {
  const ws = makeWorkspace();
  reasoningPass();
  try {
    const { tools, captured } = makePlugin({ templateByShaRegistered: null, latestSha: REGISTERED_SHA });
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const result = await capture.execute({ ...VALID_CAPTURE, directory: ws.dir, diffManifestPath: ws.relPath }, exec);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'DIFF_BASELINE_UNVERIFIABLE');
    assert.equal(captured.length, 0);
  } finally {
    setRoleReasoningValidatorForTests(undefined);
    ws.cleanup();
  }
});

test('capture 照抄型经验被拒：抛首个 issue code，detail 含全部 issue 的 code 与 field', async () => {
  const copiedText = GOOD_METHOD.slice(0, 28);
  const ws = makeWorkspace((dir) => {
    writeFileSync(join(dir, `round-${ROUND}-attribution.json`), JSON.stringify({
      roundId: ROUND,
      runId: RUN,
      items: [
        { id: 'a', class: 't2', text: copiedText },
        { id: 'b', class: 't3', text: '另一条不应作为 T2 参照的文本' },
        { id: 'c', class: 't2', text: null },
      ],
    }));
  });
  const seenOptions: Array<RoleReasoningOptions | undefined> = [];
  setRoleReasoningValidatorForTests((input: RoleReasoningInput, options?: RoleReasoningOptions) => {
    seenOptions.push(options);
    const copied = (options?.referenceTexts ?? []).some((ref) => input.method.includes(ref));
    return copied
      ? {
        ok: false,
        issues: [
          { code: 'KNOWLEDGE_REASONING_VERBATIM', field: 'text', detail: '经验文本照抄了参考原文片段' },
          { code: 'KNOWLEDGE_REASONING_NO_DECISION', field: 'method', detail: 'method 缺少判断线索' },
        ],
      }
      : { ok: true, issues: [] };
  });
  try {
    const { tools, captured } = makePlugin();
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const result = await capture.execute({ ...VALID_CAPTURE, directory: ws.dir, diffManifestPath: ws.relPath }, exec);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'KNOWLEDGE_REASONING_VERBATIM');
    const detail = String(result.detail);
    assert.match(detail, /KNOWLEDGE_REASONING_VERBATIM/);
    assert.match(detail, /KNOWLEDGE_REASONING_NO_DECISION/);
    assert.match(detail, /text/);
    assert.match(detail, /method/);
    assert.deepEqual(seenOptions[0]?.referenceTexts, [copiedText], '有归因结果时只取 t2 条目 text 并过滤 null');
    assert.equal(captured.length, 0);
  } finally {
    setRoleReasoningValidatorForTests(undefined);
    ws.cleanup();
  }
});

test('capture 合格经验提交一次捕获；带 roleId/scenario 透传到平台 context；无归因结果时取模板全部 text', async () => {
  const ws = makeWorkspace((dir) => {
    writeFileSync(join(dir, `round-${ROUND}-attribution.template.json`), JSON.stringify({
      roundId: ROUND,
      runId: RUN,
      items: [
        { id: 'a', class: 'unclassified', text: '模板条目行文本甲' },
        { id: 'b', class: 'unclassified', text: null },
        { id: 'c', class: 'unclassified', text: '模板条目行文本乙' },
      ],
    }));
  });
  const seenOptions: Array<RoleReasoningOptions | undefined> = [];
  setRoleReasoningValidatorForTests((_input: RoleReasoningInput, options?: RoleReasoningOptions) => {
    seenOptions.push(options);
    return { ok: true, issues: [] };
  });
  try {
    const { tools, captured } = makePlugin();
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const result = await capture.execute({
      ...VALID_CAPTURE,
      directory: ws.dir,
      diffManifestPath: ws.relPath,
      roleId: 'clinical.dm',
      scenario: 'dvp.produce',
    }, exec);
    assert.equal(result.status, 'CANDIDATE');
    assert.equal(captured.length, 1, '只提交一次捕获');
    assert.equal(captured[0]?.context.roleId, 'clinical.dm');
    assert.equal(captured[0]?.context.scenario, 'dvp.produce');
    assert.equal(captured[0]?.context.projectId, 'proj-1');
    assert.equal(captured[0]?.input.sourceCaseId, 'case-1');
    assert.deepEqual(seenOptions[0]?.referenceTexts, ['模板条目行文本甲', '模板条目行文本乙']);
  } finally {
    setRoleReasoningValidatorForTests(undefined);
    ws.cleanup();
  }
});

const CASE_RECORDS = [
  {
    caseId: 'case-old', projectId: 'proj-X', status: 'PENDING', createdAt: '2026-01-01T00:00:00.000Z',
    sourceEvent: { eventId: 'e1', runId: 'run-1', semantics: { clinical: { roleId: 'clinical.dm', scenario: 'dvp.produce' } } },
  },
  {
    caseId: 'case-new', projectId: 'proj-X', status: 'PENDING', createdAt: '2026-02-01T00:00:00.000Z',
    sourceEvent: { eventId: 'e2', runId: 'run-2' }, roleId: 'clinical.dbd', scenario: 'dvp.revise',
  },
  {
    caseId: 'case-prop', projectId: 'proj-X', status: 'PROPOSED', createdAt: '2026-03-01T00:00:00.000Z',
    sourceEvent: { eventId: 'e3', runId: 'run-3' },
  },
  {
    caseId: 'case-other', projectId: 'proj-Y', status: 'PENDING', createdAt: '2026-04-01T00:00:00.000Z',
    sourceEvent: { eventId: 'e4', runId: 'run-2' },
  },
];

test('dm_dvp_learning_case 返回匹配个案的最新一条并带 roleId/scenario/sourceRunId', async () => {
  const { tools, learningQueries } = makePlugin({ learningCases: () => CASE_RECORDS });
  const tool = tools.get('dm_dvp_learning_case');
  assert.ok(tool);
  const result = await tool.execute({ projectId: 'proj-X' }, exec);
  assert.equal(result.code, 'OK');
  assert.equal(result.caseId, 'case-new');
  assert.equal(result.status, 'PENDING');
  assert.equal(result.roleId, 'clinical.dbd');
  assert.equal(result.scenario, 'dvp.revise');
  assert.equal(result.createdAt, '2026-02-01T00:00:00.000Z');
  assert.equal(result.sourceRunId, 'run-2');
  assert.deepEqual(learningQueries[0], {
    context: { pluginId: 'dm-dvp', projectId: 'proj-X' },
    options: { status: 'PENDING', limit: 200 },
  });
});

test('dm_dvp_learning_case 按 runId 与 status 过滤（含 semantics.clinical 岗位字段）', async () => {
  const { tools } = makePlugin({ learningCases: () => CASE_RECORDS });
  const tool = tools.get('dm_dvp_learning_case');
  assert.ok(tool);
  const byRun = await tool.execute({ projectId: 'proj-X', runId: 'run-1' }, exec);
  assert.equal(byRun.code, 'OK');
  assert.equal(byRun.caseId, 'case-old');
  assert.equal(byRun.roleId, 'clinical.dm');
  assert.equal(byRun.scenario, 'dvp.produce');
  const proposed = await tool.execute({ projectId: 'proj-X', status: 'PROPOSED' }, exec);
  assert.equal(proposed.code, 'OK');
  assert.equal(proposed.caseId, 'case-prop');
  assert.equal(proposed.roleId, null);
  assert.equal(proposed.scenario, null);
});

test('dm_dvp_learning_case 无匹配个案返回 KNOWLEDGE_LEARNING_CASE_NOT_FOUND', async () => {
  const { tools } = makePlugin({ learningCases: () => CASE_RECORDS });
  const tool = tools.get('dm_dvp_learning_case');
  assert.ok(tool);
  const noMatch = await tool.execute({ projectId: 'proj-X', runId: 'run-missing' }, exec);
  assert.equal(noMatch.ok, false);
  assert.equal(noMatch.code, 'KNOWLEDGE_LEARNING_CASE_NOT_FOUND');
  const none = await tool.execute({ projectId: 'proj-none' }, exec);
  assert.equal(none.ok, false);
  assert.equal(none.code, 'KNOWLEDGE_LEARNING_CASE_NOT_FOUND');
});

test('dm_dvp_learning_case fresh 连续两次新开不同 PENDING 个案并带 clinical 语义', async () => {
  let seq = 0;
  const { tools, learningOpens } = makePlugin({
    workerKnowledge: { runId: 'run-fresh-1', roleVersion: '1.2.0' },
    learningCaseOpen: (context, input) => {
      seq += 1;
      return {
        case: {
          caseId: `case-fresh-${seq}`, projectId: context.projectId, status: 'PENDING',
          roleId: context.roleId, scenario: context.scenario,
          createdAt: '2026-12-19T00:00:00.000Z', sourceEvent: input.sourceEvent,
        },
        duplicate: false,
      };
    },
  });
  const tool = tools.get('dm_dvp_learning_case');
  assert.ok(tool);
  const first = await tool.execute({ projectId: 'proj-X', fresh: true, roleId: 'clinical.dm' }, exec);
  const second = await tool.execute({ projectId: 'proj-X', fresh: true, roleId: 'clinical.dbd' }, exec);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(first.status, 'PENDING');
  assert.equal(second.status, 'PENDING');
  assert.notEqual(first.caseId, second.caseId);
  assert.equal(learningOpens.length, 2);
  const firstOpen = learningOpens[0] as {
    context: Record<string, unknown>;
    input: { hypothesisKey: string; sourceEvent: { semantics: { clinical: Record<string, unknown> } } };
  };
  assert.equal(firstOpen.input.hypothesisKey, 'PENDING_ANALYSIS');
  assert.equal(firstOpen.context.pluginId, 'dm-dvp');
  assert.equal(firstOpen.context.projectId, 'proj-X');
  const clinical = firstOpen.input.sourceEvent.semantics.clinical;
  assert.equal(clinical.roleId, 'clinical.dm');
  assert.equal(clinical.scenario, 'dvp.distill');
  assert.equal(clinical.roleVersion, '1.2.0');
  assert.match(String(clinical.artifactRef), /^[a-f0-9]{64}$/);
});

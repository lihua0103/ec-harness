/** cordis 根上下文下标读取回归：
 *  - dm_dvp_learning_case 与 dm_dvp_knowledge_capture 不再对根 ctx 下标读属性（真实环境抛 cannot get property ... without inject）；
 *  - 岗位优先取 worker 读取器（Run 绑定），其次工具入参，最后默认值；
 *  - capture 的 context 同样带入读取器 roleId/roleVersion。
 *  夹具全部合成。 */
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
import { setRoleReasoningValidatorForTests } from '../src/knowledge-reasoning-bridge.js';

interface Tool { execute: (args: unknown, exec: unknown) => Promise<Record<string, unknown>> }
const exec = { signal: new AbortController().signal };

const ROUND = 'R-cordis';
const RUN = 'run-1';
const REGISTERED_SHA = 'b'.repeat(64);
const GENERATED_BYTES = Buffer.from('synthetic generated workbook for cordis context test');
const GENERATED_SHA = createHash('sha256').update(GENERATED_BYTES).digest('hex');

const GOOD_METHOD = '若目标字段在源规则中配置为必填且存在缺失值或未来日期判定，则应先核对 ALS 字段属性、表单归属与访视适用范围，再按统一模板列位映射生成检查行，避免因列位错配造成重复规则或漏检。';
const VALID_CAPTURE = {
  sourceCaseId: 'case-1',
  projectId: 'proj-1',
  schemaVersion: 1,
  idempotencyKey: '22222222-2222-4222-8222-222222222222',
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

function makeWorkspace(): Workspace {
  const dir = mkdtempSync(join(tmpdir(), 'dvp-cordis-'));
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
  return { dir, relPath: 'diff/round-diff.json', cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const ROOT_ALLOWED = new Set(['clinicalKnowledge', 'get', 'tools', 'skills', 'effect', 'inject']);

type OpenRecorder = { context: Record<string, unknown>; input: Record<string, unknown> };
type CaptureRecorder = { context: Record<string, unknown>; input: Record<string, unknown>; runId: unknown };

function makeCordisPlugin(worker: Record<string, unknown>): {
  tools: Map<string, Tool>;
  captured: CaptureRecorder[];
} {
  const tools = new Map<string, Tool>();
  const captured: CaptureRecorder[] = [];
  const knowledge: Record<string, unknown> = {
    registerContribution: () => () => {},
    registerValidator: () => () => {},
    registerAgentManifest: () => {},
    importSeeds: () => ({}),
    templateBySha: (input: { pluginId: string; sha256: string; includeAsset?: boolean }) => ({
      template: input.sha256 === REGISTERED_SHA
        ? {
          pluginId: input.pluginId,
          version: 1,
          sha256: input.sha256,
          assetBase64: Buffer.from(`template-${input.sha256}`).toString('base64'),
        }
        : null,
    }),
    captureSafeAbstract: (
      context: Record<string, unknown>,
      input: Record<string, unknown>,
      _actor?: unknown,
      runId?: unknown,
    ) => {
      captured.push({ context, input, runId });
      return { status: 'CANDIDATE', knowledgeId: 'k-1', revision: 1 };
    },
  };
  const target = {
    clinicalKnowledge: knowledge,
    get: (name: string) => (name === 'clinicalWorkerKnowledge' ? worker : undefined),
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  const ctx = new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop === 'string' && ROOT_ALLOWED.has(prop)) return Reflect.get(obj, prop, receiver);
      throw new Error(`cannot get property "${String(prop)}" without inject`);
    },
  });
  apply(ctx as unknown as Context);
  return { tools, captured };
}

function makeWorker(
  base: Record<string, unknown>,
  learningOpens: OpenRecorder[],
): Record<string, unknown> {
  return {
    ...base,
    learningCaseOpen: (context: Record<string, unknown>, input: Record<string, unknown>) => {
      learningOpens.push({ context, input });
      return {
        case: {
          caseId: `case-cordis-${learningOpens.length}`,
          projectId: context.projectId,
          status: 'PENDING',
          roleId: context.roleId,
          scenario: context.scenario,
          createdAt: '2026-12-19T00:00:00.000Z',
          sourceEvent: input.sourceEvent,
        },
      };
    },
  };
}

const reasoningPass = (): void => setRoleReasoningValidatorForTests(() => ({ ok: true, issues: [] }));

test('cordis 根上下文下 dm_dvp_learning_case fresh 不抛 inject 错，岗位取 worker 读取器', async () => {
  const learningOpens: OpenRecorder[] = [];
  const { tools } = makeCordisPlugin(makeWorker(
    { runId: 'run-1', roleId: 'clinical.dbd', roleVersion: '1.1.0' },
    learningOpens,
  ));
  const tool = tools.get('dm_dvp_learning_case');
  assert.ok(tool);
  const result = await tool.execute({ projectId: 'proj-X', fresh: true }, exec);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(learningOpens.length, 1);
  const opened = learningOpens[0]!;
  assert.equal(opened.context.roleId, 'clinical.dbd');
  assert.equal(opened.context.roleVersion, '1.1.0');
  const sourceEvent = opened.input.sourceEvent as {
    runId?: unknown;
    semantics?: { clinical?: Record<string, unknown> };
  };
  assert.equal(sourceEvent.semantics?.clinical?.roleId, 'clinical.dbd');
  assert.equal(sourceEvent.runId, 'run-1');
});

test('cordis 根上下文下入参 roleId 不覆盖 worker 读取器岗位', async () => {
  const learningOpens: OpenRecorder[] = [];
  const { tools } = makeCordisPlugin(makeWorker(
    { runId: 'run-1', roleId: 'clinical.dbd', roleVersion: '1.1.0' },
    learningOpens,
  ));
  const tool = tools.get('dm_dvp_learning_case');
  assert.ok(tool);
  const result = await tool.execute({ projectId: 'proj-X', fresh: true, roleId: 'clinical.stats' }, exec);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(learningOpens[0]?.context.roleId, 'clinical.dbd');
  const sourceEvent = learningOpens[0]!.input.sourceEvent as {
    semantics?: { clinical?: Record<string, unknown> };
  };
  assert.equal(sourceEvent.semantics?.clinical?.roleId, 'clinical.dbd');
});

test('cordis 根上下文下 dm_dvp_knowledge_capture 带入 worker 读取器 roleId 与 roleVersion', async () => {
  const ws = makeWorkspace();
  reasoningPass();
  try {
    const learningOpens: OpenRecorder[] = [];
    const { tools, captured } = makeCordisPlugin(makeWorker(
      { runId: 'run-1', roleId: 'clinical.dbd', roleVersion: '1.1.0' },
      learningOpens,
    ));
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const result = await capture.execute({ ...VALID_CAPTURE, directory: ws.dir, diffManifestPath: ws.relPath }, exec);
    assert.equal(result.status, 'CANDIDATE', JSON.stringify(result));
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.context.roleId, 'clinical.dbd');
    assert.equal(captured[0]?.context.roleVersion, '1.1.0');
  } finally {
    setRoleReasoningValidatorForTests(undefined);
    ws.cleanup();
  }
});

test('cordis 根上下文下读取器不带 roleId 时回退入参与默认值', async () => {
  const learningOpens: OpenRecorder[] = [];
  const { tools } = makeCordisPlugin(makeWorker({ runId: 'run-1' }, learningOpens));
  const tool = tools.get('dm_dvp_learning_case');
  assert.ok(tool);
  const withArg = await tool.execute({ projectId: 'proj-X', fresh: true, roleId: 'clinical.stats' }, exec);
  assert.equal(withArg.ok, true, JSON.stringify(withArg));
  assert.equal(learningOpens[0]?.context.roleId, 'clinical.stats');
  assert.equal(learningOpens[0]?.context.roleVersion, undefined);
  const withDefault = await tool.execute({ projectId: 'proj-X', fresh: true }, exec);
  assert.equal(withDefault.ok, true, JSON.stringify(withDefault));
  assert.equal(learningOpens[1]?.context.roleId, 'clinical.dm-programmer');
  const clinical = ((learningOpens[1]!.input.sourceEvent as { semantics: { clinical: Record<string, unknown> } }).semantics.clinical);
  assert.equal(clinical.roleId, 'clinical.dm-programmer');
  assert.equal(clinical.roleVersion, undefined);
});

test('capture 不给 sourceCaseId 时按差异清单 runId 新开个案并以返回 caseId 沉淀', async () => {
  const ws = makeWorkspace();
  reasoningPass();
  try {
    const learningOpens: OpenRecorder[] = [];
    const { tools, captured } = makeCordisPlugin(makeWorker(
      { runId: 'run-current', roleId: 'clinical.dbd', roleVersion: '1.1.0' },
      learningOpens,
    ));
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const args: Record<string, unknown> = { ...VALID_CAPTURE, directory: ws.dir, diffManifestPath: ws.relPath };
    delete args.sourceCaseId;
    const result = await capture.execute(args, exec);
    assert.equal(result.status, 'CANDIDATE', JSON.stringify(result));
    assert.equal(result.caseOpened, true);
    assert.equal(result.caseId, 'case-cordis-1');
    assert.equal(learningOpens.length, 1);
    const opened = learningOpens[0]!;
    const sourceEvent = opened.input.sourceEvent as { eventId?: unknown; runId?: unknown };
    assert.equal(sourceEvent.runId, RUN);
    assert.match(String(sourceEvent.eventId), /^learning-fresh:run-current:/);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.input.sourceCaseId, 'case-cordis-1');
    assert.equal(captured[0]?.runId, RUN);
  } finally {
    setRoleReasoningValidatorForTests(undefined);
    ws.cleanup();
  }
});

test('capture 给了 sourceCaseId 时不新开个案', async () => {
  const ws = makeWorkspace();
  reasoningPass();
  try {
    const learningOpens: OpenRecorder[] = [];
    const { tools, captured } = makeCordisPlugin(makeWorker(
      { runId: 'run-current', roleId: 'clinical.dbd', roleVersion: '1.1.0' },
      learningOpens,
    ));
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const result = await capture.execute(
      { ...VALID_CAPTURE, sourceCaseId: 'case-given', directory: ws.dir, diffManifestPath: ws.relPath },
      exec,
    );
    assert.equal(result.status, 'CANDIDATE', JSON.stringify(result));
    assert.equal(learningOpens.length, 0);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.input.sourceCaseId, 'case-given');
    assert.equal(captured[0]?.runId, RUN);
    assert.equal(result.caseOpened, undefined);
    assert.equal(result.caseId, undefined);
  } finally {
    setRoleReasoningValidatorForTests(undefined);
    ws.cleanup();
  }
});

test('capture 读取器无 runId 时 eventId 用差异清单 runId', async () => {
  const ws = makeWorkspace();
  reasoningPass();
  try {
    const learningOpens: OpenRecorder[] = [];
    const { tools } = makeCordisPlugin(makeWorker(
      { roleId: 'clinical.dbd', roleVersion: '1.1.0' },
      learningOpens,
    ));
    const capture = tools.get('dm_dvp_knowledge_capture');
    assert.ok(capture);
    const args: Record<string, unknown> = { ...VALID_CAPTURE, directory: ws.dir, diffManifestPath: ws.relPath };
    delete args.sourceCaseId;
    const result = await capture.execute(args, exec);
    assert.equal(result.status, 'CANDIDATE', JSON.stringify(result));
    assert.equal(learningOpens.length, 1);
    const sourceEvent = learningOpens[0]!.input.sourceEvent as { eventId?: unknown; runId?: unknown };
    assert.equal(sourceEvent.runId, RUN);
    assert.match(String(sourceEvent.eventId), /^learning-fresh:run-1:/);
  } finally {
    setRoleReasoningValidatorForTests(undefined);
    ws.cleanup();
  }
});

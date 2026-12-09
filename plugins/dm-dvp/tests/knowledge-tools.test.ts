/** L-D 批插件侧修复验收（ADR-0005 R-01 / 技术自检收口）：
 *  - dm_dvp_methods：runId 必填；固定集合只由服务端按 Run 还原（snapshotSource=run_binding），
 *    不再接受调用方自带快照；绑定缺失返回结构化 KNOWLEDGE_RUN_BINDING_UNAVAILABLE。
 *  - dm_dvp_knowledge_validate：只做技术自检（逐例运行已安装套件），activation=NOT_ATTEMPTED，
 *    记录状态不变、不写回执/事件；非 CANDIDATE 或修订不存在返回结构化错误。
 *  全部用合成夹具：随包 SafeSeed 种子 + 请求前固定的目录 checker，无真实数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import { apply } from '../src/index.js';
import { dvpSeeds, DVP_PLUGIN_ID } from '../src/knowledge-seeds.js';
import { dvpMethodSuite } from '../src/knowledge-validators.js';

const ctx = { pluginId: DVP_PLUGIN_ID };
const validator = { actorId: 'exec-1', kind: 'validator' as const };

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

/** 真实 KnowledgeService + 插件装配：apply 内导入随包种子（全部 CANDIDATE），捕获注册的工具直呼 execute。 */
function mountTools(service: KnowledgeService): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const context = {
    clinicalKnowledge: service,
    effect: () => {},
    inject: () => {},
    skills: { register: () => {} },
    tools: { register: (tool: Tool & { name: string }) => { tools.set(tool.name, tool); } },
  };
  apply(context as unknown as Context);
  return tools;
}

const withMountedService =
  (prefix: string, run: (service: KnowledgeService, tools: Map<string, Tool>) => void | Promise<void>) => async () => {
    const root = mkdtempSync(join(tmpdir(), prefix));
    const service = new KnowledgeService(join(root, 'knowledge.sqlite'), {
      safetyChecker: createApprovedAbstractionChecker(
        dvpSeeds.map((seed) => ({ abstraction: seed.abstraction, topics: seed.topics })),
      ),
    });
    try {
      await run(service, mountTools(service));
    } finally {
      service.close();
      rmSync(root, { recursive: true, force: true });
    }
  };

const exec = { signal: new AbortController().signal };

test('dm_dvp_methods without runId fails parameter validation before touching the store', withMountedService('dvp-kt-norunid-', async (service, tools) => {
  const methods = tools.get('dm_dvp_methods');
  assert.ok(methods, 'dm_dvp_methods is registered');
  await assert.rejects(
    methods.execute({ topic: 'template' }, exec),
    (error: unknown) => error instanceof Error && error.name === 'ToolArgsError',
    'required runId must be enforced by the parameter schema',
  );
  // 未触发任何检索路径：候选集合保持导入原状。
  assert.equal(service.search(ctx, { states: ['CANDIDATE'] }).total, dvpSeeds.length);
}));

test('dm_dvp_methods with an unknown runId returns the structured binding receipt', withMountedService('dvp-kt-badrunid-', async (service, tools) => {
  const methods = tools.get('dm_dvp_methods');
  assert.ok(methods);
  const receipt = (await methods.execute({ runId: 'no-such-run' }, exec)) as { ok: boolean; code: string; detail: string };
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_RUN_BINDING_UNAVAILABLE');
  assert.match(receipt.detail, /KNOWLEDGE_RUN_BINDING_UNAVAILABLE/);
  assert.equal(service.search(ctx, { states: ['CANDIDATE'] }).total, dvpSeeds.length);
}));

test('dm_dvp_methods resolves the fixed set server-side per run and labels snapshotSource=run_binding', withMountedService('dvp-kt-runbinding-', async (service, tools) => {
  const methods = tools.get('dm_dvp_methods');
  assert.ok(methods);
  // 操作者侧激活（服务层无 principal 进程内通道，与 knowledge.test.ts 同配方），随后由服务端造 Run 快照。
  const firewhen = service.get(ctx, 'dm-dvp.firewhen.dialect');
  const activated = await service.validate(ctx, firewhen.knowledgeId, firewhen.revision, 'dm-dvp.methods-suite', validator);
  assert.equal(activated.state, 'ACTIVE');
  const snapshot = service.snapshot(ctx, 'run-e2e');
  service.setRunSnapshotResolver((runId) => (runId === 'run-e2e' ? { snapshot, context: ctx } : undefined));
  const result = (await methods.execute({ runId: 'run-e2e', topic: 'firewhen' }, exec)) as {
    retrieval: string;
    snapshotSource: string;
    items: Array<{ knowledgeId: string }>;
  };
  assert.equal(result.retrieval, 'PINNED_SNAPSHOT');
  assert.equal(result.snapshotSource, 'run_binding', 'fixed set must be resolved by the server from the run binding');
  assert.ok(result.items.some((item) => item.knowledgeId === 'dm-dvp.firewhen.dialect'), 'bound ACTIVE entry is returned');
}));

test('dm_dvp_knowledge_validate is a technical self-check: full results, state unchanged, no receipts', withMountedService('dvp-kt-selfcheck-', async (service, tools) => {
  const validate = tools.get('dm_dvp_knowledge_validate');
  assert.ok(validate, 'dm_dvp_knowledge_validate is registered');
  const target = 'dm-dvp.firewhen.dialect';
  const record = service.get(ctx, target);
  assert.equal(record.state, 'CANDIDATE');
  // 种子导入本身记一条 CANDIDATE_CAPTURED；以它为基线断言自检不新增任何事件/回执。
  const activeBefore = service.search(ctx, { states: ['ACTIVE'] }).total;
  const eventsBefore = service.events(ctx, target).total;
  const receipt = (await validate.execute({ knowledgeId: target, revision: record.revision }, exec)) as {
    ok: boolean;
    knowledgeId: string;
    revision: number;
    validatorId: string;
    validatorVersion: string;
    results: Array<{ id: string; group: string; passed: boolean }>;
    testsPassed: boolean;
    coverageBound: boolean;
    activation: string;
    note: string;
  };
  assert.equal(receipt.ok, true);
  assert.equal(receipt.knowledgeId, target);
  assert.equal(receipt.revision, record.revision);
  assert.equal(receipt.validatorId, dvpMethodSuite.id);
  assert.equal(receipt.validatorVersion, dvpMethodSuite.version);
  assert.equal(receipt.results.length, dvpMethodSuite.cases.length, 'every installed suite case runs once');
  assert.deepEqual(receipt.results.map((result) => result.passed), dvpMethodSuite.cases.map(() => true));
  assert.equal(receipt.testsPassed, true);
  assert.equal(receipt.coverageBound, true, 'bundled seed digest matches the installed coverage binding');
  assert.equal(receipt.activation, 'NOT_ATTEMPTED');
  assert.match(receipt.note, /不激活/);
  // 记录状态不变：ACTIVE 计数与目标状态前后一致，且工具不新增任何验证事件/回执。
  assert.equal(service.get(ctx, target).state, 'CANDIDATE');
  assert.equal(activeBefore, 0);
  assert.equal(service.search(ctx, { states: ['ACTIVE'] }).total, activeBefore);
  assert.equal(service.events(ctx, target).total, eventsBefore);
}));

test('a freshly captured candidate self-checks with coverageBound=false and stays CANDIDATE', withMountedService('dvp-kt-freshcandidate-', async (service, tools) => {
  const validate = tools.get('dm_dvp_knowledge_validate');
  assert.ok(validate);
  // 用目录内已批准的种子抽象以新 knowledgeId 沉淀（knowledgeId 参与 digest → 覆盖绑定必然不匹配）。
  const firewhenSeed = dvpSeeds.find((seed) => seed.knowledgeId === 'dm-dvp.firewhen.dialect')!;
  const captured = service.capture(ctx, {
    knowledgeId: 'dm-dvp.firewhen.dialect.copy',
    topics: [...firewhenSeed.topics],
    cardMeta: null,
    abstraction: firewhenSeed.abstraction,
  });
  assert.equal(captured.state, 'CANDIDATE');
  const receipt = (await validate.execute({ knowledgeId: captured.knowledgeId, revision: captured.revision }, exec)) as {
    ok: boolean;
    testsPassed: boolean;
    coverageBound: boolean;
    activation: string;
  };
  assert.equal(receipt.ok, true);
  assert.equal(receipt.testsPassed, true, 'suite cases are content-independent and still pass');
  assert.equal(receipt.coverageBound, false, 'new candidates are not covered by the installed binding');
  assert.equal(receipt.activation, 'NOT_ATTEMPTED');
  assert.equal(service.get(ctx, captured.knowledgeId).state, 'CANDIDATE');
}));

test('dm_dvp_knowledge_validate refuses non-CANDIDATE records with a structured error', withMountedService('dvp-kt-noncandidate-', async (service, tools) => {
  const validate = tools.get('dm_dvp_knowledge_validate');
  assert.ok(validate);
  const target = 'dm-dvp.firewhen.dialect';
  const record = service.get(ctx, target);
  service.setState(ctx, target, record.revision, 'CONFLICT', '合成测试前置：置为冲突');
  const receipt = (await validate.execute({ knowledgeId: target, revision: record.revision }, exec)) as { ok: boolean; code: string };
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_NOT_TECHNICAL_CANDIDATE');
}));

test('dm_dvp_knowledge_validate with a missing revision returns a structured error', withMountedService('dvp-kt-missingrev-', async (_service, tools) => {
  const validate = tools.get('dm_dvp_knowledge_validate');
  assert.ok(validate);
  const receipt = (await validate.execute({ knowledgeId: 'dm-dvp.firewhen.dialect', revision: 999 }, exec)) as { ok: boolean; code: string };
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_NOT_FOUND');
}));

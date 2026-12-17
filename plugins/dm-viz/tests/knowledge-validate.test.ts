// dm_viz_knowledge_validate 工具回归：装配后套件已注册，工具只跑已注册验收套件的固定用例并出技术自检回执；
// 外来用例与未注册目标在运行任何用例前被拒；非 CANDIDATE 拒绝自检——模型可触发验证但永不能自批。
// 装配走真实 apply + 临时 SQLite 服务；批准只来自测试注入的固定合成目录 checker。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import { vizAcceptanceSuite } from '../src/knowledge-validators.js';
import { vizSeeds, VIZ_PLUGIN_ID } from '../src/knowledge-seeds.js';
import { apply } from '../src/index.js';

const ctx = { pluginId: VIZ_PLUGIN_ID };
const acceptanceSeed = vizSeeds.find((seed) => seed.knowledgeId === 'dm-viz.chart.acceptance');
if (!acceptanceSeed) throw new Error('VIZ_ACCEPTANCE_SEED_MISSING');

interface ValidateTool {
  name: string;
  parameters: { properties: Record<string, unknown>; required: string[] };
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}
type Call = (args: Record<string, unknown>) => Promise<Record<string, any>>;

/** 部署侧安装目录的测试替身：目录内容（abstraction + 独立编写的 topics）在请求之前固定，不由待测请求生成。 */
const installedCatalogueChecker = () => createApprovedAbstractionChecker(
  vizSeeds.map((seed) => ({ abstraction: seed.abstraction, topics: seed.topics })),
);

/** 装配一次插件（apply 真实注册套件与导入种子），返回按名取到的 knowledge_validate 工具与其调用口。 */
const withMounted = (
  prefix: string,
  run: (service: KnowledgeService, tool: ValidateTool, call: Call) => void | Promise<void>,
) => async () => {
  const tools: ValidateTool[] = [];
  const cleanups: Array<() => unknown> = [];
  const makeContext = (knowledge: Record<string, unknown>) => ({
    clinicalKnowledge: knowledge,
    effect: (fn: () => unknown) => { const value = fn(); if (typeof value === 'function') cleanups.push(value as () => unknown); },
    skills: { register: () => () => {} },
    tools: { register: (tool: ValidateTool) => { tools.push(tool); } },
  });
  const root = mkdtempSync(join(tmpdir(), prefix));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: installedCatalogueChecker() });
  try {
    apply(makeContext(service as unknown as Record<string, unknown>) as never);
    const tool = tools.find((entry) => entry.name === 'dm_viz_knowledge_validate');
    assert.ok(tool, '插件装配必须注册 dm_viz_knowledge_validate');
    const call: Call = (args) => tool!.execute(args, {}) as Promise<Record<string, any>>;
    await run(service, tool!, call);
  } finally {
    for (const cleanup of cleanups) cleanup();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
};

test('validate tool is registered with knowledgeId/revision/validatorId required', withMounted('viz-kv-tool-', async (_service, tool) => {
  for (const key of ['knowledgeId', 'revision', 'validatorId']) assert.ok(tool.parameters.required.includes(key), `${key} must be required`);
  assert.ok(tool.parameters.properties.caseIds, 'caseIds 参数必须存在（只能选套件内用例 ID）');
}));

test('registered suite runs via the tool into a self-check receipt; state stays CANDIDATE', withMounted('viz-kv-tool-run-', async (service, _tool, call) => {
  const record = service.get(ctx, acceptanceSeed.knowledgeId);
  const receipt = await call({ knowledgeId: acceptanceSeed.knowledgeId, revision: record.revision, validatorId: vizAcceptanceSuite.id });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.validatorId, vizAcceptanceSuite.id);
  assert.equal(receipt.results.length, vizAcceptanceSuite.cases.length);
  assert.equal(receipt.testsPassed, true, '固定用例必须全过（套件回归已单独验证）');
  assert.equal(receipt.coverageBound, true, '种子摘要与登记覆盖一致：绑定必须命中');
  assert.equal(receipt.activation, 'NOT_ATTEMPTED');
  // 技术自检不激活：工具跑完后候选保持 CANDIDATE，激活只走验证者通道。
  assert.equal(service.get(ctx, acceptanceSeed.knowledgeId).state, 'CANDIDATE');
}));

test('subset selection runs only the selected registered cases', withMounted('viz-kv-tool-sub-', async (service, _tool, call) => {
  const record = service.get(ctx, acceptanceSeed.knowledgeId);
  const receipt = await call({
    knowledgeId: acceptanceSeed.knowledgeId,
    revision: record.revision,
    validatorId: vizAcceptanceSuite.id,
    caseIds: ['pairs-all-match-accept-pass'],
  });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.results.map((result: { id: string }) => result.id), ['pairs-all-match-accept-pass']);
}));

test('foreign case ids are rejected before running anything', withMounted('viz-kv-tool-foreign-', async (service, _tool, call) => {
  const record = service.get(ctx, acceptanceSeed.knowledgeId);
  const receipt = await call({
    knowledgeId: acceptanceSeed.knowledgeId,
    revision: record.revision,
    validatorId: vizAcceptanceSuite.id,
    caseIds: ['pairs-all-match-accept-pass', 'model-injected-case'],
  });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_CASES_FOREIGN');
  const empty = await call({
    knowledgeId: acceptanceSeed.knowledgeId,
    revision: record.revision,
    validatorId: vizAcceptanceSuite.id,
    caseIds: [],
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'KNOWLEDGE_CASES_FOREIGN');
  assert.equal(service.get(ctx, acceptanceSeed.knowledgeId).state, 'CANDIDATE');
}));

test('unregistered validator target is rejected', withMounted('viz-kv-tool-target-', async (service, _tool, call) => {
  const record = service.get(ctx, acceptanceSeed.knowledgeId);
  const receipt = await call({ knowledgeId: acceptanceSeed.knowledgeId, revision: record.revision, validatorId: 'dm-viz.other-suite' });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_VALIDATOR_NOT_REGISTERED');
  const missing = await call({ knowledgeId: acceptanceSeed.knowledgeId, revision: record.revision + 5, validatorId: vizAcceptanceSuite.id });
  assert.equal(missing.ok, false);
  assert.match(String(missing.code), /^KNOWLEDGE_/);
}));

test('non-CANDIDATE records are refused: the model can trigger but never re-activate', withMounted('viz-kv-tool-state-', async (service, _tool, call) => {
  const record = service.get(ctx, acceptanceSeed.knowledgeId);
  // 该套件只覆盖配对窄声明，种子宽声明未覆盖时 validate 保持 CANDIDATE（平台失败关闭语义）；
  // 这里走操作者撤回把记录送出 CANDIDATE，验证工具不碰非技术候选、更不能自批。
  service.setState(ctx, acceptanceSeed.knowledgeId, record.revision, 'REVOKED', '合成撤回：技术自检拒绝非 CANDIDATE', 'OPERATOR_REQUEST');
  assert.equal(service.get(ctx, acceptanceSeed.knowledgeId).state, 'REVOKED');
  const receipt = await call({ knowledgeId: acceptanceSeed.knowledgeId, revision: record.revision, validatorId: vizAcceptanceSuite.id });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_NOT_TECHNICAL_CANDIDATE');
  assert.equal(service.get(ctx, acceptanceSeed.knowledgeId).state, 'REVOKED');
}));

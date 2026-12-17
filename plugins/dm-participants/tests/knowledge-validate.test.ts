// pt_viz_knowledge_validate 工具回归：装配后套件已注册，工具只跑已注册验收套件的固定用例并出技术自检回执；
// 外来用例与未注册目标在运行任何用例前被拒；非 CANDIDATE 拒绝自检——模型可触发验证但永不能自批。
// 装配走真实 apply + 临时 SQLite 服务；批准只来自测试注入的固定合成目录 checker。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '@ec-clinical/platform-knowledge/service';
import { createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge/safety';
import { participantsAcceptanceSuite } from '../src/knowledge-validators.js';
import { ptSeeds, PT_PLUGIN_ID } from '../src/knowledge-seeds.js';
import { apply } from '../src/index.js';

const ctx = { pluginId: PT_PLUGIN_ID };
const validator = { actorId: 'exec-1', kind: 'validator' as const };
const pairingSeed = ptSeeds.find((seed) => seed.knowledgeId === 'dm-participants.pairing.acceptance');
if (!pairingSeed) throw new Error('PARTICIPANTS_PAIRING_SEED_MISSING');

interface ValidateTool {
  name: string;
  parameters: { properties: Record<string, unknown>; required: string[] };
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}
type Call = (args: Record<string, unknown>) => Promise<Record<string, any>>;

/** 部署侧安装目录的测试替身：目录内容（abstraction + 独立编写的 topics）在请求之前固定，不由待测请求生成。 */
const installedCatalogueChecker = () => createApprovedAbstractionChecker(
  ptSeeds.map((seed) => ({ abstraction: seed.abstraction, topics: seed.topics })),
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
    const tool = tools.find((entry) => entry.name === 'pt_viz_knowledge_validate');
    assert.ok(tool, '插件装配必须注册 pt_viz_knowledge_validate');
    const call: Call = (args) => tool!.execute(args, {}) as Promise<Record<string, any>>;
    await run(service, tool!, call);
  } finally {
    for (const cleanup of cleanups) cleanup();
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
};

test('validate tool is registered with knowledgeId/revision/validatorId required', withMounted('pt-kv-tool-', async (_service, tool) => {
  for (const key of ['knowledgeId', 'revision', 'validatorId']) assert.ok(tool.parameters.required.includes(key), `${key} must be required`);
  assert.ok(tool.parameters.properties.caseIds, 'caseIds 参数必须存在（只能选套件内用例 ID）');
}));

test('registered suite runs via the tool into a self-check receipt; state stays CANDIDATE', withMounted('pt-kv-tool-run-', async (service, _tool, call) => {
  const record = service.get(ctx, pairingSeed.knowledgeId);
  const receipt = await call({ knowledgeId: pairingSeed.knowledgeId, revision: record.revision, validatorId: participantsAcceptanceSuite.id });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.validatorId, participantsAcceptanceSuite.id);
  assert.equal(receipt.results.length, participantsAcceptanceSuite.cases.length);
  assert.equal(receipt.testsPassed, true, '固定用例必须全过（套件回归已单独验证）');
  assert.equal(receipt.coverageBound, true, '种子摘要与登记覆盖一致：绑定必须命中');
  assert.equal(receipt.activation, 'NOT_ATTEMPTED');
  // 技术自检不激活：工具跑完后候选保持 CANDIDATE，激活只走验证者通道。
  assert.equal(service.get(ctx, pairingSeed.knowledgeId).state, 'CANDIDATE');
}));

test('subset selection runs only the selected registered cases', withMounted('pt-kv-tool-sub-', async (service, _tool, call) => {
  const record = service.get(ctx, pairingSeed.knowledgeId);
  const receipt = await call({
    knowledgeId: pairingSeed.knowledgeId,
    revision: record.revision,
    validatorId: participantsAcceptanceSuite.id,
    caseIds: ['accept-clean-page-match-pass'],
  });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.results.map((result: { id: string }) => result.id), ['accept-clean-page-match-pass']);
}));

test('foreign case ids are rejected before running anything', withMounted('pt-kv-tool-foreign-', async (service, _tool, call) => {
  const record = service.get(ctx, pairingSeed.knowledgeId);
  const receipt = await call({
    knowledgeId: pairingSeed.knowledgeId,
    revision: record.revision,
    validatorId: participantsAcceptanceSuite.id,
    caseIds: ['accept-clean-page-match-pass', 'model-injected-case'],
  });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_CASES_FOREIGN');
  const empty = await call({
    knowledgeId: pairingSeed.knowledgeId,
    revision: record.revision,
    validatorId: participantsAcceptanceSuite.id,
    caseIds: [],
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'KNOWLEDGE_CASES_FOREIGN');
  assert.equal(service.get(ctx, pairingSeed.knowledgeId).state, 'CANDIDATE');
}));

test('unregistered validator target is rejected', withMounted('pt-kv-tool-target-', async (service, _tool, call) => {
  const record = service.get(ctx, pairingSeed.knowledgeId);
  const receipt = await call({ knowledgeId: pairingSeed.knowledgeId, revision: record.revision, validatorId: 'dm-participants.other-suite' });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_VALIDATOR_NOT_REGISTERED');
  const missing = await call({ knowledgeId: pairingSeed.knowledgeId, revision: record.revision + 5, validatorId: participantsAcceptanceSuite.id });
  assert.equal(missing.ok, false);
  assert.match(String(missing.code), /^KNOWLEDGE_/);
}));

test('non-CANDIDATE records are refused: the model can trigger but never re-activate', withMounted('pt-kv-tool-state-', async (service, _tool, call) => {
  const record = service.get(ctx, pairingSeed.knowledgeId);
  const activated = await service.validate(ctx, pairingSeed.knowledgeId, record.revision, participantsAcceptanceSuite.id, validator);
  assert.equal(activated.state, 'ACTIVE');
  const receipt = await call({ knowledgeId: pairingSeed.knowledgeId, revision: record.revision, validatorId: participantsAcceptanceSuite.id });
  assert.equal(receipt.ok, false);
  assert.equal(receipt.code, 'KNOWLEDGE_NOT_TECHNICAL_CANDIDATE');
  assert.equal(service.get(ctx, pairingSeed.knowledgeId).state, 'ACTIVE');
}));

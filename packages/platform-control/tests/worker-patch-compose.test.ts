/** 同 bundle id 多份 patch 的键级深合并测试：严格子集解析（真实部署 patch 形状）、合并语义
 *  （部署 scopes/storePath 不被随单 patch 冲掉）、子集外语法失败关闭、序列化稳定键序与幂等，
 *  以及 dispatch 侧合并产物单文件投递。全部合成夹具（除仓库真实 cordis.patch.yml 样例）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composePatches, mergedPatchYaml, parsePatchEntries, type PatchConfig, type PatchConfigValue, type PatchEntry } from '../src/worker-patch-compose.js';
import { DshProfileExecutor, type WorkerConfig, type WorkerHarnessFactory } from '../src/worker.js';
import { PlatformControlService, type RunOutcome } from '../src/service.js';
import { KNOWLEDGE_BUNDLE_ID } from '../src/knowledge-binding.js';
import { KNOWLEDGE_REVIEW_PATCH_YAML } from '../src/scenarios/knowledge-review.js';
import type { RunRecord } from '../src/store.js';
import { draft } from './helpers.js';

const operator = { actorId: 'session:patch-compose-test', kind: 'operator' as const };

/** 部署 patch 样例（内联，同 .runtime/worker-home/profiles/worker/cordis.patch.yml 的 disabled 条目形状；
 *  不读活文件——活数据随部署漂移，夹具只锁定解析器关心的形状）：4 个 disabled 条目（无 config）。 */
const WORKER_CORDIS_PATCH = [
  '- id: tool-plugin-manager',
  '  disabled: true',
  '- id: schedule',
  '  disabled: true',
  '- id: tool-schedule',
  '  disabled: true',
  '- id: hmr',
  '  disabled: true',
  '',
].join('\n');

test('parsePatchEntries：部署 patch 条目形状（4 个 disabled 条目）', () => {
  const entries = parsePatchEntries(WORKER_CORDIS_PATCH);
  assert.deepEqual(entries.map((entry) => entry.id), ['tool-plugin-manager', 'schedule', 'tool-schedule', 'hmr']);
  assert.ok(entries.every((entry) => entry.disabled === true), '样例条目全部 disabled: true');
  assert.ok(entries.every((entry) => entry.config === undefined), '样例条目不带 config');
});

test('parsePatchEntries：两个 patch 常量（单键 config，含 JSON 转义路径）', () => {
  const review = parsePatchEntries(KNOWLEDGE_REVIEW_PATCH_YAML);
  assert.equal(review.length, 1);
  assert.deepEqual(review[0], { id: KNOWLEDGE_BUNDLE_ID, config: { reviewTools: true } });
  // knowledge-binding.ts 生成形状：runBindingFile 为 JSON.stringify 的 Windows 路径（反斜杠转义）。
  const bindingText = `- id: ${KNOWLEDGE_BUNDLE_ID}\n  config:\n    runBindingFile: ${JSON.stringify('D:\\store\\platform-jobs\\l1\\knowledge-binding.json')}\n`;
  const binding = parsePatchEntries(bindingText);
  assert.deepEqual(binding[0].config, { runBindingFile: 'D:\\store\\platform-jobs\\l1\\knowledge-binding.json' });
});

test('parsePatchEntries：scopes block 列表与流式数组、嵌套对象', () => {
  const text = [
    '# 部署 patch：注释与空行跳过',
    '- id: ec-platform-knowledge',
    '  config:',
    '    scopes:',
    '      - knowledge:read',
    '      - knowledge:write',
    '    route:',
    '      provider: cordis',
    '    tags: [a, b]',
    '',
  ].join('\n');
  const entries = parsePatchEntries(text);
  assert.deepEqual(entries[0].config, {
    scopes: ['knowledge:read', 'knowledge:write'],
    route: { provider: 'cordis' },
    tags: ['a', 'b'],
  });
});

/** .runtime/platform-live/model-route.patch.yml 同形文本（sync-model-routes.cjs 生成的真实形状：
 *  providers.*.models 是「列表项为映射」的 block 列表，项内还有 reasoningEfforts 嵌套映射）。 */
const MODEL_ROUTE_PATCH = [
  '- id: llm-pi-ai',
  '  config:',
  '    providers:',
  '      coding:',
  '        api: openai-completions',
  '        baseURL: "http://qiyovo.com:3000/v1"',
  '        apiKeyEnv: CODING_API_KEY',
  '        models:',
  '          - id: glm-5.4',
  '            name: "glm-5.4"',
  '            contextWindow: 200000',
  '            maxTokens: 32768',
  '            input: [text]',
  '            reasoningEfforts:',
  '              low: "low"',
  '              medium: "medium"',
  '              high: "high"',
  '      zai-coding-cn:',
  '        api: anthropic-messages',
  '        baseURL: "https://open.bigmodel.cn/api/anthropic"',
  '        apiKeyEnv: ZAI_CODING_CN_API_KEY',
  '        models:',
  '          - id: glm-5.3-flash',
  '            name: "GLM-5.3-Flash（智谱直连）"',
  '            contextWindow: 1000000',
  '            maxTokens: 32768',
  '            input: [text]',
  '- id: agent-default-model',
  '  config:',
  '    provider: zai-coding-cn',
  '    model: glm-5.3-flash',
  '    reasoningEffort: high',
  '',
].join('\n');

test('parsePatchEntries：模型路由 patch（列表项为映射，真实形状，含项内嵌套映射）', () => {
  const entries = parsePatchEntries(MODEL_ROUTE_PATCH);
  assert.equal(entries.length, 2);
  const providers = entries[0].config!.providers as PatchConfig;
  const codingModels = (providers.coding as PatchConfig).models as PatchConfigValue[];
  assert.deepEqual(codingModels[0], {
    id: 'glm-5.4',
    name: 'glm-5.4',
    contextWindow: 200000,
    maxTokens: 32768,
    input: ['text'],
    reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' },
  });
  const zaiModels = (providers['zai-coding-cn'] as PatchConfig).models as PatchConfigValue[];
  assert.deepEqual(zaiModels[0], {
    id: 'glm-5.3-flash',
    name: 'GLM-5.3-Flash（智谱直连）',
    contextWindow: 1000000,
    maxTokens: 32768,
    input: ['text'],
  });
  assert.deepEqual(entries[1].config, { provider: 'zai-coding-cn', model: 'glm-5.3-flash', reasoningEffort: 'high' });
});

test('parsePatchEntries：映射项列表仍拒绝子集外形状', () => {
  // 流式 map / 含流式 map 的流式数组列表项
  assert.throws(() => parsePatchEntries('- id: x\n  config:\n    l:\n      - {a: 1}'), /子集外语法/);
  assert.throws(() => parsePatchEntries('- id: x\n  config:\n    l:\n      - [{a: 1}]'), /子集外语法/);
  // 映射项续键缩进不对齐（未对齐首键内容列）
  assert.throws(() => parsePatchEntries('- id: x\n  config:\n    l:\n      - a: 1\n         b: 2'), /缩进不一致/);
  // 映射项值双引号未闭合
  assert.throws(() => parsePatchEntries('- id: x\n  config:\n    l:\n      - a: "unclosed'), /子集外语法/);
  // 映射项内键重复
  assert.throws(() => parsePatchEntries('- id: x\n  config:\n    l:\n      - a: 1\n        a: 2'), /键 a 重复/);
  // 映射项续键落到上一条目所属缩进（被当成新列表项的前导）
  assert.throws(() => parsePatchEntries('- id: x\n  config:\n    l:\n      - a: 1\n    - b: 2'), /缩进不一致|子集外/);
});

test('mergedPatchYaml：映射项列表序列化（首键随 `- `、续键对齐内容列）+ 再解析 roundtrip', () => {
  const entries: PatchEntry[] = [
    { id: 'llm-pi-ai', config: { providers: { coding: { models: [{ id: 'glm-5.4', input: ['text'], meta: { tier: 'flagship' } }] } } } },
  ];
  const yaml = mergedPatchYaml(entries);
  assert.equal(yaml, [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      coding:',
    '        models:',
    '          - id: "glm-5.4"',
    '            input:',
    '              - "text"',
    '            meta:',
    '              tier: "flagship"',
    '',
  ].join('\n'));
  assert.deepEqual(parsePatchEntries(yaml), entries, '映射项列表序列化产物再 parse 值一致');
  assert.equal(mergedPatchYaml(parsePatchEntries(yaml)), yaml, '再序列化逐字节稳定');
});

test('parsePatchEntries：子集外语法一律抛错（多行标量 / 锚点 / tab）', () => {
  assert.throws(() => parsePatchEntries('- id: x\n  config:\n    note: |\n      line'), /WORKER_PATCH_COMPOSE_INVALID|子集外语法/);
  assert.throws(() => parsePatchEntries('- id: &anchor x'), /WORKER_PATCH_COMPOSE_INVALID|子集外语法/);
  assert.throws(() => parsePatchEntries('- id: x\n\tconfig:\n\t  a: 1'), /WORKER_PATCH_COMPOSE_INVALID|tab/);
  assert.throws(() => parsePatchEntries("- id: 'single'"), /WORKER_PATCH_COMPOSE_INVALID|子集外语法/);
  assert.throws(() => parsePatchEntries('- id: x\n  insert:\n    - a'), /条目键 insert 在子集外/);
  assert.throws(() => parsePatchEntries('# 只有注释\n'), /没有任何条目/);
});

const deploymentPatch = [
  '# 部署侧知识绑定治理 patch（同 id：ec-platform-knowledge）',
  '- id: ec-platform-knowledge',
  '  config:',
  '    scopes:',
  '      - knowledge:read',
  '      - knowledge:write',
  '    storePath: D:/store/knowledge',
].join('\n');

test('composePatches：部署 patch + review patch 同 id → config 键级合并，scopes 原样保留', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'patch-compose-'));
  t.after(async () => { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const deployPath = join(root, 'deploy.patch.yml');
  const reviewPath = join(root, 'knowledge-review.patch.yml');
  await writeFile(deployPath, deploymentPatch);
  await writeFile(reviewPath, KNOWLEDGE_REVIEW_PATCH_YAML);
  const composed = await composePatches([deployPath, reviewPath]);
  assert.ok(composed, '同 id 必须产出合并 YAML');
  assert.equal(composed.length, 1);
  const entries = parsePatchEntries(composed[0]);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].config, {
    reviewTools: true,
    scopes: ['knowledge:read', 'knowledge:write'],
    storePath: 'D:/store/knowledge',
  });
});

test('composePatches：部署 storePath + 随单 runBindingFile 同 id 合并；不同 id 不合并（返回 null）', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'patch-compose-'));
  t.after(async () => { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const deployPath = join(root, 'deploy.patch.yml');
  await writeFile(deployPath, deploymentPatch);
  const bindingPath = join(root, 'knowledge-binding.patch.yml');
  await writeFile(bindingPath, `- id: ${KNOWLEDGE_BUNDLE_ID}\n  config:\n    runBindingFile: ${JSON.stringify('D:\\store\\binding.json')}\n`);
  const composed = await composePatches([deployPath, bindingPath]);
  assert.ok(composed, '部署 storePath 与随单 runBindingFile 必须同条目共存');
  const entries = parsePatchEntries(composed[0]);
  assert.deepEqual(entries[0].config, {
    runBindingFile: 'D:\\store\\binding.json',
    scopes: ['knowledge:read', 'knowledge:write'],
    storePath: 'D:/store/knowledge',
  });
  // 三个不同 id：不触发合并，照旧传原路径（deploy 与 binding 同 id，不混入本组）。
  const otherPath = join(root, 'other.patch.yml');
  await writeFile(otherPath, '- id: tool-plugin-manager\n  disabled: true\n- id: schedule\n  disabled: true\n');
  const thirdPath = join(root, 'third.patch.yml');
  await writeFile(thirdPath, '- id: hmr\n  disabled: true\n');
  assert.equal(await composePatches([otherPath, thirdPath]), null);
  assert.equal(await composePatches([]), null);
});

test('composePatches：模型路由 patch 与同 id 覆盖 patch 合并 → 映射项列表随产物再序列化', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'patch-compose-model-route-'));
  t.after(async () => { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const routePath = join(root, 'model-route.patch.yml');
  await writeFile(routePath, MODEL_ROUTE_PATCH);
  const overridePath = join(root, 'override.patch.yml');
  await writeFile(overridePath, '- id: agent-default-model\n  config:\n    model: glm-5.4\n');
  const composed = await composePatches([routePath, overridePath]);
  assert.ok(composed, 'agent-default-model 同 id 必须产出合并 YAML');
  const entries = parsePatchEntries(composed[0]);
  assert.equal(entries.length, 2);
  // llm-pi-ai 条目原样合并进产物（映射项列表经序列化后仍可解析）。
  const providers = entries[0].config!.providers as PatchConfig;
  const codingModels = (providers.coding as PatchConfig).models as PatchConfigValue[];
  assert.equal((codingModels[0] as PatchConfig).id, 'glm-5.4');
  // agent-default-model 键级合并：model 被覆盖，provider/reasoningEffort 保留。
  assert.deepEqual(entries[1].config, { provider: 'zai-coding-cn', model: 'glm-5.4', reasoningEffort: 'high' });
});

test('mergedPatchYaml：稳定键序 + 幂等（对合并产物再 parse 结果一致）', () => {
  const entries: PatchEntry[] = [
    { id: 'b-bundle', disabled: true, config: { zeta: 1, alpha: ['x', 'y'], nested: { beta: 2, alpha: 'a' } } },
    { id: 'a-bundle', config: { reviewTools: true } },
  ];
  const yaml = mergedPatchYaml(entries);
  // 条目保持输入顺序；条目键 id→disabled→config，config 内（含嵌套）按键名字典序。
  assert.equal(yaml, [
    '- id: b-bundle',
    '  disabled: true',
    '  config:',
    '    alpha:',
    '      - "x"',
    '      - "y"',
    '    nested:',
    '      alpha: "a"',
    '      beta: 2',
    '    zeta: 1',
    '- id: a-bundle',
    '  config:',
    '    reviewTools: true',
    '',
  ].join('\n'));
  const reparsed = parsePatchEntries(yaml);
  assert.deepEqual(reparsed, entries, '序列化产物再 parse 值一致');
  assert.equal(mergedPatchYaml(reparsed), yaml, '再序列化逐字节稳定');
});

// PG 依赖用例：控制存储需要隔离 PG 基址（由 run-tests/verify-all 注入）；单文件直跑且未注入时跳过。
const pgGate = process.env.EC_CLINICAL_PG_URL || (process.env.PGUSER && process.env.PGPASSWORD)
  ? false
  : '需要隔离 PG 基址（run-tests/verify-all 注入），单文件直跑跳过';

test('dispatch 集成：部署 patch 与随单绑定 patch 同 id → 合并单文件投递，config.patches 被抑制', { skip: pgGate }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'patch-compose-dispatch-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const app = service.registerApp(draft(), operator);
  const run = service.createRun('listing', '1.0.0', {}, operator);
  const runWithBinding = { ...run, knowledge: syntheticKnowledge() } as unknown as RunRecord;
  const dshHome = join(root, 'home');
  await mkdir(dshHome, { recursive: true });
  await mkdir(join(root, 'work'));
  const deployPath = join(root, 'deploy.patch.yml');
  await writeFile(deployPath, deploymentPatch);
  const config: WorkerConfig = {
    profile: 'synthetic', dshHome, workspace: join(root, 'work'), patches: [deployPath],
    runtimeBundleDigest: app.plan.runtimeBundleDigest, timeoutMs: 5000, killTimeoutMs: 2000, shutdownTimeoutMs: 25,
  };
  let capturedConfig: WorkerConfig | undefined;
  let capturedPatches: string[] | undefined;
  const factory: WorkerHarnessFactory = { async create(config, _runId, _model, hooks) {
    capturedConfig = config;
    capturedPatches = hooks?.patches;
    return {
      async run() { return { sessionId: 's', finalResponse: 'ok', finishReason: 'completed', events: [], notifications: [] }; },
      async close() {},
    };
  } };
  const executor = new DshProfileExecutor(config, factory);
  const launch = await executor.dispatch({ run: runWithBinding, plan: app.plan, launchId: 'compose-launch', fencingToken: 1 });
  const outcome = await launch.outcome as RunOutcome;
  assert.equal(outcome.exitProven, true);
  assert.ok(capturedPatches && capturedPatches.length === 1, '合并后只投单文件');
  assert.ok(capturedPatches[0].endsWith('harness-patches-composed.yml'));
  const composedText = await readFile(capturedPatches[0], 'utf8');
  assert.ok(composedText.includes('runBindingFile'), '随单 runBindingFile 进合并产物');
  assert.ok(composedText.includes('storePath: "D:/store/knowledge"'), '部署 storePath 不被冲掉（合并器序列化为带引号规范形）');
  assert.ok(composedText.includes('- "knowledge:read"'), '部署 scopes 数组原样保留（字符串规范形带引号）');
  assert.equal(capturedConfig!.patches, undefined, '合并产物已携带部署条目，factory 不再拼接 config.patches');
});

const syntheticKnowledge = () => ({
  snapshotDigest: 'c'.repeat(64),
  total: 1,
  pluginId: 'dm-dvp',
  projectId: 'a5d2c33e-f7b8-4323-a7d9-a2a578f16113',
  boundAt: '2026-12-03T00:00:00.000Z',
  records: [{ knowledgeId: 'k.one', revision: 1, contentDigest: 'a'.repeat(64) }],
});

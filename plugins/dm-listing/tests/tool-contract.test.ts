/** 工具合同（规范 §6.1/§6.2）：取消（AbortError / ASK_ABORTED）经宿主 pipeline 成为工具失败，
 *  已知领域错误保持 {ok:false, code, detail} 结构化回执，未知错误原样上抛保留真实诊断。
 *  ctx 桩只提供注册面；取消分支用注入的 knowledge 桩触发，不触真实知识库与文件系统。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

interface Tool {
  execute: (args: unknown, exec: unknown) => Promise<unknown>;
}

/** 只实现 apply 用到的注册面；knowledge 行为可按用例覆盖。 */
function pluginTools(knowledgeOverrides: Record<string, (...args: unknown[]) => unknown> = {}): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  const ctx = {
    clinicalKnowledge: {
      registerContribution: () => () => {},
      registerValidator: () => () => {},
      registerAgentManifest: () => {},
      importSeeds: () => ({}),
      search: () => ({ items: [], total: 0 }),
      ...knowledgeOverrides,
    },
    effect: () => {},
    skills: { register: () => {} },
    tools: {
      register: (tool: Tool & { name: string }) => {
        tools.set(tool.name, tool);
      },
    },
  };
  apply(ctx as unknown as Context);
  return tools;
}

const isAbort = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError';

const captureArgs = (): Record<string, unknown> => ({
  schemaVersion: 1,
  idempotencyKey: '11111111-1111-4111-8111-111111111111',
  applicability: ['合成适用前提'],
  method: '合成方法正文',
  validationStrategy: '合成窄声明',
  limitations: ['合成边界'],
  syntheticCases: [{ input: 'a', expected: 'a' }],
  version: '1.0.0',
  projectId: 'P-CONTRACT-1',
  title: '合成内容化标题',
  topics: ['manual'],
});

test('knowledge capture schema targets unified capture; legacy validate/events tools are not registered', () => {
  const tools = pluginTools();
  const capture = tools.get('dm_listing_knowledge_capture') as unknown as {
    description: string;
    parameters: { properties: Record<string, unknown>; required: string[] };
  };
  assert.ok(capture, 'dm_listing_knowledge_capture is registered');
  assert.equal(tools.get('dm_listing_knowledge_validate'), undefined);
  assert.equal(tools.get('dm_listing_knowledge_events'), undefined);
  for (const required of ['projectId', 'title', 'topics']) {
    assert.ok(capture.parameters.required.includes(required), `${required} must be required`);
  }
  assert.equal(capture.parameters.properties.sourceCaseId, undefined, 'sourceCaseId must be removed');
  assert.match(capture.description, /统一知识库/);
  assert.match(capture.description, /AUTO_INGEST/);
  assert.doesNotMatch(capture.description, /学习个案|CANDIDATE/);
});

// P-01：目录读取工具逐次校验部署白名单（DM_WORKSPACE_ROOTS）；白名单命中即放行。
// CR-02：未配置白名单时安全默认只放行当前工作区根（process.cwd()）——默认根内的目录可用，
// 默认根之外的既有目录仍拒；用户主目录/系统目录不因默认放宽（默认条目同样过保护目录过滤）。
test('directory read tools enforce the deployed workspace-root allowlist (default = current workspace root)', async (t) => {
  const allowed = realpathSync(mkdtempSync(join(tmpdir(), 'dm-listing-allowlist-')));
  t.after(() => rmSync(allowed, { recursive: true, force: true }));
  const previous = process.env.DM_WORKSPACE_ROOTS;
  t.after(() => {
    if (previous === undefined) delete process.env.DM_WORKSPACE_ROOTS;
    else process.env.DM_WORKSPACE_ROOTS = previous;
  });
  const overview = pluginTools().get('dm_listing_overview');
  assert.ok(overview, 'dm_listing_overview is registered');
  const envelopeOf = (outcome: unknown): { ok: boolean; code?: string } =>
    outcome as { ok: boolean; code?: string };
  const execute = (directory: string): Promise<unknown> =>
    overview.execute({ directory }, { signal: new AbortController().signal });
  // 未配置白名单：默认根（cwd）之外的既有目录仍拒。
  delete process.env.DM_WORKSPACE_ROOTS;
  const denied = envelopeOf(await execute(allowed));
  assert.equal(denied.ok, false);
  assert.match(denied.code ?? '', /PROJECT_DIRECTORY_NOT_ALLOWED/);
  // 未配置白名单：cwd 之内新建的目录落在默认根内，目录级放行（成功回执无 ok 字段，以无 code 为准）。
  const insideCwd = mkdtempSync(join(process.cwd(), 'dm-listing-default-root-'));
  t.after(() => rmSync(insideCwd, { recursive: true, force: true }));
  const defaulted = envelopeOf(await execute(realpathSync(insideCwd)));
  assert.equal(defaulted.code, undefined);
  // 未配置白名单：用户主目录（默认根之外）仍拒。
  const homedirDenied = envelopeOf(await execute(realpathSync(homedir())));
  assert.equal(homedirDenied.ok, false);
  assert.match(homedirDenied.code ?? '', /PROJECT_DIRECTORY_NOT_ALLOWED/);
  // 白名单放行该根：同一调用成功。
  process.env.DM_WORKSPACE_ROOTS = allowed;
  const ok = envelopeOf(await execute(allowed));
  assert.equal(ok.code, undefined);
  // 白名单外目录：拒绝。
  const outside = mkdtempSync(join(tmpdir(), 'dm-listing-allowlist-out-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const rejected = envelopeOf(await execute(outside));
  assert.equal(rejected.ok, false);
  assert.match(rejected.code ?? '', /PROJECT_DIRECTORY_NOT_ALLOWED/);
});

test('an already-aborted exec signal makes a read tool reject with AbortError at the entry', async () => {
  const overview = pluginTools().get('dm_listing_overview');
  assert.ok(overview, 'dm_listing_overview is registered');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(overview.execute({ directory: 'D:\\nowhere' }, { signal: controller.signal }), isAbort);
});

test('host cancellation inside the action surfaces as an AbortError failure, not a CANCELLED envelope', async () => {
  const aborted = new Error('aborted by the host pipeline');
  aborted.name = 'AbortError';
  const capture = pluginTools({ unifiedCaptureSafeAbstract: () => { throw aborted; } }).get('dm_listing_knowledge_capture');
  assert.ok(capture);
  await assert.rejects(
    capture.execute(captureArgs(), { signal: new AbortController().signal }),
    (error: unknown) => {
      assert.ok(isAbort(error), `expected AbortError, got ${String(error)}`);
      assert.match((error as Error).message, /LISTING_OPERATION_CANCELLED/);
      return true;
    },
  );
});

test('an ASK_ABORTED-coded error is also promoted to an AbortError tool failure', async () => {
  const askAborted = Object.assign(new Error('user question aborted'), { code: 'ASK_ABORTED' });
  const capture = pluginTools({ unifiedCaptureSafeAbstract: () => { throw askAborted; } }).get('dm_listing_knowledge_capture');
  assert.ok(capture);
  await assert.rejects(
    capture.execute(captureArgs(), { signal: new AbortController().signal }),
    isAbort,
  );
});

test('known Listing domain errors keep the structured {ok:false, code, detail} envelope', async () => {
  const manual = pluginTools().get('dm_listing_manual_methods');
  assert.ok(manual);
  const result = (await manual.execute(
    { headersJson: '["a", 5]', runId: 'run-test' },
    { signal: new AbortController().signal },
  )) as { ok: boolean; code: string; detail: string };
  assert.equal(result.ok, false);
  assert.equal(result.code, 'HEADERS_INVALID');
  assert.equal(result.detail, 'HEADERS_INVALID');
});

test('unknown errors propagate verbatim with their original identity instead of a bare code', async () => {
  const manual = pluginTools().get('dm_listing_manual_methods');
  assert.ok(manual);
  await assert.rejects(
    manual.execute({ headersJson: '{oops', runId: 'run-test' }, { signal: new AbortController().signal }),
    (error: unknown) => error instanceof SyntaxError,
    'the original SyntaxError must reach the host pipeline unwrapped',
  );
});

// H02-05/REG-06：受管消费必须 runId。省略/空白 runId=结构化拒绝（retrieval=NONE、KNOWLEDGE_RUN_ID_REQUIRED），
// 不回落活库；给出 runId=Run 固定快照（只含 ACTIVE），绑定不可用时返回结构化失败，绝不静默回落活库。
test('REG-06: methods require runId and never fall back to the live store', async () => {
  const live = pluginTools().get('dm_listing_scenario_methods');
  assert.ok(live);
  // 省略 runId：框架层（required）在 execute 之前拒绝，绝不触达活库。
  await assert.rejects(
    live.execute({ topic: 'manual' }, { signal: new AbortController().signal }),
    (error: unknown) => (error as { name?: string }).name === 'ToolArgsError',
  );
  // 空白 runId：参数合同通过，执行期结构化拒绝（retrieval=NONE）。
  const refused = (await live.execute({ topic: 'manual', runId: '   ' }, { signal: new AbortController().signal })) as {
    retrieval: string;
    ok: boolean;
    code: string;
    detail: string;
  };
  assert.equal(refused.retrieval, 'NONE');
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'KNOWLEDGE_RUN_ID_REQUIRED');
  assert.match(refused.detail, /runId/);
  // 参数合同：两个方法工具的 runId 都是必填（框架层在 execute 之前就会拒绝缺参调用）。
  for (const name of ['dm_listing_manual_methods', 'dm_listing_scenario_methods']) {
    const tool = pluginTools().get(name);
    assert.ok(tool, `${name} is registered`);
    const parameters = (tool as unknown as { parameters: { properties: Record<string, unknown>; required: string[] } }).parameters;
    assert.ok(parameters.required.includes('runId'), `${name}.runId must be required`);
  }
  // 活库 search 桩一旦被调用即失败：无 runId 时绝不能触达活库。
  const manual = pluginTools({ search: () => { throw new Error('LIVE_SEARCH_MUST_NOT_BE_CALLED'); } }).get('dm_listing_manual_methods');
  assert.ok(manual);
  const manualRefused = (await manual.execute({ headersJson: '[]', runId: '   ' }, { signal: new AbortController().signal })) as {
    retrieval: string;
    code: string;
    columnHints: unknown;
  };
  assert.equal(manualRefused.retrieval, 'NONE');
  assert.equal(manualRefused.code, 'KNOWLEDGE_RUN_ID_REQUIRED');
  assert.ok(Array.isArray(manualRefused.columnHints), '导航提示照常返回，不因缺 runId 丢失');

  const pinned = pluginTools({
    searchPinnedForRun: () => {
      throw new Error('KNOWLEDGE_RUN_SNAPSHOT_NOT_FOUND');
    },
  }).get('dm_listing_scenario_methods');
  assert.ok(pinned);
  const pinnedPayload = (await pinned.execute(
    { topic: 'manual', runId: 'run-unknown' },
    { signal: new AbortController().signal },
  )) as { retrieval: string; ok: boolean; code: string };
  assert.equal(pinnedPayload.retrieval, 'PINNED_SNAPSHOT');
  assert.equal(pinnedPayload.ok, false);
  assert.match(pinnedPayload.code, /^KNOWLEDGE_[A-Z_]+$/);
});

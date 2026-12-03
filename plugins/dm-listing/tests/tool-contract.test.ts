/** 工具合同（规范 §6.1/§6.2）：取消（AbortError / ASK_ABORTED）经宿主 pipeline 成为工具失败，
 *  已知领域错误保持 {ok:false, code, detail} 结构化回执，未知错误原样上抛保留真实诊断。
 *  ctx 桩只提供注册面；取消分支用注入的 knowledge 桩触发，不触真实知识库与文件系统。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/index.ts';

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
  const events = pluginTools({ events: () => { throw aborted; } }).get('dm_listing_knowledge_events');
  assert.ok(events);
  await assert.rejects(
    events.execute({ knowledgeId: 'k-1' }, { signal: new AbortController().signal }),
    (error: unknown) => {
      assert.ok(isAbort(error), `expected AbortError, got ${String(error)}`);
      assert.match((error as Error).message, /LISTING_OPERATION_CANCELLED/);
      return true;
    },
  );
});

test('an ASK_ABORTED-coded error is also promoted to an AbortError tool failure', async () => {
  const askAborted = Object.assign(new Error('user question aborted'), { code: 'ASK_ABORTED' });
  const events = pluginTools({ events: () => { throw askAborted; } }).get('dm_listing_knowledge_events');
  assert.ok(events);
  await assert.rejects(
    events.execute({ knowledgeId: 'k-1' }, { signal: new AbortController().signal }),
    isAbort,
  );
});

test('known Listing domain errors keep the structured {ok:false, code, detail} envelope', async () => {
  const manual = pluginTools().get('dm_listing_manual_methods');
  assert.ok(manual);
  const result = (await manual.execute(
    { headersJson: '["a", 5]' },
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
    manual.execute({ headersJson: '{oops' }, { signal: new AbortController().signal }),
    (error: unknown) => error instanceof SyntaxError,
    'the original SyntaxError must reach the host pipeline unwrapped',
  );
});

// KT-0i/D-GAP7：检索面必须如实标注。省略 runId=活库（含未验证 CANDIDATE）；给出 runId=Run 固定快照
// （只含 ACTIVE），绑定不可用时返回结构化失败，绝不静默回落活库。
test('KT-0i: methods label the retrieval scope and never fall back to the live store', async () => {
  const live = pluginTools().get('dm_listing_scenario_methods');
  assert.ok(live);
  const livePayload = (await live.execute({ topic: 'manual' }, { signal: new AbortController().signal })) as {
    retrieval: string;
    notice: string;
  };
  assert.equal(livePayload.retrieval, 'LIVE');
  assert.match(livePayload.notice, /CANDIDATE/);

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

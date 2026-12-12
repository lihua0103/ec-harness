/** ORC-08 人工纠正写入口：纠正事实落库并留审计，再发 revision.manual_edited 学习信号。
 *  用临时库的真实服务与 HTTP 宿主；信号用例 spy 包住 store.knowledgeOutboxEnqueue 捕获入队参数，
 *  并把 Run 记录补上知识域，使既有 captureKnowledgeSignal 的封闭事件体路径可达。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type KnowledgeCaptureEvent } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { Principal } from '../src/policy.js';
import type { RunRecord } from '../src/store.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:orc-08-correction', kind: 'operator' };

type Probe = {
  store: {
    db: {
      prepare(sql: string): { all(...params: unknown[]): unknown[] };
    };
    runGet(runId: string): RunRecord | undefined;
    knowledgeOutboxEnqueue(kind: string, eventId: string, payload: unknown, at: string): string;
  };
};

const setup = async (t: any) => {
  const root = await mkdtemp(join(tmpdir(), 'orc08-correction-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'));
  service.registerApp(draft(), operator);
  const run = service.createRun('listing', '1.0.0', { goal: '人工纠正' }, operator);
  const api = await startWorkbenchServer({ service, authenticate: () => operator });
  t.after(async () => {
    await api.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  });
  return { service, api, run, probe: service as unknown as Probe };
};

const post = async (api: RunningWorkbenchApi, path: string, body: unknown) => {
  const response = await fetch(`${api.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const correctionsOf = (probe: Probe, runId: string): Array<Record<string, unknown>> =>
  probe.store.db.prepare('SELECT * FROM run_corrections WHERE run_id=?').all(runId) as Array<Record<string, unknown>>;

test('人工纠正 POST 成功：返回 200 且落库一行', async (t) => {
  const { api, run, probe } = await setup(t);
  const result = await post(api, `/api/runs/${run.runId}/corrections`, { note: '把口径改为 2026 版' });
  assert.equal(result.status, 200);
  assert.equal(result.body.correction.runId, run.runId);
  const rows = correctionsOf(probe, run.runId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].note, '把口径改为 2026 版');
  assert.equal(rows[0].actor, operator.actorId);
});

test('缺 note 返回 400 且不落库', async (t) => {
  const { api, run, probe } = await setup(t);
  const result = await post(api, `/api/runs/${run.runId}/corrections`, {});
  assert.equal(result.status, 400);
  assert.equal(correctionsOf(probe, run.runId).length, 0);
});

test('落库后信号入队：kind 与 eventId 前缀', async (t) => {
  const { api, run, probe } = await setup(t);
  const captured: KnowledgeCaptureEvent[] = [];
  const originalEnqueue = probe.store.knowledgeOutboxEnqueue.bind(probe.store);
  probe.store.knowledgeOutboxEnqueue = (kind, eventId, payload, at) => {
    captured.push(payload as KnowledgeCaptureEvent);
    return originalEnqueue(kind, eventId, payload, at);
  };
  const originalRunGet = probe.store.runGet.bind(probe.store);
  probe.store.runGet = (runId) => {
    const record = originalRunGet(runId);
    return record === undefined
      ? undefined
      : { ...record, knowledge: { pluginId: 'kn-orc08' }, workspace: { projectId: 'proj-orc08' } } as unknown as RunRecord;
  };
  const result = await post(api, `/api/runs/${run.runId}/corrections`, { note: '人工修正口径' });
  assert.equal(result.status, 200);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].kind, 'revision.manual_edited');
  assert.ok(captured[0].eventId.startsWith(`revision:${run.runId}:correction:`), captured[0].eventId);
});

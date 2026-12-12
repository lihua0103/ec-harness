/** 批次 3 KNW-13：Run 级使用账带「场景/EDC 族/用途」三维度。
 *  - 终态入队：场景取 Run 冻结的场景事实、用途标运行终态；EDC 族无可信观测就不写键（不补默认值）；
 *  - 重放：队列里的 scope 原样透传给知识通道（含 EDC 族），旧消息（无 scope）不伪造维度。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor } from '../src/service.js';
import type { PlatformStore } from '../src/store.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';

const idleExecutor: RunExecutor = {
  kind: 'recording-knw13',
  async dispatch(input) {
    return { launchId: input.launchId ?? 'launch', fencingToken: input.fencingToken ?? 1 };
  },
  async cancel() {
    return true;
  },
};

const probe = (service: PlatformControlService) => service as unknown as { store: PlatformStore };
const pushOf = (service: PlatformControlService) =>
  (service as unknown as { pushKnowledgeUsage(record: unknown): void }).pushKnowledgeUsage.bind(service);

const recordOf = (scenarioId: string | null) => ({
  runId: 'run-knw13',
  snapshot: { state: 'FAILED' },
  scenario: { id: scenarioId, formation: 'single-direct', match: scenarioId === null ? 'default' : 'declared' },
  knowledge: {
    snapshotDigest: 'a'.repeat(64),
    total: 1,
    pluginId: 'kn-p',
    boundAt: '2026-12-12T00:00:00.000Z',
    records: [{ knowledgeId: 'knw-1', revision: 2, contentDigest: 'b'.repeat(64) }],
  },
});

const payloadOf = (service: PlatformControlService) => {
  const [claimed] = probe(service).store.knowledgeUsageClaim(new Date(Date.now() + 1_000).toISOString(), 32, 60_000);
  assert.ok(claimed !== undefined);
  return JSON.parse(claimed!.payload) as {
    runId: string;
    usages: Array<{ knowledgeId: string; revision: number; outcome: string }>;
    scope?: { scenarioId?: string; edcFamily?: string; purpose?: string };
  };
};

const withService = async (action: (service: PlatformControlService) => void | Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), 'b3-knw13-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), idleExecutor, undefined, {
    requireArtifacts: false,
  });
  // 有知识通道才入队使用账（通道缺省时控制面跳过），这里给一个不落账的替身。
  service.setKnowledgeAccess({
    async recordRunUsage(input: { usages: unknown[] }) {
      return { recorded: input.usages.length };
    },
  } as unknown as KnowledgeAccess);
  try {
    await action(service);
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
};

test('KNW-13：终态入队带场景与用途，EDC 族缺观测不写键', async () => {
  await withService((service) => {
    pushOf(service)(recordOf('scn.knw13'));
    const payload = payloadOf(service);
    assert.equal(payload.runId, 'run-knw13');
    assert.deepEqual(payload.usages, [{ knowledgeId: 'knw-1', revision: 2, outcome: 'FAILED' }]);
    assert.deepEqual(payload.scope, { scenarioId: 'scn.knw13', purpose: 'RUN_FINAL_OUTCOME' });
    assert.equal(payload.scope !== undefined && 'edcFamily' in payload.scope, false, 'EDC 族不补值');
  });
});

test('KNW-13：Run 没有场景事实时只标用途，不虚构场景', async () => {
  await withService((service) => {
    pushOf(service)(recordOf(null));
    const payload = payloadOf(service);
    assert.deepEqual(payload.scope, { purpose: 'RUN_FINAL_OUTCOME' });
  });
});

test('KNW-13：重放把队列里的三维度原样透传，旧消息不伪造维度', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b3-knw13-replay-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), idleExecutor, undefined, {
    requireArtifacts: false,
  });
  const pushed: Array<{
    runId: string;
    usages: Array<{ knowledgeId: string; revision: number; outcome: string }>;
    scope?: { scenarioId?: string; edcFamily?: string; purpose?: string };
  }> = [];
  service.setKnowledgeAccess({
    async recordRunUsage(input: (typeof pushed)[number]) {
      pushed.push(input);
      return { recorded: input.usages.length };
    },
  } as unknown as KnowledgeAccess);
  try {
    const at = '2026-12-12T00:00:00.000Z';
    const usages = [{ knowledgeId: 'knw-1', revision: 2, outcome: 'SUCCEEDED' as const }];
    probe(service).store.knowledgeUsageEnqueue({
      messageId: 'ku-scoped',
      runId: 'run-scoped',
      payload: { runId: 'run-scoped', usages, scope: { scenarioId: 'scn-1', edcFamily: 'Rave', purpose: 'RUN_FINAL_OUTCOME' } },
      at,
    });
    probe(service).store.knowledgeUsageEnqueue({
      messageId: 'ku-legacy',
      runId: 'run-legacy',
      payload: { runId: 'run-legacy', usages },
      at,
    });
    const replayed = await service.replayKnowledgeUsage(at);
    assert.equal(replayed.done, 2);
    const scoped = pushed.find((item) => item.runId === 'run-scoped');
    assert.deepEqual(scoped?.scope, { scenarioId: 'scn-1', edcFamily: 'Rave', purpose: 'RUN_FINAL_OUTCOME' });
    const legacy = pushed.find((item) => item.runId === 'run-legacy');
    assert.ok(legacy !== undefined);
    assert.equal('scope' in legacy!, false, '旧消息不补维度键');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

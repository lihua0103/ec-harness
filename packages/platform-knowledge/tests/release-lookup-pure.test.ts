// release.get 单读（access 合同）：KnowledgeAccess 两适配器（进程内/HTTP）的 getRelease——
// 租户掩蔽（跨租户与不存在同形 undefined）、HTTP 复用 /releases/list 既有内部 RPC 按 releaseId
// 互斥分流（混合即拒）、空结果以 null 传输、旧服务按列表形状应答时拒按单条采信；原列表行为不变。
// 全部为合成数据：插件、知识、租户均为编造；服务用最小假件模拟（不建库），HTTP 走本进程环回，
// 不连 PG 或外部。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  HttpKnowledgeAccess,
  InProcessKnowledgeAccess,
  KnowledgeService,
  createKnowledgeServiceServer,
  headerIdentityAuthenticator,
} from '../src/index.ts';
import type { KnowledgePrincipal } from '../src/identity-scope.ts';
import type { KnowledgeReleaseRecord } from '../src/learning.ts';

const MANAGER: KnowledgePrincipal = { actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu' };
const STRANGER: KnowledgePrincipal = { actorId: 'release:outsider', kind: 'operator', orgId: 'other', region: 'us' };
const UNKNOWN_RELEASE_ID = '00000000-0000-4000-8000-000000000000';

const releaseRecord = (overrides: Partial<KnowledgeReleaseRecord> = {}): KnowledgeReleaseRecord => ({
  releaseId: 'r-lookup-1',
  pluginId: 'demo',
  orgId: 'acme',
  region: 'eu',
  audience: 'org:acme',
  entries: [{ knowledgeId: 'release-lookup.k1', revision: 1, contentDigest: 'a'.repeat(64), form: 'method' }],
  manifestDigest: 'b'.repeat(64),
  approver: 'release:manager',
  state: 'CURRENT',
  stage: 'STAGED',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});
const RECORD = releaseRecord();

/** 最小服务假件：只实现单读/清单两个成员，租户掩蔽口径与 releaseModule.getRelease 一致。 */
class FakeReleaseService {
  readonly calls: Array<{ method: string; principal: KnowledgePrincipal; releaseId?: string; input?: unknown }> = [];
  getRelease(principal: KnowledgePrincipal, releaseId: string): KnowledgeReleaseRecord | undefined {
    this.calls.push({ method: 'getRelease', principal, releaseId });
    if (!RELEASES.some((item) => item.releaseId === releaseId)) return undefined;
    const hit = RELEASES.find((item) => item.releaseId === releaseId)!;
    if (hit.orgId !== (principal.orgId ?? '') || hit.region !== (principal.region ?? '')) return undefined;
    return hit;
  }
  releasesList(principal: KnowledgePrincipal, input: { pluginId: string; state?: string; limit?: number }): KnowledgeReleaseRecord[] {
    this.calls.push({ method: 'releasesList', principal, input });
    return RELEASES.filter((item) =>
      item.pluginId === input.pluginId && item.orgId === (principal.orgId ?? '') && item.region === (principal.region ?? ''));
  }
}
const RELEASES: KnowledgeReleaseRecord[] = [
  RECORD,
  releaseRecord({ releaseId: 'r-lookup-2', pluginId: 'demo' }),
];

test('InProcessKnowledgeAccess.getRelease：本租户可读；跨租户与不存在同形 undefined（掩蔽）', async () => {
  const service = new FakeReleaseService();
  const access = new InProcessKnowledgeAccess(service as unknown as KnowledgeService);
  const release = await access.getRelease(MANAGER, RECORD.releaseId);
  assert.deepEqual(release, RECORD);
  assert.equal(await access.getRelease(MANAGER, UNKNOWN_RELEASE_ID), undefined);
  assert.equal(await access.getRelease(STRANGER, RECORD.releaseId), undefined, '跨租户按不存在掩蔽');
  assert.deepEqual(
    service.calls.map((call) => call.method),
    ['getRelease', 'getRelease', 'getRelease'],
    '单读直调 service.getRelease，不走清单',
  );
  // 原列表行为不变：同租户清单可读，异租户清单为空。
  assert.deepEqual(await access.releasesList(MANAGER, { pluginId: 'demo' }), RELEASES);
  assert.deepEqual(await access.releasesList(STRANGER, { pluginId: 'demo' }), []);
});

test('HttpKnowledgeAccess.getRelease：复用 /releases/list 单读分流；null→undefined；混合即拒；列表行为不变', async () => {
  const service = new FakeReleaseService();
  const server = createKnowledgeServiceServer({
    service: service as unknown as KnowledgeService,
    authenticator: headerIdentityAuthenticator({ token: 'secret-token' }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  try {
    const access = new HttpKnowledgeAccess(`http://127.0.0.1:${port}`, { token: 'secret-token' });
    const release = await access.getRelease(MANAGER, RECORD.releaseId);
    assert.deepEqual(release, RECORD);
    assert.equal(service.calls[0]?.method, 'getRelease', '复用同一 RPC 时按 releaseId 分流到单读');
    assert.equal(service.calls[0]?.principal?.actorId, 'release:manager', '主体来自转发头');
    assert.equal(await access.getRelease(MANAGER, UNKNOWN_RELEASE_ID), undefined, '空以 null 传输、归还 undefined');
    assert.equal(await access.getRelease(STRANGER, RECORD.releaseId), undefined, '跨租户按不存在掩蔽');
    // 混合入参（releaseId 与列表参数并存）服务端按 RELEASE_LOOKUP_INPUT_MIXED 拒绝（400），不进服务。
    const mixed = await fetch(`http://127.0.0.1:${port}/releases/list`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer secret-token',
        'x-dsh-subject': 'release:manager',
        'x-dsh-kind': 'operator',
        'x-dsh-org': 'acme',
        'x-dsh-region': 'eu',
      },
      body: JSON.stringify({ releaseId: RECORD.releaseId, pluginId: 'demo' }),
    });
    assert.equal(mixed.status, 400);
    assert.equal(((await mixed.json()) as { error?: string }).error, 'RELEASE_LOOKUP_INPUT_MIXED');
    // 同一 RPC 不带 releaseId 仍按既有清单应答（原列表行为不变）。
    const list = await access.releasesList(MANAGER, { pluginId: 'demo' });
    assert.deepEqual(list, RELEASES);
    assert.equal(service.calls.at(-1)?.method, 'releasesList');
    const after = { releaseId: RECORD.releaseId, createdAt: RECORD.createdAt };
    await access.releasesList(MANAGER, { pluginId: 'demo', state: 'WITHDRAWN', limit: 100, after });
    assert.deepEqual(service.calls.at(-1)?.input, { pluginId: 'demo', state: 'WITHDRAWN', limit: 100, after });
  } finally {
    server.close();
  }
});

test('HttpKnowledgeAccess.getRelease：旧服务按列表形状应答时拒按单条采信', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ok: true, result: [RECORD] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  try {
    const access = new HttpKnowledgeAccess('http://127.0.0.1:9', { token: 't' });
    await assert.rejects(() => access.getRelease(MANAGER, RECORD.releaseId), /RELEASE_LOOKUP_LIST_UNEXPECTED/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

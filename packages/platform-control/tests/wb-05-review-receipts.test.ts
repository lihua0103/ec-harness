/** U-05 审核面回执路由（控制面）：GET /api/knowledge/review/receipts 与
 *  GET /api/knowledge/review/receipts/export。
 *  覆盖：回执 JSON 200、CSV 附件 200 + 表头、缺 candidateId 400、service 主体 403。
 *  全部合成数据/临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import { InProcessKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import { KnowledgeService, createApprovedAbstractionChecker } from '@ec-clinical/platform-knowledge';
import type { Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'user:reviewer', kind: 'operator', orgId: 'acme', region: 'eu' };
const serviceActor: Principal = { actorId: 'service:worker', kind: 'service' };

const base = {
  applicability: ['Synthetic identity-function values'],
  method: 'Return the synthetic input unchanged',
  validationStrategy: 'claim-a',
  limitations: ['No assertion about real-world records'],
  syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
  version: '1.0.0',
};
const checker = createApprovedAbstractionChecker([{ abstraction: base, topics: ['synthetic.review'] }]);
const seed = (knowledgeId: string) => ({
  knowledgeId,
  topics: ['synthetic.review'],
  cardMeta: null,
  abstraction: structuredClone(base),
});

interface Ctx {
  root: string;
  service: PlatformControlService;
  knowledge: KnowledgeService;
  api: RunningWorkbenchApi;
}

const setup = async (authenticate: (req: unknown) => Principal = () => operator): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-review-receipts-'));
  const knowledge = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: checker });
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  service.setKnowledgeAccess(new InProcessKnowledgeAccess(knowledge));
  const api = await startWorkbenchServer({ service, authenticate });
  return { root, service, knowledge, api };
};

const teardown = async (ctx: Ctx) => {
  await ctx.api.close();
  ctx.service.close();
  ctx.knowledge.close();
  await rm(ctx.root, { recursive: true, force: true });
};

test('U-05 回执路由：JSON 200、CSV 附件表头、缺 candidateId 400', async () => {
  const ctx = await setup();
  try {
    const captured = ctx.knowledge.capture({ pluginId: 'demo', orgId: 'acme', region: 'eu' }, seed('k-ctrl-u05-receipts'));
    const read = await fetch(`${ctx.api.url}/api/knowledge/review/receipts?candidateId=${captured.knowledgeId}`);
    assert.equal(read.status, 200);
    assert.deepEqual(await read.json(), { receipts: [], acceptedEvents: [] });

    const csv = await fetch(`${ctx.api.url}/api/knowledge/review/receipts/export?candidateId=${captured.knowledgeId}`);
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type') ?? '', /text\/csv/);
    assert.equal((await csv.text()).split('\n')[0], 'candidateId,revision,acceptedBy,receiptDigest,at');

    for (const path of ['/api/knowledge/review/receipts', '/api/knowledge/review/receipts/export']) {
      const missing = await fetch(`${ctx.api.url}${path}`);
      assert.equal(missing.status, 400);
      assert.equal(((await missing.json()) as { code: string }).code, 'REQUEST_JSON_INVALID');
    }
  } finally {
    await teardown(ctx);
  }
});

test('U-05 回执路由：service 主体不可达（403，鉴权同审核面 candidates）', async () => {
  const ctx = await setup(() => serviceActor);
  try {
    const read = await fetch(`${ctx.api.url}/api/knowledge/review/receipts?candidateId=k-ctrl-u05-denied`);
    assert.equal(read.status, 403);
    const csv = await fetch(`${ctx.api.url}/api/knowledge/review/receipts/export?candidateId=k-ctrl-u05-denied`);
    assert.equal(csv.status, 403);
  } finally {
    await teardown(ctx);
  }
});

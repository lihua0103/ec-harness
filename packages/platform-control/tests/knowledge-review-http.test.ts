/** H03-04 审核面 HTTP 路由（控制面）：GET /api/knowledge/review/candidates 与
 *  POST /api/knowledge/review/candidates/accept。
 *  覆盖：路由存在（此前 404——工作台审核页调用直接失败）、仅 operator 可达（service 主体 403）、
 *  无证据验收 400 KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED、真实候选经控制面清单可见。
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
  const root = await mkdtemp(join(tmpdir(), 'platform-review-http-'));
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

test('H03-04 审核面路由：候选清单 200（此前 404）+ 无证据验收 400 + service 主体 403', async () => {
  const ctx = await setup();
  try {
    const url = ctx.api.url;
    const captured = ctx.knowledge.capture({ pluginId: 'demo', orgId: 'acme', region: 'eu' }, seed('k-ctrl-review-1'));
    const list = await fetch(`${url}/api/knowledge/review/candidates`);
    assert.equal(list.status, 200, '审核面候选路由必须存在（此前 404）');
    const body = (await list.json()) as { items: Array<{ candidateId: string; revision: number; lifecycle: string }> };
    const row = body.items.find((item) => item.candidateId === 'k-ctrl-review-1');
    assert.ok(row, '真实候选必须经控制面清单可见');
    assert.equal(row.revision, captured.revision);
    assert.equal(row.lifecycle, 'CANDIDATE');
    // 无证据验收：400 + 明确错误码（审核面不是自批入口）。
    const accept = await fetch(`${url}/api/knowledge/review/candidates/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ candidateId: 'k-ctrl-review-1', expectedRevision: captured.revision }),
    });
    assert.equal(accept.status, 400);
    assert.equal(((await accept.json()) as { code: string }).code, 'KNOWLEDGE_REVIEW_EVIDENCE_REQUIRED');
  } finally {
    await teardown(ctx);
  }
});

test('H03-04 审核面路由：service 主体不可达（403，仅 operator）', async () => {
  const ctx = await setup(() => serviceActor);
  try {
    const list = await fetch(`${ctx.api.url}/api/knowledge/review/candidates`);
    assert.equal(list.status, 403, 'service 主体不得读审核面候选');
    const accept = await fetch(`${ctx.api.url}/api/knowledge/review/candidates/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ candidateId: 'k-ctrl-review-2', expectedRevision: 1 }),
    });
    assert.equal(accept.status, 403, 'service 主体不得执行验收命令');
  } finally {
    await teardown(ctx);
  }
});
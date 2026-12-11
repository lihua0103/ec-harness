/** 控制面 HTTP 接线两组用例：
 *  A. 带字符串 code 的非控制面错误按统一映射表给出状态码与正文 code（不折成 500）。
 *  B. 验证镜头读取代理 POST /api/knowledge/lens/read（operator 专用；未装配 503；service 主体 403）。
 *  全部合成数据/临时目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService } from '../src/service.js';
import { startWorkbenchServer, type RunningWorkbenchApi } from '../src/http.js';
import type { KnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { Principal } from '../src/policy.js';

const operator: Principal = { actorId: 'session:typed-errors', kind: 'operator' };
const serviceActor: Principal = { actorId: 'service:worker', kind: 'service' };

/** 用只抛带码错误的替身服务建服务端；路由只读，不需要真实存储。 */
const typedErrorServer = async (code: string): Promise<RunningWorkbenchApi> =>
  startWorkbenchServer({
    service: {
      getWork() {
        throw Object.assign(new Error('synthetic'), { code });
      },
    } as unknown as PlatformControlService,
    authenticate: () => operator,
  });

const call = async (api: RunningWorkbenchApi, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${api.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

/** 例外表两条 + 后缀规则两条；期望值逐条按 http-error-status.ts 的表核对后写死。 */
const TYPED_CASES: ReadonlyArray<readonly [string, number]> = [
  ['DECISION_ACTOR_NOT_ROUTED', 403], // 例外表：403
  ['BUDGET_EXHAUSTED', 429], // 例外表：429
  ['TOOL_NOT_GRANTED', 403], // 后缀规则：_NOT_GRANTED$ → 403
  ['WORKSPACE_MISSING', 400], // 后缀规则：_MISSING$ → 400
];

test('A. 带码错误的 HTTP 状态码与正文 code 一致（例外表 + 后缀规则）', async () => {
  for (const [code, expected] of TYPED_CASES) {
    const api = await typedErrorServer(code);
    try {
      const response = await call(api, 'GET', '/api/works/w1');
      assert.equal(response.status, expected, `${code} 应映射为 ${expected}`);
      assert.equal(response.body.code, code, '正文 code 必须与错误码一致');
      assert.equal(response.body.ok, false);
    } finally {
      await api.close();
    }
  }
});

const lensResult = {
  finding: { verdict: 'PASS', notes: ['synthetic'] },
  evidence: { knowledgeId: 'k1', revision: 1, operation: 'VALIDATION_LENS_READ' },
};

interface Ctx {
  root: string;
  service: PlatformControlService;
  api: RunningWorkbenchApi;
}

const setup = async (authenticate: () => Principal = () => operator, withAccess = true): Promise<Ctx> => {
  const root = await mkdtemp(join(tmpdir(), 'platform-lens-http-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null, undefined, { requireArtifacts: false });
  if (withAccess) {
    const stub = {
      readCandidate: (_principal: unknown, input: { knowledgeId: string; revision?: number }) =>
        Promise.resolve({ ...lensResult, input }),
    } as unknown as KnowledgeAccess;
    service.setKnowledgeAccess(stub);
  }
  const api = await startWorkbenchServer({ service, authenticate });
  return { root, service, api };
};

const teardown = async (ctx: Ctx) => {
  await ctx.api.close();
  ctx.service.close();
  await rm(ctx.root, { recursive: true, force: true });
};

test('B1. 镜头读取代理：200 且响应体等于访问面返回值', async () => {
  const ctx = await setup();
  try {
    const response = await call(ctx.api, 'POST', '/api/knowledge/lens/read', { knowledgeId: 'k1' });
    assert.equal(response.status, 200);
    assert.equal(response.body.finding.verdict, lensResult.finding.verdict);
    assert.equal(response.body.evidence.operation, lensResult.evidence.operation);
    assert.equal(response.body.input.knowledgeId, 'k1');
    assert.equal(response.body.input.revision, undefined);
  } finally {
    await teardown(ctx);
  }
});

test('B2. 镜头读取代理：未装配访问面 503 KNOWLEDGE_SERVICE_UNAVAILABLE', async () => {
  const ctx = await setup(() => operator, false);
  try {
    const response = await call(ctx.api, 'POST', '/api/knowledge/lens/read', { knowledgeId: 'k1' });
    assert.equal(response.status, 503);
    assert.equal(response.body.code, 'KNOWLEDGE_SERVICE_UNAVAILABLE');
  } finally {
    await teardown(ctx);
  }
});

test('B3. 镜头读取代理：service 主体不可达（403）', async () => {
  const ctx = await setup(() => serviceActor);
  try {
    const response = await call(ctx.api, 'POST', '/api/knowledge/lens/read', { knowledgeId: 'k1' });
    assert.equal(response.status, 403);
  } finally {
    await teardown(ctx);
  }
});

/** 知识沉淀编排器（knowledge.curate）经真实 HTTP 知识面的租户坐标回归。
 *
 *  既有 curation 测试全部走进程内访问面（InProcessKnowledgeAccess 忽略主体），盖不住部署态：
 *  知识 HTTP 面装了 authorizeLearningProject 后按 [actorId, orgId, region, pluginId, projectId]
 *  逐项 identifier 校验，主体缺 org/region 或 scope 缺 projectId 一律 LEARNING_PROJECT_FORBIDDEN。
 *  本文件在测试内临时端口启动真实知识 HTTP 面（headerIdentityAuthenticator + authorizeLearningProject），
 *  控制面知识访问客户端用真实 HttpKnowledgeAccess 指向该端口（不依赖 3098/4310）：
 *  - scope 带 pluginId/orgId/region/projectId：主体携带租户坐标（x-dsh-org / x-dsh-region 转发头），
 *    授权放行 → 一拍 poll 领取 PENDING 个案并经受管派发建 Run；
 *  - scope 缺 projectId（与部署配置缺口同形）：该拍 poll_failed 且 error 为
 *    LEARNING_PROJECT_FORBIDDEN（fail-closed，属预期），授权回调不得被调用。
 *  全部合成夹具。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlatformControlService, type RunExecutor, type RunLaunch } from '../src/service.js';
import { configureControlService, currentKnowledgeCurationJob } from '../src/bootstrap.js';
import {
  KnowledgeService, createKnowledgeServiceServer, headerIdentityAuthenticator,
  type KnowledgeAuthenticator,
} from '@ec-clinical/platform-knowledge';
import { HttpKnowledgeAccess } from '@ec-clinical/platform-knowledge/access';
import type { Principal } from '../src/policy.js';
import { draft, provider } from './helpers.js';

const ORG = 'org-a';
const REGION = 'test';
const PLUGIN = 'dm-dvp';
const PROJECT = 'proj-1';
/** 开发态通道 token（合成夹具值，只用于本测试的临时端口）。 */
const CHANNEL_TOKEN = 'kn-curation-http-channel-token';
const CURATION_APP = 'ec.platform.knowledge-curation';
const actor: Principal = { actorId: 'session:kn-curation-http', kind: 'operator' };

/** curation 专用应用合同夹具：plan capabilities 声明 ec-platform-knowledge 能力（与 dispatch 回归同一形状）。 */
const curationDraft = () => {
  const base = draft(CURATION_APP);
  return {
    ...base,
    requiredCapabilities: [{ capabilityId: 'ec-platform-knowledge', version: '1.0.0' }],
    providers: [{ ...provider('ec-platform-knowledge', '1.0.0'), pluginId: 'ec-platform-knowledge' }],
  };
};

class InstantExecutor implements RunExecutor {
  readonly kind = 'instant';
  readonly launches: string[] = [];
  async dispatch(input: { launchId?: string; fencingToken?: number }): Promise<RunLaunch> {
    this.launches.push(input.launchId ?? '');
    return {
      launchId: input.launchId ?? 'launch-instant',
      fencingToken: input.fencingToken ?? 1,
      process: { pid: process.pid, identity: 'test-instance', mode: 'in-process' },
    };
  }
  async cancel(): Promise<boolean> {
    return true;
  }
}

interface Face {
  url: string;
  /** authorizeLearningProject 收到的授权请求（主体 + 目标逐项），由服务端逐次记录。 */
  seen: Array<Record<string, unknown>>;
  /** 每次普通路由认证时看到的转发头（x-dsh-subject / x-dsh-org / x-dsh-region / x-dsh-kind）。 */
  headers: Array<Record<string, string | undefined>>;
  close: () => Promise<void>;
}

/** 真实知识 HTTP 面（临时端口）：真实 service + header 通道认证 + 项目授权回调。 */
const startKnowledgeFace = (knowledge: KnowledgeService): Promise<Face> => new Promise((resolve, reject) => {
  const seen: Array<Record<string, unknown>> = [];
  const headers: Array<Record<string, string | undefined>> = [];
  const channelIdentity = headerIdentityAuthenticator({ token: CHANNEL_TOKEN });
  const authenticator: KnowledgeAuthenticator = (request) => {
    const header = (name: string): string | undefined => {
      const value = request.headers[name];
      return typeof value === 'string' && value ? value : undefined;
    };
    headers.push({
      subject: header('x-dsh-subject'), org: header('x-dsh-org'),
      region: header('x-dsh-region'), kind: header('x-dsh-kind'),
    });
    return channelIdentity(request);
  };
  const server = createKnowledgeServiceServer({
    service: knowledge,
    authenticator,
    authorizeLearningProject: (request) => {
      seen.push({ ...request });
      return request.pluginId === PLUGIN && request.projectId === PROJECT
        && request.orgId === ORG && request.region === REGION;
    },
  });
  server.once('error', reject);
  server.listen(0, '127.0.0.1');
  once(server, 'listening').then(() => {
    const address = server.address();
    if (!address || typeof address === 'string') {
      reject(new Error('knowledge face fixture: unexpected address'));
      return;
    }
    resolve({
      url: `http://127.0.0.1:${address.port}`,
      seen, headers,
      close: async () => {
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
        knowledge.close();
      },
    });
  }, reject);
});

interface Env {
  root: string;
  service: PlatformControlService;
  knowledge: KnowledgeService;
  face: Face;
}

const openPendingCase = (knowledge: KnowledgeService, eventId: string): string => {
  const opened = knowledge.learningCaseOpen(
    { pluginId: PLUGIN, orgId: ORG, region: REGION, projectId: PROJECT },
    {
      sourceEvent: { eventId, contributor: 'tester', projectionVersion: '1', kind: 'run.failed', runId: `run-src-${eventId}` },
      hypothesisKey: 'PENDING_ANALYSIS',
    },
  );
  return opened.case.caseId;
};

/** 装配 + 配置 curation：scope 由用例给出（正向带 projectId，反向缺 projectId）。 */
const setup = async (scope: Record<string, unknown>): Promise<Env> => {
  const root = await mkdtemp(join(tmpdir(), 'kn-curation-http-'));
  const knowledge = new KnowledgeService(join(root, 'knowledge.sqlite'));
  const face = await startKnowledgeFace(knowledge);
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  const executor = new InstantExecutor();
  service.registerExecutor('b'.repeat(64), executor);
  const record = service.registerApp(curationDraft(), actor);
  assert.equal(record.state, 'ACTIVE');
  service.setDefaultRelease(CURATION_APP, '1.0.0', { expectedRevision: null }, actor);
  // 控制面知识访问客户端：真实 HTTP 访问实现指向测试内临时端口（非进程内通道）。
  service.setKnowledgeAccess(new HttpKnowledgeAccess(face.url, { token: CHANNEL_TOKEN }));
  configureControlService(service, {
    worker: {
      profile: 'test/profile', dshHome: root, workspace: root,
      runtimeBundleDigest: 'b'.repeat(64), osDomainPolicy: 'development-double' as const,
    },
    scheduler: { enabled: true, intervalMs: 3_600_000 },
    knowledgeScope: { mode: 'enterprise' as const, orgId: ORG, region: REGION },
    knowledgeCuration: {
      enabled: true,
      scopes: [scope],
      runner: {
        appId: CURATION_APP,
        appVersion: '1.0.0',
        principal: { actorId: 'service:knowledge-curation', kind: 'operator', role: 'employee' },
      },
    },
  } as never);
  return { root, service, knowledge, face };
};

const teardown = async (env: Env): Promise<void> => {
  env.service.close();
  await env.face.close();
  await rm(env.root, { recursive: true, force: true });
};

test('scope 带租户坐标与 projectId：主体转发头随坐标上行，真实 HTTP 面放行并领取 PENDING 个案', async () => {
  const env = await setup({ pluginId: PLUGIN, orgId: ORG, region: REGION, projectId: PROJECT });
  try {
    const caseId = openPendingCase(env.knowledge, 'ev-http-ok');
    assert.ok(caseId.length > 0);
    const job = currentKnowledgeCurationJob(env.service);
    assert.ok(job, 'preflight-passed configuration must assemble the curation job');
    const polled = await job.poll();
    assert.equal(polled.scanned, 1, 'the pending case must be scanned over the real HTTP face');
    assert.ok(polled.dispatched >= 1, 'poll must dispatch the scanned case via the managed adapter');
    assert.ok(env.face.seen.length >= 1, 'authorizeLearningProject must be consulted for the learning read');
    for (const request of env.face.seen) {
      assert.equal(request.path, '/learning/cases/list');
      assert.equal(request.actorId, 'service:platform-control');
      assert.equal(request.kind, 'service');
      assert.equal(request.pluginId, PLUGIN);
      assert.equal(request.projectId, PROJECT);
      assert.equal(request.orgId, ORG, 'tenant org must reach the authorizer via the forwarded principal');
      assert.equal(request.region, REGION, 'tenant region must reach the authorizer via the forwarded principal');
    }
    const forwarded = env.face.headers.at(-1);
    assert.equal(forwarded?.subject, 'service:platform-control');
    assert.equal(forwarded?.kind, 'service');
    assert.equal(forwarded?.org, ORG, 'client must forward x-dsh-org derived from the scope');
    assert.equal(forwarded?.region, REGION, 'client must forward x-dsh-region derived from the scope');
    assert.equal(env.service.listRuns(CURATION_APP, 0, 10, actor).items.length, 1);
    assert.equal(job.stats().poll_failed, undefined, 'no poll failure may be recorded on the happy path');
  } finally {
    await teardown(env);
  }
});

test('scope 缺 projectId（部署配置缺口同形）：该拍 poll_failed 且 error 为 LEARNING_PROJECT_FORBIDDEN', async () => {
  const env = await setup({ pluginId: PLUGIN, orgId: ORG, region: REGION });
  try {
    openPendingCase(env.knowledge, 'ev-http-denied');
    const job = currentKnowledgeCurationJob(env.service);
    assert.ok(job);
    const logs: string[] = [];
    const stream = process.stderr as unknown as { write: (chunk: string | Uint8Array) => boolean };
    const original = stream.write.bind(process.stderr);
    stream.write = (chunk) => {
      logs.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    };
    let polled: { scanned: number; dispatched: number };
    try {
      polled = await job.poll();
    } finally {
      stream.write = original;
    }
    assert.equal(polled.scanned, 0, 'a denied scope must not scan any case');
    assert.equal(polled.dispatched, 0, 'a denied scope must not dispatch anything');
    assert.equal(job.stats().poll_failed, 1, 'the denied poll tick must be counted as poll_failed');
    assert.equal(env.face.seen.length, 0, 'missing projectId must be rejected before the authorizer is consulted');
    assert.equal(env.service.listRuns(CURATION_APP, 0, 10, actor).items.length, 0);
    const failures = logs
      .map((line) => {
        try {
          return JSON.parse(line) as { event?: string; error?: string };
        } catch {
          return undefined;
        }
      })
      .filter((entry): entry is { event: string; error: string } =>
        entry?.event === 'knowledge_curation.poll_failed' && typeof entry.error === 'string');
    assert.ok(failures.length >= 1, 'the failed tick must be logged as knowledge_curation.poll_failed');
    assert.equal(failures.at(-1)?.error, 'LEARNING_PROJECT_FORBIDDEN');
  } finally {
    await teardown(env);
  }
});

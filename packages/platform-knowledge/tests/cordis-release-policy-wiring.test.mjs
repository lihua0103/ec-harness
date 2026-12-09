/** H04-01 生产装配（QA P0-5 复核）：发布策略必须能从部署配置进入服务。
 *
 *  此前 `cordis.ts` 的 Config 白名单拒绝 `releasePolicy`/`enforceReleasePolicy`，
 *  导致缩减保护与 A4/A5 授权在生产部署中不可达——单测绿、生产不生效。
 *  本测试固化三处：Config 类型、白名单放行、生产构造传递。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { apply } from '../src/cordis.ts';

/** 最小 cordis Context 替身：只满足 apply() 用到的面。 */
const makeContext = () => {
  const provided = {};
  const effects = [];
  const tools = [];
  return {
    provided,
    effects,
    tools,
    ctx: {
      get: (name) => (name === 'clinicalKnowledgeSafetyChecker' ? undefined : undefined),
      provide: (name, value) => { provided[name] = value; },
      effect: (fn) => { effects.push(fn); fn(); },
      tools: { register: (tool) => tools.push(tool) },
    },
  };
};

const validPolicy = {
  policyVersion: '2026.12.1',
  allowAudienceRelease: true,
  allowDefaultPromote: false,
  maxShrinkEntries: 2,
  approvedBy: 'org:release-board',
};

test('H04-01 装配：releasePolicy + enforceReleasePolicy 被接受并传入服务', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-cordis-policy-'));
  try {
    const { ctx, provided } = makeContext();
    apply(ctx, {
      storePath: join(root, 'knowledge.sqlite'),
      scopes: [{ pluginId: 'demo', orgId: 'acme', region: 'eu', allProjects: true }],
      releasePolicy: validPolicy,
      enforceReleasePolicy: true,
    });
    const service = provided.clinicalKnowledge;
    assert.ok(service, '服务必须被注册');
    service.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('H04-01 装配：非法 releasePolicy 形状在启动时拒绝（不静默不生效）', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-cordis-policy-bad-'));
  try {
    const cases = [
      [{ policyVersion: '', approvedBy: 'x', allowAudienceRelease: true, allowDefaultPromote: false }, /releasePolicy\.policyVersion/],
      [{ policyVersion: 'v1', approvedBy: '', allowAudienceRelease: true, allowDefaultPromote: false }, /releasePolicy\.approvedBy/],
      [{ policyVersion: 'v1', approvedBy: 'x', allowAudienceRelease: 'yes', allowDefaultPromote: false }, /releasePolicy\.allowAudienceRelease/],
      [{ policyVersion: 'v1', approvedBy: 'x', allowAudienceRelease: true, allowDefaultPromote: false, maxShrinkEntries: 'two' }, /releasePolicy\.maxShrinkEntries/],
      [{ policyVersion: 'v1', approvedBy: 'x', allowAudienceRelease: true, allowDefaultPromote: false, expiresAt: 'not-a-date' }, /releasePolicy\.expiresAt/],
    ];
    for (const [releasePolicy, pattern] of cases) {
      const { ctx } = makeContext();
      assert.throws(
        () => apply(ctx, {
          storePath: join(root, 'knowledge.sqlite'),
          scopes: [{ pluginId: 'demo', orgId: 'acme', region: 'eu', allProjects: true }],
          releasePolicy,
        }),
        pattern,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('H04-01 装配：未配置策略时仍可启动（保留旧兼容路径），且不放宽到默认强制', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-cordis-policy-none-'));
  try {
    const { ctx, provided } = makeContext();
    apply(ctx, {
      storePath: join(root, 'knowledge.sqlite'),
      scopes: [{ pluginId: 'demo', orgId: 'acme', region: 'eu', allProjects: true }],
    });
    assert.ok(provided.clinicalKnowledge, '无策略也必须能启动（旧部署兼容）');
    provided.clinicalKnowledge.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
/** 带监听的装配需要真实端口：先借一个空闲端口再让出给 apply（apply 内同步 listen）。 */
const freePort = async () => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};
const makeContextWithDisposers = () => {
  const provided = {};
  const disposers = [];
  return {
    provided,
    disposers,
    ctx: {
      get: () => undefined,
      provide: (name, value) => { provided[name] = value; },
      effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); },
      tools: { register: () => {} },
    },
  };
};

test('REG-02 装配：带 token 的服务部署未显式声明 enforceReleasePolicy → 拒绝启动；受控开发模式缺省不强制', () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-cordis-policy-reg02-'));
  try {
    const base = { storePath: join(root, 'knowledge.sqlite'), scopes: [{ pluginId: 'demo', orgId: 'acme', region: 'eu', allProjects: true }] };
    // 此前缺省 false：任何带 token 的部署只要忘了配，策略/缩减/指针 CAS 三道闸门就全部不生效。
    assert.throws(
      () => apply(makeContext().ctx, { ...base, http: { port: 3098, token: 'channel-token' } }),
      /KNOWLEDGE_CONFIG_INVALID:enforceReleasePolicy/,
      '带 token 的部署必须显式声明 true/false',
    );
    assert.throws(
      () => apply(makeContext().ctx, {
        ...base,
        http: { port: 3098, token: 'channel-token', serviceCredentials: [{ token: 'svc-token', actorId: 'svc:control', kind: 'service' }] },
      }),
      /KNOWLEDGE_CONFIG_INVALID:enforceReleasePolicy/,
      '企业态（服务凭据分权）同样必须显式声明',
    );
    assert.throws(() => apply(makeContext().ctx, { ...base, enforceReleasePolicy: 'true' }), /KNOWLEDGE_CONFIG_INVALID:enforceReleasePolicy/);
    // 受控回环开发模式（无 http，或 http 不带 token）：缺省不强制，照常启动
    const noHttp = makeContext();
    apply(noHttp.ctx, base);
    assert.ok(noHttp.provided.clinicalKnowledge, '未配置 http = 开发模式，缺省 false 可启动');
    noHttp.provided.clinicalKnowledge.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('REG-02 装配：显式 false = 组织兼容路径（无策略不被策略门拦截）；显式 true = 无策略拒绝发布；逐调用策略不可顶替部署策略', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-cordis-policy-reg02-explicit-'));
  const assembled = [];
  try {
    const scopes = [{ pluginId: 'demo', orgId: 'acme', region: 'eu', allProjects: true }];
    const manager = { actorId: 'release:manager', kind: 'operator', orgId: 'acme', region: 'eu' };
    const input = { pluginId: 'demo', audience: 'pilot-a', entries: [], expectedVersion: 0 };

    const compat = makeContextWithDisposers();
    assembled.push(compat);
    apply(compat.ctx, { storePath: join(root, 'compat.sqlite'), scopes, http: { port: await freePort(), token: 'channel-token' }, enforceReleasePolicy: false });
    assert.ok(compat.provided.clinicalKnowledge, '显式 false 必须能启动');
    let compatError;
    try {
      compat.provided.clinicalKnowledge.publishRelease(manager, input);
    } catch (error) {
      compatError = error.message;
    }
    assert.notEqual(compatError, 'RELEASE_POLICY_MISSING', '显式 false：无策略时发布不因「缺策略」被拒');

    const enforced = makeContextWithDisposers();
    assembled.push(enforced);
    apply(enforced.ctx, { storePath: join(root, 'enforced.sqlite'), scopes, http: { port: await freePort(), token: 'channel-token' }, enforceReleasePolicy: true });
    assert.throws(() => enforced.provided.clinicalKnowledge.publishRelease(manager, input), /RELEASE_POLICY_MISSING/, '显式 true：无策略不得发布');

    const tokenless = makeContextWithDisposers();
    assembled.push(tokenless);
    apply(tokenless.ctx, { storePath: join(root, 'tokenless.sqlite'), scopes, http: { port: await freePort() } });
    assert.ok(tokenless.provided.clinicalKnowledge, '回环无 token = 受控开发模式，缺省 false 可启动');

    // 部署已声明策略：进程内调用方不得自带策略顶替「已签组织策略」
    const declared = makeContextWithDisposers();
    assembled.push(declared);
    apply(declared.ctx, {
      storePath: join(root, 'declared.sqlite'),
      scopes,
      releasePolicy: validPolicy,
      enforceReleasePolicy: true,
    });
    const declaredService = declared.provided.clinicalKnowledge;
    assert.throws(
      () => declaredService.publishRelease(manager, input, { ...validPolicy, approvedBy: 'self' }),
      /RELEASE_POLICY_OVERRIDE_NOT_ALLOWED/,
      '逐调用策略不得顶替部署声明的组织策略',
    );
    assert.throws(
      () => declaredService.advanceReleaseStage(manager, 'release-x', 'STAGED', { stage: 'SHADOW' }, { ...validPolicy, approvedBy: 'self' }),
      /RELEASE_POLICY_OVERRIDE_NOT_ALLOWED/,
    );
    // 阶段推进是治理动作：必须带 operator 主体
    assert.throws(
      () => declaredService.advanceReleaseStage({ actorId: 'agent:1', kind: 'agent' }, 'release-x', 'STAGED', { stage: 'SHADOW' }),
      /RELEASE_AUTHORITY_REQUIRED:advance/,
    );
  } finally {
    for (const { disposers, provided } of assembled) {
      for (const dispose of disposers.reverse()) await dispose();
      try {
        provided.clinicalKnowledge?.close();
      } catch {
        // 已关闭
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});
